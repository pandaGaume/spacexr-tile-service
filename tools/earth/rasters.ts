import { open, readFile } from "node:fs/promises";
import sharp from "sharp";
import { fromArrayBuffer } from "geotiff";
import { storagePath } from "../lunar/storage";
import {
    BMNG_GLOBAL,
    CAP_LIMIT_LATITUDE,
    CAP_ROWS,
    EGM2008,
    GLOBAL_COLUMNS,
    PER_DEGREE,
    SOURCE_DIRS,
    SOURCE_MAX_K,
    bmngTiles,
    gebcoTiles,
} from "./config";
import { BAND_K_ROWS, BAND_OFFSETS, bandRows, gebcoAreaName, gebcoCapAreas, type IGebcoAreaReceipt } from "./sources";

/**
 * A raster on longitude and latitude, area-registered: sample `(column, row)` is centred at longitude
 * `west + (column + 0.5) * step` and latitude `north - (row + 0.5) * step`. Longitude spans 360 degrees and wraps.
 */
export interface ILatLonGrid {
    width: number;
    height: number;
    channels: number;
    north: number;
    west: number;
    step: number;
    data: Int16Array | Float32Array | Uint8Array;
}

/**
 * Bilinear value at geodetic degrees, written to `output` for every channel. Longitude wraps; latitude clamps to the
 * first and last rows, so a point closer to the pole than the first row centre reads the first row.
 */
export function sampleGrid(grid: ILatLonGrid, latitude: number, longitude: number, output: Float64Array): void {
    const { width, height, channels, data } = grid;
    let x = (longitude - grid.west) / grid.step - 0.5;
    x -= Math.floor(x / width) * width;
    let y = (grid.north - latitude) / grid.step - 0.5;
    if (y < 0) y = 0;
    else if (y > height - 1) y = height - 1;
    const left = Math.floor(x);
    const top = Math.floor(y);
    const fx = x - left;
    const fy = y - top;
    const x0 = left % width;
    const x1 = (x0 + 1) % width;
    const bottom = top + 1 < height ? top + 1 : top;
    const a = top * width;
    const b = bottom * width;
    for (let c = 0; c < channels; c++) {
        const v00 = data[(a + x0) * channels + c]!;
        const v10 = data[(a + x1) * channels + c]!;
        const v01 = data[(b + x0) * channels + c]!;
        const v11 = data[(b + x1) * channels + c]!;
        output[c] = (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
    }
}

/** Average of 2 x 2 samples: the next level of a pyramid, Float32 for heights, rounded bytes for colours. */
export function halve(grid: ILatLonGrid): ILatLonGrid {
    const width = grid.width >> 1;
    const height = grid.height >> 1;
    const { channels } = grid;
    const bytes = grid.data instanceof Uint8Array;
    const data = bytes ? new Uint8Array(new SharedArrayBuffer(width * height * channels)) : new Float32Array(new SharedArrayBuffer(width * height * channels * 4));
    const source = grid.data;
    for (let row = 0; row < height; row++) {
        const a = 2 * row * grid.width;
        const b = (2 * row + 1) * grid.width;
        for (let column = 0; column < width; column++)
            for (let c = 0; c < channels; c++) {
                const sum =
                    source[(a + 2 * column) * channels + c]! +
                    source[(a + 2 * column + 1) * channels + c]! +
                    source[(b + 2 * column) * channels + c]! +
                    source[(b + 2 * column + 1) * channels + c]!;
                data[(row * width + column) * channels + c] = bytes ? Math.round(sum / 4) : sum / 4;
            }
    }
    return { width, height, channels, north: grid.north, west: grid.west, step: grid.step * 2, data };
}

/** Levels 0 to {@link SOURCE_MAX_K} of a pyramid, level `k` holding 2^k source samples per side. */
export function pyramid(base: ILatLonGrid): ILatLonGrid[] {
    const levels = [base];
    for (let k = 1; k <= SOURCE_MAX_K; k++) levels.push(halve(levels[k - 1]!));
    return levels;
}

export type Hemisphere = "north" | "south";

/** GEBCO heights of a cap, metres above mean sea level, from its pole to 34 degrees. */
export async function loadGebcoCap(root: string, hemisphere: Hemisphere): Promise<ILatLonGrid> {
    // Shared memory: the tile workers read the same rasters.
    const data = new Int16Array(new SharedArrayBuffer(GLOBAL_COLUMNS * CAP_ROWS * 2));
    let filled = 0;
    // The areas run from the north to the south, each a block of whole rows read at the strip offset of its receipt.
    for (const area of gebcoCapAreas(hemisphere)) {
        const key = `${SOURCE_DIRS.gebco}/${gebcoAreaName(area)}`;
        const receipt = JSON.parse(await readFile(storagePath(root, `${key}.json`), "utf8")) as IGebcoAreaReceipt;
        if (receipt.width !== GLOBAL_COLUMNS || receipt.rowBytes !== GLOBAL_COLUMNS * 2) throw new Error(`${key} is not a global row set.`);
        const handle = await open(storagePath(root, key), "r");
        try {
            const target = new Uint8Array(data.buffer, filled * GLOBAL_COLUMNS * 2, receipt.height * receipt.rowBytes);
            const { bytesRead } = await handle.read(target, 0, target.length, receipt.firstStripOffset);
            if (bytesRead !== target.length) throw new Error(`${key} is shorter than its rows.`);
        } finally {
            await handle.close();
        }
        filled += receipt.height;
    }
    if (filled !== CAP_ROWS) throw new Error(`The ${hemisphere} cap areas hold ${filled} rows, not ${CAP_ROWS}.`);
    let minimum = Infinity;
    let maximum = -Infinity;
    for (let index = 0; index < data.length; index++) {
        const value = data[index]!;
        if (value < minimum) minimum = value;
        if (value > maximum) maximum = value;
    }
    // GEBCO declares -32767 as NoData; a grid that used it would be refused, never interpolated.
    if (minimum <= -32767) throw new Error(`GEBCO ${hemisphere} cap contains NoData.`);
    console.log(`GEBCO ${hemisphere} cap: ${minimum} to ${maximum} m.`);
    return {
        width: GLOBAL_COLUMNS,
        height: CAP_ROWS,
        channels: 1,
        north: hemisphere === "north" ? 90 : -CAP_LIMIT_LATITUDE,
        west: -180,
        step: 1 / PER_DEGREE,
        data,
    };
}

/** Blue Marble colours of a cap, RGB bytes, from its pole to 34 degrees. */
export async function loadBlueMarbleCap(root: string, hemisphere: Hemisphere): Promise<ILatLonGrid> {
    const side = 90 * PER_DEGREE;
    const data = new Uint8Array(new SharedArrayBuffer(GLOBAL_COLUMNS * CAP_ROWS * 3));
    for (const [index, tile] of bmngTiles(hemisphere).entries()) {
        const file = storagePath(root, `${SOURCE_DIRS.bmng}/${tile.name}`);
        const image = sharp(file, { limitInputPixels: false, unlimited: true });
        const metadata = await image.metadata();
        if (metadata.width !== side || metadata.height !== side) throw new Error(`${tile.name} is not ${side} pixels wide.`);
        const top = hemisphere === "north" ? 0 : side - CAP_ROWS;
        const { data: pixels, info } = await image
            .extract({ left: 0, top, width: side, height: CAP_ROWS })
            .removeAlpha()
            .raw()
            .toBuffer({ resolveWithObject: true });
        if (info.channels !== 3) throw new Error(`${tile.name} has ${info.channels} channels.`);
        for (let row = 0; row < CAP_ROWS; row++)
            data.set(pixels.subarray(row * side * 3, (row + 1) * side * 3), (row * GLOBAL_COLUMNS + index * side) * 3);
    }
    return {
        width: GLOBAL_COLUMNS,
        height: CAP_ROWS,
        channels: 3,
        north: hemisphere === "north" ? 90 : -CAP_LIMIT_LATITUDE,
        west: -180,
        step: 1 / PER_DEGREE,
        data,
    };
}

const K_COLUMNS = GLOBAL_COLUMNS >> SOURCE_MAX_K;
const K_ROWS = (180 * PER_DEGREE) >> SOURCE_MAX_K;

/**
 * Heights of the whole Earth at the coarsest level (1/7.5 degree), the level the level-0 tiles read: the caps from
 * their pyramids, the band between them from four GEBCO rows of each 32, each averaged over its 32 columns.
 */
export async function globalCoarseHeights(root: string, north: ILatLonGrid, south: ILatLonGrid): Promise<ILatLonGrid> {
    const data = new Float32Array(new SharedArrayBuffer(K_COLUMNS * K_ROWS * 4));
    const capRows = CAP_ROWS >> SOURCE_MAX_K;
    data.set(north.data.subarray(0, capRows * K_COLUMNS), 0);
    data.set(south.data.subarray(0, capRows * K_COLUMNS), (K_ROWS - capRows) * K_COLUMNS);
    const side = 90 * PER_DEGREE;
    const columns = side >> SOURCE_MAX_K;
    for (const hemisphere of ["north", "south"] as const) {
        const rows = bandRows(hemisphere);
        for (const [index, tile] of gebcoTiles(hemisphere).entries()) {
            const stem = tile.name.replace(/_geotiff\.tif$/, "");
            const bytes = await readFile(storagePath(root, `${SOURCE_DIRS.gebco}/${stem}.band.i16`));
            if (bytes.length !== rows.length * side * 2) throw new Error(`${stem}.band.i16 has ${bytes.length} bytes.`);
            const values = new Int16Array(bytes.buffer, bytes.byteOffset, rows.length * side);
            for (let group = 0; group < rows.length / BAND_OFFSETS.length; group++) {
                const globalRow = (rows[group * BAND_OFFSETS.length]! - BAND_OFFSETS[0]) + (hemisphere === "north" ? 0 : side);
                const k = globalRow >> SOURCE_MAX_K;
                if (k < BAND_K_ROWS.first || k > BAND_K_ROWS.last) throw new Error("Band row outside the band.");
                for (let column = 0; column < columns; column++) {
                    let sum = 0;
                    for (let r = 0; r < BAND_OFFSETS.length; r++) {
                        const start = (group * BAND_OFFSETS.length + r) * side + column * 32;
                        for (let c = 0; c < 32; c++) {
                            const value = values[start + c]!;
                            if (value <= -32767) throw new Error("GEBCO band contains NoData.");
                            sum += value;
                        }
                    }
                    data[k * K_COLUMNS + index * columns + column] = sum / (32 * BAND_OFFSETS.length);
                }
            }
        }
    }
    return { width: K_COLUMNS, height: K_ROWS, channels: 1, north: 90, west: -180, step: 2 ** SOURCE_MAX_K / PER_DEGREE, data };
}

/** Colours of the whole Earth at the coarsest level: the caps from their pyramids, the band from the July global image. */
export async function globalCoarseColours(root: string, north: ILatLonGrid, south: ILatLonGrid): Promise<ILatLonGrid> {
    const { data: pixels, info } = await sharp(storagePath(root, `${SOURCE_DIRS.bmng}/${BMNG_GLOBAL.name}`), {
        limitInputPixels: false,
    })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
    if (info.width !== 2 * K_COLUMNS || info.height !== 2 * K_ROWS || info.channels !== 3)
        throw new Error(`${BMNG_GLOBAL.name} is ${info.width} x ${info.height} x ${info.channels}.`);
    const global = halve({ width: info.width, height: info.height, channels: 3, north: 90, west: -180, step: 1 / 15, data: new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.length) });
    const capRows = CAP_ROWS >> SOURCE_MAX_K;
    const data = global.data as Uint8Array;
    data.set(north.data.subarray(0, capRows * K_COLUMNS * 3), 0);
    data.set(south.data.subarray(0, capRows * K_COLUMNS * 3), (K_ROWS - capRows) * K_COLUMNS * 3);
    return global;
}

/** EGM2008 undulation sampler, metres from the WGS84 ellipsoid up to the geoid, at geodetic degrees. */
export async function loadGeoid(root: string): Promise<(latitude: number, longitude: number) => number> {
    const bytes = await readFile(storagePath(root, `${SOURCE_DIRS.egm}/${EGM2008.name}`));
    const tiff = await fromArrayBuffer(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
    const image = await tiff.getImage();
    const [values] = (await image.readRasters()) as unknown as [Float32Array];
    const width = image.getWidth();
    const height = image.getHeight();
    const [west, north] = image.getOrigin() as [number, number];
    const [step] = image.getResolution() as [number, number];
    const keys = image.getGeoKeys() as { GTRasterTypeGeoKey?: number };
    // Pixel-is-point grids hold samples at the origin; pixel-is-area grids at the pixel centres.
    const offset = keys.GTRasterTypeGeoKey === 2 ? 0 : 0.5;
    const grid: ILatLonGrid = { width, height, channels: 1, north: north + (0.5 - offset) * step, west: west + (0.5 - offset) * step, step, data: values };
    // A grid spanning 360 degrees plus one column repeats its first column: wrapping drops it.
    if (Math.abs(width * step - 360) > 1e-9) {
        if (Math.abs((width - 1) * step - 360) > 1e-9) throw new Error(`${EGM2008.name} does not span 360 degrees.`);
        const trimmed = new Float32Array((width - 1) * height);
        for (let row = 0; row < height; row++) trimmed.set(values.subarray(row * width, row * width + width - 1), row * (width - 1));
        grid.width = width - 1;
        grid.data = trimmed;
    }
    const output = new Float64Array(1);
    console.log(`EGM2008: ${grid.width} x ${height}, step ${step} deg, raster type ${keys.GTRasterTypeGeoKey}.`);
    return (latitude, longitude) => {
        sampleGrid(grid, latitude, longitude, output);
        return output[0]!;
    };
}
