import type { RasterRegistration } from "@spacexr/terrain-core/raster";
import { GeoTIFF } from "geotiff";
import { TileBakeError } from "./errors";

/** What a bake keeps of a GeoTIFF: its size, bands, extent and reference system. */
export interface IRasterInfo {
    width: number;
    height: number;
    bands: number;
    /** Sample type of the first band. */
    sampleFormat: "uint" | "int" | "float";
    bitsPerSample: number;
    noData?: number;
    /** Extent the pixels cover in the raster's system: west, south, east, north. */
    bbox: [number, number, number, number];
    /** How the file places its values, from its `GTRasterTypeGeoKey`. */
    registration: RasterRegistration;
    /** EPSG code of the GeoTIFF keys, when it names one. */
    epsg?: number;
}
const FORMATS: Record<number, IRasterInfo["sampleFormat"]> = { 1: "uint", 2: "int", 3: "float" };
/** Whether a raster holds colors to show as they are (RGB or RGBA bytes) rather than values to classify. */
export const colorRaster = (info: Pick<IRasterInfo, "bands" | "bitsPerSample" | "sampleFormat">): boolean =>
    info.bands >= 3 && info.bitsPerSample === 8 && info.sampleFormat === "uint";

/**
 * Slices of a file read at once, the others waiting. geotiff asks for every block of a window together, and in Node
 * each slice being read holds the file open: a process of Windows opens 8,192 files at most, for all its workers.
 */
const SLICES_AT_ONCE = 64;

/**
 * Reads only the slices of the file geotiff asks for, with `Blob.slice`: a GeoTIFF of several gigabytes is never
 * loaded whole. (geotiff's own `fromBlob` needs `FileReader`, which Node lacks.)
 */
const blobSource = (file: Blob) => {
    let reading = 0;
    const waiting: (() => void)[] = [];
    return {
        fileSize: file.size,
        async fetchSlice(slice: { offset: number; length: number }) {
            if (reading < SLICES_AT_ONCE) reading++;
            // The slice that ends hands its place over.
            else await new Promise<void>((start) => waiting.push(start));
            try {
                return { ...slice, data: await file.slice(slice.offset, slice.offset + slice.length).arrayBuffer() };
            } finally {
                const next = waiting.shift();
                if (next) next();
                else reading--;
            }
        },
        fetch(slices: { offset: number; length: number }[]) {
            return Promise.all(slices.map(async (slice) => (await this.fetchSlice(slice)).data));
        },
        close: async () => {},
    };
};
async function open(file: Blob): Promise<GeoTIFF> {
    try {
        return await GeoTIFF.fromSource(blobSource(file) as unknown as Parameters<typeof GeoTIFF.fromSource>[0]);
    } catch {
        throw new TileBakeError("raster.invalid");
    }
}
type RasterImage = Awaited<ReturnType<GeoTIFF["getImage"]>>;
/**
 * The affine transformation (ModelTransformation, 16 values) that three tie points or more give, for a file placed by
 * control points alone, without ModelPixelScale: pixel (I, J) to (X, Y) through the first three that are not aligned.
 * Undefined when the file has a pixel scale or a transformation of its own, or fewer than three usable points.
 */
export function tiePointTransformation(tiePoints: ArrayLike<number> | undefined): number[] | undefined {
    if (!tiePoints || tiePoints.length < 18) return undefined;
    const points = Array.from({ length: Math.floor(tiePoints.length / 6) }, (_, n) => ({
        i: tiePoints[n * 6],
        j: tiePoints[n * 6 + 1],
        x: tiePoints[n * 6 + 3],
        y: tiePoints[n * 6 + 4],
    }));
    for (let p = 0; p < points.length; p++)
        for (let q = p + 1; q < points.length; q++)
            for (let r = q + 1; r < points.length; r++) {
                const [A, B, C] = [points[p], points[q], points[r]];
                const det = (B.i - A.i) * (C.j - A.j) - (C.i - A.i) * (B.j - A.j);
                if (Math.abs(det) < 1e-9) continue;
                // X = a I + b J + d and Y = e I + f J + h, solved on the three points.
                const solve = (va: number, vb: number, vc: number) => {
                    const u = ((vb - va) * (C.j - A.j) - (vc - va) * (B.j - A.j)) / det,
                        w = ((B.i - A.i) * (vc - va) - (C.i - A.i) * (vb - va)) / det;
                    return [u, w, va - u * A.i - w * A.j] as const;
                };
                const [a, b, d] = solve(A.x, B.x, C.x),
                    [e, f, h] = solve(A.y, B.y, C.y);
                return [a, b, 0, d, e, f, 0, h, 0, 0, 0, 0, 0, 0, 0, 1];
            }
    return undefined;
}
/** Gives a file placed by control points alone the transformation they make, so that geotiff places its pixels. */
function placeByTiePoints(image: RasterImage): void {
    const directory = image.fileDirectory as unknown as { getValue(name: string): unknown; __tiePlaced?: boolean };
    if (directory.__tiePlaced || directory.getValue("ModelPixelScale") || directory.getValue("ModelTransformation"))
        return;
    const transformation = tiePointTransformation(directory.getValue("ModelTiepoint") as ArrayLike<number> | undefined);
    if (!transformation) return;
    const read = directory.getValue.bind(directory);
    const [a, b, , d, e, f, , h] = transformation;
    // A grid along the axes reads as a pixel scale and one tie point, the form geotiff reads windows of without fault;
    // a turned grid keeps the transformation, enough for its extent.
    const aligned = Math.abs(b) < 1e-9 * Math.abs(a) && Math.abs(e) < 1e-9 * Math.abs(f);
    const given: Record<string, unknown> = aligned
        ? { ModelPixelScale: [a, -f, 0], ModelTiepoint: [0, 0, 0, d, h, 0] }
        : { ModelTransformation: transformation };
    directory.getValue = (name: string) => (name in given ? given[name] : read(name));
    directory.__tiePlaced = true;
}
/** OGC GeoTIFF `GTRasterTypeGeoKey`: 2 is `PixelIsPoint`; 1 is `PixelIsArea`, also the default of the standard. */
const registrationOf = (image: RasterImage): RasterRegistration =>
    (image.getGeoKeys() as Record<string, number> | null)?.GTRasterTypeGeoKey === 2 ? "point" : "area";
/**
 * Extent of the coordinates geotiff uses minus the extent the pixels cover. geotiff always takes the tie point for
 * the corner of the first pixel; in a `PixelIsPoint` file it is its centre, half a pixel further south-east.
 */
function tiePointShift(image: RasterImage): [number, number] {
    if (registrationOf(image) !== "point") return [0, 0];
    const [resolutionX, resolutionY] = image.getResolution();
    return [resolutionX / 2, resolutionY / 2];
}
/** The first image and its overviews, the coarsest first. */
async function imagesOf(tiff: GeoTIFF, first: RasterImage): Promise<RasterImage[]> {
    const images = [first];
    for (let index = 1, count = await tiff.getImageCount(); index < count; index++) {
        const image = await tiff.getImage(index);
        const directory = image.fileDirectory as unknown as { getValue(name: string): number | undefined };
        if (directory.getValue("SubfileType") === 2 || (directory.getValue("NewSubfileType") ?? 0) & 1)
            images.push(image);
    }
    return images.sort((a, b) => a.getWidth() - b.getWidth());
}
/** Rows of pixels read together at most, when they follow each other: what a read holds in memory stays small. */
const ROWS_AT_ONCE = 256;
/**
 * The nearest pixels of a window of an image, on a grid of `width` by `height`. Only the rows the grid takes are read,
 * band after band: geotiff's own resampling first reads the whole window at full size, all of a file without overviews
 * for a tile seen from afar. The pixels taken are the same ones.
 */
async function nearestPixels(
    image: RasterImage,
    window: readonly [number, number, number, number],
    width: number,
    height: number,
    signal?: AbortSignal,
): Promise<ArrayLike<number>[]> {
    const [left, top, right, bottom] = window;
    const across = right - left,
        down = bottom - top,
        blockHeight = image.getTileHeight();
    const pick = (index: number, size: number, count: number): number =>
        Math.min(Math.round((size / count) * index), size - 1);
    const columns = Array.from({ length: width }, (_, x) => pick(x, across, width));
    const rows = Array.from({ length: height }, (_, y) => pick(y, down, height));
    const bands: number[][] = Array.from({ length: image.getSamplesPerPixel() }, () =>
        new Array<number>(width * height).fill(0),
    );
    if (across <= 0 || down <= 0) return bands;
    const blockOf = (row: number): number => Math.floor((top + row) / blockHeight);
    for (let y = 0; y < height;) {
        signal?.throwIfAborted();
        const first = rows[y]!;
        let end = y + 1;
        // The rows of a block come with it, and those that follow without a gap are read in the same go.
        while (
            end < height &&
            rows[end]! - first < ROWS_AT_ONCE &&
            (rows[end]! - rows[end - 1]! <= 1 || blockOf(rows[end]!) === blockOf(rows[end - 1]!))
        )
            end++;
        const read = (await image.readRasters({
            window: [left, top + first, right, top + rows[end - 1]! + 1],
            interleave: false,
            signal,
        })) as unknown as ArrayLike<number>[];
        for (const [band, values] of bands.entries())
            for (let line = y; line < end; line++)
                for (let x = 0; x < width; x++)
                    values[line * width + x] = read[band]![(rows[line]! - first) * across + columns[x]!]!;
        y = end;
    }
    return bands;
}
export async function readRasterInfo(file: Blob): Promise<IRasterInfo> {
    const tiff = await open(file);
    const image = await tiff.getImage();
    placeByTiePoints(image);
    let bbox: number[], shift: [number, number];
    try {
        bbox = image.getBoundingBox();
        shift = tiePointShift(image);
    } catch {
        throw new TileBakeError("raster.not-georeferenced");
    }
    const keys = image.getGeoKeys() ?? {};
    const code =
        (keys as Record<string, number>).ProjectedCSTypeGeoKey ?? (keys as Record<string, number>).GeographicTypeGeoKey;
    const noData = image.getGDALNoData();
    return {
        width: image.getWidth(),
        height: image.getHeight(),
        bands: image.getSamplesPerPixel(),
        sampleFormat: FORMATS[image.getSampleFormat(0)] ?? "uint",
        bitsPerSample: image.getBitsPerSample(0),
        bbox: [bbox[0] - shift[0], bbox[1] - shift[1], bbox[2] - shift[0], bbox[3] - shift[1]],
        registration: registrationOf(image),
        ...(noData !== null && Number.isFinite(noData) ? { noData } : {}),
        // 32767 is a user-defined system: its definition is not a code.
        ...(code && code !== 32767 ? { epsg: code } : {}),
    };
}

/** Bands of a raster resampled on a regular grid over a part of its extent, row 0 at the north. */
export interface IRasterGrid {
    bands: ArrayLike<number>[];
    width: number;
    height: number;
    bbox: [number, number, number, number];
}
/** A GeoTIFF opened once, for the many windows a bake reads of it. */
export interface IOpenRaster {
    readonly info: IRasterInfo;
    /**
     * Reads `bbox` (in the raster's system, within the extent its pixels cover) at about `width` by `height` samples.
     * The overviews of the GeoTIFF serve a coarse read, so an orthophoto of several gigabytes reads only what a tile
     * needs.
     */
    grid(
        bbox: [number, number, number, number],
        width: number,
        height: number,
        signal?: AbortSignal,
    ): Promise<IRasterGrid>;
}
/** Opens a GeoTIFF: its header is read once, its pixels window by window. */
export async function openRaster(file: Blob): Promise<IOpenRaster> {
    const info = await readRasterInfo(file);
    const tiff = await open(file);
    const image = await tiff.getImage();
    placeByTiePoints(image);
    const [shiftX, shiftY] = tiePointShift(image);
    const images = await imagesOf(tiff, image),
        full = image.getBoundingBox();
    return {
        info,
        grid: async (bbox, width, height, signal) => {
            const area = [bbox[0] + shiftX, bbox[1] + shiftY, bbox[2] + shiftX, bbox[3] + shiftY] as const;
            // The coarsest image that is finer than what is asked, as geotiff chooses it.
            const used =
                images.find(
                    (item) =>
                        (area[2] - area[0]) / width > (full[2]! - full[0]!) / item.getWidth() ||
                        (area[3] - area[1]) / height > (full[3]! - full[1]!) / item.getHeight(),
                ) ?? images.at(-1)!;
            const [originX, originY] = image.getOrigin(),
                [stepX, stepY] = used.getResolution(image);
            const x = [area[0], area[2]].map((value) => Math.round((value - originX!) / stepX!)),
                y = [area[1], area[3]].map((value) => Math.round((value - originY!) / stepY!));
            const window = [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)] as const;
            return { bands: await nearestPixels(used, window, width, height, signal), width, height, bbox };
        },
    };
}
