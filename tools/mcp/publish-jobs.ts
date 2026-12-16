import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { DatasetError } from "./registry";
import {
    preparePublication,
    sweepStaging,
    writePublication,
    type IPublishProgress,
    type IPublishRequest,
    type IPublishResult,
    type IWriteOptions,
} from "./publish";
import type { ITilesetEntry } from "./tileset";

/**
 * How many finished publication jobs are remembered for `job_status`; the oldest finished one is forgotten past
 * that. The GeoModels Studio keeps as many of its own jobs.
 */
export const PUBLISH_JOBS_KEPT = 100;

export type PublishJobStatus = "running" | "completed" | "failed" | "cancelled";

/** A publication job as `job_status` reports it. */
export interface IPublishJobView {
    id: string;
    status: PublishJobStatus;
    tileset: string;
    /** The publication's folder relative to the registered folder, forward slashes. */
    path: string;
    startedAt: string;
    finishedAt?: string;
    progress: IPublishProgress;
    /** Once completed: what was written, and the URL the new folder is served at. */
    result?: IPublishResult & { url: string };
    /** Once failed: the step and the file. */
    error?: string;
}

interface IPublishJob {
    view: IPublishJobView;
    controller: AbortController;
    /** The folder that receives it, as compared between jobs, and its staging folder's name. */
    into: string;
    staging: string;
    settled: Promise<void>;
}

/** Paths compared as the file system compares them: Windows ignores case. */
const samePath = (path: string): string => (process.platform === "win32" ? path.toLowerCase() : path);

/**
 * The publications this process writes, as jobs: `start` checks the request and answers at once, the copy runs in
 * the background, `status` reads where it stands and `cancel` stops it. Jobs live in memory only: a restarted
 * process knows none, and the staging folder a stopped one left is swept by the next publication into its folder.
 */
export class PublishJobs {
    private readonly _jobs = new Map<string, IPublishJob>();

    /** `options` are passed to every write: tests give a copy function or shorter waits. */
    constructor(private readonly _options: Omit<IWriteOptions, "signal" | "progress"> = {}) {}

    /**
     * Check a request against the registered folder and start writing it. A refused request throws a
     * {@link DatasetError} and starts nothing; so does a publication into a folder another job is writing into.
     * `url` gives the URL of the folder written, from its path and its absolute folder: it may serve it first (a
     * publication saved outside the registered folder).
     */
    async start(
        entry: ITilesetEntry,
        request: IPublishRequest,
        url: (relative: string, folder: string) => string | Promise<string>,
    ): Promise<IPublishJobView> {
        const plan = await preparePublication(entry, request);
        const into = samePath(plan.into);
        const busy = [...this._jobs.values()].find((job) => job.view.status === "running" && job.into === into);
        if (busy)
            throw new DatasetError(
                `publication ${busy.view.id} is writing into ${busy.view.path.replace(/\/[^/]*$/u, "")}: ` +
                    "wait for it with job_status, or stop it with cancel_job",
            );
        const progress: IPublishProgress = { phase: "listing", done: 0, total: 0, bytes: 0 };
        const view: IPublishJobView = {
            id: randomUUID(),
            status: "running",
            tileset: entry.id,
            path: plan.path,
            startedAt: new Date().toISOString(),
            progress,
        };
        const controller = new AbortController();
        const job: IPublishJob = {
            view,
            controller,
            into,
            staging: basename(plan.staging),
            settled: Promise.resolve(),
        };
        // Registered before anything is awaited, so a second request into the same folder sees it.
        this._jobs.set(view.id, job);
        job.settled = (async () => {
            try {
                const running = [...this._jobs.values()].filter((other) => other.view.status === "running");
                await sweepStaging(
                    plan.into,
                    new Set(running.filter((other) => other.into === into).map((other) => other.staging)),
                );
                const result = await writePublication(plan, {
                    ...this._options,
                    signal: controller.signal,
                    progress,
                });
                view.result = { ...result, url: await url(result.path, result.folder) };
                view.status = "completed";
            } catch (error) {
                view.status = controller.signal.aborted ? "cancelled" : "failed";
                if (!controller.signal.aborted) view.error = error instanceof Error ? error.message : String(error);
            } finally {
                view.finishedAt = new Date().toISOString();
                this._forget();
            }
        })();
        return this._copy(view);
    }

    /** Where a job stands. */
    status(id: unknown): IPublishJobView {
        return this._copy(this._get(id).view);
    }

    /** Stop a running job; its staging folder is removed. A finished job is answered as it is. */
    cancel(id: unknown): IPublishJobView {
        const job = this._get(id);
        if (job.view.status === "running") job.controller.abort();
        return this._copy(job.view);
    }

    /** Stop every running job, as the process stops. Resolves once their staging folders are removed. */
    async cancelAll(): Promise<void> {
        const running = [...this._jobs.values()].filter((job) => job.view.status === "running");
        for (const job of running) job.controller.abort();
        await Promise.all(running.map((job) => job.settled));
    }

    /** Resolves once a job has finished, whatever its end. */
    async settled(id: unknown): Promise<IPublishJobView> {
        const job = this._get(id);
        await job.settled;
        return this._copy(job.view);
    }

    private _get(id: unknown): IPublishJob {
        const job = typeof id === "string" ? this._jobs.get(id) : undefined;
        if (!job)
            throw new DatasetError(
                `no publication job "${String(id)}": jobs are kept in memory, so a restarted tile service knows none`,
            );
        return job;
    }

    /** Forget the oldest finished jobs past {@link PUBLISH_JOBS_KEPT}. */
    private _forget(): void {
        const finished = [...this._jobs.values()].filter((job) => job.view.status !== "running");
        for (const job of finished.slice(0, Math.max(0, finished.length - PUBLISH_JOBS_KEPT)))
            this._jobs.delete(job.view.id);
    }

    private _copy(view: IPublishJobView): IPublishJobView {
        return { ...view, progress: { ...view.progress } };
    }
}
