import {
    VectorTileGeomType,
    type IVectorGeoFeature,
    type IVectorGeoLayer,
    type IVectorLayerStyle,
    type IVectorStyle,
} from "@spacexr/terrain-core/vector";
import type { IVectorSet } from "./vector";
import { mercatorToLonLat, lonLatToMercator, type ILonLatBounds, type IMercatorTile } from "./mercator";
import { drapeFieldClass, type IDrapeStyle } from "./style";

/**
 * The features of a vector file as a geographic layer the terrain drapes: positions converted to degrees by `toLonLat`
 * (the system of the file), points as one multipoint per feature, lines as paths, polygons as their rings.
 */
export function drapeVectorLayer(
    name: string,
    set: IVectorSet,
    toLonLat: (x: number, y: number) => [number, number],
): IVectorGeoLayer {
    const features: IVectorGeoFeature[] = [];
    set.features.forEach((feature, index) => {
        const geometry = feature.parts
            .map((part) =>
                part.map(([x, y]) => {
                    const [longitude, latitude] = toLonLat(x, y);
                    return { longitude, latitude };
                }),
            )
            .filter(
                (part) =>
                    part.length &&
                    part.every((point) => Number.isFinite(point.longitude) && Number.isFinite(point.latitude)),
            );
        if (!geometry.length) return;
        const type =
            feature.kind === "point"
                ? VectorTileGeomType.POINT
                : feature.kind === "line"
                  ? VectorTileGeomType.LINESTRING
                  : VectorTileGeomType.POLYGON;
        const properties = Object.fromEntries(
            Object.entries(feature.properties).filter(
                (entry): entry is [string, string | number | boolean | null] =>
                    entry[1] === null || ["string", "number", "boolean"].includes(typeof entry[1]),
            ),
        );
        // Points of a feature are one multipoint: a single path of positions.
        features.push({
            id: index,
            type,
            geometry: type === VectorTileGeomType.POINT ? [geometry.flat()] : geometry,
            properties,
        });
    });
    return { name, features };
}
/** The extent of a geographic layer, in degrees; undefined when it has no position. */
export function layerBounds(layer: IVectorGeoLayer): ILonLatBounds | undefined {
    let west = Infinity,
        south = Infinity,
        east = -Infinity,
        north = -Infinity;
    for (const feature of layer.features)
        for (const path of feature.geometry)
            for (const point of path) {
                west = Math.min(west, point.longitude);
                east = Math.max(east, point.longitude);
                south = Math.min(south, point.latitude);
                north = Math.max(north, point.latitude);
            }
    return Number.isFinite(west) ? { west, south, east, north } : undefined;
}
/**
 * The level the widths of a layer are pixels of: the one at which its extent spans about `pixels` pixels. Lines and
 * points then read at their width when the layer fills the view, and thin out when the camera goes far from it.
 */
export function styleLevel(bounds: ILonLatBounds | undefined, pixels = 1024, maxLOD = 18): number {
    if (!bounds) return Math.min(12, maxLOD);
    const [x0, y0] = lonLatToMercator(0, bounds.west, bounds.north),
        [x1, y1] = lonLatToMercator(0, bounds.east, bounds.south);
    const span = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * 256;
    if (!(span > 0)) return maxLOD;
    return Math.max(0, Math.min(maxLOD, Math.round(Math.log2(pixels / span))));
}
/** Paint rules of a vector layer: polygons filled and outlined, lines, then points over them. */
/**
 * The data layers and paint of a vector drape. Coloured by a field, the features go into one data layer per class
 * (the rasterizer paints whole layers), the others into one of their own unless they are hidden; the classes are
 * drawn last, over the others.
 */
export function drapeVectorPaint(
    name: string,
    geo: IVectorGeoLayer,
    style: IDrapeStyle,
): { layers: IVectorGeoLayer[]; style: IVectorStyle } {
    const by = style.byField;
    if (!by) return { layers: [geo], style: drapeVectorStyle(name, style) };
    const groups = by.classes.map(() => [] as IVectorGeoFeature[]),
        others: IVectorGeoFeature[] = [];
    for (const feature of geo.features) {
        const index = drapeFieldClass(by, feature.properties ?? {});
        if (index === undefined) others.push(feature);
        else groups[index]!.push(feature);
    }
    const layers: IVectorGeoLayer[] = [];
    const paints: IVectorLayerStyle[] = [];
    const add = (layer: string, features: IVectorGeoFeature[], paint: Partial<IDrapeStyle>) => {
        // A class that paints nothing is not painted: a width of 0 would leave the canvas its previous width.
        if (!features.length || (paint.fillOpacity === 0 && paint.width === 0)) return;
        layers.push({ name: layer, features });
        paints.push(...drapeVectorStyle(layer, { ...style, ...paint }).layers);
    };
    if (by.others !== "hide") add(name + "#others", others, {});
    by.classes.forEach((item, index) =>
        add(`${name}#${index}`, groups[index]!, {
            color: item.color,
            ...(item.fillOpacity !== undefined ? { fillOpacity: item.fillOpacity } : {}),
            ...(item.width !== undefined ? { width: item.width } : {}),
        }),
    );
    return { layers, style: { layers: paints } };
}
export function drapeVectorStyle(name: string, style: IDrapeStyle): IVectorStyle {
    return {
        layers: [
            {
                sourceLayer: name,
                type: "fill",
                color: style.color,
                outlineColor: style.color,
                width: style.width,
                opacity: style.fillOpacity,
            },
            { sourceLayer: name, type: "line", color: style.color, width: style.width },
            {
                sourceLayer: name,
                type: "circle",
                color: style.color,
                outlineColor: "#ffffff",
                width: 1,
                radius: style.radius,
            },
        ],
    };
}

/** Values of a raster read over a rectangle of its system, one array per band, rows from the north. */
export interface IRasterSample {
    bbox: [number, number, number, number];
    width: number;
    height: number;
    bands: ArrayLike<number>[];
}
/** The colour of a raster cell, or null where it shows nothing (no data, outside). */
export type RasterPaint = (bands: ArrayLike<number>[], index: number) => [number, number, number, number] | null;

/** Paint of a raster: its colours when it holds 8-bit colour bands, else its first band in greys from `min` to `max`. */
export function rasterPaint(
    info: { bands: number; bitsPerSample: number; sampleFormat: string; noData?: number },
    min = 0,
    max = 255,
): RasterPaint {
    const nodata = info.noData;
    if (info.bands >= 3 && info.bitsPerSample === 8 && info.sampleFormat === "uint")
        return (bands, index) => {
            const r = bands[0][index],
                g = bands[1][index],
                b = bands[2][index];
            if (nodata !== undefined && r === nodata && g === nodata && b === nodata) return null;
            return [r, g, b, info.bands >= 4 ? bands[3][index] : 255];
        };
    const span = max - min || 1;
    return (bands, index) => {
        const value = bands[0][index];
        if (!Number.isFinite(value) || (nodata !== undefined && value === nodata)) return null;
        const grey = Math.round(Math.max(0, Math.min(1, (value - min) / span)) * 255);
        return [grey, grey, grey, 255];
    };
}
/**
 * The pixels of a tile from a raster sample: the centre of each pixel is taken to the system of the raster by
 * `toRaster`, then to the nearest cell of the sample. Transparent where the raster shows nothing.
 */
export function rasterTile(
    tile: IMercatorTile,
    size: number,
    sample: IRasterSample,
    toRaster: (longitude: number, latitude: number) => [number, number],
    paint: RasterPaint,
): Uint8ClampedArray {
    const pixels = new Uint8ClampedArray(size * size * 4);
    const [x0, y0, x1, y1] = sample.bbox;
    const cellX = (x1 - x0) / sample.width,
        cellY = (y1 - y0) / sample.height;
    for (let row = 0; row < size; row++)
        for (let column = 0; column < size; column++) {
            const [longitude, latitude] = mercatorToLonLat(
                tile.lod,
                tile.x + (column + 0.5) / size,
                tile.y + (row + 0.5) / size,
            );
            const [x, y] = toRaster(longitude, latitude);
            const i = Math.floor((x - x0) / cellX),
                j = Math.floor((y1 - y) / cellY);
            if (!(i >= 0 && i < sample.width && j >= 0 && j < sample.height)) continue;
            const colour = paint(sample.bands, j * sample.width + i);
            if (!colour) continue;
            pixels.set(colour, (row * size + column) * 4);
        }
    return pixels;
}
/** The rectangle of the system of a raster that covers a rectangle in degrees, read at its edges. */
export function rasterBounds(
    bounds: ILonLatBounds,
    fromLonLat: (longitude: number, latitude: number) => [number, number],
): [number, number, number, number] {
    const points: [number, number][] = [];
    for (let i = 0; i <= 4; i++)
        for (let j = 0; j <= 4; j++)
            points.push(
                fromLonLat(
                    bounds.west + ((bounds.east - bounds.west) * i) / 4,
                    bounds.south + ((bounds.north - bounds.south) * j) / 4,
                ),
            );
    return [
        Math.min(...points.map((p) => p[0])),
        Math.min(...points.map((p) => p[1])),
        Math.max(...points.map((p) => p[0])),
        Math.max(...points.map((p) => p[1])),
    ];
}
/** The overlap of two rectangles of the same system; undefined when they do not meet. */
export function intersectBox(
    a: [number, number, number, number],
    b: [number, number, number, number],
): [number, number, number, number] | undefined {
    const box: [number, number, number, number] = [
        Math.max(a[0], b[0]),
        Math.max(a[1], b[1]),
        Math.min(a[2], b[2]),
        Math.min(a[3], b[3]),
    ];
    return box[0] < box[2] && box[1] < box[3] ? box : undefined;
}
