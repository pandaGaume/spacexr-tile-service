import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import {
    layerDescriptor,
    layerTileCount,
    layerTiles,
    type ILayerPyramid,
    type ILayerSpec,
    type ITileBakeCount,
} from "@spacexr/tile-bake";
import type { ITileAddress } from "@spacexr/tiles";
import { isFolder, type IBakePlan } from "./bake-request";
import { PUBLISH_COMMIT_ATTEMPTS, retried } from "./publish";

/** The descriptor of a baked layer, in its folder. */
export const LAYER_DESCRIPTOR = "imagery.json";
/**
 * Most workers a bake runs. Measured on the surficial geology of Bergby (37,216 tiles written, 16 cores, 2026-12-10):
 * 48 s with 4 workers, 38 s with 8, 42 s with 12.
 */
export const BAKE_MAX_WORKERS = 8;
/** Tiles given to a worker at once: enough for its writes to overlap, few enough to share the work evenly. */
export const BAKE_BATCH_TILES = 64;

/** Where a bake stands, read while it runs. */
export interface IBakeProgress {
    phase: "waiting" | "reading" | "baking" | "committing" | "done";
    /** Tiles baked so far, empty ones included, and in all (known once the source is read). */
    done: number;
    total: number;
}

/** What a bake wrote. */
export interface IBakeResult extends ITileBakeCount {
    /** The folder of the layer, relative to the registered folder. */
    path: string;
    bounds: ILayerPyramid["bounds"];
    minLOD: number;
    maxLOD: number;
    elapsedMs: number;
}

/** What a bake worker is started with. */
export interface IBakeWorkerData {
    project: string;
    staging: string;
    layer: ILayerSpec;
}
/** What a bake worker is asked, once ready. */
export interface IBakeWorkerRequest {
    tiles: ITileAddress[];
}
/** What a bake worker answers: ready once, then one answer for each request, or its failure. */
export type BakeWorkerAnswer =
    ({ type: "ready" } & ILayerPyramid) | ({ type: "baked" } & ITileBakeCount) | { type: "failed"; error: string };

/** A bake worker, asked one thing at a time. */
class BakeWorker {
    private readonly _worker: Worker;
    private _waiting: { accept: (answer: BakeWorkerAnswer) => void; reject: (error: Error) => void } | undefined;
    private _answered: BakeWorkerAnswer | undefined;
    private _failure: Error | undefined;

    constructor(data: IBakeWorkerData) {
        this._worker = new Worker(new URL("./bake-worker.mjs", import.meta.url), { workerData: data });
        this._worker.on("message", (answer: BakeWorkerAnswer) => {
            if (answer.type === "failed") this._fail(new Error(answer.error));
            else if (this._waiting) this._take()!.accept(answer);
            else this._answered = answer;
        });
        this._worker.on("error", (error) => this._fail(error instanceof Error ? error : new Error(String(error))));
        this._worker.on("exit", (code) => this._fail(new Error(`a bake worker stopped with code ${code}`)));
    }

    /** Resolves once the worker has read the source, with the pyramid to bake. */
    async ready(): Promise<ILayerPyramid> {
        const answer = await this._answer();
        if (answer.type !== "ready") throw new Error(`a bake worker answered "${answer.type}" before it was ready`);
        return { bounds: answer.bounds, levels: answer.levels };
    }

    async bake(tiles: ITileAddress[]): Promise<ITileBakeCount> {
        this._worker.postMessage({ tiles } satisfies IBakeWorkerRequest);
        const answer = await this._answer();
        if (answer.type !== "baked") throw new Error(`a bake worker answered "${answer.type}" to a bake`);
        return answer;
    }

    async stop(): Promise<void> {
        await this._worker.terminate();
    }

    private _answer(): Promise<BakeWorkerAnswer> {
        const answered = this._answered;
        this._answered = undefined;
        if (answered) return Promise.resolve(answered);
        if (this._failure) return Promise.reject(this._failure);
        return new Promise((accept, reject) => {
            this._waiting = { accept, reject };
        });
    }

    private _take(): BakeWorker["_waiting"] {
        const waiting = this._waiting;
        this._waiting = undefined;
        return waiting;
    }

    private _fail(error: Error): void {
        this._failure ??= error;
        this._take()?.reject(this._failure);
    }
}

/** A promise that only ever rejects, as the signal aborts. */
function aborted(signal: AbortSignal): Promise<never> {
    const promise = new Promise<never>((_, reject) => {
        if (signal.aborted) reject(signal.reason as Error);
        else signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
    });
    promise.catch(() => undefined);
    return promise;
}

/** Give the staged layer its place: the last one is set aside first, and put back when the new one cannot move. */
async function commit(plan: IBakePlan): Promise<void> {
    const move = (from: string, to: string): Promise<void> => retried(() => rename(from, to), PUBLISH_COMMIT_ATTEMPTS);
    await rm(plan.replaced, { recursive: true, force: true });
    const existed = await isFolder(plan.target);
    if (existed) await move(plan.target, plan.replaced);
    try {
        await move(plan.staging, plan.target);
    } catch (error) {
        if (existed) await move(plan.replaced, plan.target);
        throw error;
    }
    // The new layer is in place: what cannot be removed of the last one now is removed by the next bake.
    await rm(plan.replaced, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
}

export interface IBakeOptions {
    signal?: AbortSignal;
    /** Read while the bake runs; updated in place. */
    progress?: IBakeProgress;
    /** Most workers; {@link BAKE_MAX_WORKERS}, or fewer on a small machine, by default. */
    workers?: number;
}

/**
 * Bake a checked layer in worker threads. Its tiles go into a staging folder, its descriptor last, then the folder
 * takes the place of the last layer. A failure or a cancel removes the staging folder and leaves the last layer as it
 * was.
 */
export async function bakeLayer(plan: IBakePlan, options: IBakeOptions = {}): Promise<IBakeResult> {
    const started = performance.now();
    const signal = options.signal ?? new AbortController().signal;
    const progress = options.progress ?? { phase: "reading", done: 0, total: 0 };
    signal.throwIfAborted();
    const stopped = aborted(signal);
    const workers: BakeWorker[] = [];
    const start = (): BakeWorker => {
        const worker = new BakeWorker({ project: plan.project, staging: plan.staging, layer: plan.layer });
        workers.push(worker);
        return worker;
    };
    const stop = (): Promise<unknown> => Promise.all(workers.map((worker) => worker.stop()));
    try {
        progress.phase = "reading";
        // A stopped process may have set the last layer aside without giving the new one its place.
        if (!(await isFolder(plan.target)) && (await isFolder(plan.replaced))) await rename(plan.replaced, plan.target);
        await rm(plan.staging, { recursive: true, force: true });
        await mkdir(plan.staging, { recursive: true });

        // The first worker reads the source, off the thread that serves tiles, and says how much there is to bake.
        const first = start();
        const layer = await Promise.race([first.ready(), stopped]);
        progress.total = layerTileCount(layer);
        progress.phase = "baking";
        const tiles = layerTiles(layer);
        const batch = (): ITileAddress[] => {
            const taken: ITileAddress[] = [];
            while (taken.length < BAKE_BATCH_TILES) {
                const next = tiles.next();
                if (next.done) break;
                taken.push(next.value);
            }
            return taken;
        };
        const count: ITileBakeCount = { written: 0, empty: 0 };
        const run = async (worker: BakeWorker): Promise<void> => {
            for (let taken = batch(); taken.length > 0; taken = batch()) {
                const baked = await worker.bake(taken);
                count.written += baked.written;
                count.empty += baked.empty;
                progress.done += taken.length;
            }
        };
        const most = options.workers ?? Math.min(BAKE_MAX_WORKERS, Math.max(1, availableParallelism() - 1));
        const runs = [run(first)];
        for (let index = 1; index < Math.min(most, Math.ceil(progress.total / BAKE_BATCH_TILES)); index++) {
            const worker = start();
            runs.push(worker.ready().then(() => run(worker)));
        }
        await Promise.race([Promise.all(runs), stopped]);
        await stop();

        const descriptor = layerDescriptor(layer, plan.attribution, plan.extras);
        await writeFile(join(plan.staging, LAYER_DESCRIPTOR), JSON.stringify(descriptor, null, 2));
        signal.throwIfAborted();
        progress.phase = "committing";
        await commit(plan);
        progress.phase = "done";
        return {
            path: plan.path,
            bounds: layer.bounds,
            minLOD: layer.levels.minLOD,
            maxLOD: layer.levels.maxLOD,
            ...count,
            elapsedMs: Math.round(performance.now() - started),
        };
    } catch (error) {
        // The workers stop first: one still writing would bring the staging folder back.
        await stop();
        await rm(plan.staging, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
        throw error;
    }
}
