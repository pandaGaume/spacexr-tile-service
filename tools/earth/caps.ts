import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import { dirname, resolve } from "node:path";
import sharp from "sharp";
import { CUBE_FACE_EDGES, CUBE_FACE_FRAMES, cubeTileNeighbor } from "@spacexr/tiles/cube";
import { TileNeighbor } from "@spacexr/tiles/addressing";
import { borderHashes } from "../lunar/global-kernel";
import { renameDirectory, sha256, storagePath, writeJson } from "../lunar/storage";
import {
    BMNG,
    BMNG_GLOBAL,
    CAP_MAX_LOD,
    EGM2008,
    FRAME,
    GEBCO,
    NORTH_FACE,
    SIDE,
    SOUTH_FACE,
    SOURCE_MAX_K,
    TILE_SIZE,
    WGS84_A,
    WGS84_C,
    WGS84_E2,
    WGS84_RADII,
} from "./config";
import {
    globalCoarseColours,
    globalCoarseHeights,
    loadBlueMarbleCap,
    loadGebcoCap,
    loadGeoid,
    pyramid,
    sampleGrid,
    type Hemisphere,
    type ILatLonGrid,
} from "./rasters";

export type VerticalReference = "ellipsoid" | "msl";
export type CapKind = "elevation" | "normals" | "imagery";

export interface IAddress {
    face: number;
    lod: number;
    x: number;
    y: number;
}

export interface ICapFile {
    kind: CapKind;
    address: IAddress;
    path: string;
    bytes: number;
    sha256: string;
    /** N, E, S, W, each forward then reversed, of the decoded samples. */
    borders: string[];
    minHeight?: number;
    maxHeight?: number;
    /** Heights minus those of the parent tile at the samples they share, in metres. */
    parentDifference?: { median: number; p95: number; max: number };
}

const EXTENSION: Record<CapKind, string> = { elevation: "png", normals: "png", imagery: "webp" };
const key = ({ face, lod, x, y }: IAddress): string => `${face}/${lod}/${x}/${y}`;
const pathOf = (kind: CapKind, address: IAddress): string => `${kind}/${key(address)}.${EXTENSION[kind]}`;

/** Nominal angle of a cell at a level: a quarter turn over the cells of a face side. */
const cellAngle = (lod: number): number => Math.PI / (2 * TILE_SIZE * 2 ** lod);

/**
 * Source level a tile level reads: the coarsest level of the 15 arc-second pyramid whose step is at most half a
 * nominal cell, so that the averaged footprint of a vertex spans at least two source samples, and never coarser than
 * the pyramid.
 */
export function sourceLevel(lod: number): number {
    const cellMetres = cellAngle(lod) * 6371000;
    const step = (Math.PI / 180 / 240) * 6371000;
    return Math.max(0, Math.min(SOURCE_MAX_K, Math.floor(Math.log2(cellMetres / 2 / step))));
}

interface ITileSources {
    heights: ILatLonGrid;
    colours: ILatLonGrid;
    geoid: (latitude: number, longitude: number) => number;
    vertical: VerticalReference;
}

interface ITileSamples {
    heights: Float32Array;
    normals: Uint8Array;
    colours: Uint8Array;
}

const QUARTER = Math.PI / 4;
const DEGREES = 180 / Math.PI;
const OFFSETS = [-1, 0, 1] as const;

/**
 * Samples of one tile, `257 x 257` vertices row by row. Each value is a pure function of the vertex, computed from the
 * exact components of its direction, the level and the sources: every tile sharing a vertex, on its face or on the
 * neighbouring face, writes the same bits.
 *
 * - The height of a vertex averages 3 x 3 bilinear source samples spread over the area of its cell, in the tangent plane
 *   of the direction, on the geodetic latitude of the WGS84 point of that direction. It is a radial height above the
 *   WGS84 ellipsoid; the EGM2008 undulation of the vertex is added when `vertical` is `ellipsoid`.
 * - The normal is the plane fitted to the same 3 x 3 heights, written in the frame the renderer rebuilds for a cube tile:
 *   along the columns, against the rows, and radially up, the first two projected on the ellipsoid tangent plane.
 * - The colour averages the same 3 x 3 Blue Marble samples.
 */
export function capTileSamples(address: IAddress, sources: ITileSources): ITileSamples {
    const { face, lod } = address;
    const frame = CUBE_FACE_FRAMES[face]!;
    const denominator = TILE_SIZE * 2 ** lod;
    const tangent = (numerator: number): number =>
        numerator === 0 ? -1 : numerator === denominator ? 1 : Math.tan(QUARTER * ((2 * numerator) / denominator - 1));
    const tu = Float64Array.from({ length: SIDE }, (_, i) => tangent(address.x * TILE_SIZE + i));
    const tv = Float64Array.from({ length: SIDE }, (_, i) => tangent(address.y * TILE_SIZE + i));
    const angle = cellAngle(lod);
    const heights = new Float32Array(SIDE * SIDE);
    const normals = new Uint8Array(SIDE * SIDE * 4);
    const colours = new Uint8Array(SIDE * SIDE * 3);
    const height = new Float64Array(1);
    const colour = new Float64Array(3);
    const subHeights = new Float64Array(9);
    const inverseA2 = 1 / (WGS84_A * WGS84_A);
    const inverseC2 = 1 / (WGS84_C * WGS84_C);
    for (let row = 0; row < SIDE; row++) {
        const v = tv[row]!;
        for (let column = 0; column < SIDE; column++) {
            const u = tu[column]!;
            const wx = frame.center.x + frame.u.x * u + frame.v.x * v;
            const wy = frame.center.y + frame.u.y * u + frame.v.y * v;
            const wz = frame.center.z + frame.u.z * u + frame.v.z * v;
            const length = Math.hypot(wx, wy, wz);
            const dx = wx / length,
                dy = wy / length,
                dz = wz / length;
            // East and north of the direction; at the pole itself, a fixed axis.
            const p = Math.hypot(dx, dy);
            let ex = 0,
                ey = 1;
            if (p > 1e-12) {
                ex = -dy / p;
                ey = dx / p;
            }
            const nx = -dz * ey,
                ny = dz * ex,
                nz = dx * ey - dy * ex;
            // Side of the cell at this vertex, as an angle: the square root of the area of the equi-angular cell.
            const t = u * u + v * v;
            const side = (angle * Math.sqrt((1 + u * u) * (1 + v * v))) / Math.pow(1 + t, 0.75);
            const step = side / 3;
            let sumHeight = 0,
                r = 0,
                g = 0,
                b = 0,
                index = 0;
            for (const j of OFFSETS)
                for (const i of OFFSETS) {
                    const qx = dx + step * (i * ex + j * nx);
                    const qy = dy + step * (i * ey + j * ny);
                    const qz = dz + step * j * nz;
                    const q = Math.hypot(qx, qy);
                    const latitude = Math.atan2(qz, (1 - WGS84_E2) * q) * DEGREES;
                    const longitude = q === 0 ? 0 : Math.atan2(qy === 0 ? 0 : qy, qx === 0 ? 0 : qx) * DEGREES;
                    sampleGrid(sources.heights, latitude, longitude, height);
                    sampleGrid(sources.colours, latitude, longitude, colour);
                    subHeights[index++] = height[0]!;
                    sumHeight += height[0]!;
                    r += colour[0]!;
                    g += colour[1]!;
                    b += colour[2]!;
                }
            const sample = row * SIDE + column;
            const latitude = Math.atan2(dz, (1 - WGS84_E2) * p) * DEGREES;
            const longitude = p === 0 ? 0 : Math.atan2(dy === 0 ? 0 : dy, dx === 0 ? 0 : dx) * DEGREES;
            const undulation = sources.vertical === "ellipsoid" ? sources.geoid(latitude, longitude) : 0;
            heights[sample] = sumHeight / 9 + undulation;
            colours[sample * 3] = Math.round(r / 9);
            colours[sample * 3 + 1] = Math.round(g / 9);
            colours[sample * 3 + 2] = Math.round(b / 9);

            // Slope of the plane fitted to the 3 x 3 heights, per metre along east and north.
            const radius = 1 / Math.sqrt((dx * dx + dy * dy) * inverseA2 + dz * dz * inverseC2);
            const metres = step * radius;
            let se = 0,
                sn = 0;
            index = 0;
            for (const j of OFFSETS)
                for (const i of OFFSETS) {
                    se += i * subHeights[index]!;
                    sn += j * subHeights[index]!;
                    index++;
                }
            const gx = se / (6 * metres),
                gy = sn / (6 * metres);
            let mx = -gx * ex - gy * nx + dx,
                my = -gx * ey - gy * ny + dy,
                mz = -gy * nz + dz;
            const m = Math.hypot(mx, my, mz);
            mx /= m;
            my /= m;
            mz /= m;
            // Basis of the renderer: tangents of the face axes at the vertex, projected on the ellipsoid tangent plane.
            let gnx = dx * inverseA2,
                gny = dy * inverseA2,
                gnz = dz * inverseC2;
            const gn = Math.hypot(gnx, gny, gnz);
            gnx /= gn;
            gny /= gn;
            gnz /= gn;
            const axis = (a: { x: number; y: number; z: number }): [number, number, number] => {
                const along = a.x * dx + a.y * dy + a.z * dz;
                let tx = a.x - along * dx,
                    ty = a.y - along * dy,
                    tz = a.z - along * dz;
                const normal = tx * gnx + ty * gny + tz * gnz;
                tx -= normal * gnx;
                ty -= normal * gny;
                tz -= normal * gnz;
                const l = Math.hypot(tx, ty, tz);
                return [tx / l, ty / l, tz / l];
            };
            const [e1x, e1y, e1z] = axis(frame.u);
            const [s1x, s1y, s1z] = axis(frame.v);
            // Columns: east (+u), north (-v), up (the radial direction).
            const b1 = [e1x, e1y, e1z],
                b2 = [-s1x, -s1y, -s1z],
                b3 = [dx, dy, dz],
                n = [mx, my, mz];
            const det3 = (a: number[], c: number[], d: number[]): number =>
                a[0]! * (c[1]! * d[2]! - c[2]! * d[1]!) -
                a[1]! * (c[0]! * d[2]! - c[2]! * d[0]!) +
                a[2]! * (c[0]! * d[1]! - c[1]! * d[0]!);
            const det = det3(b1, b2, b3);
            let ca = det3(n, b2, b3) / det,
                cb = det3(b1, n, b3) / det,
                cc = det3(b1, b2, n) / det;
            const cl = Math.hypot(ca, cb, cc);
            ca /= cl;
            cb /= cl;
            cc /= cl;
            const encode = (value: number): number => Math.max(0, Math.min(255, Math.round(128 * (value + 1))));
            normals[sample * 4] = encode(ca);
            normals[sample * 4 + 1] = encode(cb);
            normals[sample * 4 + 2] = encode(cc);
            normals[sample * 4 + 3] = 255;
            if (!Number.isFinite(heights[sample]!) || !(cl > 0)) throw new Error(`Invalid sample in ${key(address)}`);
        }
    }
    return { heights, normals, colours };
}

/** Workers computing tile samples from the shared rasters of the current cap. */
class TilePool {
    private readonly workers: Worker[] = [];
    private readonly waiting = new Map<number, { accept: (samples: ITileSamples) => void; reject: (error: Error) => void }>();
    private next = 0;
    private id = 0;

    public constructor(root: string, vertical: VerticalReference, count = Math.max(1, availableParallelism() - 2)) {
        for (let index = 0; index < count; index++) {
            const worker = new Worker(new URL("./tile-worker.mjs", import.meta.url), { workerData: { root, vertical } });
            worker.on("message", (message: { id?: number; samples?: ITileSamples; error?: string }) => {
                if (message.id === undefined) return;
                const waiting = this.waiting.get(message.id);
                if (!waiting) return;
                this.waiting.delete(message.id);
                if (message.error) waiting.reject(new Error(message.error));
                else waiting.accept(message.samples!);
            });
            worker.on("error", (error) => {
                for (const waiting of this.waiting.values()) waiting.reject(error);
                this.waiting.clear();
            });
            this.workers.push(worker);
        }
    }

    public get size(): number {
        return this.workers.length;
    }

    /** Hands the rasters of a cap to every worker, in shared memory. */
    public async setRasters(heights: ILatLonGrid[], colours: ILatLonGrid[]): Promise<void> {
        await Promise.all(
            this.workers.map(
                (worker) =>
                    new Promise<void>((accept) => {
                        const listener = (message: { ready?: boolean }) => {
                            if (!message.ready) return;
                            worker.off("message", listener);
                            accept();
                        };
                        worker.on("message", listener);
                        worker.postMessage({ rasters: { heights, colours } });
                    }),
            ),
        );
    }

    public samples(address: IAddress, level: number): Promise<ITileSamples> {
        const id = this.id++;
        const worker = this.workers[this.next++ % this.workers.length]!;
        return new Promise((accept, reject) => {
            this.waiting.set(id, { accept, reject });
            worker.postMessage({ id, address, level });
        });
    }

    public async close(): Promise<void> {
        await Promise.all(this.workers.map((worker) => worker.terminate()));
    }
}

/** A bounded queue of encodings, which sharp runs on its own threads. */
class Encoder {
    private readonly pending = new Set<Promise<void>>();
    public async push(task: () => Promise<void>): Promise<void> {
        if (this.pending.size >= 24) await Promise.race(this.pending);
        const promise = task().finally(() => this.pending.delete(promise));
        this.pending.add(promise);
    }
    public async drain(): Promise<void> {
        await Promise.all(this.pending);
    }
}

/**
 * Terrarium RGBA of heights: `height + 32768 = R * 256 + G + B / 256`, rounded to the nearest 1/256 metre, alpha 255.
 */
export function encodeTerrarium(heights: Float32Array): Uint8Array {
    const data = new Uint8Array(heights.length * 4);
    for (let index = 0; index < heights.length; index++) {
        const q = Math.round((heights[index]! + 32768) * 256);
        if (!(q >= 0 && q < 2 ** 24)) throw new Error(`Height ${heights[index]} outside the Terrarium range.`);
        data[index * 4] = q >> 16;
        data[index * 4 + 1] = (q >> 8) & 255;
        data[index * 4 + 2] = q & 255;
        data[index * 4 + 3] = 255;
    }
    return data;
}

/** Writes the three tiles of an address and returns their records. */
async function writeTile(
    work: string,
    address: IAddress,
    samples: ITileSamples,
    files: ICapFile[],
    encoder: Encoder,
): Promise<void> {
    const terrarium = encodeTerrarium(samples.heights);
    const rgb = new Uint8Array(SIDE * SIDE * 3);
    for (let index = 0; index < SIDE * SIDE; index++) rgb.set(terrarium.subarray(index * 4, index * 4 + 3), index * 3);
    let minHeight = Infinity,
        maxHeight = -Infinity;
    for (let index = 0; index < SIDE * SIDE; index++) {
        const value = rgb[index * 3]! * 256 + rgb[index * 3 + 1]! + rgb[index * 3 + 2]! / 256 - 32768;
        if (value < minHeight) minHeight = value;
        if (value > maxHeight) maxHeight = value;
    }
    const normalRgb = new Uint8Array(SIDE * SIDE * 3);
    for (let index = 0; index < SIDE * SIDE; index++)
        normalRgb.set(samples.normals.subarray(index * 4, index * 4 + 3), index * 3);
    const outputs: Array<{ kind: CapKind; borders: string[]; encode: () => Promise<Buffer>; extra?: Partial<ICapFile> }> = [
        {
            kind: "elevation",
            borders: borderHashes(rgb, 3, SIDE),
            encode: () => sharp(Buffer.from(terrarium), { raw: { width: SIDE, height: SIDE, channels: 4 } }).png({ compressionLevel: 9 }).toBuffer(),
            extra: { minHeight, maxHeight },
        },
        {
            kind: "normals",
            borders: borderHashes(normalRgb, 3, SIDE),
            encode: () =>
                sharp(Buffer.from(samples.normals), { raw: { width: SIDE, height: SIDE, channels: 4 } }).png({ compressionLevel: 9 }).toBuffer(),
        },
        {
            kind: "imagery",
            borders: borderHashes(samples.colours, 3, SIDE),
            encode: () =>
                sharp(Buffer.from(samples.colours), { raw: { width: SIDE, height: SIDE, channels: 3 } })
                    .webp({ lossless: true, effort: 4 })
                    .toBuffer(),
        },
    ];
    for (const output of outputs)
        await encoder.push(async () => {
            const bytes = await output.encode();
            const path = pathOf(output.kind, address);
            const target = resolve(work, path);
            await mkdir(dirname(target), { recursive: true });
            await writeFile(target, bytes);
            files.push({
                kind: output.kind,
                address: { ...address },
                path,
                bytes: bytes.length,
                sha256: sha256(bytes),
                borders: output.borders,
                ...output.extra,
            });
        });
}

/** Decoded samples of a written tile: RGB bytes of the first three channels. */
async function decodeRgb(file: string): Promise<Uint8Array> {
    const { data, info } = await sharp(file).raw().toBuffer({ resolveWithObject: true });
    if (info.width !== SIDE || info.height !== SIDE) throw new Error(`${file} is ${info.width} x ${info.height}.`);
    const rgb = new Uint8Array(SIDE * SIDE * 3);
    for (let index = 0; index < SIDE * SIDE; index++)
        for (let c = 0; c < 3; c++) rgb[index * 3 + c] = data[index * info.channels + c]!;
    return rgb;
}

const terrariumHeight = (rgb: Uint8Array, index: number): number =>
    rgb[index * 3]! * 256 + rgb[index * 3 + 1]! + rgb[index * 3 + 2]! / 256 - 32768;

/**
 * Checks every border two tiles of a level share, across faces too. Normals are written in the frame of their tile, so
 * their samples differ across a face edge by construction and are compared within a face only.
 */
export function verifyBorders(files: readonly ICapFile[], kind: CapKind): { within: number; acrossFaces: number } {
    const map = new Map(files.filter((file) => file.kind === kind).map((file) => [key(file.address), file]));
    const edges = [TileNeighbor.N, TileNeighbor.E, TileNeighbor.S, TileNeighbor.W] as const;
    let within = 0,
        acrossFaces = 0;
    for (const file of map.values())
        for (let edgeIndex = 0; edgeIndex < 4; edgeIndex++) {
            const address = file.address;
            const neighbor = cubeTileNeighbor(address, edges[edgeIndex]!)!;
            const other = map.get(key({ ...neighbor.address, face: neighbor.address.face ?? 0 } as IAddress));
            if (!other || key(address) >= key(other.address)) continue;
            const n = 2 ** address.lod;
            const boundary = [address.y === 0, address.x === n - 1, address.y === n - 1, address.x === 0][edgeIndex];
            const junction = boundary ? CUBE_FACE_EDGES[address.face]![edges[edgeIndex]!] : undefined;
            if (junction && kind === "normals") continue;
            const otherEdge = junction ? edges.indexOf(junction.edge as (typeof edges)[number]) : (edgeIndex + 2) % 4;
            if (file.borders[edgeIndex * 2] !== other.borders[otherEdge * 2 + (junction?.reversed ? 1 : 0)])
                throw new Error(`${kind} border mismatch: ${key(address)} and ${key(other.address)}`);
            if (junction) acrossFaces++;
            else within++;
        }
    return { within, acrossFaces };
}

/**
 * Decodes every file, checks it against its record (size, SHA-256, decoded borders), and measures the heights of each
 * elevation tile against its parent at the samples they share.
 */
async function verifyFiles(directory: string, files: ICapFile[]): Promise<Record<number, { tiles: number; medianOfMedians: number; p95Max: number; maxAbs: number }>> {
    const byKey = new Map(files.filter((file) => file.kind === "elevation").map((file) => [key(file.address), file]));
    const heights = new Map<string, Float32Array>();
    const elevationOf = async (file: ICapFile): Promise<Float32Array> => {
        const cached = heights.get(file.path);
        if (cached) return cached;
        const rgb = await decodeRgb(resolve(directory, file.path));
        const values = new Float32Array(SIDE * SIDE);
        for (let index = 0; index < SIDE * SIDE; index++) values[index] = terrariumHeight(rgb, index);
        heights.set(file.path, values);
        return values;
    };
    let next = 0;
    const sorted = [...files].sort((a, b) => a.address.lod - b.address.lod || (a.path < b.path ? -1 : 1));
    const worker = async (): Promise<void> => {
        while (next < sorted.length) {
            const file = sorted[next++]!;
            const bytes = await readFile(resolve(directory, file.path));
            if (bytes.length !== file.bytes || sha256(bytes) !== file.sha256) throw new Error(`${file.path} differs from its record.`);
            const rgb = await decodeRgb(resolve(directory, file.path));
            const borders = borderHashes(rgb, 3, SIDE);
            if (borders.join() !== file.borders.join()) throw new Error(`${file.path} does not decode to its samples.`);
        }
    };
    await Promise.all(Array.from({ length: 16 }, worker));

    const levels: Record<number, { tiles: number; medianOfMedians: number; p95Max: number; maxAbs: number }> = {};
    const medians = new Map<number, number[]>();
    for (const file of sorted) {
        if (file.kind !== "elevation" || file.address.lod === 0) continue;
        const { face, lod, x, y } = file.address;
        const parent = byKey.get(key({ face, lod: lod - 1, x: x >> 1, y: y >> 1 }));
        if (!parent) throw new Error(`${file.path} has no parent.`);
        const [own, above] = await Promise.all([elevationOf(file), elevationOf(parent)]);
        const offsetX = (x & 1) * (TILE_SIZE / 2),
            offsetY = (y & 1) * (TILE_SIZE / 2);
        const differences: number[] = [];
        for (let row = 0; row <= TILE_SIZE / 2; row++)
            for (let column = 0; column <= TILE_SIZE / 2; column++)
                differences.push(own[2 * row * SIDE + 2 * column]! - above[(offsetY + row) * SIDE + offsetX + column]!);
        const signed = [...differences].sort((a, b) => a - b);
        const absolute = differences.map(Math.abs).sort((a, b) => a - b);
        file.parentDifference = {
            median: signed[signed.length >> 1]!,
            p95: absolute[Math.floor(absolute.length * 0.95)]!,
            max: absolute[absolute.length - 1]!,
        };
        if (heights.size > 2048) heights.clear();
        const list = medians.get(lod) ?? [];
        list.push(Math.abs(file.parentDifference.median));
        medians.set(lod, list);
        const level = (levels[lod] ??= { tiles: 0, medianOfMedians: 0, p95Max: 0, maxAbs: 0 });
        level.tiles++;
        level.p95Max = Math.max(level.p95Max, file.parentDifference.p95);
        level.maxAbs = Math.max(level.maxAbs, file.parentDifference.max);
    }
    for (const [lod, list] of medians) levels[lod]!.medianOfMedians = list.sort((a, b) => a - b)[list.length >> 1]!;
    return levels;
}

export interface IBuildEarthCapsOptions {
    maxLOD?: number;
    vertical?: VerticalReference;
    activate?: boolean;
}

const ATTRIBUTION = {
    elevation: `Relief: ${GEBCO.credit}. Geoid: ${EGM2008.credit}.`,
    normals: `Normals computed from ${GEBCO.credit}.`,
    imagery: `Imagery: ${BMNG.credit}.`,
};

/**
 * Builds an immutable revision of the Earth polar caps on the cube: faces 4 (north) and 5 (south) from level 0 to
 * `maxLOD`, and the level-0 tiles of the four equatorial faces, which the descriptors must declare. Writes
 * `datasets/earth/caps-<revision>/` with the descriptors of both caps at its root, those of each cap in `north/` and
 * `south/`, and `catalog/latest-caps.json` when activated.
 */
export async function buildEarthCaps(root: string, options: IBuildEarthCapsOptions = {}): Promise<string> {
    const maxLOD = options.maxLOD ?? CAP_MAX_LOD;
    const vertical = options.vertical ?? "ellipsoid";
    if (!Number.isInteger(maxLOD) || maxLOD < 1 || maxLOD > CAP_MAX_LOD) throw new Error(`--max-lod must be 1 to ${CAP_MAX_LOD}.`);
    const started = Date.now();
    const geoid = await loadGeoid(root);
    const work = storagePath(root, `work/earth-caps-${randomUUID()}`);
    const files: ICapFile[] = [];
    const encoder = new Encoder();
    const pool = new TilePool(root, vertical);
    const coarse: Partial<Record<Hemisphere, { heights: ILatLonGrid; colours: ILatLonGrid }>> = {};
    let built = false;
    try {
        for (const [hemisphere, face] of [
            ["north", NORTH_FACE],
            ["south", SOUTH_FACE],
        ] as const) {
            const heights = pyramid(await loadGebcoCap(root, hemisphere));
            const colours = pyramid(await loadBlueMarbleCap(root, hemisphere));
            console.log(`${hemisphere}: sources loaded, ${((Date.now() - started) / 1000).toFixed(0)} s.`);
            coarse[hemisphere] = { heights: heights[SOURCE_MAX_K]!, colours: colours[SOURCE_MAX_K]! };
            await pool.setRasters(heights, colours);
            for (let lod = 1; lod <= maxLOD; lod++) {
                const k = sourceLevel(lod);
                const addresses: IAddress[] = [];
                for (let y = 0; y < 2 ** lod; y++) for (let x = 0; x < 2 ** lod; x++) addresses.push({ face, lod, x, y });
                let next = 0;
                const lane = async (): Promise<void> => {
                    while (next < addresses.length) {
                        const address = addresses[next++]!;
                        await writeTile(work, address, await pool.samples(address, k), files, encoder);
                    }
                };
                await Promise.all(Array.from({ length: 2 * pool.size }, lane));
                console.log(`${hemisphere} level ${lod} (source level ${k}): ${4 ** lod} tiles, ${((Date.now() - started) / 1000).toFixed(0)} s.`);
            }
            await encoder.drain();
            await pool.setRasters([], []);
        }
        const heights = await globalCoarseHeights(root, coarse.north!.heights, coarse.south!.heights);
        const colours = await globalCoarseColours(root, coarse.north!.colours, coarse.south!.colours);
        for (let face = 0; face < 6; face++) {
            const address = { face, lod: 0, x: 0, y: 0 };
            await writeTile(work, address, capTileSamples(address, { heights, colours, geoid, vertical }), files, encoder);
        }
        await encoder.drain();
        await pool.close();
        files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

        const borders = {
            elevation: verifyBorders(files, "elevation"),
            normals: verifyBorders(files, "normals"),
            imagery: verifyBorders(files, "imagery"),
        };
        const parentDifferences = await verifyFiles(work, files);
        console.log(`Borders ${JSON.stringify(borders)}; parent differences ${JSON.stringify(parentDifferences)}.`);

        const revision = sha256(Buffer.from(files.map((file) => `${file.path} ${file.sha256}`).join("\n"))).slice(0, 20);
        const verticalDatum =
            vertical === "ellipsoid"
                ? "radial height above the WGS84 ellipsoid: GEBCO height above mean sea level plus the EGM2008 undulation"
                : "GEBCO height above mean sea level, written as a radial height above the WGS84 ellipsoid without geoid correction, as the Web Mercator Earth reads Mapzen";
        const descriptor = (kind: CapKind, faces: number[], prefix: string) => ({
            scheme: "spacexr-cube-equiangular/1",
            body: "Earth",
            frame: FRAME,
            referenceRadii: WGS84_RADII,
            content: kind,
            encoding: kind === "elevation" ? "terrarium" : kind === "normals" ? "mapzen-normal" : "webp",
            tileSize: TILE_SIZE,
            minLOD: 0,
            maxLOD: 0,
            subtrees: faces.map((face) => ({ face, lod: 0, x: 0, y: 0, maxLOD })),
            tiles: `${prefix}${kind}/{face}/{z}/{x}/{y}.${EXTENSION[kind]}`,
            attribution: ATTRIBUTION[kind],
            usage: "public",
            extras: {
                revision,
                coverage: {
                    faces,
                    note: "Faces 0 to 3 hold level 0 only, declared because minLOD..maxLOD applies to every face: a client draws them only where no other surface of the Earth covers them.",
                },
                ...(kind === "elevation" ? { verticalDatum } : {}),
                ...(kind === "normals"
                    ? { frame: "x along the tile columns, y against the tile rows, z radially up, x and y on the ellipsoid tangent plane; alpha 255" }
                    : {}),
                ...(kind === "imagery" ? { months: { north: "2004-07", south: "2004-01", equatorialLevel0: "2004-07" } } : {}),
            },
        });
        for (const kind of ["elevation", "normals", "imagery"] as const) {
            await writeJson(resolve(work, `${kind}.json`), descriptor(kind, [NORTH_FACE, SOUTH_FACE], "./"));
            await writeJson(resolve(work, `north/${kind}.json`), descriptor(kind, [NORTH_FACE], "../"));
            await writeJson(resolve(work, `south/${kind}.json`), descriptor(kind, [SOUTH_FACE], "../"));
        }
        const sourcesCatalog = JSON.parse(await readFile(storagePath(root, "catalog/earth-sources.json"), "utf8")) as unknown;
        const count = (kind: CapKind) => files.filter((file) => file.kind === kind);
        const manifest = {
            schema: "earth-caps/1",
            revision,
            status: "verified",
            createdAt: new Date().toISOString(),
            body: "Earth",
            frame: FRAME,
            referenceRadii: WGS84_RADII,
            tileSize: TILE_SIZE,
            faces: { north: NORTH_FACE, south: SOUTH_FACE },
            levels: { caps: [0, maxLOD], equatorialFaces: [0, 0] },
            verticalDatum,
            vertical,
            sampling:
                "Each vertex averages 3 x 3 bilinear samples over its cell, in the tangent plane of its direction, at the geodetic latitude of that direction on WGS84. Level L reads the 15 arc-second pyramid level " +
                JSON.stringify(Object.fromEntries(Array.from({ length: maxLOD + 1 }, (_, lod) => [lod, sourceLevel(lod)]))) +
                "; level 0 of every face reads one global grid at 1/7.5 degree, whose band between 34 S and 34 N averages four GEBCO rows of each 32.",
            sources: [
                { id: GEBCO.id, content: "elevation", url: GEBCO.page, credit: GEBCO.credit, rights: GEBCO.rights, resolutionMetres: GEBCO.resolutionMetres, minLOD: 0, maxLOD },
                { id: EGM2008.id, content: "geoid", url: EGM2008.url, credit: EGM2008.credit, rights: EGM2008.rights, applied: vertical === "ellipsoid" },
                {
                    id: BMNG.id,
                    content: "imagery",
                    url: BMNG.page,
                    credit: BMNG.credit,
                    rights: BMNG.rights,
                    resolutionMetres: BMNG.resolutionMetres,
                    minLOD: 0,
                    maxLOD,
                    months: { north: "2004-07", south: "2004-01", equatorialLevel0: `2004-07 (${BMNG_GLOBAL.name})` },
                },
            ],
            sourceFiles: sourcesCatalog,
            counts: Object.fromEntries(
                (["elevation", "normals", "imagery"] as const).map((kind) => [
                    kind,
                    { tiles: count(kind).length, bytes: count(kind).reduce((sum, file) => sum + file.bytes, 0) },
                ]),
            ),
            bytes: files.reduce((sum, file) => sum + file.bytes, 0),
            checks: { borders, parentDifferences, decodedAndHashed: files.length },
            files,
        };
        await writeJson(resolve(work, "manifest.json"), manifest);
        built = true;

        const directory = `datasets/earth/caps-${revision}`;
        const target = storagePath(root, directory);
        const exists = await stat(target).then(
            () => true,
            () => false,
        );
        if (exists) {
            console.log(`Revision ${revision} already exists; nothing written.`);
            await rm(work, { recursive: true, force: true });
        } else {
            await mkdir(dirname(target), { recursive: true });
            await renameDirectory(work, target);
        }
        if (options.activate !== false) await writeJson(storagePath(root, "catalog/latest-caps.json"), { directory, revision });
        await writeJson(storagePath(root, `reports/caps-${revision}-build.json`), {
            revision,
            seconds: Math.round((Date.now() - started) / 1000),
            counts: manifest.counts,
            bytes: manifest.bytes,
            checks: manifest.checks,
        });
        console.log(`Earth caps ${revision}: ${files.length} files, ${(manifest.bytes / 1e6).toFixed(1)} MB, ${((Date.now() - started) / 1000).toFixed(0)} s.`);
        return revision;
    } catch (error) {
        await encoder.drain().catch(() => undefined);
        await pool.close();
        if (built) console.error(`The finished revision stays in ${work}.`);
        else await rm(work, { recursive: true, force: true });
        throw error;
    }
}
