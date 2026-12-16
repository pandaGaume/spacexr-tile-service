import { TileBakeError } from "./errors";
import { readShapefileFeatures } from "./formats";

/**
 * Vector map data: points (samples, infrastructure), lines (roads) and polygons (property limits), read from a
 * shapefile or a GeoJSON file in their own coordinates. Multi-geometries become several features with the
 * attributes of their source.
 */
export type VectorGeometry = "point" | "line" | "polygon";
export interface IVectorFeature {
    kind: VectorGeometry;
    /** A point has one part of one position; a line one part; a polygon its rings, the outer one first. */
    parts: [number, number][][];
    properties: Record<string, unknown>;
}
export interface IVectorSet {
    features: IVectorFeature[];
    /** Attribute names, in the order of the first feature that has them. */
    fields: string[];
}
/** Files of a shapefile, by extension, beside its `.shp`. */
export const SHAPEFILE_COMPANIONS = ["dbf", "shx", "prj", "cpg"] as const;

type Geometry = { type: string; coordinates?: unknown; geometries?: Geometry[] };
const position = (value: unknown): [number, number] => {
    const [x, y] = value as number[];
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new TileBakeError("vector.invalid");
    return [x, y];
};
const line = (value: unknown) => (value as unknown[]).map(position);
function features(geometry: Geometry | null | undefined, properties: Record<string, unknown>): IVectorFeature[] {
    if (!geometry) return [];
    const c = geometry.coordinates as unknown[];
    switch (geometry.type) {
        case "Point":
            return [{ kind: "point", parts: [[position(c)]], properties }];
        case "MultiPoint":
            return c.map((point) => ({ kind: "point" as const, parts: [[position(point)]], properties }));
        case "LineString":
            return [{ kind: "line", parts: [line(c)], properties }];
        case "MultiLineString":
            return c.map((part) => ({ kind: "line" as const, parts: [line(part)], properties }));
        case "Polygon":
            return [{ kind: "polygon", parts: c.map(line), properties }];
        case "MultiPolygon":
            return c.map((polygon) => ({
                kind: "polygon" as const,
                parts: (polygon as unknown[]).map(line),
                properties,
            }));
        case "GeometryCollection":
            return (geometry.geometries ?? []).flatMap((item) => features(item, properties));
        default:
            return [];
    }
}
/** Features of a GeoJSON object: a feature collection, a feature or a bare geometry. */
export function fromGeoJson(value: unknown): IVectorSet {
    const json = value as {
        type?: string;
        features?: { geometry?: Geometry; properties?: Record<string, unknown> }[];
        geometry?: Geometry;
        properties?: Record<string, unknown>;
    };
    if (!json || typeof json !== "object" || typeof json.type !== "string") throw new TileBakeError("vector.invalid");
    const items =
        json.type === "FeatureCollection"
            ? (json.features ?? [])
            : json.type === "Feature"
              ? [json]
              : [{ geometry: json as Geometry, properties: {} }];
    const result = items.flatMap((item) => features(item.geometry, item.properties ?? {}));
    const fields: string[] = [];
    for (const feature of result)
        for (const key of Object.keys(feature.properties)) if (!fields.includes(key)) fields.push(key);
    return { features: result, fields };
}
/** Shapes and attributes of a shapefile, in the coordinates of its `.shp` (its `.prj` is read apart). */
export function readShapefile(shp: ArrayBuffer, dbf?: ArrayBuffer, cpg?: string): IVectorSet {
    let collection;
    try {
        collection = readShapefileFeatures(shp, dbf, cpg);
    } catch {
        throw new TileBakeError("vector.invalid");
    }
    return fromGeoJson(collection);
}
/** Kind of a set: its only geometry, or "mixed". */
export function vectorGeometry(set: IVectorSet): VectorGeometry | "mixed" | "empty" {
    const kinds = new Set(set.features.map((feature) => feature.kind));
    return kinds.size === 1 ? [...kinds][0] : kinds.size ? "mixed" : "empty";
}
/** Converts every position of a set, for example to longitude and latitude. */
export function mapVectorSet(set: IVectorSet, convert: (x: number, y: number) => [number, number]): IVectorSet {
    return {
        ...set,
        features: set.features.map((feature) => ({
            ...feature,
            parts: feature.parts.map((part) => part.map(([x, y]) => convert(x, y))),
        })),
    };
}
