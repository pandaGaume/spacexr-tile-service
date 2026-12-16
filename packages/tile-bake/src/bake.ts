import {
    bakedTilePath,
    isTransparent,
    pyramidTileCount,
    tilesInBounds,
    type IBakedRaster,
    type IPyramidLevels,
    type ITileAddress,
} from "@spacexr/tiles";
import { BAKED_TILE_EXTENSION, layerMetrics, type ILayerPainter } from "./layer";
import type { ILonLatBounds } from "./mercator";

/** Colours whose one-colour tile is kept encoded: a layer has a few, the inside of its polygons. */
const PLAIN_TILES_KEPT = 64;

/** The pyramid of a layer: its extent and its levels. */
export interface ILayerPyramid {
    readonly bounds: ILonLatBounds;
    readonly levels: IPyramidLevels;
}

/** What a bake is given by its host, a page or a Node service. */
export interface ITileBakeHost {
    /** The bytes of a tile as a PNG. */
    encode(raster: IBakedRaster): Promise<Uint8Array>;
    /** Writes the file of a tile, by its path from the folder of the layer: `<level>/<column>/<row>.png`. */
    write(path: string, bytes: Uint8Array): Promise<void>;
    /** Tiles baked at once, one when absent. */
    concurrency?: number;
    signal?: AbortSignal;
    /** Called after each tile, written or empty. */
    onTile?(): void;
}

/** What was baked: the tiles written, and those that show nothing, for which no file is written. */
export interface ITileBakeCount {
    written: number;
    empty: number;
}

/** The tiles of the pyramid of a layer, level by level from the coarsest. */
export function* layerTiles(layer: ILayerPyramid): Generator<ITileAddress> {
    const metrics = layerMetrics(layer.levels.maxLOD);
    for (let lod = layer.levels.minLOD; lod <= layer.levels.maxLOD; lod++)
        yield* tilesInBounds(metrics, layer.bounds, lod);
}

/** How many tiles the pyramid of a layer has, empty ones included. */
export function layerTileCount(layer: ILayerPyramid): number {
    return pyramidTileCount(layerMetrics(layer.levels.maxLOD), layer.bounds, layer.levels);
}

/** The colour of an image of one colour, as an integer; undefined for any other image. */
function plainColour(raster: IBakedRaster): number | undefined {
    const { data, channels } = raster;
    if (channels !== 4 || data.byteOffset % 4 !== 0) return undefined;
    const pixels = new Uint32Array(data.buffer, data.byteOffset, data.length / 4);
    const first = pixels[0]!;
    for (let i = 1; i < pixels.length; i++) if (pixels[i] !== first) return undefined;
    return first;
}

/** Makes the baker of a layer: it paints, encodes and writes the tiles it is given, some or all of the pyramid. */
export function layerBaker(painter: ILayerPainter, host: ITileBakeHost) {
    // Inside a polygon every tile is the same image: encoded once.
    const plain = new Map<number, Promise<Uint8Array>>();
    const encode = (raster: IBakedRaster): Promise<Uint8Array> => {
        const colour = plainColour(raster);
        if (colour === undefined) return host.encode(raster);
        const known = plain.get(colour);
        if (known) return known;
        const bytes = host.encode(raster);
        if (plain.size < PLAIN_TILES_KEPT) plain.set(colour, bytes);
        return bytes;
    };
    return async (addresses: Iterable<ITileAddress>): Promise<ITileBakeCount> => {
        const count: ITileBakeCount = { written: 0, empty: 0 };
        const queue = addresses[Symbol.iterator]();
        let failed = false;
        const next = async (): Promise<void> => {
            for (let item = queue.next(); !failed && !item.done; item = queue.next()) {
                host.signal?.throwIfAborted();
                const address = item.value;
                const path = bakedTilePath(address, BAKED_TILE_EXTENSION);
                try {
                    const raster = await painter.load(address, host.signal);
                    if (!raster || isTransparent(raster)) count.empty++;
                    else {
                        await host.write(path, await encode(raster));
                        count.written++;
                    }
                } catch (error) {
                    failed = true;
                    if (host.signal?.aborted) throw error;
                    // A bake runs over thousands of files: its failure says which one.
                    const message = error instanceof Error ? error.message : String(error);
                    throw new Error(`tile ${path}: ${message}`, { cause: error });
                }
                host.onTile?.();
            }
        };
        await Promise.all(Array.from({ length: Math.max(1, host.concurrency ?? 1) }, () => next()));
        return count;
    };
}
