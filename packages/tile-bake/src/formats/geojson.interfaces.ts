/**
 * GeoJSON objects (RFC 7946), with the names of the SpaceXR core interfaces
 * (spacexr-core, geography/standards/geojson) so that this folder can move to a SpaceXR package.
 *
 * Positions are `[x, y]` or `[x, y, z]` in the coordinates of their source: longitude and latitude for a GeoJSON
 * file, the projected system of a shapefile (its `.prj`) for a converted shapefile.
 */
export type GeoJsonCoordinate = [number, number] | [number, number, number];

export interface IGeoJsonPoint {
    type: "Point";
    coordinates: GeoJsonCoordinate;
}
export interface IGeoJsonMultiPoint {
    type: "MultiPoint";
    coordinates: GeoJsonCoordinate[];
}
export interface IGeoJsonLineString {
    type: "LineString";
    coordinates: GeoJsonCoordinate[];
}
export interface IGeoJsonMultiLineString {
    type: "MultiLineString";
    coordinates: GeoJsonCoordinate[][];
}
/** Rings of a polygon, the outer ring first, then its holes; each ring closed (first position repeated last). */
export interface IGeoJsonPolygon {
    type: "Polygon";
    coordinates: GeoJsonCoordinate[][];
}
export interface IGeoJsonMultiPolygon {
    type: "MultiPolygon";
    coordinates: GeoJsonCoordinate[][][];
}
export interface IGeoJsonGeometryCollection {
    type: "GeometryCollection";
    geometries: IGeoJsonGeometry[];
}
export type IGeoJsonGeometry =
    | IGeoJsonPoint
    | IGeoJsonMultiPoint
    | IGeoJsonLineString
    | IGeoJsonMultiLineString
    | IGeoJsonPolygon
    | IGeoJsonMultiPolygon
    | IGeoJsonGeometryCollection;

export interface IGeoJsonFeature {
    type: "Feature";
    /** `null` for a record without shape. */
    geometry: IGeoJsonGeometry | null;
    properties: Record<string, unknown> | null;
    id?: string | number;
}
export interface IGeoJsonFeatureCollection {
    type: "FeatureCollection";
    features: IGeoJsonFeature[];
}
