import { test } from "vitest";
import assert from "node:assert/strict";
import { VectorTileGeomType } from "@spacexr/terrain-core/vector";
import {
    drapeVectorLayer,
    drapeVectorStyle,
    fromGeoJson,
    intersectBox,
    layerBounds,
    lonLatToMercator,
    mapVectorSet,
    mercatorToLonLat,
    overlaps,
    rasterPaint,
    rasterPixelSize,
    rasterTile,
    styleLevel,
    tiePointTransformation,
    tileBounds,
    vectorGeometry,
} from "@spacexr/tile-bake";

const near = (actual: number, expected: number, tolerance = 1e-9) =>
    assert.ok(Math.abs(actual - expected) < tolerance, `${actual} vs ${expected}`);

test("a tile of the Web Mercator pyramid covers its rectangle of degrees, and the way back finds it", () => {
    const whole = tileBounds({ lod: 0, x: 0, y: 0 });
    near(whole.west, -180);
    near(whole.east, 180);
    near(whole.north, 85.0511287798, 1e-6);
    const tile = { lod: 10, x: 559, y: 280 };
    const bounds = tileBounds(tile);
    const [x, y] = lonLatToMercator(10, (bounds.west + bounds.east) / 2, (bounds.south + bounds.north) / 2);
    assert.equal(Math.floor(x), 559);
    assert.equal(Math.floor(y), 280);
    const [longitude, latitude] = mercatorToLonLat(10, 559, 280);
    near(longitude, bounds.west);
    near(latitude, bounds.north);
    assert.ok(
        overlaps(bounds, { west: bounds.west + 0.01, south: bounds.south, east: bounds.east + 1, north: bounds.north }),
    );
    assert.ok(
        !overlaps(bounds, { west: bounds.east + 1, south: bounds.south, east: bounds.east + 2, north: bounds.north }),
    );
    assert.deepEqual(intersectBox([0, 0, 10, 10], [5, 5, 20, 20]), [5, 5, 10, 10]);
    assert.equal(intersectBox([0, 0, 1, 1], [2, 2, 3, 3]), undefined);
});

test("a vector set becomes a geographic layer through the system of its file, with a paint of fills, lines and points", () => {
    const set = {
        fields: ["name"],
        features: [
            {
                kind: "point" as const,
                parts: [[[500000, 7000000]]] as [number, number][][],
                properties: { name: "collar", depth: 120, extra: { nested: true } },
            },
            {
                kind: "line" as const,
                parts: [
                    [
                        [500000, 7000000],
                        [501000, 7001000],
                    ],
                ] as [number, number][][],
                properties: {},
            },
            {
                kind: "polygon" as const,
                parts: [
                    [
                        [0, 0],
                        [1, 0],
                        [1, 1],
                        [0, 0],
                    ],
                ] as [number, number][][],
                properties: {},
            },
        ],
    };
    // A fake system: metres to degrees by a shift, enough to check that every position goes through it.
    const layer = drapeVectorLayer("drape-1", set, (x, y) => [x / 100000, y / 100000]);
    assert.equal(layer.name, "drape-1");
    assert.deepEqual(
        layer.features.map((feature) => feature.type),
        [VectorTileGeomType.POINT, VectorTileGeomType.LINESTRING, VectorTileGeomType.POLYGON],
    );
    assert.deepEqual(layer.features[0].geometry, [[{ longitude: 5, latitude: 70 }]]);
    // Only plain values are kept as properties.
    assert.deepEqual(layer.features[0].properties, { name: "collar", depth: 120 });
    const bounds = layerBounds(layer)!;
    near(bounds.west, 0);
    near(bounds.north, 70.01);
    // A small extent reads at a deep level, a large one at a shallow level.
    assert.ok(styleLevel({ west: 5, south: 60, east: 5.01, north: 60.01 }) > styleLevel(bounds));
    const style = drapeVectorStyle("drape-1", { color: "#ff0000", width: 3, fillOpacity: 0.5, radius: 6 });
    assert.deepEqual(
        style.layers.map((rule) => rule.type),
        ["fill", "line", "circle"],
    );
    assert.ok(style.layers.every((rule) => rule.sourceLayer === "drape-1"));
});

test("a raster fills the pixels of a tile it covers, transparent where it has no data or nothing", () => {
    const tile = { lod: 2, x: 2, y: 1 };
    const bounds = tileBounds(tile);
    // A raster in degrees covering the west half of the tile: one band, 2 by 1 cells, the second one without data.
    const sample = {
        bbox: [bounds.west, bounds.south, (bounds.west + bounds.east) / 2, bounds.north] as [
            number,
            number,
            number,
            number,
        ],
        width: 2,
        height: 1,
        bands: [[10, -9999]],
    };
    const paint = rasterPaint({ bands: 1, bitsPerSample: 16, sampleFormat: "int", noData: -9999 }, 0, 20);
    const pixels = rasterTile(tile, 4, sample, (longitude, latitude) => [longitude, latitude], paint);
    // First column: the first cell, grey at half the range; second: no data; east half: outside.
    assert.deepEqual([...pixels.slice(0, 4)], [128, 128, 128, 255]);
    assert.equal(pixels[4 * 2 + 3], 0);
    assert.equal(pixels[4 * 3 + 3], 0);
    const colour = rasterPaint({ bands: 3, bitsPerSample: 8, sampleFormat: "uint" });
    assert.deepEqual(colour([[1], [2], [3]], 0), [1, 2, 3, 255]);
});

test("GeoJSON points, lines and multi-polygons become features with their attributes, then convert", () => {
    const set = fromGeoJson({
        type: "FeatureCollection",
        features: [
            { type: "Feature", properties: { name: "Camp" }, geometry: { type: "Point", coordinates: [-74.4, 49.8] } },
            {
                type: "Feature",
                properties: { road: "R-1", width: 8 },
                geometry: {
                    type: "LineString",
                    coordinates: [
                        [-74.4, 49.8],
                        [-74.41, 49.81],
                    ],
                },
            },
            {
                type: "Feature",
                properties: { claim: "CDC 1" },
                geometry: {
                    type: "MultiPolygon",
                    coordinates: [
                        [
                            [
                                [0, 0],
                                [1, 0],
                                [1, 1],
                                [0, 0],
                            ],
                        ],
                        [
                            [
                                [2, 2],
                                [3, 2],
                                [3, 3],
                                [2, 2],
                            ],
                        ],
                    ],
                },
            },
        ],
    });
    assert.equal(set.features.length, 4);
    assert.deepEqual(set.fields, ["name", "road", "width", "claim"]);
    assert.equal(vectorGeometry(set), "mixed");
    assert.equal(vectorGeometry({ features: set.features.slice(2), fields: [] }), "polygon");
    const moved = mapVectorSet(set, (x, y) => [x + 1, y * 2]);
    assert.deepEqual(moved.features[1].parts[0][1], [-73.41, 99.62]);
    assert.throws(() => fromGeoJson({ type: "Feature", geometry: { type: "Point", coordinates: ["a", 1] } }));
});

test("a GeoTIFF placed by three control points alone gets the affine transformation they make", () => {
    // Pixel (0,0) at (10, 20), 100 px east 100 m further, 50 px south 50 m lower: one metre per pixel, north up.
    const transformation = tiePointTransformation([0, 0, 0, 10, 20, 0, 100, 0, 0, 110, 20, 0, 0, 50, 0, 10, -30, 0])!;
    assert.deepEqual(transformation, [1, 0, 0, 10, 0, -1, 0, 20, 0, 0, 0, 0, 0, 0, 0, 1]);
    // One tie point is a placement for a pixel scale, not for a transformation; aligned points place nothing.
    assert.equal(tiePointTransformation([0, 0, 0, 10, 20, 0]), undefined);
    assert.equal(tiePointTransformation([0, 0, 0, 0, 0, 0, 1, 1, 0, 1, 1, 0, 2, 2, 0, 2, 2, 0]), undefined);
});

test("the pixel of a raster is measured on the ground, where a degree of longitude is shorter", () => {
    const size = rasterPixelSize({ width: 1000, height: 1000 }, { west: 17, south: 60.95, east: 17.18, north: 61.04 });
    // 0.18 degrees of longitude at 61 degrees north over 1000 pixels: about 9.7 m.
    assert.ok(size > 9 && size < 10.5, `${size}`);
});
