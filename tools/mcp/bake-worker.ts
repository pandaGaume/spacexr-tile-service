import { openAsBlob } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { createCanvas } from "@napi-rs/canvas";
import { BAKED_TILE_SIZE, layerBaker, openLayer, type CanvasFactory } from "@spacexr/tile-bake";
import type { IBakedRaster } from "@spacexr/tiles";
import type { BakeWorkerAnswer, IBakeWorkerData, IBakeWorkerRequest } from "./bake";
import { retried } from "./publish";

/** Files a worker writes at once: opening and closing a small file waits more than it computes. */
const WRITES_AT_ONCE = 8;

const port = parentPort!;
const { project, staging, layer } = workerData as IBakeWorkerData;
const answer = (message: BakeWorkerAnswer): void => port.postMessage(message);
const failed = (error: unknown): void =>
    answer({ type: "failed", error: error instanceof Error ? error.message : String(error) });

const canvas = createCanvas(BAKED_TILE_SIZE, BAKED_TILE_SIZE);
const context = canvas.getContext("2d");
const encode = async (raster: IBakedRaster): Promise<Uint8Array> => {
    const image = context.createImageData(raster.width, raster.height);
    image.data.set(raster.data);
    context.putImageData(image, 0, 0);
    return canvas.encodeSync("png");
};

const folders = new Map<string, Promise<unknown>>();
const write = async (path: string, bytes: Uint8Array): Promise<void> => {
    const file = join(staging, path);
    const folder = dirname(file);
    let made = folders.get(folder);
    if (!made) {
        made = mkdir(folder, { recursive: true });
        folders.set(folder, made);
    }
    await made;
    await retried(() => writeFile(file, bytes));
};

try {
    const painter = await openLayer(layer, { read: (path) => openAsBlob(join(project, path)) }, ((size: number) =>
        createCanvas(size, size)) as unknown as CanvasFactory);
    const bake = layerBaker(painter, { encode, write, concurrency: WRITES_AT_ONCE });
    port.on("message", ({ tiles }: IBakeWorkerRequest) => {
        bake(tiles).then((count) => answer({ type: "baked", ...count }), failed);
    });
    answer({ type: "ready", bounds: painter.bounds, levels: painter.levels });
} catch (error) {
    failed(error);
}
