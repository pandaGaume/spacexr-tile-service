import { test } from "vitest";
import assert from "node:assert/strict";
import {
    readDbf,
    readShapefile as readVectorShapefile,
    readShapefileFeatures as readShapefile,
    readShapes,
    type IGeoJsonGeometry,
} from "@spacexr/tile-bake";

/*
 * Shapefiles built byte by byte: every shape type (plain, Z, M), multi-part lines, polygons with holes in any
 * order, nested islands, records without shape, and dBASE fields of each type and encoding. The expected results
 * were checked against shpjs 6.2.0 before the Studio dropped it: same geometries, except that dates read as
 * `YYYY-MM-DD` text and an unknown logical (`?`) as `null`.
 */
type P = [number, number];
interface IRecord {
    type: number;
    points?: P[];
    parts?: P[][];
    z?: number[];
    m?: number[];
}
class Bytes {
    public readonly values: number[] = [];
    public int(value: number, littleEndian = true): void {
        const view = new DataView(new ArrayBuffer(4));
        view.setInt32(0, value, littleEndian);
        this.values.push(...new Uint8Array(view.buffer));
    }
    public double(value: number): void {
        const view = new DataView(new ArrayBuffer(8));
        view.setFloat64(0, value, true);
        this.values.push(...new Uint8Array(view.buffer));
    }
}
function recordContent(record: IRecord): number[] {
    const out = new Bytes();
    out.int(record.type);
    if (record.type === 0) return out.values;
    if ([1, 11, 21].includes(record.type)) {
        const [x, y] = record.points![0]!;
        out.double(x);
        out.double(y);
        if (record.type === 11) {
            out.double(record.z![0]!);
            out.double(record.m?.[0] ?? 0);
        }
        if (record.type === 21) out.double(record.m![0]!);
        return out.values;
    }
    const parts = record.parts ?? [record.points!],
        all = parts.flat();
    for (const value of [
        Math.min(...all.map((p) => p[0])),
        Math.min(...all.map((p) => p[1])),
        Math.max(...all.map((p) => p[0])),
        Math.max(...all.map((p) => p[1])),
    ])
        out.double(value);
    if ([8, 18, 28].includes(record.type)) out.int(all.length);
    else {
        out.int(parts.length);
        out.int(all.length);
        let start = 0;
        for (const part of parts) {
            out.int(start);
            start += part.length;
        }
    }
    for (const [x, y] of all) {
        out.double(x);
        out.double(y);
    }
    for (const values of [record.z, record.m])
        if (values) {
            out.double(Math.min(...values));
            out.double(Math.max(...values));
            values.forEach((value) => out.double(value));
        }
    return out.values;
}
function shp(records: IRecord[], type: number): ArrayBuffer {
    const body: number[] = [];
    records.forEach((record, index) => {
        const content = recordContent(record),
            head = new Bytes();
        head.int(index + 1, false);
        head.int(content.length / 2, false);
        body.push(...head.values, ...content);
    });
    const header = new Uint8Array(100),
        view = new DataView(header.buffer);
    view.setInt32(0, 9994, false);
    view.setInt32(24, (100 + body.length) / 2, false);
    view.setInt32(28, 1000, true);
    view.setInt32(32, type, true);
    return new Uint8Array([...header, ...body]).buffer;
}
function dbf(
    fields: { name: string; type: string; length: number }[],
    rows: string[][],
    encode: (text: string) => Uint8Array,
): ArrayBuffer {
    const headerLength = 33 + 32 * fields.length,
        recordLength = 1 + fields.reduce((sum, field) => sum + field.length, 0);
    const out = new Uint8Array(headerLength + recordLength * rows.length + 1),
        view = new DataView(out.buffer);
    out[0] = 3;
    view.setUint32(4, rows.length, true);
    view.setUint16(8, headerLength, true);
    view.setUint16(10, recordLength, true);
    fields.forEach((field, i) => {
        out.set(encode(field.name), 32 + 32 * i);
        out[32 + 32 * i + 11] = field.type.charCodeAt(0);
        out[32 + 32 * i + 16] = field.length;
    });
    out[headerLength - 1] = 0x0d;
    rows.forEach((row, r) => {
        let at = headerLength + r * recordLength;
        out[at++] = 0x20;
        row.forEach((cell, c) => {
            out.set(encode(cell.padEnd(fields[c]!.length, " ")).slice(0, fields[c]!.length), at);
            at += fields[c]!.length;
        });
    });
    out[out.length - 1] = 0x1a;
    return out.buffer;
}
const utf8 = (text: string) => new TextEncoder().encode(text);
const latin1 = (text: string) => Uint8Array.from([...text].map((c) => c.charCodeAt(0)));
/** A square ring, clockwise (an outer ring) or counterclockwise (a hole). */
const clockwise = (x: number, y: number, size: number): P[] => [
    [x, y],
    [x, y + size],
    [x + size, y + size],
    [x + size, y],
    [x, y],
];
const counterclockwise = (x: number, y: number, size: number): P[] => clockwise(x, y, size).reverse();
const one = (records: IRecord[], type: number): IGeoJsonGeometry | null => readShapes(shp(records, type))[0]!;

test("shapefile points, multipoints and lines, plain, Z and M, keep their order and their elevation", () => {
    assert.deepEqual(
        readShapes(
            shp(
                [{ type: 1, points: [[500000, 5500000]] }, { type: 0 }, { type: 1, points: [[500010.5, 5500020.25]] }],
                1,
            ),
        ),
        [
            { type: "Point", coordinates: [500000, 5500000] },
            null,
            { type: "Point", coordinates: [500010.5, 5500020.25] },
        ],
    );
    assert.deepEqual(one([{ type: 11, points: [[1, 2]], z: [330.5], m: [7] }], 11), {
        type: "Point",
        coordinates: [1, 2, 330.5],
    });
    assert.deepEqual(one([{ type: 21, points: [[1, 2]], m: [9] }], 21), { type: "Point", coordinates: [1, 2] });
    assert.deepEqual(
        one(
            [
                {
                    type: 8,
                    points: [
                        [1, 2],
                        [3, 4],
                        [5, 6],
                    ],
                },
            ],
            8,
        ),
        {
            type: "MultiPoint",
            coordinates: [
                [1, 2],
                [3, 4],
                [5, 6],
            ],
        },
    );
    assert.deepEqual(
        one([{ type: 8, points: [[7, 8]] }], 8),
        { type: "Point", coordinates: [7, 8] },
        "a multipoint of one point",
    );
    assert.deepEqual(
        one(
            [
                {
                    type: 18,
                    points: [
                        [1, 2],
                        [3, 4],
                    ],
                    z: [10, 20],
                    m: [0, 0],
                },
            ],
            18,
        ),
        {
            type: "MultiPoint",
            coordinates: [
                [1, 2, 10],
                [3, 4, 20],
            ],
        },
    );
    assert.deepEqual(
        one(
            [
                {
                    type: 3,
                    parts: [
                        [
                            [0, 0],
                            [10, 0],
                            [10, 10],
                        ],
                    ],
                },
            ],
            3,
        ),
        {
            type: "LineString",
            coordinates: [
                [0, 0],
                [10, 0],
                [10, 10],
            ],
        },
    );
    assert.deepEqual(
        one(
            [
                {
                    type: 3,
                    parts: [
                        [
                            [0, 0],
                            [1, 1],
                        ],
                        [
                            [5, 5],
                            [6, 7],
                            [8, 8],
                        ],
                    ],
                },
            ],
            3,
        ),
        {
            type: "MultiLineString",
            coordinates: [
                [
                    [0, 0],
                    [1, 1],
                ],
                [
                    [5, 5],
                    [6, 7],
                    [8, 8],
                ],
            ],
        },
    );
    assert.deepEqual(
        one(
            [
                {
                    type: 13,
                    parts: [
                        [
                            [0, 0],
                            [10, 0],
                        ],
                    ],
                    z: [100, 110],
                    m: [1, 2],
                },
            ],
            13,
        ),
        {
            type: "LineString",
            coordinates: [
                [0, 0, 100],
                [10, 0, 110],
            ],
        },
    );
    assert.deepEqual(
        one(
            [
                {
                    type: 23,
                    parts: [
                        [
                            [0, 0],
                            [10, 0],
                            [20, 5],
                        ],
                    ],
                    m: [1, 2, 3],
                },
            ],
            23,
        ),
        {
            type: "LineString",
            coordinates: [
                [0, 0],
                [10, 0],
                [20, 5],
            ],
        },
    );
});

test("shapefile polygon rings: among many rings, each hole joins its own", () => {
    const at = Array.from({ length: 400 }, (_, i): [number, number] => [(i % 20) * 10, Math.floor(i / 20) * 10]);
    const outer = at.map(([x, y]) => clockwise(x, y, 8));
    const holes = at.map(([x, y]) => counterclockwise(x + 2, y + 2, 3));
    assert.deepEqual(one([{ type: 5, parts: [...[...holes].reverse(), ...outer] }], 5), {
        type: "MultiPolygon",
        coordinates: outer.map((ring, i) => [ring, holes[i]!]),
    });
});

test("shapefile polygon rings: holes join the smallest outer ring around them, several outer rings make a MultiPolygon", () => {
    const outer = clockwise(0, 0, 10),
        hole = counterclockwise(2, 2, 3);
    assert.deepEqual(one([{ type: 5, parts: [outer] }], 5), { type: "Polygon", coordinates: [outer] });
    assert.deepEqual(one([{ type: 5, parts: [outer, hole] }], 5), { type: "Polygon", coordinates: [outer, hole] });
    assert.deepEqual(
        one([{ type: 5, parts: [hole, outer] }], 5),
        { type: "Polygon", coordinates: [outer, hole] },
        "a hole listed before its ring",
    );
    const second = clockwise(20, 0, 10),
        secondHole = counterclockwise(22, 2, 3);
    assert.deepEqual(one([{ type: 5, parts: [outer, second, secondHole] }], 5), {
        type: "MultiPolygon",
        coordinates: [[outer], [second, secondHole]],
    });
    // An island in a lake: the island is its own polygon, not a hole of the lake.
    const land = clockwise(0, 0, 30),
        lake = counterclockwise(5, 5, 20),
        island = clockwise(10, 10, 5);
    assert.deepEqual(one([{ type: 5, parts: [land, lake, island] }], 5), {
        type: "MultiPolygon",
        coordinates: [[land, lake], [island]],
    });
    assert.deepEqual(one([{ type: 15, parts: [outer], z: [1, 2, 3, 4, 1] }], 15), {
        type: "Polygon",
        coordinates: [outer.map(([x, y], i) => [x, y, [1, 2, 3, 4, 1][i]!])],
    });
    // Rings that all turn counterclockwise break the convention: each one is a polygon.
    assert.deepEqual(one([{ type: 5, parts: [counterclockwise(0, 0, 10), counterclockwise(20, 0, 5)] }], 5), {
        type: "MultiPolygon",
        coordinates: [[counterclockwise(0, 0, 10)], [counterclockwise(20, 0, 5)]],
    });
    // An open ring is closed, as GeoJSON requires.
    assert.deepEqual(one([{ type: 5, parts: [outer.slice(0, 4)] }], 5), { type: "Polygon", coordinates: [outer] });
});

test("dBASE attributes: text, numbers, logicals and dates, decoded with the .cpg or as UTF-8", () => {
    const table = readDbf(
        dbf(
            [
                { name: "nom", type: "C", length: 20 },
                { name: "au_gt", type: "N", length: 10 },
                { name: "ok", type: "L", length: 1 },
                { name: "date", type: "D", length: 8 },
                { name: "f", type: "F", length: 12 },
            ],
            [
                ["Chemin d'accès", "4.200", "T", "20240501", "1.5"],
                ["", "", "?", "", "-2.25"],
                ["x", "***", "n", "2024", "abc"],
            ],
            utf8,
        ),
    );
    assert.deepEqual(
        table.fields.map((field) => [field.name, field.type, field.length]),
        [
            ["nom", "C", 20],
            ["au_gt", "N", 10],
            ["ok", "L", 1],
            ["date", "D", 8],
            ["f", "F", 12],
        ],
    );
    assert.deepEqual(table.rows, [
        { nom: "Chemin d'accès", au_gt: 4.2, ok: true, date: "2024-05-01", f: 1.5 },
        { nom: "", au_gt: null, ok: null, date: null, f: -2.25 },
        { nom: "x", au_gt: null, ok: false, date: "2024", f: null },
    ]);
    const accents = dbf([{ name: "nom", type: "C", length: 20 }], [["Détenteur été"]], latin1);
    assert.equal(readDbf(accents, "1252").rows[0]!.nom, "Détenteur été", "the .cpg encoding");
    assert.equal(readDbf(accents, "ANSI 1252").rows[0]!.nom, "Détenteur été");
    assert.equal(readDbf(accents, "ISO-8859-1").rows[0]!.nom, "Détenteur été");
    assert.equal(readDbf(accents).rows[0]!.nom, "Détenteur été", "not UTF-8 and no .cpg: Windows-1252");
    assert.throws(() => readDbf(new ArrayBuffer(10)));
});

test("a shapefile reads as GeoJSON features aligned with its .dbf rows, and malformed files are refused", () => {
    const collection = readShapefile(
        shp([{ type: 1, points: [[1, 1]] }, { type: 0 }, { type: 1, points: [[2, 2]] }], 1),
        dbf([{ name: "id", type: "N", length: 4 }], [["1"], ["2"], ["3"]], utf8),
    );
    assert.equal(collection.type, "FeatureCollection");
    assert.deepEqual(
        collection.features.map((feature) => [feature.geometry?.type ?? null, feature.properties]),
        [
            ["Point", { id: 1 }],
            [null, { id: 2 }],
            ["Point", { id: 3 }],
        ],
    );
    assert.deepEqual(
        readShapefile(shp([{ type: 1, points: [[1, 1]] }], 1)).features[0]!.properties,
        {},
        "without a .dbf",
    );
    // The Studio's vector sets skip records without shape.
    assert.deepEqual(
        readVectorShapefile(shp([{ type: 1, points: [[1, 1]] }, { type: 0 }], 1)).features.map(
            (feature) => feature.parts,
        ),
        [[[[1, 1]]]],
    );
    assert.throws(() => readShapes(new ArrayBuffer(50)), /too short/);
    const wrongCode = shp([{ type: 1, points: [[1, 1]] }], 1);
    new DataView(wrongCode).setInt32(0, 1234, false);
    assert.throws(() => readShapes(wrongCode), /Not a shapefile/);
    const truncated = shp(
        [
            {
                type: 3,
                parts: [
                    [
                        [0, 0],
                        [1, 1],
                    ],
                ],
            },
        ],
        3,
    ).slice(0, 130);
    new DataView(truncated).setInt32(24, 65, false);
    assert.throws(() => readShapes(truncated), /truncated/);
    const patch = shp([{ type: 1, points: [[1, 1]] }], 31);
    new DataView(patch).setInt32(108, 31, true);
    assert.throws(() => readShapes(patch), /MultiPatch/);
});
