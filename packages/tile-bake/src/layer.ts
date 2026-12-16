import { crsTransform, GeodeticSystem, type CrsDefinition } from "@spacexr/geodesy";
import { ShapeCollection } from "@spacexr/terrain-core/vector";
import { VectorRasterSource } from "@spacexr/terrain-core/vector/browser";
import {
    bakedTileTemplate,
    pyramidLevels,
    WebMercatorTileMetrics,
    webMercatorDatasetDescriptor,
    type IBakedRaster,
    type IPyramidLevels,
    type ITileAddress,
} from "@spacexr/tiles";
import { TileBakeError } from "./errors";
import { readGeoPackage } from "./formats/geopackage";
import { lonLatToMercator, mercatorToLonLat, overlaps, tileBounds, type ILonLatBounds } from "./mercator";
import {
    drapeVectorLayer,
    drapeVectorPaint,
    intersectBox,
    layerBounds,
    rasterBounds,
    rasterPaint,
    rasterTile,
    styleLevel,
} from "./paint";
import { colorRaster, openRaster, type IOpenRaster, type IRasterInfo } from "./raster";
import { DEFAULT_DRAPE_STYLE, drapedStyle, drapeShows, type IDrapeFilter, type IDrapeStyle } from "./style";
import { fromGeoJson, readShapefile, type IVectorSet } from "./vector";

/** Pixels of the side of a baked tile. */
export const BAKED_TILE_SIZE = 256;
/** The format of the tiles of a baked layer: transparent where the source paints nothing. */
export const BAKED_TILE_EXTENSION = "png";
/** Deepest level vectors are prepared for; a terrain zooms further into the same pixels. */
export const VECTOR_MAX_LOD = 18;
/**
 * How many times wider than its extent a tile may be and still show a layer: from higher up, the layer would be a
 * patch of a few pixels on a region or a country.
 */
export const COARSEST_TILE_RATIO = 16;
/** Pixels its extent spans at the level where the widths of a vector layer are given. */
const STYLE_EXTENT_PIXELS = 1024;
/** Samples of the side of the coarse view of a raster its range of values is read on. */
const RANGE_SAMPLES = 256;

const EARTH = GeodeticSystem.WGS84;
const EARTH_BODY = "Earth";
const EARTH_RADII: readonly [number, number, number] = [
    EARTH.ellipsoid.semiMajorAxis,
    EARTH.ellipsoid.semiMajorAxis,
    EARTH.ellipsoid.semiMinorAxis,
];
/** The grid of the tiles of the Earth down to a level. */
export function layerMetrics(maxLOD: number): WebMercatorTileMetrics {
    return new WebMercatorTileMetrics({ minLOD: 0, maxLOD, tileSize: BAKED_TILE_SIZE }, EARTH);
}

/** System of a file that gives none: GeoJSON is in degrees. */
const WGS84 = "EPSG:4326";

/** A shapefile, a GeoPackage or a GeoJSON file, by its path as {@link ILayerFiles} reads it. */
export interface IVectorSourceSpec {
    kind: "vector";
    path: string;
    crs?: CrsDefinition;
    /** Table of a GeoPackage; its first one when absent or unknown. */
    layer?: string;
    /** Files of a shapefile beside its `.shp`: only its `.dbf` and its `.cpg` are read. */
    companions?: string[];
}
/** A GeoTIFF, by its path as {@link ILayerFiles} reads it. */
export interface IRasterSourceSpec {
    kind: "raster";
    path: string;
    crs?: CrsDefinition;
    /** Value that shows nothing: that of the file when absent, none when null. */
    noData?: number | null;
}

/** What is baked: one source, one paint. Layers are never mixed: the renderer lays them over each other. */
export interface ILayerSpec {
    source: IVectorSourceSpec | IRasterSourceSpec;
    /** Paint of a vector; the default one when absent. */
    style?: IDrapeStyle;
    /** The features of a vector it shows; all when absent. */
    filter?: IDrapeFilter;
    /** The deepest level wanted; a raster stops at the level of its own pixels when that is less deep. */
    finest: number;
}

/** Reads the files a layer names: this package knows no file system. */
export interface ILayerFiles {
    read(path: string): Promise<Blob>;
}

/** Makes a canvas of a size in pixels, where vectors are painted. */
export type CanvasFactory = (size: number) => HTMLCanvasElement | OffscreenCanvas;

/** A layer ready to be painted tile by tile. */
export interface ILayerPainter {
    readonly bounds: ILonLatBounds;
    readonly levels: IPyramidLevels;
    /** The pixels of a tile, or nothing where the source has none; several may be asked at once. */
    load(address: ITileAddress, signal?: AbortSignal): Promise<IBakedRaster | undefined>;
}

/** Whether a tile is too coarse for a layer of that extent: seen from that high, the layer is not shown. */
function tooCoarse(bounds: ILonLatBounds, tile: ILonLatBounds): boolean {
    const extent = Math.max(bounds.east - bounds.west, bounds.north - bounds.south, 1e-9);
    return tile.east - tile.west > COARSEST_TILE_RATIO * extent;
}

/**
 * The rectangle a vector layer is baked over. A layer too small for every level, one point or a few side by side, would
 * be shown nowhere: it is given the extent its widths are given for, around it at the finest level, so that it reads at
 * its size there. Any other layer keeps its own.
 */
function vectorExtent(bounds: ILonLatBounds, finest: number): ILonLatBounds {
    const lod = Math.min(finest, VECTOR_MAX_LOD);
    const [x0, y0] = lonLatToMercator(lod, bounds.west, bounds.north);
    const [x1, y1] = lonLatToMercator(lod, bounds.east, bounds.south);
    const [x, y] = [(x0 + x1) / 2, (y0 + y1) / 2];
    if (!tooCoarse(bounds, tileBounds({ lod, x: Math.floor(x), y: Math.floor(y) }))) return bounds;
    const half = STYLE_EXTENT_PIXELS / 2 / BAKED_TILE_SIZE;
    const onMap = (value: number): number => Math.max(0, Math.min(2 ** lod, value));
    const [west, north] = mercatorToLonLat(lod, onMap(x - half), onMap(y - half));
    const [east, south] = mercatorToLonLat(lod, onMap(x + half), onMap(y + half));
    return { west, south, east, north };
}

/** The features of a vector file, in the coordinates of the file. */
export async function readVectorSet(source: IVectorSourceSpec, files: ILayerFiles): Promise<IVectorSet> {
    const file = await files.read(source.path);
    if (/\.(geo)?json$/iu.test(source.path)) {
        const text = await file.text();
        let value: unknown;
        try {
            value = JSON.parse(text);
        } catch {
            throw new TileBakeError("vector.invalid");
        }
        return fromGeoJson(value);
    }
    if (/\.gpkg$/iu.test(source.path)) {
        const tables = readGeoPackage(await file.arrayBuffer());
        const table = tables.find((item) => item.name === source.layer) ?? tables[0];
        if (!table) throw new TileBakeError("vector.layer", { layer: source.layer ?? "" });
        return fromGeoJson(table.collection);
    }
    const companion = async (extension: string): Promise<Blob | undefined> => {
        const path = source.companions?.find((item) => item.toLowerCase().endsWith(`.${extension}`));
        return path === undefined ? undefined : files.read(path);
    };
    const [dbf, cpg] = [await companion("dbf"), await companion("cpg")];
    return readShapefile(await file.arrayBuffer(), await dbf?.arrayBuffer(), await cpg?.text());
}

/** The rectangle in degrees a rectangle of a system covers, read at its edges. */
function lonLatBox(
    bbox: [number, number, number, number],
    toLonLat: (x: number, y: number) => [number, number],
): ILonLatBounds {
    const points: [number, number][] = [];
    for (let i = 0; i <= 4; i++)
        for (let j = 0; j <= 4; j++)
            points.push(toLonLat(bbox[0] + ((bbox[2] - bbox[0]) * i) / 4, bbox[1] + ((bbox[3] - bbox[1]) * j) / 4));
    return {
        west: Math.min(...points.map((p) => p[0])),
        south: Math.min(...points.map((p) => p[1])),
        east: Math.max(...points.map((p) => p[0])),
        north: Math.max(...points.map((p) => p[1])),
    };
}

/**
 * The size on the ground of a pixel of a raster, in metres, where its pixels are finest: the pyramid of a raster goes
 * no deeper than its own pixels.
 */
export function rasterPixelSize(raster: Pick<IRasterInfo, "width" | "height">, bounds: ILonLatBounds): number {
    const metresPerDegree = (Math.PI / 180) * EARTH.ellipsoid.semiMajorAxis;
    // A degree of longitude is longest where the bounds are nearest the equator.
    const latitude = bounds.south > 0 ? bounds.south : bounds.north < 0 ? bounds.north : 0;
    const across =
        ((bounds.east - bounds.west) / raster.width) * metresPerDegree * Math.cos((latitude * Math.PI) / 180);
    const down = ((bounds.north - bounds.south) / raster.height) * metresPerDegree;
    return Math.min(across, down);
}

/** Reads the source of a layer and prepares its paint; throws a {@link TileBakeError} when it cannot be baked. */
export async function openLayer(
    spec: ILayerSpec,
    files: ILayerFiles,
    createCanvas: CanvasFactory,
): Promise<ILayerPainter> {
    return spec.source.kind === "raster"
        ? openRasterLayer(spec, spec.source, files)
        : openVectorLayer(spec, spec.source, files, createCanvas);
}

async function openVectorLayer(
    spec: ILayerSpec,
    source: IVectorSourceSpec,
    files: ILayerFiles,
    createCanvas: CanvasFactory,
): Promise<ILayerPainter> {
    const style = drapedStyle(spec);
    const set = await readVectorSet(source, files);
    const transform = crsTransform(source.crs ?? WGS84);
    const geo = drapeVectorLayer("layer", set, transform.toLonLat);
    // The pyramid covers the features shown; the paint is prepared, its widths placed, for the whole file.
    const shown = style
        ? { ...set, features: set.features.filter((feature) => drapeShows(style, feature.properties)) }
        : set;
    const [shownBounds, fileBounds] = [
        layerBounds(drapeVectorLayer("layer", shown, transform.toLonLat)),
        layerBounds(geo),
    ];
    if (!shownBounds || !fileBounds) throw new TileBakeError("layer.empty");
    const bounds = vectorExtent(shownBounds, spec.finest);
    const whole = vectorExtent(fileBounds, spec.finest);
    const metrics = layerMetrics(spec.finest);
    const levels = pyramidLevels(metrics, bounds, { finest: spec.finest, coarsestTileRatio: COARSEST_TILE_RATIO });
    const paint = drapeVectorPaint("layer", geo, style ?? DEFAULT_DRAPE_STYLE);
    const canvas = createCanvas(BAKED_TILE_SIZE);
    const tiles = new VectorRasterSource({
        collection: new ShapeCollection(layerMetrics(VECTOR_MAX_LOD), paint.layers, { tolerancePixels: 1 }),
        style: paint.style,
        styleLOD: styleLevel(whole, STYLE_EXTENT_PIXELS, VECTOR_MAX_LOD),
        // A bake asks for each tile once: nothing is worth keeping, nor another canvas.
        cacheEntries: 1,
        createCanvas: () => canvas,
    });
    return {
        bounds,
        levels,
        load: async (address, signal) => {
            const area = tileBounds(address);
            if (address.lod > VECTOR_MAX_LOD || !overlaps(whole, area) || tooCoarse(whole, area)) return undefined;
            return (await tiles.load(address, signal)) as IBakedRaster | undefined;
        },
    };
}

/** The colours of a raster: its own, or its first band in greys over the range of its values. */
async function paintOf(raster: IOpenRaster, info: IRasterInfo): Promise<ReturnType<typeof rasterPaint>> {
    if (colorRaster(info)) return rasterPaint(info);
    const overview = await raster.grid(info.bbox, RANGE_SAMPLES, RANGE_SAMPLES);
    let min = Infinity,
        max = -Infinity;
    const values = overview.bands[0]!;
    for (let i = 0; i < values.length; i++) {
        const value = values[i]!;
        if (!Number.isFinite(value) || value === info.noData) continue;
        min = Math.min(min, value);
        max = Math.max(max, value);
    }
    return rasterPaint(info, Number.isFinite(min) ? min : 0, Number.isFinite(max) ? max : 1);
}

async function openRasterLayer(
    spec: ILayerSpec,
    source: IRasterSourceSpec,
    files: ILayerFiles,
): Promise<ILayerPainter> {
    const raster = await openRaster(await files.read(source.path));
    const { noData: own, ...read } = raster.info;
    const noData = source.noData === undefined ? own : (source.noData ?? undefined);
    const info: IRasterInfo = { ...read, ...(noData !== undefined ? { noData } : {}) };
    const transform = crsTransform(source.crs ?? WGS84);
    const bounds = lonLatBox(info.bbox, transform.toLonLat);
    const metrics = layerMetrics(spec.finest);
    const levels = pyramidLevels(metrics, bounds, {
        finest: spec.finest,
        coarsestTileRatio: COARSEST_TILE_RATIO,
        pixelSize: rasterPixelSize(info, bounds),
    });
    const paint = await paintOf(raster, info);
    const size = BAKED_TILE_SIZE;
    return {
        bounds,
        levels,
        load: async (address, signal) => {
            const area = tileBounds(address);
            if (!overlaps(bounds, area) || tooCoarse(bounds, area)) return undefined;
            const whole = rasterBounds(area, transform.fromLonLat);
            const box = intersectBox(whole, info.bbox);
            if (!box) return undefined;
            // The part of the tile the raster covers, read at the resolution of the tile.
            const share = (box[2] - box[0]) / Math.max(1e-12, whole[2] - whole[0]);
            const width = Math.max(2, Math.min(size, Math.round(size * share)));
            const height = Math.max(2, Math.round((width * (box[3] - box[1])) / (box[2] - box[0])));
            const sample = await raster.grid(box, width, Math.min(size * 2, height), signal);
            const data = rasterTile(address, size, sample, transform.fromLonLat, paint);
            return { width: size, height: size, channels: 4, data };
        },
    };
}

/**
 * The descriptor of a baked layer, `imagery.json` beside its tiles: written last, so that a pyramid without it reads
 * as unfinished. `extras` are written as given.
 */
export function layerDescriptor(
    layer: { bounds: ILonLatBounds; levels: IPyramidLevels },
    attribution: string,
    extras?: Record<string, unknown>,
): Record<string, unknown> {
    if (!attribution.trim()) throw new TileBakeError("layer.attribution");
    return webMercatorDatasetDescriptor(
        {
            body: EARTH_BODY,
            referenceRadii: EARTH_RADII,
            content: "imagery",
            encoding: BAKED_TILE_EXTENSION,
            tileSize: BAKED_TILE_SIZE,
            ...layer.levels,
            bounds: layer.bounds,
            registration: "area",
            tiles: bakedTileTemplate(BAKED_TILE_EXTENSION),
            attribution,
        },
        extras,
    );
}
