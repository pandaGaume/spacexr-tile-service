/** The Web Mercator map: its tiles, and the rectangles in degrees they cover. */
export interface IMercatorTile {
    lod: number;
    x: number;
    y: number;
}
/** A rectangle in degrees. */
export interface ILonLatBounds {
    west: number;
    south: number;
    east: number;
    north: number;
}

/** Longitude and latitude, in degrees, of a point of the Web Mercator map at a level, in tiles from its north-west corner. */
export function mercatorToLonLat(lod: number, x: number, y: number): [number, number] {
    const n = 2 ** lod;
    return [(x / n) * 360 - 180, (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI];
}
/** The point of the Web Mercator map at a level, in tiles from its north-west corner, of a longitude and latitude. */
export function lonLatToMercator(lod: number, longitude: number, latitude: number): [number, number] {
    const n = 2 ** lod,
        phi = (Math.max(-85.0511, Math.min(85.0511, latitude)) * Math.PI) / 180;
    return [((longitude + 180) / 360) * n, ((1 - Math.log(Math.tan(phi) + 1 / Math.cos(phi)) / Math.PI) / 2) * n];
}
/** The rectangle a tile covers, in degrees. */
export function tileBounds(tile: IMercatorTile): ILonLatBounds {
    const [west, north] = mercatorToLonLat(tile.lod, tile.x, tile.y),
        [east, south] = mercatorToLonLat(tile.lod, tile.x + 1, tile.y + 1);
    return { west, south, east, north };
}
/** Whether two rectangles in degrees overlap. */
export function overlaps(a: ILonLatBounds, b: ILonLatBounds): boolean {
    return a.west < b.east && b.west < a.east && a.south < b.north && b.south < a.north;
}
