import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { MemoryStream, PBReader } from "@cyanmycelium/protobuf";
import { describe, expect, it } from "vitest";
import { byteRange, serveEarth } from "../tools/earth/serve";
import { encodeVectorTile, MvtGeometry, type IMvtLayer } from "../tools/earth/vectors/mvt";
import { countryIndex, countryProperties, geoJsonFeatures } from "../tools/earth/vectors/natural-earth";
import { tileId, writePmTiles, type IPmTile } from "../tools/earth/vectors/pmtiles";
import { collectVectorPublication, publishVectors } from "../tools/earth/vectors/publish";
import { sliceLayers, type ISliceLayer } from "../tools/earth/vectors/slicer";

/** The layers of an encoded tile: name, extent, and for each feature its type, its tags and its geometry commands. */
function readTile(bytes: Uint8Array) {
    const layers: {
        name: string;
        extent: number;
        version: number;
        keys: string[];
        features: { type: number; tags: number[]; commands: number[] }[];
    }[] = [];
    const tile = new PBReader(new MemoryStream(bytes));
    while (tile.readTag()) {
        if (tile.fieldNumber !== 3) {
            tile.skip();
            continue;
        }
        const layer = {
            name: "",
            extent: 0,
            version: 0,
            keys: [] as string[],
            features: [] as { type: number; tags: number[]; commands: number[] }[],
        };
        const reader = tile.getSubMessageReader()!;
        while (reader.readTag()) {
            if (reader.fieldNumber === 1) layer.name = reader.readString()!;
            else if (reader.fieldNumber === 3) layer.keys.push(reader.readString()!);
            else if (reader.fieldNumber === 5) layer.extent = reader.readUint32()!;
            else if (reader.fieldNumber === 15) layer.version = reader.readUint32()!;
            else if (reader.fieldNumber === 2) {
                const feature = { type: 0, tags: [] as number[], commands: [] as number[] };
                const sub = reader.getSubMessageReader()!;
                while (sub.readTag()) {
                    if (sub.fieldNumber === 3) feature.type = sub.readEnum()!;
                    else if (sub.fieldNumber === 2 || sub.fieldNumber === 4) {
                        const values = sub.fieldNumber === 2 ? feature.tags : feature.commands;
                        const data = sub.readBytes()!;
                        for (let at = 0; at < data.length;) {
                            let value = 0,
                                shift = 1;
                            for (;;) {
                                const byte = data[at++]!;
                                value += (byte & 127) * shift;
                                if (byte < 128) break;
                                shift *= 128;
                            }
                            values.push(value);
                        }
                    } else sub.skip();
                }
                layer.features.push(feature);
            } else reader.skip();
        }
        layers.push(layer);
    }
    return layers;
}

/** Reads an archive as the format lays it out, following its directories: every tile it addresses, by id. */
function readArchive(bytes: Uint8Array) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const long = (at: number) => Number(view.getBigUint64(at, true));
    const header = {
        root: long(8),
        rootLength: long(16),
        metadata: long(24),
        metadataLength: long(32),
        leaves: long(40),
        leavesLength: long(48),
        data: long(56),
        addressed: long(72),
        entries: long(80),
        contents: long(88),
    };
    const directory = (offset: number, length: number) => {
        const raw = gunzipSync(bytes.subarray(offset, offset + length));
        let at = 0;
        const varint = () => {
            let value = 0,
                shift = 1;
            for (;;) {
                const byte = raw[at++]!;
                value += (byte & 127) * shift;
                if (byte < 128) return value;
                shift *= 128;
            }
        };
        const count = varint();
        const entries = Array.from({ length: count }, () => ({ id: 0, run: 0, length: 0, offset: 0 }));
        let id = 0;
        for (const entry of entries) entry.id = id += varint();
        for (const entry of entries) entry.run = varint();
        for (const entry of entries) entry.length = varint();
        entries.forEach((entry, index) => {
            const offsetPlusOne = varint();
            entry.offset =
                offsetPlusOne === 0 ? entries[index - 1]!.offset + entries[index - 1]!.length : offsetPlusOne - 1;
        });
        return entries;
    };
    const tiles = new Map<number, Uint8Array>();
    const walk = (offset: number, length: number): void => {
        for (const entry of directory(offset, length)) {
            if (entry.run === 0) walk(header.leaves + entry.offset, entry.length);
            else
                for (let run = 0; run < entry.run; run++)
                    tiles.set(
                        entry.id + run,
                        gunzipSync(
                            bytes.subarray(header.data + entry.offset, header.data + entry.offset + entry.length),
                        ),
                    );
        }
    };
    walk(header.root, header.rootLength);
    const metadata = JSON.parse(
        gunzipSync(bytes.subarray(header.metadata, header.metadata + header.metadataLength)).toString("utf8"),
    ) as unknown;
    return { header, tiles, metadata };
}

const square = (west: number, south: number, east: number, north: number): [number, number][] => [
    [west, south],
    [east, south],
    [east, north],
    [west, north],
    [west, south],
];

describe("Earth vector tiles", () => {
    it("encodes layers as a Mapbox Vector Tile", () => {
        const bytes = encodeVectorTile([
            {
                name: "countries",
                features: [
                    {
                        type: MvtGeometry.Polygon,
                        geometry: [
                            [
                                [0, 0],
                                [10, 0],
                                [10, 10],
                            ],
                        ],
                        properties: { ADMIN: "Bolivia", rank: 3 },
                    },
                ],
            },
            {
                name: "roads",
                extent: 1024,
                features: [
                    {
                        type: MvtGeometry.Line,
                        geometry: [
                            [
                                [-2, 5],
                                [3, 4],
                            ],
                        ],
                    },
                    { type: MvtGeometry.Line, geometry: [[[1, 1]]] },
                ],
            },
            { name: "empty", features: [] },
        ])!;
        const [countries, roads, ...others] = readTile(bytes);
        expect(others).toHaveLength(0);
        expect(countries).toMatchObject({ name: "countries", extent: 4096, version: 2, keys: ["ADMIN", "rank"] });
        // MoveTo(0,0), LineTo twice (+10,0) (0,+10), ClosePath.
        expect(countries!.features).toEqual([
            { type: 3, tags: [0, 0, 1, 1], commands: [9, 0, 0, 18, 20, 0, 0, 20, 15] },
        ]);
        // MoveTo(-2,5) zigzag 3,10; LineTo(+5,-1) zigzag 10,1. The line of one point is left out.
        expect(roads).toMatchObject({
            name: "roads",
            extent: 1024,
            features: [{ type: 2, tags: [], commands: [9, 3, 10, 10, 10, 1] }],
        });
        expect(encodeVectorTile([{ name: "empty", features: [] }])).toBeUndefined();
    });

    it("numbers the tiles along the Hilbert curve of each level", () => {
        expect(tileId(0, 0, 0)).toBe(0);
        expect([tileId(1, 0, 0), tileId(1, 0, 1), tileId(1, 1, 1), tileId(1, 1, 0)]).toEqual([1, 2, 3, 4]);
        expect(tileId(2, 0, 0)).toBe(5);
        expect(tileId(12, 3423, 1763)).toBe(19078479);
        const ids = new Set<number>();
        for (let x = 0; x < 16; x++) for (let y = 0; y < 16; y++) ids.add(tileId(4, x, y));
        expect([Math.min(...ids), Math.max(...ids), ids.size]).toEqual([85, 340, 256]);
        expect(() => tileId(2, 4, 0)).toThrow(RangeError);
    });

    it.each([
        [4, false],
        [8, true],
    ])("writes a PMTiles archive read back whole, to level %i", (maxZoom, leaves) => {
        const tiles: IPmTile[] = [];
        const sea = new TextEncoder().encode("sea");
        for (let z = 0; z <= maxZoom; z++)
            for (let x = 0; x < 2 ** z; x++)
                for (let y = 0; y < 2 ** z; y++)
                    if ((x + y) % 7 !== 3)
                        tiles.push({
                            z,
                            x,
                            y,
                            bytes:
                                (x * y) % 3 === 0
                                    ? sea
                                    : new TextEncoder().encode(`${z}/${x}/${y} ${"land ".repeat((x * 31 + y) % 40)}`),
                        });
        const written = writePmTiles(tiles, { bounds: [-180, -85, 180, 85], metadata: { name: "test" } });
        const { bytes } = written;
        expect(new TextDecoder().decode(bytes.subarray(0, 7))).toBe("PMTiles");
        expect([bytes[7], bytes[96], bytes[97], bytes[98], bytes[99], bytes[100], bytes[101]]).toEqual([
            3,
            1,
            2,
            2,
            1,
            0,
            maxZoom,
        ]);
        const archive = readArchive(bytes);
        expect(archive.header.root).toBe(127);
        expect(archive.header.root + archive.header.rootLength).toBeLessThanOrEqual(16384);
        expect(archive.header.leavesLength > 0).toBe(leaves);
        expect(archive.header.addressed).toBe(tiles.length);
        expect(archive.header.contents).toBe(written.contents);
        expect(written.contents).toBeLessThan(tiles.length);
        expect(archive.metadata).toEqual({ name: "test" });
        expect(archive.tiles.size).toBe(tiles.length);
        for (const tile of tiles)
            expect(archive.tiles.get(tileId(tile.z, tile.x, tile.y))).toEqual(Buffer.from(tile.bytes));
        expect(() => writePmTiles([tiles[0]!, tiles[0]!], { bounds: [0, 0, 1, 1], metadata: {} })).toThrow(/twice/);
    });

    it("cuts features into the tiles they reach, generalized for each level", () => {
        const layers: ISliceLayer[] = [
            {
                name: "countries",
                minZoom: 0,
                maxZoom: 3,
                // A country over the equator and the Greenwich meridian, with a hole, and an island too small to draw before level 3.
                features: [
                    {
                        type: "polygon",
                        paths: [square(-20, -20, 20, 20), square(-5, -5, 5, 5)],
                        properties: { ADMIN: "Squareland" },
                    },
                    { type: "polygon", paths: [square(100, 40, 100.2, 40.2)], properties: { ADMIN: "Islet" } },
                ],
            },
            {
                name: "roads",
                minZoom: 2,
                maxZoom: 3,
                features: [
                    {
                        type: "line",
                        paths: [
                            [
                                [-60, 10],
                                [0, 10.0001],
                                [60, 10],
                            ],
                        ],
                    },
                    {
                        type: "line",
                        paths: [
                            [
                                [-60, 30],
                                [60, 30],
                            ],
                        ],
                        minZoom: 3,
                    },
                ],
            },
        ];
        const tiles = new Map<string, IMvtLayer[]>();
        sliceLayers(layers, { onTile: (z, x, y, tile) => tiles.set(`${z}/${x}/${y}`, tile) });
        const layer = (key: string, name: string) => tiles.get(key)?.find((candidate) => candidate.name === name);
        const area = (ring: readonly (readonly [number, number])[]) =>
            ring.reduce((sum, [x, y], index) => sum + (ring.at(index - 1)![0] - x) * (y + ring.at(index - 1)![1]), 0);

        // Level 0: the country alone, its exterior clockwise on screen and its hole the other way.
        expect(tiles.get("0/0/0")!.map(({ name }) => name)).toEqual(["countries"]);
        const [country, ...rest] = layer("0/0/0", "countries")!.features;
        expect(rest).toHaveLength(0);
        expect(country!.properties).toEqual({ ADMIN: "Squareland" });
        expect(country!.geometry.map((ring) => ring.length)).toEqual([4, 4]);
        expect(area(country!.geometry[0]!)).toBeGreaterThan(0);
        expect(area(country!.geometry[1]!)).toBeLessThan(0);
        expect(Math.min(...country!.geometry[0]!.map(([x]) => x))).toBe(Math.round(4096 * (160 / 360)));

        // The islet comes in where it is large enough, and only in its own tile.
        expect(layer("2/3/1", "countries")).toBeUndefined();
        expect(layer("3/6/3", "countries")!.features.map(({ properties }) => properties!.ADMIN)).toEqual(["Islet"]);

        // Level 1: the four tiles around the origin share the country, each clipped to its margin of 128 units.
        for (const key of ["1/0/0", "1/1/0", "1/0/1", "1/1/1"]) {
            const part = layer(key, "countries")!.features[0]!;
            const xs = part.geometry.flat().map(([x]) => x),
                ys = part.geometry.flat().map(([, y]) => y);
            expect(Math.min(...xs, ...ys)).toBeGreaterThanOrEqual(-128);
            expect(Math.max(...xs, ...ys)).toBeLessThanOrEqual(4096 + 128);
            expect(area(part.geometry[0]!)).toBeGreaterThan(0);
        }
        expect(tiles.has("1/0/0") && !layer("1/0/0", "roads")).toBe(true);

        // Level 2: the first road, its middle vertex dropped as it moves the line by nothing; the second waits for level 3.
        const west = layer("2/1/1", "roads")!.features,
            east = layer("2/2/1", "roads")!.features;
        expect(west).toHaveLength(1);
        expect(east).toHaveLength(1);
        expect(west[0]!.geometry[0]!.at(-1)![0]).toBe(4096 + 128);
        expect(east[0]!.geometry[0]![0]![0]).toBe(-128);
        expect(east[0]!.geometry[0]).toHaveLength(2);
        // Both sides of the edge give the road the same height.
        expect(west[0]!.geometry[0]!.at(-1)![1]).toBe(east[0]!.geometry[0]![0]![1]);
        expect(layer("3/3/3", "roads")!.features).toHaveLength(2);
        expect(tiles.has("3/0/0")).toBe(false);
        expect(tiles.has("4/8/8")).toBe(false);
    });

    it("reads the lines and polygons of GeoJSON, with the properties kept", () => {
        const features = geoJsonFeatures(
            {
                features: [
                    {
                        properties: { ADMIN: "A", POP: 5, scalerank: 6 },
                        geometry: {
                            type: "MultiPolygon",
                            coordinates: [[square(0, 0, 1, 1)], [square(2, 2, 3, 3), square(2.2, 2.2, 2.4, 2.4)]],
                        },
                    },
                    {
                        properties: null,
                        geometry: {
                            type: "MultiLineString",
                            coordinates: [
                                [
                                    [0, 0],
                                    [1, 1],
                                ],
                                [
                                    [2, 2],
                                    [3, 3],
                                ],
                            ],
                        },
                    },
                    { properties: { ADMIN: "none" }, geometry: null },
                    { properties: { ADMIN: "point" }, geometry: { type: "Point", coordinates: [0, 0] } },
                ],
            },
            { fields: ["ADMIN", "scalerank"], featureMinZoom: (properties) => Number(properties.scalerank ?? 2) },
        );
        expect(
            features.map(({ type, paths, properties, minZoom }) => [type, paths.length, properties, minZoom]),
        ).toEqual([
            ["polygon", 1, { ADMIN: "A", scalerank: 6 }, 6],
            ["polygon", 2, { ADMIN: "A", scalerank: 6 }, 6],
            ["line", 2, {}, 2],
        ]);
    });

    it("indexes the countries, one entry for each with the bounds of all its parts", () => {
        const part = (west: number, south: number, properties: Record<string, unknown>) => ({
            properties,
            geometry: {
                type: "Polygon",
                coordinates: [
                    [
                        [west, south],
                        [west + 2, south],
                        [west + 2, south + 1],
                        [west, south],
                    ],
                ],
            },
        });
        const zed = { ADMIN: "Zed", NAME: "Zed", ISO_A3: "ZED", CONTINENT: "Asia" };
        expect(
            countryIndex({
                features: [
                    part(10, 20, zed),
                    part(-5.123456, 30, { ADMIN: "Aland", NAME: "Aland", ISO_A3: "-99", CONTINENT: "Europe", POP: 3 }),
                    part(40, -3, zed),
                    part(2, 46, {
                        ADMIN: "France",
                        NAME: "France",
                        ISO_A3: "-99",
                        ISO_A3_EH: "FRA",
                        CONTINENT: "Europe",
                    }),
                    { properties: { ADMIN: "Nowhere" }, geometry: null },
                    { properties: null, geometry: { type: "Point", coordinates: [0, 0] } },
                ],
            }),
        ).toEqual([
            { ADMIN: "Aland", NAME: "Aland", ISO_A3: "-99", CONTINENT: "Europe", bounds: [-5.1235, 30, -3.1235, 31] },
            { ADMIN: "France", NAME: "France", ISO_A3: "FRA", CONTINENT: "Europe", bounds: [2, 46, 4, 47] },
            { ADMIN: "Zed", NAME: "Zed", ISO_A3: "ZED", CONTINENT: "Asia", bounds: [10, -3, 42, 21] },
        ]);
        // The tiles carry the same corrected code; a code Natural Earth gives is kept, and what has none stays -99.
        const [france] = geoJsonFeatures(
            { features: [part(2, 46, { ADMIN: "France", ISO_A3: "-99", ISO_A3_EH: "FRA" })] },
            { fields: ["ADMIN", "ISO_A3"], properties: countryProperties },
        );
        expect(france!.properties).toEqual({ ADMIN: "France", ISO_A3: "FRA" });
        expect(countryProperties({ ISO_A3: "BOL", ISO_A3_EH: "XXX" }).ISO_A3).toBe("BOL");
        expect(countryProperties({ ISO_A3: "-99", ISO_A3_EH: "-99" }).ISO_A3).toBe("-99");
    });

    it("serves a vector archive by ranges", async () => {
        expect(byteRange(undefined, 100)).toBeUndefined();
        expect(byteRange("bytes=0-15", 100)).toEqual({ first: 0, last: 15 });
        expect(byteRange("bytes=90-", 100)).toEqual({ first: 90, last: 99 });
        expect(byteRange("bytes=90-500", 100)).toEqual({ first: 90, last: 99 });
        expect(byteRange("bytes=-10", 100)).toEqual({ first: 90, last: 99 });
        expect(byteRange("bytes=100-", 100)).toBeNull();
        expect(byteRange("bytes=0-1,5-6", 100)).toBeNull();

        const root = await mkdtemp(join(tmpdir(), "earth-vectors-"));
        const server = await (async () => {
            await mkdir(join(root, "catalog"), { recursive: true });
            await mkdir(join(root, "datasets/earth/vectors-abc"), { recursive: true });
            await writeFile(
                join(root, "catalog/latest-vectors.json"),
                JSON.stringify({ directory: "datasets/earth/vectors-abc", revision: "abc" }),
            );
            await writeFile(
                join(root, "datasets/earth/vectors-abc/natural-earth.pmtiles"),
                Uint8Array.from({ length: 1000 }, (_, index) => index % 251),
            );
            await writeFile(join(root, "datasets/earth/vectors-abc/vectors.json"), JSON.stringify({ revision: "abc" }));
            return serveEarth(root, 0);
        })();
        try {
            const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/earth/`;
            const part = await fetch(`${base}vectors/natural-earth.pmtiles`, { headers: { Range: "bytes=250-259" } });
            expect(part.status).toBe(206);
            expect(part.headers.get("content-range")).toBe("bytes 250-259/1000");
            expect(part.headers.get("access-control-allow-origin")).toBe("*");
            expect([...new Uint8Array(await part.arrayBuffer())]).toEqual([250, 0, 1, 2, 3, 4, 5, 6, 7, 8]);
            const whole = await fetch(`${base}vectors-abc/natural-earth.pmtiles`);
            expect([whole.status, whole.headers.get("accept-ranges"), (await whole.arrayBuffer()).byteLength]).toEqual([
                200,
                "bytes",
                1000,
            ]);
            expect(
                (await fetch(`${base}vectors/natural-earth.pmtiles`, { headers: { Range: "bytes=2000-" } })).status,
            ).toBe(416);
            expect(await (await fetch(`${base}vectors/vectors.json`)).json()).toEqual({ revision: "abc" });
            expect((await fetch(`${base}vectors/../../catalog/latest-vectors.json`)).status).toBe(404);
        } finally {
            await new Promise((done) => server.close(done));
            await rm(root, { recursive: true, force: true });
        }
    });

    it("lists the objects of a publication, the pointer last, and refuses an archive that is not the one described", async () => {
        const root = await mkdtemp(join(tmpdir(), "earth-vectors-publish-"));
        try {
            const revision = "0123456789ab";
            const directory = `datasets/earth/vectors-${revision}`;
            const archive = new Uint8Array([80, 77, 84, 105, 108, 101, 115, 3]);
            await mkdir(join(root, directory), { recursive: true });
            await mkdir(join(root, "catalog"), { recursive: true });
            await writeFile(join(root, directory, "natural-earth.pmtiles"), archive);
            const describe = (sha256: string) =>
                writeFile(
                    join(root, directory, "vectors.json"),
                    JSON.stringify({
                        scheme: "spacexr-vector-tiles/v1",
                        archive: "natural-earth.pmtiles",
                        revision,
                        sha256,
                    }),
                );
            await describe(createHash("sha256").update(archive).digest("hex"));
            await writeFile(join(root, "catalog/latest-vectors.json"), JSON.stringify({ directory, revision }));

            const publication = await publishVectors(root, { dryRun: true });
            expect(publication.revision).toBe(revision);
            expect(publication.objects.map(({ key, cacheControl }) => [key, cacheControl])).toEqual([
                [`vectors/earth/${directory}/natural-earth.pmtiles`, "public, max-age=31536000, immutable"],
                [`vectors/earth/${directory}/vectors.json`, "public, max-age=31536000, immutable"],
                ["vectors/earth/catalog/latest-vectors.json", "public, max-age=60"],
            ]);
            expect(publication.objects[0]!.bytes).toBe(archive.length);

            // A revision with an index of its countries publishes it before the pointer.
            const hash = createHash("sha256").update(archive).digest("hex");
            await writeFile(
                join(root, directory, "vectors.json"),
                JSON.stringify({
                    scheme: "spacexr-vector-tiles/v1",
                    archive: "natural-earth.pmtiles",
                    index: "countries.json",
                    revision,
                    sha256: hash,
                }),
            );
            await writeFile(join(root, directory, "countries.json"), JSON.stringify({ revision, countries: [] }));
            expect((await collectVectorPublication(root)).objects.map(({ key }) => key)).toEqual([
                `vectors/earth/${directory}/natural-earth.pmtiles`,
                `vectors/earth/${directory}/vectors.json`,
                `vectors/earth/${directory}/countries.json`,
                "vectors/earth/catalog/latest-vectors.json",
            ]);

            await describe("0".repeat(64));
            await expect(collectVectorPublication(root)).rejects.toThrow("does not match its descriptor");
            await writeFile(
                join(root, "catalog/latest-vectors.json"),
                JSON.stringify({ directory: "datasets/moon", revision }),
            );
            await expect(collectVectorPublication(root)).rejects.toThrow("pointer is invalid");
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});
