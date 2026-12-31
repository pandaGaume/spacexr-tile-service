import { readDbf } from "./dbf";
import type { GeoJsonCoordinate, IGeoJsonFeatureCollection, IGeoJsonGeometry } from "./geojson.interfaces";

/**
 * ESRI shapefiles (`.shp`, with the attributes of their `.dbf`) as a GeoJSON feature collection, in the
 * coordinates of the file: the `.prj` that names their system is read apart, and no position is reprojected.
 *
 * Shapes: points, multipoints, polylines and polygons, plain, Z (the elevation becomes a third coordinate) or M
 * (measures are dropped). A polyline of several parts is a MultiLineString. Polygon rings follow the shapefile
 * convention, outer rings clockwise and holes counterclockwise: each hole joins the smallest outer ring that
 * contains it, and several outer rings make a MultiPolygon. A record without shape is a feature whose geometry is
 * `null`, so features and `.dbf` rows stay aligned. MultiPatch shapes are refused.
 */

const enum ShapeType {
    Null = 0,
    Point = 1,
    PolyLine = 3,
    Polygon = 5,
    MultiPoint = 8,
    PointZ = 11,
    PolyLineZ = 13,
    PolygonZ = 15,
    MultiPointZ = 18,
    PointM = 21,
    PolyLineM = 23,
    PolygonM = 25,
    MultiPointM = 28,
    MultiPatch = 31,
}
const FILE_CODE = 9994;
const HEADER_LENGTH = 100;

/** Reads a shapefile and its optional attribute table, or throws on a malformed or unsupported one. */
export function readShapefile(shp: ArrayBuffer, dbf?: ArrayBuffer, cpg?: string): IGeoJsonFeatureCollection {
    const geometries = readShapes(shp);
    const rows = dbf ? readDbf(dbf, cpg).rows : [];
    return {
        type: "FeatureCollection",
        features: geometries.map((geometry, index) => ({
            type: "Feature",
            geometry,
            properties: { ...(rows[index] ?? {}) },
        })),
    };
}

/** The geometry of each record of a `.shp`, in file order; `null` for a record without shape. */
export function readShapes(buffer: ArrayBuffer): (IGeoJsonGeometry | null)[] {
    if (buffer.byteLength < HEADER_LENGTH) throw new Error("Shapefile too short.");
    const view = new DataView(buffer);
    if (view.getInt32(0, false) !== FILE_CODE) throw new Error("Not a shapefile (.shp).");
    const end = Math.min(buffer.byteLength, view.getInt32(24, false) * 2);
    const geometries: (IGeoJsonGeometry | null)[] = [];
    for (let offset = HEADER_LENGTH; offset + 8 <= end;) {
        const length = view.getInt32(offset + 4, false) * 2;
        const content = offset + 8;
        if (length < 4 || content + length > end) throw new Error("Shapefile record truncated.");
        geometries.push(readShape(view, content, length));
        offset = content + length;
    }
    return geometries;
}

function readShape(view: DataView, start: number, length: number): IGeoJsonGeometry | null {
    const type = view.getInt32(start, true) as ShapeType;
    const need = (bytes: number) => {
        if (bytes > length) throw new Error("Shapefile record truncated.");
    };
    const x = (at: number) => view.getFloat64(at, true);
    switch (type) {
        case ShapeType.Null:
            return null;
        case ShapeType.Point:
        case ShapeType.PointM:
            need(20);
            return { type: "Point", coordinates: [x(start + 4), x(start + 12)] };
        case ShapeType.PointZ:
            need(28);
            return { type: "Point", coordinates: [x(start + 4), x(start + 12), x(start + 20)] };
        case ShapeType.MultiPoint:
        case ShapeType.MultiPointM:
        case ShapeType.MultiPointZ: {
            need(40);
            const count = view.getInt32(start + 36, true);
            const points = positions(
                view,
                start + 40,
                count,
                type === ShapeType.MultiPointZ ? start + 40 + 16 * count + 16 : undefined,
                start + length,
            );
            return points.length === 1
                ? { type: "Point", coordinates: points[0]! }
                : { type: "MultiPoint", coordinates: points };
        }
        case ShapeType.PolyLine:
        case ShapeType.PolyLineM:
        case ShapeType.PolyLineZ:
        case ShapeType.Polygon:
        case ShapeType.PolygonM:
        case ShapeType.PolygonZ: {
            need(44);
            const partCount = view.getInt32(start + 36, true);
            const pointCount = view.getInt32(start + 40, true);
            const partsAt = start + 44;
            const pointsAt = partsAt + 4 * partCount;
            const z =
                type === ShapeType.PolyLineZ || type === ShapeType.PolygonZ
                    ? pointsAt + 16 * pointCount + 16
                    : undefined;
            const points = positions(view, pointsAt, pointCount, z, start + length);
            const parts: GeoJsonCoordinate[][] = [];
            for (let part = 0; part < partCount; part++) {
                const from = view.getInt32(partsAt + 4 * part, true);
                const to = part + 1 < partCount ? view.getInt32(partsAt + 4 * (part + 1), true) : pointCount;
                if (from < 0 || to > pointCount || from > to) throw new Error("Invalid shapefile parts.");
                if (to > from) parts.push(points.slice(from, to));
            }
            if (!parts.length) return null;
            if (type === ShapeType.PolyLine || type === ShapeType.PolyLineM || type === ShapeType.PolyLineZ)
                return parts.length === 1
                    ? { type: "LineString", coordinates: parts[0]! }
                    : { type: "MultiLineString", coordinates: parts };
            const polygons = assemblePolygons(parts.map(closed));
            return polygons.length === 1
                ? { type: "Polygon", coordinates: polygons[0]! }
                : { type: "MultiPolygon", coordinates: polygons };
        }
        case ShapeType.MultiPatch:
            throw new Error("MultiPatch shapes are not supported.");
        default:
            throw new Error(`Unknown shape type ${type as number}.`);
    }
}

/** `count` positions from `at` (x, y pairs), with their elevation from `zAt` when the shape has one. */
function positions(
    view: DataView,
    at: number,
    count: number,
    zAt: number | undefined,
    end: number,
): GeoJsonCoordinate[] {
    if (count < 0 || at + 16 * count > end || (zAt !== undefined && zAt + 8 * count > end))
        throw new Error("Shapefile record truncated.");
    const result: GeoJsonCoordinate[] = new Array(count);
    for (let i = 0; i < count; i++) {
        const xy: [number, number] = [view.getFloat64(at + 16 * i, true), view.getFloat64(at + 16 * i + 8, true)];
        result[i] = zAt === undefined ? xy : [xy[0], xy[1], view.getFloat64(zAt + 8 * i, true)];
    }
    return result;
}

/** A ring whose last position repeats its first, as GeoJSON requires. */
function closed(ring: GeoJsonCoordinate[]): GeoJsonCoordinate[] {
    const first = ring[0]!;
    const last = ring[ring.length - 1]!;
    return first[0] === last[0] && first[1] === last[1] ? ring : [...ring, first];
}
/** Twice the signed area of a ring (shoelace formula): positive counterclockwise, negative clockwise like shapefile outer rings. */
function signedArea(ring: GeoJsonCoordinate[]): number {
    let sum = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++)
        sum += ring[j]![0] * ring[i]![1] - ring[i]![0] * ring[j]![1];
    return sum;
}
function contains(ring: GeoJsonCoordinate[], [px, py]: GeoJsonCoordinate): boolean {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i]!;
        const [xj, yj] = ring[j]!;
        if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
}
/** The rectangle around a ring: west, south, east, north. */
function ringBox(ring: GeoJsonCoordinate[]): [number, number, number, number] {
    let [west, south, east, north] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y] of ring) {
        west = Math.min(west, x);
        south = Math.min(south, y);
        east = Math.max(east, x);
        north = Math.max(north, y);
    }
    return [west, south, east, north];
}
/** Polygons from shapefile rings: each clockwise ring with the counterclockwise rings inside it. */
function assemblePolygons(rings: GeoJsonCoordinate[][]): GeoJsonCoordinate[][][] {
    const areas = rings.map(signedArea);
    const outerIndices = rings.map((_, index) => index).filter((index) => areas[index]! <= 0);
    // A file whose rings all turn counterclockwise does not follow the convention: each ring is then a polygon.
    if (!outerIndices.length) return rings.map((ring) => [ring]);
    const polygons = outerIndices.map((index) => [rings[index]!]);
    // One record may hold tens of thousands of rings and millions of points: few outer rings are near a hole.
    const boxes = outerIndices.map((index) => ringBox(rings[index]!));
    for (let index = 0; index < rings.length; index++) {
        if (areas[index]! <= 0) continue;
        const hole = rings[index]!;
        const [x, y] = hole[0]!;
        let owner: GeoJsonCoordinate[][] | undefined;
        let ownerArea = Infinity;
        outerIndices.forEach((outer, position) => {
            const area = Math.abs(areas[outer]!);
            const [west, south, east, north] = boxes[position]!;
            const near = x >= west && x <= east && y >= south && y <= north;
            if (near && area < ownerArea && contains(rings[outer]!, hole[0]!)) {
                owner = polygons[position];
                ownerArea = area;
            }
        });
        if (owner) owner.push(hole);
        else polygons.push([hole]);
    }
    return polygons;
}
