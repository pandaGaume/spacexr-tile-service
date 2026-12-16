import { link, mkdir, readFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";
import sharp from "sharp";
import { fromFile } from "geotiff";
import { createHeightGrid, encodeTerrariumGrid, terrariumPixel } from "@spacexr/terrain-core/dem";
import { cubeFaceCoordinates, cubeTileDirection, cubeTileNeighbor } from "@spacexr/tiles/cube";
import { ReferenceSurface } from "@spacexr/tiles/surface";
import { TileNeighbor, type ITileAddress } from "@spacexr/tiles/addressing";
import { rebaseRadialHeight } from "@spacexr/tiles/reprojection";
import {
    atomicWrite,
    download,
    hashFile,
    initializeStorage,
    sha256,
    storagePath,
    withImportLock,
    writeJson,
} from "./storage";
import { borderHashes, sampleLolaMetres, type IGlobalFile } from "./global-kernel";
import type { IGlobalManifest } from "./global";
import { loadGlobalFallback, withPngText } from "./shackleton-refinement";
import { findSLDEMRegion, loadSLDEMRegion, type ISLDEMReceipt } from "./sldem2015";

const TILE_SIZE = 256;
const SIDE = TILE_SIZE + 1;
/** Radius of the sphere LOLA, SLDEM2015 and the LROC NAC DTMs measure their heights from, in metres. */
const SOURCE_RADIUS = 1737400;
/** SLDEM2015 samples per degree. */
const SLDEM_PPD = 512;
/** Distance between two samples of a level 0 tile along the source sphere: a face spans a quarter turn. */
const LEVEL_0_SPACING = ((Math.PI / 2) * SOURCE_RADIUS) / TILE_SIZE;
/** Distance between two samples of SLDEM2015 along the equator of the source sphere. */
const SLDEM_SPACING = (2 * Math.PI * SOURCE_RADIUS) / (360 * SLDEM_PPD);
const LOLA_128_KEY = "sources/moon/pds/LDEM_128.IMG";
const LOLA_128_SPACING = (2 * Math.PI * SOURCE_RADIUS) / (360 * 128);
const EDGES = [TileNeighbor.N, TileNeighbor.E, TileNeighbor.S, TileNeighbor.W] as const;
/**
 * The PDS special pixels of a 32-bit real raster (null, saturation) are the five lowest floats from 0xFF7FFFFB: no
 * measured height is at or below the first of them.
 */
const PDS_LOWEST_SPECIAL = Buffer.from([0xff, 0x7f, 0xff, 0xfb]).readFloatBE(0);

/** A file of a regional product, its place in the data root and its byte budget. */
interface IRegionalFile {
    file: string;
    url: string;
    maxBytes: number;
}

/** A regional DEM: an equirectangular, planetocentric GeoTIFF of heights above the 1737.4 km sphere. */
export interface ILunarRegionalSource extends IRegionalFile {
    id: string;
    credit: string;
}

/**
 * Points measured where the finest source has no data, such as the walls and floor of a pit that nadir stereo cannot
 * see: a CSV with `Lat`, `Lon` (planetocentric degrees, east positive) and `Radius_m` columns, inside a ZIP archive.
 */
export interface ILunarPointCloud {
    id: string;
    archive: IRegionalFile;
    /** Path of the CSV inside the archive. */
    entry: string;
    credit: string;
}

/** A region refined above the global LOLA levels: SLDEM2015 below its sources, then its sources, finest last. */
export interface ILunarRegion {
    id: string;
    name: string;
    sources: readonly ILunarRegionalSource[];
    /** Measurements that fill the gaps inside the footprint of the finest source. */
    gapMeasurements: readonly ILunarPointCloud[];
    /** Files kept beside the sources for their provenance and their quality: readme, confidence map. */
    documents: readonly IRegionalFile[];
    /** Width of the inner SLDEM2015 blend at the outer edges of the region's coarsest tiles. */
    baseBlendWidthMetres?: number;
}

const LROC_TRANQPIT1 = "https://pds.lroc.im-ldi.com/data/LRO-L-LROC-5-RDR-V1.0/LROLRC_2001/DATA/SDP/NAC_DTM/TRANQPIT1";

export const LUNAR_REGIONS: readonly ILunarRegion[] = [
    {
        id: "tranquillitatis-pit",
        name: "Mare Tranquillitatis pit",
        baseBlendWidthMetres: LOLA_128_SPACING,
        sources: [
            {
                id: "nac-dtm-2m",
                file: "sources/moon/nac/tranqpit1/NAC_DTM_TRANQPIT1.TIF",
                url: `${LROC_TRANQPIT1}/NAC_DTM_TRANQPIT1.TIF`,
                maxBytes: 256 * 1024 ** 2,
                credit: "NASA/GSFC/Arizona State University, LROC NAC DTM NAC_DTM_TRANQPIT1",
            },
        ],
        gapMeasurements: [
            {
                id: "wagner-robinson-2022-mtp",
                archive: {
                    file: "sources/moon/pits/PitMorphologyDataArchive.zip",
                    url: "https://zenodo.org/api/records/6622042/files/PitMorphologyDataArchive.zip/content",
                    maxBytes: 256 * 1024 ** 2,
                },
                entry: "PitMorphologyDataArchive/Final_Models/NAC_PC_MTP_0834N03322.CSV",
                credit: "Wagner, R. V. and Robinson, M. S. (2022), Internal morphology point clouds of lunar pits, Zenodo, doi:10.5281/zenodo.6622042, CC BY 4.0",
            },
        ],
        documents: [
            {
                file: "sources/moon/nac/tranqpit1/NAC_DTM_TRANQPIT1_README.TXT",
                url: `${LROC_TRANQPIT1}/NAC_DTM_TRANQPIT1_README.TXT`,
                maxBytes: 1024 ** 2,
            },
            {
                file: "sources/moon/nac/tranqpit1/NAC_DTM_TRANQPIT1_CONF.IMG",
                url: `${LROC_TRANQPIT1}/NAC_DTM_TRANQPIT1_CONF.IMG`,
                maxBytes: 64 * 1024 ** 2,
            },
        ],
    },
];

/** Schema of the catalog of the downloaded files of a region, `catalog/<region>-sources.json`. */
const SOURCES_SCHEMA = "lunar-regional-sources/1";

interface IRegionalReceipt {
    file: string;
    url: string;
    bytes: number;
    sha256: string;
}

interface IRegionalSources {
    schema: typeof SOURCES_SCHEMA;
    region: string;
    receipts: IRegionalReceipt[];
    sldem: { id: string; floatImage: string; bytes: number; sha256: string };
}

export function lunarRegion(id: string): ILunarRegion {
    const region = LUNAR_REGIONS.find((candidate) => candidate.id === id);
    if (!region) throw new Error(`Unknown region ${id}: ${LUNAR_REGIONS.map((candidate) => candidate.id).join(", ")}`);
    return region;
}

async function sldemReceipts(root: string): Promise<ISLDEMReceipt[]> {
    const catalog = JSON.parse(await readFile(storagePath(root, "catalog/sldem2015-sources.json"), "utf8")) as {
        schema: string;
        receipts: ISLDEMReceipt[];
    };
    if (catalog.schema !== "lunar-sldem2015-source/1")
        throw new Error("Index SLDEM2015 first: npm run lunar -- sldem-import");
    return catalog.receipts;
}

/** Zenodo refuses requests without a client name; this one names the tool, nothing about its user. */
const namedFetch: typeof fetch = (input, init) =>
    fetch(input, {
        ...init,
        headers: { ...(init?.headers as Record<string, string>), "User-Agent": "spacexr-tile-service" },
    });

/**
 * Downloads the files of a region and the SLDEM2015 region under it, each checked against its receipt when present.
 * Nothing is published.
 */
export async function importLunarRegion(
    root: string,
    region: ILunarRegion,
    log = console.log,
): Promise<IRegionalSources> {
    await initializeStorage(root, 4 * 1024 ** 3);
    return withImportLock(root, async () => {
        const receipts: IRegionalReceipt[] = [];
        for (const item of [
            ...region.sources,
            ...region.gapMeasurements.map((cloud) => cloud.archive),
            ...region.documents,
        ]) {
            log(`Download ${item.url}`);
            const receipt = await download(
                item.url,
                storagePath(root, item.file),
                item.maxBytes,
                undefined,
                namedFetch,
                {
                    timeoutMs: 3600000,
                },
            );
            receipts.push({ file: item.file, url: item.url, bytes: receipt.bytes, sha256: receipt.sha256 });
        }
        const sldem = await siteSLDEM(root, region);
        const loaded = await loadSLDEMRegion(root, sldem, log);
        const catalog: IRegionalSources = {
            schema: SOURCES_SCHEMA,
            region: region.id,
            receipts,
            sldem: {
                id: sldem.id,
                floatImage: sldem.floatImage,
                bytes: loaded.values.byteLength,
                sha256: loaded.sha256,
            },
        };
        await writeJson(storagePath(root, `catalog/${region.id}-sources.json`), catalog);
        log(`${region.name}: ${receipts.length} files and ${sldem.id} ready.`);
        return catalog;
    });
}

/** The SLDEM2015 region holding the centre of the finest source of a region. */
async function siteSLDEM(root: string, region: ILunarRegion): Promise<ISLDEMReceipt> {
    const finest = region.sources.at(-1)!;
    const raster = await loadGeoTiff(storagePath(root, finest.file));
    const bounds = sourceBounds(raster);
    return findSLDEMRegion(
        await sldemReceipts(root),
        (bounds.minLon + bounds.maxLon) / 2,
        (bounds.minLat + bounds.maxLat) / 2,
    );
}

interface IRaster {
    width: number;
    height: number;
    originX: number;
    originY: number;
    pixelX: number;
    pixelY: number;
    /** Half a pixel when the corner of the raster is the corner of its first pixel, zero when it is its centre. */
    registration: number;
    noData: number;
    standardParallel: number;
    centralMeridian: number;
    values: Float32Array;
}

interface IBounds {
    minLat: number;
    maxLat: number;
    minLon: number;
    maxLon: number;
}

function valid(raster: IRaster, value: number): boolean {
    return Number.isFinite(value) && value !== raster.noData && value > PDS_LOWEST_SPECIAL;
}

async function loadGeoTiff(file: string): Promise<IRaster> {
    const tiff = await fromFile(file);
    try {
        const image = await tiff.getImage();
        const origin = image.getOrigin();
        const resolution = image.getResolution();
        if (!origin || !resolution || image.getSamplesPerPixel() !== 1) throw new Error(`Unsupported GeoTIFF: ${file}`);
        const keys = image.getGeoKeys() ?? {};
        // 17 is the equirectangular transformation of GeoTIFF; any other projection is refused.
        if (keys.ProjCoordTransGeoKey !== undefined && keys.ProjCoordTransGeoKey !== 17)
            throw new Error(`${file} is not equirectangular (ProjCoordTransGeoKey ${keys.ProjCoordTransGeoKey}).`);
        for (const origin of [keys.ProjNatOriginLatGeoKey, keys.ProjCenterLatGeoKey])
            if (origin !== undefined && Number(origin) !== 0)
                throw new Error(`${file} has a projection origin off the equator: unsupported.`);
        const radius = Number(keys.GeogSemiMajorAxisGeoKey ?? SOURCE_RADIUS);
        if (radius !== SOURCE_RADIUS)
            throw new Error(`${file} is projected on a sphere of ${radius} m, not ${SOURCE_RADIUS} m.`);
        const values = (await image.readRasters({ interleave: true })) as Float32Array;
        return {
            width: image.getWidth(),
            height: image.getHeight(),
            originX: origin[0]!,
            originY: origin[1]!,
            pixelX: resolution[0]!,
            pixelY: Math.abs(resolution[1]!),
            registration: keys.GTRasterTypeGeoKey === 2 ? 0 : 0.5,
            noData: Number(image.getGDALNoData()),
            standardParallel: Number(keys.ProjStdParallel1GeoKey ?? 0),
            centralMeridian: Number(keys.ProjNatOriginLongGeoKey ?? keys.ProjCenterLongGeoKey ?? 0),
            values,
        };
    } finally {
        await tiff.close();
    }
}

/** Projected coordinates of a planetocentric position in an equirectangular raster on the source sphere. */
function sourceXY(latitude: number, longitude: number, raster: IRaster): [number, number] {
    let delta = longitude - raster.centralMeridian;
    if (delta > 180) delta -= 360;
    else if (delta < -180) delta += 360;
    const parallel = (raster.standardParallel * Math.PI) / 180;
    return [
        ((delta * Math.PI) / 180) * SOURCE_RADIUS * Math.cos(parallel),
        ((latitude * Math.PI) / 180) * SOURCE_RADIUS,
    ];
}

function sourceBounds(raster: IRaster): IBounds {
    const xs = [raster.originX, raster.originX + raster.width * raster.pixelX];
    const ys = [raster.originY, raster.originY - raster.height * raster.pixelY];
    const parallel = (raster.standardParallel * Math.PI) / 180;
    const lats = ys.map((y) => ((y / SOURCE_RADIUS) * 180) / Math.PI);
    const lons = xs.map(
        (x) =>
            (((raster.centralMeridian + ((x / (SOURCE_RADIUS * Math.cos(parallel))) * 180) / Math.PI) % 360) + 360) %
            360,
    );
    return {
        minLat: Math.min(...lats),
        maxLat: Math.max(...lats),
        minLon: Math.min(...lons),
        maxLon: Math.max(...lons),
    };
}

/** Bilinear height of a raster where its samples have data, `NaN` elsewhere. */
function sampleRaster(raster: IRaster, x: number, y: number): number {
    const px = (x - raster.originX) / raster.pixelX - raster.registration;
    const py = (raster.originY - y) / raster.pixelY - raster.registration;
    const x0 = Math.floor(px),
        y0 = Math.floor(py),
        fx = px - x0,
        fy = py - y0;
    let sum = 0,
        weight = 0;
    for (const [dx, dy, w] of [
        [0, 0, (1 - fx) * (1 - fy)],
        [1, 0, fx * (1 - fy)],
        [0, 1, (1 - fx) * fy],
        [1, 1, fx * fy],
    ] as const) {
        const column = x0 + dx,
            row = y0 + dy;
        if (!w || column < 0 || row < 0 || column >= raster.width || row >= raster.height) continue;
        const value = raster.values[row * raster.width + column]!;
        if (!valid(raster, value)) continue;
        sum += value * w;
        weight += w;
    }
    return weight ? sum / weight : Number.NaN;
}

function smoothstep(value: number): number {
    const t = Math.max(0, Math.min(1, value));
    return t * t * (3 - 2 * t);
}

/**
 * Pixels without data that the edge of the raster reaches through other pixels without data: the limit of the
 * footprint. Pixels without data that data surround, such as the shadowed floor of a pit, are not part of it.
 */
function outsideFootprint(raster: IRaster): Uint8Array {
    const { width, height, values } = raster;
    const outside = new Uint8Array(width * height);
    const stack: number[] = [];
    const push = (x: number, y: number): void => {
        if (x < 0 || y < 0 || x >= width || y >= height) return;
        const index = y * width + x;
        if (outside[index] || valid(raster, values[index]!)) return;
        outside[index] = 1;
        stack.push(index);
    };
    for (let x = 0; x < width; x++) {
        push(x, 0);
        push(x, height - 1);
    }
    for (let y = 0; y < height; y++) {
        push(0, y);
        push(width - 1, y);
    }
    while (stack.length) {
        const index = stack.pop()!;
        const x = index % width,
            y = (index - x) / width;
        push(x - 1, y);
        push(x + 1, y);
        push(x, y - 1);
        push(x, y + 1);
    }
    return outside;
}

/**
 * Chamfer distance, in pixels, from each pixel inside the footprint to its limit, the area outside the raster counting
 * as outside the footprint. Only distances up to `limit` matter, the width of a blend.
 */
function insideDistance(outside: Uint8Array, width: number, height: number, limit: number): Float32Array {
    const distance = new Float32Array(width * height);
    for (let index = 0; index < distance.length; index++) distance[index] = outside[index] ? 0 : limit;
    const at = (x: number, y: number): number =>
        x < 0 || y < 0 || x >= width || y >= height ? 0 : distance[y * width + x]!;
    for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
            const index = y * width + x;
            if (distance[index] === 0) continue;
            distance[index] = Math.min(
                distance[index]!,
                at(x - 1, y) + 1,
                at(x, y - 1) + 1,
                at(x - 1, y - 1) + Math.SQRT2,
                at(x + 1, y - 1) + Math.SQRT2,
            );
        }
    for (let y = height - 1; y >= 0; y--)
        for (let x = width - 1; x >= 0; x--) {
            const index = y * width + x;
            if (distance[index] === 0) continue;
            distance[index] = Math.min(
                distance[index]!,
                at(x + 1, y) + 1,
                at(x, y + 1) + 1,
                at(x + 1, y + 1) + Math.SQRT2,
                at(x - 1, y + 1) + Math.SQRT2,
            );
        }
    return distance;
}

/**
 * Deepest cube level whose samples are not finer than those of a source: no level announces detail its source does
 * not hold.
 */
export function deepestLevel(pixelMetres: number): number {
    return Math.floor(Math.log2(LEVEL_0_SPACING / pixelMetres));
}

/** A height source of the cascade: heights above the source sphere and the weight of the source at a position. */
interface IHeightSource {
    id: string;
    pixelMetres: number;
    sample(latitude: number, longitude: number): { height: number; weight: number };
}

/** Bytes of one entry of a ZIP archive, stored or deflated. */
function zipEntry(archive: Buffer, name: string): Buffer {
    let end = archive.length - 22;
    while (end >= 0 && archive.readUInt32LE(end) !== 0x06054b50) end--;
    if (end < 0) throw new Error("Not a ZIP archive.");
    const count = archive.readUInt16LE(end + 10);
    let offset = archive.readUInt32LE(end + 16);
    for (let index = 0; index < count; index++) {
        if (archive.readUInt32LE(offset) !== 0x02014b50) throw new Error("Invalid ZIP central directory.");
        const method = archive.readUInt16LE(offset + 10);
        const compressed = archive.readUInt32LE(offset + 20);
        const nameLength = archive.readUInt16LE(offset + 28);
        const extraLength = archive.readUInt16LE(offset + 30);
        const commentLength = archive.readUInt16LE(offset + 32);
        const local = archive.readUInt32LE(offset + 42);
        if (archive.toString("utf8", offset + 46, offset + 46 + nameLength) === name) {
            const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
            const data = archive.subarray(start, start + compressed);
            if (method === 0) return Buffer.from(data);
            if (method === 8) return inflateRawSync(data);
            throw new Error(`Unsupported ZIP compression ${method} for ${name}.`);
        }
        offset += 46 + nameLength + extraLength + commentLength;
    }
    throw new Error(`${name} is not in the archive.`);
}

/** Planetocentric positions and radii of a point cloud CSV. */
function readPointCloud(csv: string): Array<{ latitude: number; longitude: number; radius: number }> {
    const [header, ...lines] = csv.trim().split(/\r?\n/);
    const columns = header!.split(",");
    const lat = columns.indexOf("Lat"),
        lon = columns.indexOf("Lon"),
        radius = columns.indexOf("Radius_m");
    if (lat < 0 || lon < 0 || radius < 0) throw new Error("A point cloud needs Lat, Lon and Radius_m columns.");
    return lines.map((line) => {
        const cells = line.split(",");
        return { latitude: Number(cells[lat]), longitude: Number(cells[lon]), radius: Number(cells[radius]) };
    });
}

/** A point of a triangulation: a position in pixels and its height. */
interface ISite {
    x: number;
    y: number;
    z: number;
}

/**
 * Delaunay triangulation of sites, Bowyer-Watson: each site removes the triangles whose circumcircle holds it and
 * joins the edges of the cavity left. Returns triangles as triples of site indices.
 */
function delaunay(sites: readonly ISite[]): Array<[number, number, number]> {
    const minX = Math.min(...sites.map((s) => s.x)),
        maxX = Math.max(...sites.map((s) => s.x)),
        minY = Math.min(...sites.map((s) => s.y)),
        maxY = Math.max(...sites.map((s) => s.y));
    const span = Math.max(maxX - minX, maxY - minY) + 1,
        midX = (minX + maxX) / 2,
        midY = (minY + maxY) / 2;
    // A triangle around every site, whose vertices are dropped at the end.
    const all: ISite[] = [
        ...sites,
        { x: midX - 20 * span, y: midY - span, z: 0 },
        { x: midX, y: midY + 20 * span, z: 0 },
        { x: midX + 20 * span, y: midY - span, z: 0 },
    ];
    const n = sites.length;
    type Triangle = { a: number; b: number; c: number; x: number; y: number; r2: number };
    const circumcircle = (a: number, b: number, c: number): Triangle => {
        const A = all[a]!,
            B = all[b]!,
            C = all[c]!;
        const d = 2 * (A.x * (B.y - C.y) + B.x * (C.y - A.y) + C.x * (A.y - B.y));
        const a2 = A.x * A.x + A.y * A.y,
            b2 = B.x * B.x + B.y * B.y,
            c2 = C.x * C.x + C.y * C.y;
        const x = (a2 * (B.y - C.y) + b2 * (C.y - A.y) + c2 * (A.y - B.y)) / d;
        const y = (a2 * (C.x - B.x) + b2 * (A.x - C.x) + c2 * (B.x - A.x)) / d;
        return { a, b, c, x, y, r2: (A.x - x) ** 2 + (A.y - y) ** 2 };
    };
    let triangles: Triangle[] = [circumcircle(n, n + 1, n + 2)];
    for (let index = 0; index < n; index++) {
        const site = all[index]!;
        const bad: Triangle[] = [],
            kept: Triangle[] = [];
        for (const triangle of triangles)
            ((site.x - triangle.x) ** 2 + (site.y - triangle.y) ** 2 < triangle.r2 ? bad : kept).push(triangle);
        const edges = new Map<string, [number, number]>();
        for (const { a, b, c } of bad)
            for (const [p, q] of [
                [a, b],
                [b, c],
                [c, a],
            ] as const) {
                const key = p < q ? `${p},${q}` : `${q},${p}`;
                if (edges.has(key)) edges.delete(key);
                else edges.set(key, [p, q]);
            }
        for (const [p, q] of edges.values()) kept.push(circumcircle(p, q, index));
        triangles = kept;
    }
    return triangles.filter(({ a, b, c }) => a < n && b < n && c < n).map(({ a, b, c }) => [a, b, c]);
}

/**
 * Fills the gaps inside the footprint of a raster, in place. A pixel of a gap that holds measured points takes the
 * highest of them, the surface seen from above as a DTM records it. Each gap is then triangulated, Delaunay, over its
 * measured pixels and the pixels with data that touch it, and its other pixels take the height of that triangulation:
 * a linear interpolation without parameter, which passes through every measurement and adds no relief of its own.
 *
 * @returns The pixels filled and those set by measured points.
 */
function fillGaps(
    raster: IRaster,
    points: ReadonlyArray<{ latitude: number; longitude: number; radius: number }>,
): { filled: number; measured: number; gaps: number } {
    const { width, height, values } = raster;
    const outside = outsideFootprint(raster);
    const inGap = new Uint8Array(values.length);
    let filled = 0;
    for (let index = 0; index < values.length; index++)
        if (!outside[index] && !valid(raster, values[index]!)) {
            inGap[index] = 1;
            filled++;
        }
    if (filled === 0) return { filled: 0, measured: 0, gaps: 0 };
    const highest = new Map<number, number>();
    for (const point of points) {
        const [x, y] = sourceXY(point.latitude, point.longitude, raster);
        const column = Math.floor((x - raster.originX) / raster.pixelX);
        const row = Math.floor((raster.originY - y) / raster.pixelY);
        if (column < 0 || row < 0 || column >= width || row >= height) continue;
        const index = row * width + column;
        if (!inGap[index]) continue;
        const value = point.radius - SOURCE_RADIUS;
        if (!(highest.get(index)! >= value)) highest.set(index, value);
    }
    // Each gap on its own: its pixels, 8-connected, and the pixels with data that touch it.
    const seen = new Uint8Array(values.length);
    let gaps = 0;
    for (let start = 0; start < values.length; start++) {
        if (!inGap[start] || seen[start]) continue;
        gaps++;
        const members: number[] = [],
            rim = new Set<number>(),
            stack = [start];
        seen[start] = 1;
        while (stack.length) {
            const index = stack.pop()!;
            members.push(index);
            const x = index % width,
                y = (index - x) / width;
            for (let dy = -1; dy <= 1; dy++)
                for (let dx = -1; dx <= 1; dx++) {
                    const nx = x + dx,
                        ny = y + dy;
                    if ((dx === 0 && dy === 0) || nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
                    const neighbour = ny * width + nx;
                    if (inGap[neighbour]) {
                        if (!seen[neighbour]) {
                            seen[neighbour] = 1;
                            stack.push(neighbour);
                        }
                    } else rim.add(neighbour);
                }
        }
        const site = (index: number, z: number): ISite => {
            const x = index % width;
            return { x: x + 0.5, y: (index - x) / width + 0.5, z };
        };
        const sites = [
            ...[...rim].map((index) => site(index, values[index]!)),
            ...members.filter((index) => highest.has(index)).map((index) => site(index, highest.get(index)!)),
        ];
        const triangles = delaunay(sites);
        for (const index of members) {
            if (highest.has(index)) {
                values[index] = highest.get(index)!;
                continue;
            }
            const { x, y } = site(index, 0);
            let value = Number.NaN;
            for (const [a, b, c] of triangles) {
                const A = sites[a]!,
                    B = sites[b]!,
                    C = sites[c]!;
                const d = (B.y - C.y) * (A.x - C.x) + (C.x - B.x) * (A.y - C.y);
                const u = ((B.y - C.y) * (x - C.x) + (C.x - B.x) * (y - C.y)) / d;
                const v = ((C.y - A.y) * (x - C.x) + (A.x - C.x) * (y - C.y)) / d;
                if (u < 0 || v < 0 || u + v > 1) continue;
                value = u * A.z + v * B.z + (1 - u - v) * C.z;
                break;
            }
            if (!Number.isFinite(value)) throw new Error(`A pixel of a gap lies outside its triangulation.`);
            values[index] = value;
        }
    }
    return { filled, measured: highest.size, gaps };
}

/**
 * A regional DEM in the cascade: where it has data it gives the heights; towards the limit of its footprint it blends
 * into the source below it over one sample of that source, which cannot hold anything narrower. A gap inside the
 * footprint takes the source below as it is, without a blend: the measured heights around it stay as they are.
 */
function rasterSource(id: string, raster: IRaster, spacingBelow: number): IHeightSource & { gapPixels: number } {
    // In single precision, as the distances are stored: a pixel a whole blend inside the footprint weighs exactly 1.
    const blendPixels = Math.fround(spacingBelow / raster.pixelX);
    const outside = outsideFootprint(raster);
    const inside = insideDistance(outside, raster.width, raster.height, blendPixels);
    let gapPixels = 0;
    for (let index = 0; index < outside.length; index++)
        if (!outside[index] && !valid(raster, raster.values[index]!)) gapPixels++;
    return {
        id,
        gapPixels,
        pixelMetres: raster.pixelY,
        sample(latitude, longitude) {
            const [x, y] = sourceXY(latitude, longitude, raster);
            const height = sampleRaster(raster, x, y);
            if (!Number.isFinite(height)) return { height, weight: 0 };
            const px = Math.floor((x - raster.originX) / raster.pixelX);
            const py = Math.floor((raster.originY - y) / raster.pixelY);
            if (px < 0 || py < 0 || px >= raster.width || py >= raster.height) return { height, weight: 0 };
            return { height, weight: smoothstep(inside[py * raster.width + px]! / blendPixels) };
        },
    };
}

/** SLDEM2015 over one of its regions, as it is published: no blend, a position outside the region has no height. */
function sldemSource(receipt: ISLDEMReceipt, bytes: Buffer): IHeightSource {
    const region = receipt.region;
    if (bytes.byteLength !== region.width * region.height * 4) throw new Error(`Invalid SLDEM2015 size: ${receipt.id}`);
    const read = (column: number, row: number): number => {
        const offset = (row * region.width + column) * 4;
        const value = region.byteOrder === "BE" ? bytes.readFloatBE(offset) : bytes.readFloatLE(offset);
        return !Number.isFinite(value) || value === region.missingValue
            ? Number.NaN
            : value * region.scalingFactor + region.offset;
    };
    return {
        id: "sldem2015",
        pixelMetres: SLDEM_SPACING,
        sample(latitude, longitude) {
            const lon = ((longitude % 360) + 360) % 360;
            const x = (lon - region.longitudeStart) * SLDEM_PPD - 0.5;
            const y = (region.north - latitude) * SLDEM_PPD - 0.5;
            const x0 = Math.floor(x),
                y0 = Math.floor(y);
            if (x0 < 0 || y0 < 0 || x0 + 1 >= region.width || y0 + 1 >= region.height)
                return { height: Number.NaN, weight: 0 };
            const fx = x - x0,
                fy = y - y0;
            const height =
                (read(x0, y0) * (1 - fx) + read(x0 + 1, y0) * fx) * (1 - fy) +
                (read(x0, y0 + 1) * (1 - fx) + read(x0 + 1, y0 + 1) * fx) * fy;
            return { height, weight: Number.isFinite(height) ? 1 : 0 };
        },
    };
}

/**
 * Height above the source sphere from the sources of a cascade, finest first, starting at `index`: each source blends
 * into the one below it, down to the global LOLA base.
 */
function cascadeHeight(
    sources: readonly IHeightSource[],
    base: (latitude: number, longitude: number) => number,
    index: number,
    latitude: number,
    longitude: number,
    sldemWeight = 1,
): { height: number; weight: number } {
    if (index >= sources.length) return { height: base(latitude, longitude), weight: 0 };
    const own = sources[index]!.sample(latitude, longitude);
    const weight = sources[index]!.id === "sldem2015" ? own.weight * sldemWeight : own.weight;
    if (weight === 1) return own;
    const below = cascadeHeight(sources, base, index + 1, latitude, longitude, sldemWeight).height;
    return {
        height: weight === 0 ? below : own.height * weight + below * (1 - weight),
        weight,
    };
}

/** Tiles of one level over an extent, with one tile of margin, on a single cube face. */
function addresses(bounds: IBounds, lod: number): ITileAddress[] {
    const corners = [
        [bounds.minLat, bounds.minLon],
        [bounds.minLat, bounds.maxLon],
        [bounds.maxLat, bounds.minLon],
        [bounds.maxLat, bounds.maxLon],
    ].map(([lat, lon]) => {
        const p = (lat! * Math.PI) / 180,
            l = (lon! * Math.PI) / 180;
        return cubeFaceCoordinates({ x: Math.cos(p) * Math.cos(l), y: Math.cos(p) * Math.sin(l), z: Math.sin(p) });
    });
    const face = corners[0]!.face;
    if (corners.some((corner) => corner.face !== face)) throw new Error("The extent spans several cube faces.");
    const n = 2 ** lod;
    const minX = Math.max(0, Math.floor(Math.min(...corners.map((c) => c.u)) * n) - 1);
    const maxX = Math.min(n - 1, Math.floor(Math.max(...corners.map((c) => c.u)) * n) + 1);
    const minY = Math.max(0, Math.floor(Math.min(...corners.map((c) => c.v)) * n) - 1);
    const maxY = Math.min(n - 1, Math.floor(Math.max(...corners.map((c) => c.v)) * n) + 1);
    const result: ITileAddress[] = [];
    for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) result.push({ face, lod, x, y });
    return result;
}

const key = ({ face, lod, x, y }: ITileAddress): string => `${face ?? 0}/${lod}/${x}/${y}`;

function parentAt(address: ITileAddress, lod: number): ITileAddress {
    const shift = address.lod - lod;
    return { face: address.face, lod, x: Math.floor(address.x / 2 ** shift), y: Math.floor(address.y / 2 ** shift) };
}

type IDirection = ReturnType<typeof cubeTileDirection>;

/** Use the same sample directions as the tile builder when testing whether a tile has native data. */
function hasCoverage(address: ITileAddress, source: IHeightSource): boolean {
    const direction = { x: 0, y: 0, z: 0 };
    for (let row = 0; row <= TILE_SIZE; row++)
        for (let column = 0; column <= TILE_SIZE; column++) {
            cubeTileDirection(address, column / TILE_SIZE, row / TILE_SIZE, direction);
            const latitude = (Math.atan2(direction.z, Math.hypot(direction.x, direction.y)) * 180) / Math.PI;
            const longitude = (Math.atan2(direction.y, direction.x) * 180) / Math.PI;
            if (source.sample(latitude, longitude).weight > 0) return true;
        }
    return false;
}

function regionalAddresses(
    bounds: IBounds,
    cascade: readonly IHeightSource[],
    levels: readonly { minLOD: number; maxLOD: number }[],
): Map<number, ITileAddress[]> {
    const result = new Map<number, ITileAddress[]>();
    let below = addresses(bounds, levels.at(-1)!.maxLOD);
    for (let index = cascade.length - 1; index >= 0; index--)
        for (let lod = levels[index]!.maxLOD; lod >= levels[index]!.minLOD; lod--) {
            const parents = below.map((address) => parentAt(address, lod));
            const wanted = [...new Map(parents.map((address) => [key(address), address])).values()];
            below = wanted.filter((address) => hasCoverage(address, cascade[index]!));
            result.set(lod, below);
        }
    return result;
}

const cross = (a: IDirection, b: IDirection): IDirection => ({
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
});

const dot = (a: IDirection, b: IDirection): number => a.x * b.x + a.y * b.y + a.z * b.z;

function angularDistance(a: IDirection, b: IDirection): number {
    const { x, y, z } = cross(a, b);
    return Math.atan2(Math.hypot(x, y, z), dot(a, b));
}

interface IFootprintEdge {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    distance: (direction: IDirection) => number;
}

/** A cell edge on one face is a segment of a great circle on the source sphere. */
function footprintEdge(address: ITileAddress, ax: number, ay: number, bx: number, by: number): IFootprintEdge {
    const a = cubeTileDirection(address, ax, ay);
    const b = cubeTileDirection(address, bx, by);
    const normal = cross(a, b);
    const length = Math.hypot(normal.x, normal.y, normal.z);
    const afterStart = cross(normal, a);
    const beforeEnd = cross(b, normal);
    return {
        minX: address.x + Math.min(ax, bx),
        maxX: address.x + Math.max(ax, bx),
        minY: address.y + Math.min(ay, by),
        maxY: address.y + Math.max(ay, by),
        distance: (direction) =>
            dot(direction, afterStart) >= 0 && dot(direction, beforeEnd) >= 0
                ? Math.asin(Math.min(1, Math.abs(dot(direction, normal)) / length)) * SOURCE_RADIUS
                : Math.min(angularDistance(direction, a), angularDistance(direction, b)) * SOURCE_RADIUS,
    };
}

/** Build a blend evaluated from the same outer footprint at every level, including along shared tile borders. */
function regionalBaseBlend(footprint: readonly ITileAddress[], width: number) {
    const lod = footprint[0]!.lod;
    const addresses = new Set(footprint.map(key));
    const edges: IFootprintEdge[] = [];
    const corners = [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
    ] as const;
    for (const address of footprint)
        for (const [index, side] of EDGES.entries()) {
            const neighbor = cubeTileNeighbor(address, side);
            if (!neighbor || !addresses.has(key(neighbor.address))) {
                const [ax, ay] = corners[index]!;
                const [bx, by] = corners[(index + 1) % corners.length]!;
                edges.push(footprintEdge(address, ax, ay, bx, by));
            }
        }
    // On a cube face the derivative of either equiangular coordinate is at most sqrt(3) per radian before rescaling.
    const margin = (2 * width * 2 ** lod) / (SOURCE_RADIUS * (Math.PI / 2));
    return (address: ITileAddress) => {
        const scale = 2 ** (address.lod - lod);
        const originX = address.x / scale;
        const originY = address.y / scale;
        const candidates = edges.filter(
            ({ minX, maxX, minY, maxY }) =>
                originX - margin <= maxX &&
                originX + 1 / scale + margin >= minX &&
                originY - margin <= maxY &&
                originY + 1 / scale + margin >= minY,
        );
        if (candidates.length === 0) return undefined;
        return (direction: IDirection, u: number, v: number) => {
            const x = originX + u / scale;
            const y = originY + v / scale;
            let distance = width;
            for (const edge of candidates)
                if (
                    x + margin >= edge.minX &&
                    x - margin <= edge.maxX &&
                    y + margin >= edge.minY &&
                    y - margin <= edge.maxY
                )
                    distance = Math.min(distance, edge.distance(direction));
            return smoothstep(distance / width);
        };
    };
}

/** A regional tile and what the region record keeps of it beyond the global inventory. */
interface IRegionalTile {
    file: IGlobalFile;
    source: string;
    coverage: number;
    provenance?: { kind: "calculated"; modifiedSamples: number };
}

/** Controls the parent revision and destination of an isolated regional build. */
export interface IBuildLunarRegionOptions {
    baseRevision?: string;
    outputRoot?: string;
    activate?: boolean;
}

/** Schema of the record of a regional refinement, `<region>.json` beside the manifest of the revision. */
export const LUNAR_REGIONAL_SCHEMA = "lunar-regional-refinement/1";

/**
 * Builds an immutable global revision: the selected global Moon revision, its tiles linked, with the tiles of a region on
 * the levels below it. SLDEM2015 fills the levels its spacing supports right under the global levels, over the parents
 * of the tiles of the region's first source; each source of the region then fills its own levels where it has data,
 * blending into the sources below it at the limit of its data. Heights are radial above the reference surface of the
 * revision, as in the global tiles. Writes `datasets/moon/global-<revision>/` under the output root. A default build
 * updates `catalog/latest-global.json`; an isolated or explicitly based build updates it only when requested.
 */
export async function buildLunarRegion(
    root: string,
    region: ILunarRegion,
    log: (message: string) => void = console.log,
    options: IBuildLunarRegionOptions = {},
): Promise<{ directory: string; manifest: IGlobalManifest }> {
    const outputRoot = resolve(options.outputRoot ?? root);
    const activate = options.activate ?? (outputRoot === resolve(root) && options.baseRevision === undefined);
    if (options.baseRevision !== undefined && !/^[0-9a-f]{20}$/.test(options.baseRevision))
        throw new Error("The base Moon revision must be a 20-digit hexadecimal hash.");
    if (options.outputRoot !== undefined) await mkdir(storagePath(outputRoot, "work"), { recursive: true });
    return withImportLock(outputRoot, async () => {
        const pointer =
            options.baseRevision === undefined
                ? (JSON.parse(await readFile(storagePath(root, "catalog/latest-global.json"), "utf8")) as {
                      directory: string;
                      revision: string;
                  })
                : { directory: `datasets/moon/global-${options.baseRevision}`, revision: options.baseRevision };
        const base = JSON.parse(
            await readFile(storagePath(root, `${pointer.directory}/manifest.json`), "utf8"),
        ) as IGlobalManifest;
        if (base.revision !== pointer.revision || base.status !== "verified")
            throw new Error("The base Moon pyramid is not verified.");
        if (base.refinements?.some((refinement) => refinement.id === region.id))
            throw new Error(`Base Moon revision ${base.revision} already includes ${region.id}.`);
        const catalog = JSON.parse(
            await readFile(storagePath(root, `catalog/${region.id}-sources.json`), "utf8"),
        ) as IRegionalSources;
        if (catalog.schema !== SOURCES_SCHEMA || catalog.region !== region.id)
            throw new Error(`Import the region first: npm run lunar -- region-import --region ${region.id}`);
        for (const receipt of catalog.receipts)
            if ((await hashFile(storagePath(root, receipt.file))) !== receipt.sha256)
                throw new Error(`${receipt.file} differs from its receipt.`);

        const reference = new ReferenceSurface(...base.referenceRadii);
        const lola = await loadGlobalFallback(root);
        const lolaBase = (latitude: number, longitude: number): number => sampleLolaMetres(lola, longitude, latitude);
        const sldemReceipt = (await sldemReceipts(root)).find((receipt) => receipt.id === catalog.sldem.id)!;
        const sldemBytes = await readFile(storagePath(root, sldemReceipt.floatImage));
        if (sha256(sldemBytes) !== catalog.sldem.sha256)
            throw new Error(`${sldemReceipt.id} differs from its receipt.`);

        // The cascade, coarsest first: SLDEM2015, then the sources of the region.
        const cascade: IHeightSource[] = [sldemSource(sldemReceipt, sldemBytes)];
        const rasters: IRaster[] = [];
        const gaps: Array<{ source: string; pixels: number; squareMetres: number }> = [];
        const fills: Array<Record<string, unknown>> = [];
        let spacingBelow = SLDEM_SPACING;
        for (const definition of region.sources) {
            const raster = await loadGeoTiff(storagePath(root, definition.file));
            log(
                `${definition.id}: ${raster.width} x ${raster.height}, ${raster.pixelX} m, standard parallel ` +
                    `${raster.standardParallel}, central meridian ${raster.centralMeridian}, bounds ${JSON.stringify(sourceBounds(raster))}`,
            );
            if (definition === region.sources.at(-1))
                for (const cloud of region.gapMeasurements) {
                    const archive = await readFile(storagePath(root, cloud.archive.file));
                    const points = readPointCloud(zipEntry(archive, cloud.entry).toString("utf8"));
                    const fill = fillGaps(raster, points);
                    fills.push({
                        source: definition.id,
                        measurements: cloud.id,
                        credit: cloud.credit,
                        points: points.length,
                        ...fill,
                    });
                    log(
                        `${definition.id}: ${fill.filled} pixels in ${fill.gaps} gaps filled, ${fill.measured} from ${cloud.id} ` +
                            `(${points.length} points), the others from a Delaunay triangulation.`,
                    );
                }
            rasters.push(raster);
            const source = rasterSource(definition.id, raster, spacingBelow);
            gaps.push({
                source: definition.id,
                pixels: source.gapPixels,
                squareMetres: source.gapPixels * raster.pixelX * raster.pixelY,
            });
            log(
                `${definition.id}: ${source.gapPixels} pixels without data inside the footprint, filled by the source below.`,
            );
            cascade.push(source);
            spacingBelow = raster.pixelX;
        }

        // Levels of each source of the cascade, coarsest first, right under the global levels.
        const levels: Array<{ minLOD: number; maxLOD: number }> = [];
        let minLOD = base.maxLOD + 1;
        for (const source of cascade) {
            const maxLOD = deepestLevel(source.pixelMetres);
            if (maxLOD < minLOD) throw new Error(`${source.id} adds no level below level ${minLOD - 1}.`);
            levels.push({ minLOD, maxLOD });
            minLOD = maxLOD + 1;
        }
        const inventory = regionalAddresses(sourceBounds(rasters.at(-1)!), cascade, levels);
        const footprint = inventory.get(levels[0]!.minLOD)!;
        if (footprint.length === 0) throw new Error(`${region.id} has no covered regional footprint.`);
        const width = region.baseBlendWidthMetres;
        if (width !== undefined && (!Number.isFinite(width) || width <= 0))
            throw new RangeError("A lunar regional blend width must be finite and positive.");
        const blendForTile = width === undefined ? undefined : regionalBaseBlend(footprint, width);
        const lolaInput = base.sources.find((source) => source.file === LOLA_128_KEY);
        if (
            width !== undefined &&
            (!lolaInput ||
                lolaInput.sha256 !==
                    sha256(new Uint8Array(lola.values.buffer, lola.values.byteOffset, lola.values.byteLength)))
        )
            throw new Error("The native LOLA 128 ppd raster differs from the base revision's source.");
        const calculation =
            width === undefined
                ? undefined
                : {
                      method: "smoothstep-geodesic-distance-to-regional-footprint",
                      blendWidthMetres: width,
                      footprintLOD: levels[0]!.minLOD,
                      footprint: footprint.map(key),
                      sources: [
                          { id: "sldem2015", file: catalog.sldem.floatImage, sha256: catalog.sldem.sha256 },
                          { id: "lola-ldem-128", file: LOLA_128_KEY, sha256: lolaInput!.sha256 },
                      ],
                  };
        const regionalKeys = new Set([...inventory.values()].flat().map(key));
        if (base.files.some(({ address, kind }) => kind === "elevation" && regionalKeys.has(key(address))))
            throw new Error(`The ${region.id} footprint overlaps an elevation tile of base revision ${base.revision}.`);

        const regionalRevision = sha256(
            Buffer.from(
                JSON.stringify({
                    algorithm: calculation ? "lunar-regional-v5" : "lunar-regional-v4",
                    region: region.id,
                    baseRevision: base.revision,
                    sldem: catalog.sldem.sha256,
                    sources: catalog.receipts.map(({ file, sha256: checksum }) => [file, checksum]),
                    referenceRadii: base.referenceRadii,
                    levels,
                    calculation,
                }),
            ),
        ).slice(0, 20);
        const revision = sha256(Buffer.from(JSON.stringify({ base: base.revision, regional: regionalRevision }))).slice(
            0,
            20,
        );
        const prefix = `datasets/moon/global-${revision}`;
        const manifestPath = storagePath(outputRoot, `${prefix}/manifest.json`);
        const setActive = async (): Promise<void> => {
            if (activate)
                await writeJson(storagePath(outputRoot, "catalog/latest-global.json"), { directory: prefix, revision });
        };
        const existing = await readFile(manifestPath, "utf8").catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return undefined;
        });
        if (existing !== undefined) {
            const manifest = JSON.parse(existing) as IGlobalManifest;
            if (manifest.revision !== revision || manifest.status !== "verified")
                throw new Error(`Conflicting manifest at ${manifestPath}.`);
            await setActive();
            log(`${region.name}: reuse verified revision ${revision}.`);
            return { directory: prefix, manifest };
        }
        const comparisons: Record<string, number[]> = {};

        const buildTile = async (address: ITileAddress, upTo: number, sourceId: string): Promise<IRegionalTile> => {
            // The tile reads the cascade from its own source down: finer sources have no part in it.
            const own = cascade.slice(0, upTo + 1).reverse();
            const sldemBlend = blendForTile?.(address);
            // On the first level of a regional source, where it has its own data, its heights against the source below.
            const compared =
                upTo > 0 && address.lod === levels[upTo]!.minLOD ? (comparisons[sourceId] ??= []) : undefined;
            const heights = new Float32Array(SIDE * SIDE),
                direction = { x: 0, y: 0, z: 0 };
            let covered = 0,
                modifiedSamples = 0,
                minHeight = Infinity,
                maxHeight = -Infinity;
            for (let row = 0; row <= TILE_SIZE; row++)
                for (let column = 0; column <= TILE_SIZE; column++) {
                    cubeTileDirection(address, column / TILE_SIZE, row / TILE_SIZE, direction);
                    const latitude = (Math.atan2(direction.z, Math.hypot(direction.x, direction.y)) * 180) / Math.PI;
                    const longitude = (Math.atan2(direction.y, direction.x) * 180) / Math.PI;
                    const blend = sldemBlend?.(direction, column / TILE_SIZE, row / TILE_SIZE) ?? 1;
                    const { height, weight } = cascadeHeight(own, lolaBase, 0, latitude, longitude, blend);
                    const control =
                        blend < 1 && (upTo === 0 || weight !== 1)
                            ? cascadeHeight(own, lolaBase, 0, latitude, longitude)
                            : undefined;
                    if ((control?.weight ?? weight) > 0) covered++;
                    if (compared && weight === 1)
                        compared.push(height - cascadeHeight(own, lolaBase, 1, latitude, longitude).height);
                    const value = rebaseRadialHeight(height, SOURCE_RADIUS, reference, direction);
                    heights[row * SIDE + column] = value;
                    if (control !== undefined) {
                        const [r, g, b] = terrariumPixel(Math.fround(value));
                        const controlHeight = rebaseRadialHeight(control.height, SOURCE_RADIUS, reference, direction);
                        const [rr, rg, rb] = terrariumPixel(Math.fround(controlHeight));
                        if (r !== rr || g !== rg || b !== rb) modifiedSamples++;
                    }
                    minHeight = Math.min(minHeight, value);
                    maxHeight = Math.max(maxHeight, value);
                }
            if (covered === 0) throw new Error(`${key(address)} has no native coverage in ${sourceId}.`);
            if (!Number.isFinite(minHeight) || !Number.isFinite(maxHeight))
                throw new Error(`${key(address)} has a height without value.`);
            const rgba = encodeTerrariumGrid(createHeightGrid(SIDE, SIDE, heights));
            const png = await sharp(rgba.data, { raw: { width: SIDE, height: SIDE, channels: 4 } })
                .png({ compressionLevel: 4 })
                .toBuffer();
            const provenance = modifiedSamples > 0 ? { kind: "calculated" as const, modifiedSamples } : undefined;
            const bytes = withPngText(
                png,
                "celestial-dem",
                JSON.stringify({
                    schema: "spacexr-dem-tile/1",
                    body: "Moon",
                    frame: base.frame,
                    tileMatrixSet: "spacexr-cube-equiangular/1",
                    tile: { face: address.face, level: address.lod, x: address.x, y: address.y },
                    raster: { width: SIDE, height: SIDE, cellsPerSide: TILE_SIZE, registration: "shared-vertex-grid" },
                    heightReference: "radial-height-over-reference-surface",
                    referenceRadii: base.referenceRadii,
                    heightEncoding: { type: "terrarium", unit: "m", formula: "R*256+G+B/256-32768", noData: "alpha=0" },
                    region: region.id,
                    source: sourceId,
                    cascade: own.map((source) => source.id).concat("lola-ldem-128"),
                    resampling: "bilinear",
                    ...(provenance
                        ? { provenance: { ...provenance, method: calculation!.method, blendWidthMetres: width } }
                        : {}),
                }),
            );
            const path = `elevation/${address.face}/${address.lod}/${address.x}/${address.y}.png`;
            await atomicWrite(storagePath(outputRoot, `${prefix}/${path}`), bytes);
            return {
                file: {
                    kind: "elevation",
                    address,
                    path,
                    bytes: bytes.length,
                    sha256: sha256(bytes),
                    borders: borderHashes(rgba.data, 4),
                    minHeight,
                    maxHeight,
                },
                source: sourceId,
                coverage: covered / (SIDE * SIDE),
                ...(provenance ? { provenance } : {}),
            };
        };

        // The footprint comes from the original source coverage, independently of the blend applied to the heights.
        const tiles = new Map<string, IRegionalTile>();
        for (let index = cascade.length - 1; index >= 0; index--) {
            const source = cascade[index]!;
            for (let lod = levels[index]!.maxLOD; lod >= levels[index]!.minLOD; lod--) {
                const level = inventory.get(lod)!;
                for (const address of level) {
                    const tile = await buildTile(address, index, source.id);
                    tiles.set(key(address), tile);
                }
                log(`${source.id}: level ${lod}, ${level.length} tiles.`);
            }
        }

        // Shared borders of tiles of the same level.
        let borderPairsVerified = 0;
        for (const tile of tiles.values())
            for (let edge = 0; edge < EDGES.length; edge++) {
                const neighbor = cubeTileNeighbor(tile.file.address, EDGES[edge]!);
                const other = neighbor ? tiles.get(key(neighbor.address)) : undefined;
                if (!other || key(tile.file.address) >= key(other.file.address)) continue;
                if (tile.file.borders[edge * 2] !== other.file.borders[((edge + 2) % 4) * 2])
                    throw new Error(
                        `Border mismatch between ${key(tile.file.address)} and ${key(other.file.address)}.`,
                    );
                borderPairsVerified++;
            }
        // Each regional source against the source below it, where it has its own data: a vertical offset between them
        // would show here as a median away from zero.
        const sourceDifferences = Object.entries(comparisons).map(([source, values]) => {
            const signed = [...values].sort((a, b) => a - b);
            const absolute = values.map(Math.abs).sort((a, b) => a - b);
            const result = {
                source,
                samples: values.length,
                median: signed[Math.floor(signed.length / 2)]!,
                p5: signed[Math.floor(signed.length * 0.05)]!,
                p95: signed[Math.floor(signed.length * 0.95)]!,
                absoluteP95: absolute[Math.floor(absolute.length * 0.95)]!,
            };
            log(
                `${source} minus the source below, ${result.samples} samples: median ${result.median.toFixed(2)} m, ` +
                    `5th to 95th percentile ${result.p5.toFixed(2)} to ${result.p95.toFixed(2)} m.`,
            );
            return result;
        });

        // Link the base revision, then write its descriptors, the region record and the manifest.
        for (let index = 0; index < base.files.length; index++) {
            const file = base.files[index]!;
            const source = storagePath(root, `${pointer.directory}/${file.path}`),
                destination = storagePath(outputRoot, `${prefix}/${file.path}`);
            await mkdir(dirname(destination), { recursive: true });
            try {
                await link(source, destination);
            } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;
                if (code === "EEXIST") continue;
                if (code !== "EXDEV" && code !== "EPERM") throw error;
                await atomicWrite(destination, await readFile(source));
            }
            if (index % 8192 === 8191) log(`Link base pyramid ${index + 1}/${base.files.length}`);
        }
        const generated = [...tiles.values()].map((tile) => tile.file).sort((a, b) => a.path.localeCompare(b.path));
        for (const file of generated) {
            const path = storagePath(outputRoot, `${prefix}/${file.path}`);
            if ((await stat(path)).size !== file.bytes || (await hashFile(path)) !== file.sha256)
                throw new Error(`Invalid regional tile: ${file.path}`);
        }
        const elevation = JSON.parse(
            await readFile(storagePath(root, `${pointer.directory}/elevation.json`), "utf8"),
        ) as {
            subtrees: unknown[];
        };
        elevation.subtrees = [
            ...elevation.subtrees,
            ...generated.map(({ address }) => ({
                face: address.face ?? 0,
                lod: address.lod,
                x: address.x,
                y: address.y,
                maxLOD: address.lod,
            })),
        ];
        await writeJson(storagePath(outputRoot, `${prefix}/elevation.json`), elevation);
        await atomicWrite(
            storagePath(outputRoot, `${prefix}/imagery.json`),
            await readFile(storagePath(root, `${pointer.directory}/imagery.json`)),
        );
        for (const refinement of base.refinements ?? [])
            if (refinement.id === "pgda81-south-polar-87s")
                await atomicWrite(
                    storagePath(outputRoot, `${prefix}/shackleton.json`),
                    await readFile(storagePath(root, `${pointer.directory}/shackleton.json`)),
                );
        const bytesWritten = generated.reduce((sum, file) => sum + file.bytes, 0);
        await writeJson(storagePath(outputRoot, `${prefix}/${region.id}.json`), {
            schema: LUNAR_REGIONAL_SCHEMA,
            id: region.id,
            name: region.name,
            revision: regionalRevision,
            baseRevision: base.revision,
            sourceRadius: SOURCE_RADIUS,
            verticalDatum:
                "radial height above the reference surface of the revision; every source measures heights from the 1737.4 km sphere of MOON_ME_DE421; a gap inside a source footprint takes the source below",
            ...(calculation ? { calculation } : {}),
            sources: [
                {
                    id: "sldem2015",
                    ...levels[0]!,
                    resolutionMetres: SLDEM_SPACING,
                    file: catalog.sldem.floatImage,
                    sha256: catalog.sldem.sha256,
                    url: "https://imbrium.mit.edu/DATA/SLDEM2015/",
                    credit: "Barker et al. (2016), SLDEM2015, LOLA and SELENE Terrain Camera",
                },
                ...region.sources.map((definition, index) => ({
                    id: definition.id,
                    ...levels[index + 1]!,
                    resolutionMetres: rasters[index]!.pixelY,
                    file: definition.file,
                    sha256: catalog.receipts.find((receipt) => receipt.file === definition.file)!.sha256,
                    url: definition.url,
                    credit: definition.credit,
                })),
            ],
            documents: catalog.receipts.filter((receipt) => region.documents.some((d) => d.file === receipt.file)),
            gaps,
            gapFills: fills,
            sourceDifferences,
            borderPairsVerified,
            files: [...tiles.values()]
                .map((tile) => ({
                    address: tile.file.address,
                    path: tile.file.path,
                    source: tile.source,
                    coverage: tile.coverage,
                    minHeight: tile.file.minHeight,
                    maxHeight: tile.file.maxHeight,
                    ...(tile.provenance ? { provenance: tile.provenance } : {}),
                }))
                .sort((a, b) => a.path.localeCompare(b.path)),
        });
        const levelsWritten = generated.map((file) => file.address.lod);
        const manifest: IGlobalManifest = {
            ...base,
            revision,
            createdAt: new Date().toISOString(),
            files: [...base.files, ...generated].sort((a, b) => a.path.localeCompare(b.path)),
            bytes: base.bytes + bytesWritten,
            sharedBordersVerified: base.sharedBordersVerified + borderPairsVerified,
            refinements: [
                ...(base.refinements ?? []),
                {
                    id: region.id,
                    revision: regionalRevision,
                    minLOD: Math.min(...levelsWritten),
                    maxLOD: Math.max(...levelsWritten),
                    tileCount: generated.length,
                    bytes: bytesWritten,
                },
            ],
        };
        await writeJson(manifestPath, manifest);
        await setActive();
        log(
            `${region.name}: ${generated.length} tiles, levels ${Math.min(...levelsWritten)}-${Math.max(...levelsWritten)}, ` +
                `${(bytesWritten / 1e6).toFixed(1)} MB, ${borderPairsVerified} borders verified; revision ${revision}`,
        );
        return { directory: prefix, manifest };
    });
}
