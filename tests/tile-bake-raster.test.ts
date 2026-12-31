import { fromArrayBuffer } from "geotiff";
import { expect, test } from "vitest";
import { openRaster } from "../packages/tile-bake/src/raster";

/** An RGB GeoTIFF of bytes without overviews, one row in each strip, in EPSG:3006 with pixels of 1 m. */
function stripTiff(width: number, height: number): ArrayBuffer {
    const row = width * 3,
        pixels = 8,
        extra = pixels + row * height,
        offsets = extra + 6,
        counts = offsets + height * 4,
        scale = counts + height * 4,
        tie = scale + 24,
        keys = tie + 48,
        directory = keys + 32;
    const entries: [number, number, number, number][] = [
        [256, 4, 1, width],
        [257, 4, 1, height],
        [258, 3, 3, extra],
        [259, 3, 1, 1],
        [262, 3, 1, 2],
        [273, 4, height, offsets],
        [277, 3, 1, 3],
        [278, 4, 1, 1],
        [279, 4, height, counts],
        [284, 3, 1, 1],
        [33550, 12, 3, scale],
        [33922, 12, 6, tie],
        [34735, 3, 16, keys],
    ];
    const buffer = new ArrayBuffer(directory + 2 + entries.length * 12 + 4);
    const view = new DataView(buffer),
        bytes = new Uint8Array(buffer);
    bytes.set([73, 73, 42, 0]);
    view.setUint32(4, directory, true);
    for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++)
            bytes.set([(x * 7 + y) % 256, (y * 3) % 256, (x * y) % 256], pixels + y * row + x * 3);
    [8, 8, 8].forEach((value, n) => view.setUint16(extra + n * 2, value, true));
    for (let y = 0; y < height; y++) {
        view.setUint32(offsets + y * 4, pixels + y * row, true);
        view.setUint32(counts + y * 4, row, true);
    }
    [1, 1, 0].forEach((value, n) => view.setFloat64(scale + n * 8, value, true));
    [0, 0, 0, 600000, 7200000, 0].forEach((value, n) => view.setFloat64(tie + n * 8, value, true));
    [1, 1, 0, 3, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, 3006].forEach((value, n) =>
        view.setUint16(keys + n * 2, value, true),
    );
    view.setUint16(directory, entries.length, true);
    entries.forEach(([tag, type, count, value], n) => {
        const at = directory + 2 + n * 12;
        view.setUint16(at, tag, true);
        view.setUint16(at + 2, type, true);
        view.setUint32(at + 4, count, true);
        if (type === 3 && count === 1) view.setUint16(at + 8, value, true);
        else view.setUint32(at + 8, value, true);
    });
    return buffer;
}

/** A file that counts the slices read of it: all of them, their bytes, and the most at once. */
function counted(data: ArrayBuffer) {
    const file = new Blob([data]);
    const reads = { count: 0, bytes: 0, most: 0 };
    let reading = 0;
    const slice = (start: number, end: number) => ({
        arrayBuffer: async () => {
            reads.count++;
            reads.bytes += end - start;
            reads.most = Math.max(reads.most, ++reading);
            await new Promise((done) => setImmediate(done));
            reading--;
            return file.slice(start, end).arrayBuffer();
        },
    });
    return { file: { size: file.size, slice } as unknown as Blob, reads };
}

test("a grid takes the pixels geotiff's own resampling takes, coarser or finer than the file, on a part or all of it", async () => {
    const data = stripTiff(90, 700);
    const raster = await openRaster(new Blob([data]));
    const reference = await fromArrayBuffer(data);
    const [west, south, east, north] = raster.info.bbox;
    for (const [bbox, width, height] of [
        [[west, south, east, north], 16, 31],
        [[west, south, east, north], 90, 700],
        [[west, south, east, north], 200, 512],
        [[west + 10.4, south + 33.3, east - 21.7, north - 401.2], 40, 25],
        [[west + 5, south + 5, west + 9, south + 8], 64, 48],
    ] as [[number, number, number, number], number, number][]) {
        const grid = await raster.grid(bbox, width, height);
        const own = (await reference.readRasters({
            bbox,
            width,
            height,
            interleave: false,
        })) as unknown as Uint8Array[];
        expect(grid.bands.map((band) => Array.from(band))).toEqual(own.map((band) => Array.from(band)));
    }
});

test("a file of thousands of strips is read a few slices at a time, and only the rows a coarse grid takes", async () => {
    const data = stripTiff(20, 5000);
    const { file, reads } = counted(data);
    const raster = await openRaster(file);
    const { bbox } = raster.info;
    reads.count = reads.bytes = reads.most = 0;
    await Promise.all(Array.from({ length: 8 }, () => raster.grid(bbox, 4, 50)));
    // The strips of its rows, and where they lie in the file.
    expect(reads.count).toBeLessThanOrEqual(2 * 8 * 50);
    expect(reads.bytes).toBeLessThan(data.byteLength / 4);
    // At full size every strip is asked for, by eight tiles at once.
    await Promise.all(Array.from({ length: 8 }, () => raster.grid(bbox, 20, 5000)));
    expect(reads.most).toBeLessThanOrEqual(64);
});

test("a read that fails leaves its place to the next ones", async () => {
    const data = stripTiff(20, 300);
    const { file } = counted(data);
    const raster = await openRaster(file);
    // geotiff keeps where the strips are once read, a failure as well.
    await raster.grid(raster.info.bbox, 20, 300);
    const slice = file.slice.bind(file);
    file.slice = () => ({ arrayBuffer: () => Promise.reject(new Error("gone")) }) as unknown as Blob;
    for (let n = 0; n < 100; n++) await expect(raster.grid(raster.info.bbox, 20, 1)).rejects.toThrow();
    file.slice = slice;
    expect((await raster.grid(raster.info.bbox, 20, 300)).bands).toHaveLength(3);
});
