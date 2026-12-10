import { randomUUID } from "node:crypto";
import { bakeLayer, type IBakeOptions, type IBakeProgress, type IBakeResult } from "./bake";
import { prepareBake, type IBakeRequest } from "./bake-request";
import { PUBLISH_JOBS_KEPT, type PublishJobStatus } from "./publish-jobs";
import { DatasetError } from "./registry";
import type { ITilesetEntry } from "./tileset";

/** A bake as `job_status` reports it. */
export interface IBakeJobView {
    id: string;
    status: PublishJobStatus;
    tileset: string;
    /** The folder of the layer, relative to the registered folder. */
    path: string;
    startedAt: string;
    finishedAt?: string;
    progress: IBakeProgress;
    /** Once completed: what was written. */
    result?: IBakeResult;
    /** Once failed: why, with the tile it failed on. */
    error?: string;
}

interface IBakeJob {
    view: IBakeJobView;
    controller: AbortController;
    target: string;
    settled: Promise<void>;
}

/** Paths compared as the file system compares them: Windows ignores case. */
const samePath = (path: string): string => (process.platform === "win32" ? path.toLowerCase() : path);

/**
 * The layers this process bakes, as jobs kept in memory. One bake runs at a time, since it takes most of the cores:
 * the next ones wait for their turn.
 */
export class BakeJobs {
    private readonly _jobs = new Map<string, IBakeJob>();
    private _last: Promise<void> = Promise.resolve();

    constructor(private readonly _options: Omit<IBakeOptions, "signal" | "progress"> = {}) {}

    /** Check a request and queue its bake. A refused one throws a {@link DatasetError} and writes nothing. */
    async start(entry: ITilesetEntry, request: IBakeRequest): Promise<IBakeJobView> {
        const plan = await prepareBake(entry, request);
        const target = samePath(plan.target);
        const busy = [...this._jobs.values()].find((job) => job.view.status === "running" && job.target === target);
        if (busy)
            throw new DatasetError(
                `bake ${busy.view.id} is writing ${plan.path}: wait for it with job_status, or stop it with cancel_job`,
            );
        const progress: IBakeProgress = { phase: "waiting", done: 0, total: 0 };
        const view: IBakeJobView = {
            id: randomUUID(),
            status: "running",
            tileset: entry.id,
            path: plan.path,
            startedAt: new Date().toISOString(),
            progress,
        };
        const controller = new AbortController();
        const settled = this._last.then(async () => {
            try {
                view.result = await bakeLayer(plan, { ...this._options, signal: controller.signal, progress });
                view.status = "completed";
            } catch (error) {
                view.status = controller.signal.aborted ? "cancelled" : "failed";
                if (!controller.signal.aborted) view.error = error instanceof Error ? error.message : String(error);
            } finally {
                view.finishedAt = new Date().toISOString();
                this._forget();
            }
        });
        this._last = settled;
        this._jobs.set(view.id, { view, controller, target, settled });
        return this._copy(view);
    }

    /** Whether a job id is that of a bake. */
    has(id: unknown): boolean {
        return typeof id === "string" && this._jobs.has(id);
    }

    /** Where a bake stands. */
    status(id: unknown): IBakeJobView {
        return this._copy(this._get(id).view);
    }

    /** Stop a bake: the last layer stays as it was. A finished one is answered as it is. */
    cancel(id: unknown): IBakeJobView {
        const job = this._get(id);
        if (job.view.status === "running") job.controller.abort();
        return this._copy(job.view);
    }

    /** Stop every bake, as the process stops. Resolves once their staging folders are removed. */
    async cancelAll(): Promise<void> {
        const running = [...this._jobs.values()].filter((job) => job.view.status === "running");
        for (const job of running) job.controller.abort();
        await Promise.all(running.map((job) => job.settled));
    }

    /** Resolves once a bake has finished, whatever its end. */
    async settled(id: unknown): Promise<IBakeJobView> {
        const job = this._get(id);
        await job.settled;
        return this._copy(job.view);
    }

    private _get(id: unknown): IBakeJob {
        const job = typeof id === "string" ? this._jobs.get(id) : undefined;
        if (!job)
            throw new DatasetError(`no bake job "${String(id)}": jobs are kept in memory, until the service stops`);
        return job;
    }

    /** Forget the oldest finished jobs past the number kept. */
    private _forget(): void {
        const finished = [...this._jobs.values()].filter((job) => job.view.status !== "running");
        for (const job of finished.slice(0, Math.max(0, finished.length - PUBLISH_JOBS_KEPT)))
            this._jobs.delete(job.view.id);
    }

    private _copy(view: IBakeJobView): IBakeJobView {
        return { ...view, progress: { ...view.progress } };
    }
}
