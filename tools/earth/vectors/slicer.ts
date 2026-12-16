import { MvtGeometry, type IMvtFeature, type IMvtLayer, type MvtValue } from "./mvt";

/**
 * Cuts geographic features into the tiles of a Web Mercator pyramid, generalized for each level.
 *
 * A feature is projected once to the unit square of the map (x east, y south) and each of its vertices is given the
 * tolerance below which it may be dropped (Douglas-Peucker, computed once). The pyramid is then walked from the root:
 * the features of a tile, clipped with a margin, are clipped again into its four children, so that a feature is only ever
 * cut against the tiles it reaches. A tile keeps the vertices that matter at its level and rounds them to its grid.
 */

/** A path of a feature: x, y and the importance of each vertex, three numbers a vertex. */
type Path = number[];

interface ISlicedFeature {
    type: MvtGeometry;
    paths: Path[];
    properties: Readonly<Record<string, MvtValue>>;
    /** Coarsest level the feature is drawn at. */
    minZoom: number;
    west: number;
    north: number;
    east: number;
    south: number;
}

export interface IGeoFeature {
    type: "line" | "polygon";
    /** Longitude and latitude of each vertex, in degrees. A polygon gives its exterior ring first, then its holes. */
    paths: readonly (readonly (readonly [number, number])[])[];
    properties?: Readonly<Record<string, MvtValue>>;
    /** Coarsest level the feature is drawn at; that of its layer by default. */
    minZoom?: number;
}

export interface ISliceLayer {
    name: string;
    features: readonly IGeoFeature[];
    /** Levels the layer has tiles at. */
    minZoom: number;
    maxZoom: number;
}

export interface ISliceOptions {
    /** Units a side of a tile. 4096 by default. */
    extent?: number;
    /** Margin kept around a tile, in units of the extent, so that strokes do not stop at its edges. 128 by default. */
    buffer?: number;
    /** A vertex is dropped when the line moves by less than this, in units of the extent. 4 by default, a quarter of a pixel of a 256 pixel tile. */
    tolerance?: number;
    /** A tile, as it is cut. */
    onTile: (z: number, x: number, y: number, layers: IMvtLayer[]) => void;
}

const MAX_LATITUDE = 85.0511287798066;

function project(longitude: number, latitude: number): [number, number] {
    const sine = Math.sin((Math.max(-MAX_LATITUDE, Math.min(MAX_LATITUDE, latitude)) * Math.PI) / 180);
    return [longitude / 360 + 0.5, 0.5 - Math.log((1 + sine) / (1 - sine)) / (4 * Math.PI)];
}

/** Gives each vertex between `first` and `last` the square of the distance it keeps the path from its simplification. */
function importance(path: Path, first: number, last: number): void {
    const stack: number[] = [first, last];
    while (stack.length > 0) {
        const b = stack.pop()!,
            a = stack.pop()!;
        const ax = path[3 * a]!,
            ay = path[3 * a + 1]!,
            dx = path[3 * b]! - ax,
            dy = path[3 * b + 1]! - ay;
        const length = dx * dx + dy * dy;
        let farthest = -1,
            distance = 0;
        for (let index = a + 1; index < b; index++) {
            let px = path[3 * index]! - ax,
                py = path[3 * index + 1]! - ay;
            if (length > 0) {
                const t = Math.max(0, Math.min(1, (px * dx + py * dy) / length));
                px -= t * dx;
                py -= t * dy;
            }
            const d = px * px + py * py;
            if (d > distance) {
                distance = d;
                farthest = index;
            }
        }
        if (farthest < 0) continue;
        path[3 * farthest + 2] = distance;
        stack.push(a, farthest, farthest, b);
    }
}

function prepare(feature: IGeoFeature, minZoom: number): ISlicedFeature | undefined {
    const polygon = feature.type === "polygon";
    const paths: Path[] = [];
    let west = Infinity,
        north = Infinity,
        east = -Infinity,
        south = -Infinity;
    for (const source of feature.paths) {
        const path: Path = [];
        for (const [longitude, latitude] of source) {
            const [x, y] = project(longitude, latitude);
            const length = path.length;
            if (length > 0 && path[length - 3] === x && path[length - 2] === y) continue;
            path.push(x, y, 0);
        }
        // A ring is kept closed, its first vertex repeated, so that a clip follows it all the way round.
        if (polygon && path.length >= 3 && (path[0] !== path[path.length - 3] || path[1] !== path[path.length - 2]))
            path.push(path[0]!, path[1]!, 0);
        const count = path.length / 3;
        if (count < (polygon ? 4 : 2)) {
            // A polygon without its exterior ring is nothing.
            if (polygon && paths.length === 0) return undefined;
            continue;
        }
        path[2] = path[path.length - 1] = Infinity;
        importance(path, 0, count - 1);
        for (let index = 0; index < path.length; index += 3) {
            west = Math.min(west, path[index]!);
            east = Math.max(east, path[index]!);
            north = Math.min(north, path[index + 1]!);
            south = Math.max(south, path[index + 1]!);
        }
        paths.push(path);
    }
    if (paths.length === 0) return undefined;
    return {
        type: polygon ? MvtGeometry.Polygon : MvtGeometry.Line,
        paths,
        properties: feature.properties ?? {},
        minZoom: feature.minZoom ?? minZoom,
        west,
        north,
        east,
        south,
    };
}

/** Clips a path to the band `low <= axis <= high`, along x (0) or y (1). A ring stays one closed ring; a line may become several. */
function clipPath(path: Path, low: number, high: number, axis: 0 | 1, ring: boolean, out: Path[]): void {
    let slice: Path = [];
    const cut = (ax: number, ay: number, bx: number, by: number, bound: number): void => {
        const t = axis === 0 ? (bound - ax) / (bx - ax) : (bound - ay) / (by - ay);
        // A vertex made by the cut is always kept.
        if (axis === 0) slice.push(bound, ay + (by - ay) * t, Infinity);
        else slice.push(ax + (bx - ax) * t, bound, Infinity);
    };
    const end = (): void => {
        if (slice.length >= 6) out.push(slice);
        slice = [];
    };
    const count = path.length / 3;
    for (let index = 0; index < count - 1; index++) {
        const ax = path[3 * index]!,
            ay = path[3 * index + 1]!,
            bx = path[3 * index + 3]!,
            by = path[3 * index + 4]!;
        const a = axis === 0 ? ax : ay,
            b = axis === 0 ? bx : by;
        let leaves = false;
        if (a < low) {
            if (b > low) {
                cut(ax, ay, bx, by, low);
                if (b > high) {
                    cut(ax, ay, bx, by, high);
                    leaves = true;
                }
            }
        } else if (a > high) {
            if (b < high) {
                cut(ax, ay, bx, by, high);
                if (b < low) {
                    cut(ax, ay, bx, by, low);
                    leaves = true;
                }
            }
        } else {
            slice.push(ax, ay, path[3 * index + 2]!);
            if (b < low) {
                cut(ax, ay, bx, by, low);
                leaves = true;
            } else if (b > high) {
                cut(ax, ay, bx, by, high);
                leaves = true;
            }
        }
        // A line that leaves the band ends there; a ring goes on along the edge to where it comes back.
        if (leaves && !ring) end();
    }
    const last = 3 * (count - 1);
    const value = axis === 0 ? path[last]! : path[last + 1]!;
    if (value >= low && value <= high) slice.push(path[last]!, path[last + 1]!, path[last + 2]!);
    if (ring) {
        if (slice.length >= 9) {
            if (slice[0] !== slice[slice.length - 3] || slice[1] !== slice[slice.length - 2])
                slice.push(slice[0]!, slice[1]!, Infinity);
            if (slice.length >= 12) out.push(slice);
        }
    } else end();
}

/** The features reaching the band `low..high` along an axis, clipped to it. */
function clip(features: readonly ISlicedFeature[], low: number, high: number, axis: 0 | 1): ISlicedFeature[] {
    const clipped: ISlicedFeature[] = [];
    for (const feature of features) {
        const min = axis === 0 ? feature.west : feature.north,
            max = axis === 0 ? feature.east : feature.south;
        if (max < low || min > high) continue;
        if (min >= low && max <= high) {
            clipped.push(feature);
            continue;
        }
        const ring = feature.type === MvtGeometry.Polygon;
        const paths: Path[] = [];
        for (let index = 0; index < feature.paths.length; index++) {
            const before = paths.length;
            clipPath(feature.paths[index]!, low, high, axis, ring, paths);
            // Without its exterior ring, a polygon has nothing in the band.
            if (ring && index === 0 && paths.length === before) break;
        }
        if (paths.length === 0) continue;
        let west = Infinity,
            north = Infinity,
            east = -Infinity,
            south = -Infinity;
        for (const path of paths)
            for (let index = 0; index < path.length; index += 3) {
                west = Math.min(west, path[index]!);
                east = Math.max(east, path[index]!);
                north = Math.min(north, path[index + 1]!);
                south = Math.max(south, path[index + 1]!);
            }
        clipped.push({ ...feature, paths, west, north, east, south });
    }
    return clipped;
}

/** Twice the area of a ring of tile points, positive when it turns clockwise on screen (y down). */
function signedArea(ring: [number, number][]): number {
    let sum = 0;
    for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index++)
        sum += (ring[previous]![0] - ring[index]![0]) * (ring[index]![1] + ring[previous]![1]);
    return sum;
}

/** The features of a tile at its level: the vertices that matter, on the grid of the tile. */
function tileFeatures(
    features: readonly ISlicedFeature[],
    z: number,
    x: number,
    y: number,
    extent: number,
    tolerance: number,
): IMvtFeature[] {
    const scale = 2 ** z;
    const threshold = (tolerance / (extent * scale)) ** 2;
    const result: IMvtFeature[] = [];
    for (const feature of features) {
        if (feature.minZoom > z) continue;
        const polygon = feature.type === MvtGeometry.Polygon;
        const geometry: [number, number][][] = [];
        for (let index = 0; index < feature.paths.length; index++) {
            const path = feature.paths[index]!;
            const points: [number, number][] = [];
            for (let at = 0; at < path.length; at += 3) {
                if (path[at + 2]! <= threshold) continue;
                const px = Math.round((path[at]! * scale - x) * extent),
                    py = Math.round((path[at + 1]! * scale - y) * extent);
                const last = points[points.length - 1];
                if (!last || last[0] !== px || last[1] !== py) points.push([px, py]);
            }
            if (polygon) {
                const first = points[0],
                    last = points[points.length - 1];
                if (first && last && points.length > 1 && first[0] === last[0] && first[1] === last[1]) points.pop();
                const area = points.length < 3 ? 0 : signedArea(points);
                // A ring smaller than a pixel of a 256 pixel tile is not drawn; neither is a polygon whose exterior is.
                if (Math.abs(area) < 2 * (extent / 256) ** 2) {
                    if (index === 0) break;
                    continue;
                }
                // Exterior rings turn clockwise on screen and holes the other way, as the format tells them apart.
                if (area > 0 !== (index === 0)) points.reverse();
            } else if (points.length < 2) continue;
            geometry.push(points);
        }
        if (geometry.length > 0) result.push({ type: feature.type, geometry, properties: feature.properties });
    }
    return result;
}

/** Cuts the layers into the tiles of their levels, from the coarsest, and gives each tile that holds something to `onTile`. */
export function sliceLayers(layers: readonly ISliceLayer[], options: ISliceOptions): void {
    const extent = options.extent ?? 4096,
        margin = (options.buffer ?? 128) / extent,
        tolerance = options.tolerance ?? 4;
    const maxZoom = Math.max(...layers.map((layer) => layer.maxZoom));
    const prepared = layers.map((layer) =>
        layer.features
            .map((feature) => prepare(feature, layer.minZoom))
            .filter((feature): feature is ISlicedFeature => feature !== undefined),
    );
    const visit = (features: ISlicedFeature[][], z: number, x: number, y: number): void => {
        const drawn: IMvtLayer[] = [];
        layers.forEach((layer, index) => {
            if (z < layer.minZoom || z > layer.maxZoom) return;
            const tile = tileFeatures(features[index]!, z, x, y, extent, tolerance);
            if (tile.length > 0) drawn.push({ name: layer.name, extent, features: tile });
        });
        if (drawn.length > 0) options.onTile(z, x, y, drawn);
        if (z === maxZoom) return;
        const size = 1 / 2 ** (z + 1),
            pad = margin * size;
        for (const dx of [0, 1]) {
            const column = features.map((layer, index) =>
                layers[index]!.maxZoom > z
                    ? clip(layer, (2 * x + dx) * size - pad, (2 * x + dx + 1) * size + pad, 0)
                    : [],
            );
            if (column.every((layer) => layer.length === 0)) continue;
            for (const dy of [0, 1]) {
                const child = column.map((layer) =>
                    clip(layer, (2 * y + dy) * size - pad, (2 * y + dy + 1) * size + pad, 1),
                );
                if (child.some((layer) => layer.length > 0)) visit(child, z + 1, 2 * x + dx, 2 * y + dy);
            }
        }
    };
    visit(prepared, 0, 0, 0);
}
