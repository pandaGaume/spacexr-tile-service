/**
 * Vector file formats, read without any dependency: ESRI shapefiles and their dBASE attributes, GeoPackages, as GeoJSON.
 */
export * from "./geojson.interfaces";
export { readDbf, type IDbfField, type IDbfTable } from "./dbf";
export { readGeoPackage, type IGeoPackageLayer } from "./geopackage";
export { readShapefile as readShapefileFeatures, readShapes } from "./shapefile";
