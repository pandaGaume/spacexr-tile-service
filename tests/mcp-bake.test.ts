import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseWebMercatorDataset } from "@spacexr/tiles";
import { writeArrayBuffer } from "geotiff";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BakeJobs, type IBakeJobView } from "../tools/mcp/bake-jobs";
import type { IBakeRequest } from "../tools/mcp/bake-request";
import { TileServiceBehavior } from "../tools/mcp/behavior";
import { DatasetRegistry } from "../tools/mcp/registry";
import type { ITilesetEntry } from "../tools/mcp/tileset";

/** Two squares of about 5 km side by side, west a lease and east a claim, a road across them and a sample. */
const square = (west: number, east: number): number[][][] => [
    [
        [west, 60.95],
        [east, 60.95],
        [east, 61.0],
        [west, 61.0],
        [west, 60.95],
    ],
];
const feature = (type: string, coordinates: unknown, kind: string): unknown => ({
    type: "Feature",
    geometry: { type, coordinates },
    properties: { kind },
});
const GEOJSON = JSON.stringify({
    type: "FeatureCollection",
    features: [
        feature("Polygon", square(17.0, 17.1), "lease"),
        feature("Polygon", square(17.1, 17.2), "claim"),
        feature(
            "LineString",
            [
                [17.0, 60.975],
                [17.2, 60.975],
            ],
            "road",
        ),
        feature("Point", [17.15, 60.98], "sample"),
    ],
});

let base: string;
let entry: ITilesetEntry;

const file = async (path: string, data: string | Buffer): Promise<void> => {
    await mkdir(dirname(join(entry.folder, path)), { recursive: true });
    await writeFile(join(entry.folder, path), data);
};
const request = (overrides: Partial<IBakeRequest> = {}): IBakeRequest => ({
    tileset: "bergby",
    id: "drape-1",
    source: { kind: "vector", path: "sources/tenements.geojson" },
    finest: 12,
    attribution: "Data © NordX",
    ...overrides,
});
const bake = async (overrides: Partial<IBakeRequest> = {}): Promise<IBakeJobView> => {
    const jobs = new BakeJobs();
    return jobs.settled((await jobs.start(entry, request(overrides))).id);
};
/** The files of a folder and below, by path with forward slashes. */
async function tree(folder: string): Promise<string[]> {
    const entries = await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => []);
    return entries
        .filter((item) => item.isFile())
        .map((item) =>
            join(item.parentPath, item.name)
                .slice(folder.length + 1)
                .replaceAll("\\", "/"),
        )
        .sort();
}
const layers = (): string => join(entry.folder, "contents", "tiles");
const layer = (): string => join(layers(), "drape-1");
async function pixels(path: string): Promise<{ data: Buffer; channels: number }> {
    const { data, info } = await sharp(path).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    return { data, channels: info.channels };
}

beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "mcp-bake-"));
    entry = {
        id: "bergby",
        title: "Bergby",
        folder: join(base, "bergby"),
        root: "tileset.json",
        imagery: [],
        registeredAt: new Date(0).toISOString(),
    };
    await file("tileset.json", "{}");
    await file("sources/tenements.geojson", GEOJSON);
});
afterEach(() => rm(base, { recursive: true, force: true }));

describe("bake_layer", () => {
    it("bakes a layer of one point or of points side by side, whole or filtered, with its whole marker", async () => {
        const collection = (features: unknown[]): string => JSON.stringify({ type: "FeatureCollection", features });
        const collar = feature("Point", [17.15, 60.98], "collar");
        await file("sources/one.geojson", collection([collar]));
        await file("sources/two.geojson", collection([collar, feature("Point", [17.1501, 60.9801], "other")]));
        const style = { color: "#ff0000", width: 2, fillOpacity: 0.25, radius: 8 };
        const finest = 16;
        /** The painted pixels of the finest level, and the middle of them on the map, in pixels. */
        const marker = async (id: string): Promise<{ count: number; x: number; y: number }> => {
            const folder = join(entry.folder, "contents/tiles", id);
            let [count, x, y] = [0, 0, 0];
            for (const path of (await tree(folder)).filter((name) => name.startsWith(`${finest}/`))) {
                const [, column, row] = path.split(/[/.]/u).map(Number);
                const { data, info } = await sharp(join(folder, path))
                    .ensureAlpha()
                    .raw()
                    .toBuffer({ resolveWithObject: true });
                for (let i = 0; i < info.width * info.height; i++)
                    if (data[i * 4 + 3]! > 0) {
                        count++;
                        x += column! * 256 + (i % 256) + 0.5;
                        y += row! * 256 + Math.floor(i / 256) + 0.5;
                    }
            }
            return { count, x: x / count, y: y / count };
        };
        const n = 256 * 2 ** finest;
        const phi = (60.98 * Math.PI) / 180;
        const [x, y] = [((17.15 + 180) / 360) * n, ((1 - Math.asinh(Math.tan(phi)) / Math.PI) / 2) * n];
        for (const [id, overrides] of [
            ["alone", { source: { kind: "vector", path: "sources/one.geojson" } }],
            ["close", { source: { kind: "vector", path: "sources/two.geojson" } }],
            [
                "filtered",
                {
                    source: { kind: "vector", path: "sources/two.geojson" },
                    filter: { field: "kind", values: ["collar"] },
                },
            ],
        ] as [string, Partial<IBakeRequest>][]) {
            const job = await bake({ id, style, finest, ...overrides });
            expect(job.status, job.error).toBe("completed");
            const painted = await marker(id);
            // The two points are 10 m apart, about 8 pixels.
            const apart = id === "close" ? 8 : 1;
            expect(Math.abs(painted.x - x)).toBeLessThan(apart);
            expect(Math.abs(painted.y - y)).toBeLessThan(apart);
            // A disc of 8 pixels of radius and its outline, or two that overlap.
            expect(painted.count).toBeGreaterThan(Math.PI * 8 ** 2);
            expect(painted.count).toBeLessThan(Math.PI * 10 ** 2 * (id === "close" ? 2 : 1));
        }
    });

    it("bakes a vector into its tiles and its descriptor", async () => {
        const job = await bake({ extras: { geomodels: { revision: "r1" } } });
        expect(job.error).toBeUndefined();
        expect(job.status).toBe("completed");
        expect(job.progress).toMatchObject({ phase: "done", done: job.progress.total });
        const result = job.result!;
        expect(result.path).toBe("contents/tiles/drape-1");
        expect(result.maxLOD).toBe(12);
        expect(result.written + result.empty).toBe(job.progress.total);
        const files = await tree(layer());
        expect(files).toContain("imagery.json");
        expect(files.filter((path) => /^\d+\/\d+\/\d+\.png$/u.test(path))).toHaveLength(result.written);
        expect(files).toHaveLength(result.written + 1);
        const descriptor = JSON.parse(await readFile(join(layer(), "imagery.json"), "utf8"));
        const dataset = parseWebMercatorDataset(descriptor);
        expect(dataset).toMatchObject({ tiles: "./{z}/{x}/{y}.png", minLOD: result.minLOD, maxLOD: 12 });
        expect(descriptor.extras).toEqual({ geomodels: { revision: "r1" } });
        expect(await readdir(layers())).toEqual(["drape-1"]);
    });

    it("paints the classes of a field and bakes only the features a filter shows", async () => {
        const style = { color: "#ff0000", width: 0, fillOpacity: 1, radius: 4 };
        const whole = await bake({ style });
        const job = await bake({ style, filter: { field: "kind", values: ["lease"] } });
        expect(job.status).toBe("completed");
        expect(job.result!.bounds).toEqual({ west: 17.0, south: 60.95, east: 17.1, north: 61.0 });
        expect(job.result!.written).toBeLessThan(whole.result!.written);
        for (const path of (await tree(layer())).filter((item) => item.endsWith(".png"))) {
            const { data } = await pixels(join(layer(), path));
            for (let i = 0; i < data.length; i += 4)
                if (data[i + 3]! > 0 && (data[i]! < 250 || data[i + 1]! > 0)) throw new Error(`${path}: not red`);
        }
    });

    it("bakes a GeoTIFF in its reference system, no deeper than its pixels, nothing where it has no data", async () => {
        // 64 x 64 pixels of 100 m in SWEREF99 TM, the left half without data.
        const size = 64;
        const values = new Uint8Array(size * size).map((_, index) => (index % size < size / 2 ? 0 : 200));
        const tiff = await writeArrayBuffer(values, {
            width: size,
            height: size,
            ModelPixelScale: [100, 100, 0],
            ModelTiepoint: [0, 0, 0, 615000, 6768400, 0],
            GTModelTypeGeoKey: 1,
            GTRasterTypeGeoKey: 1,
            ProjectedCSTypeGeoKey: 3006,
            GDAL_NODATA: "0",
        } as never);
        await file("sources/dem.tif", Buffer.from(tiff as ArrayBuffer));
        const job = await bake({ source: { kind: "raster", path: "sources/dem.tif", crs: "EPSG:3006" }, finest: 17 });
        expect(job.error).toBeUndefined();
        expect(job.result!.maxLOD).toBeLessThan(13);
        expect(job.result!.written).toBeGreaterThan(0);
        let shown = 0;
        let hidden = 0;
        for (const path of (await tree(layer())).filter((item) => item.startsWith(`${job.result!.maxLOD}/`))) {
            const { data } = await pixels(join(layer(), path));
            for (let i = 3; i < data.length; i += 4)
                if (data[i]) shown++;
                else hidden++;
        }
        expect(shown).toBeGreaterThan(0);
        expect(hidden).toBeGreaterThan(shown);
    });

    it("takes the place of the last bake, its old tiles gone", async () => {
        await file("contents/tiles/drape-1/3/0/0.png", "old");
        expect((await bake()).status).toBe("completed");
        expect(await tree(layer())).not.toContain("3/0/0.png");
        expect(await readdir(layers())).toEqual(["drape-1"]);
    });

    it("leaves the last bake as it was when it fails, and says why", async () => {
        await file("contents/tiles/drape-1/3/0/0.png", "old");
        await file("sources/broken.geojson", "{");
        const job = await bake({ source: { kind: "vector", path: "sources/broken.geojson" } });
        expect(job.status).toBe("failed");
        expect(job.error).toMatch(/vector file cannot be read/u);
        expect(await tree(layers())).toEqual(["drape-1/3/0/0.png"]);
        const unknown = await bake({ source: { kind: "vector", path: "sources/tenements.geojson", crs: "EPSG:3021" } });
        expect(unknown.error).toMatch(/datum/iu);
    });

    it("leaves the last bake as it was when it is cancelled", async () => {
        await file("contents/tiles/drape-1/3/0/0.png", "old");
        const jobs = new BakeJobs();
        const { id } = await jobs.start(entry, request({ finest: 18 }));
        while (jobs.status(id).progress.done === 0 && jobs.status(id).status === "running")
            await new Promise((accept) => setTimeout(accept, 10));
        jobs.cancel(id);
        const job = await jobs.settled(id);
        expect(job.status).toBe("cancelled");
        expect(job.progress.done).toBeLessThan(job.progress.total);
        expect(await tree(layers())).toEqual(["drape-1/3/0/0.png"]);
    });

    it("bakes one layer at a time, and refuses a second bake of the same one", async () => {
        const jobs = new BakeJobs();
        const first = await jobs.start(entry, request());
        await expect(jobs.start(entry, request())).rejects.toThrow(/is writing contents\/tiles\/drape-1/u);
        const second = await jobs.start(entry, request({ id: "drape-2" }));
        expect(jobs.status(second.id).progress.phase).toBe("waiting");
        expect((await jobs.settled(second.id)).status).toBe("completed");
        expect(jobs.status(first.id).status).toBe("completed");
    });

    it("refuses what it cannot bake before writing anything", async () => {
        const refused = async (overrides: Partial<IBakeRequest>, message: RegExp): Promise<void> => {
            await expect(new BakeJobs().start(entry, request(overrides))).rejects.toThrow(message);
        };
        const vector = (path: string) => ({ kind: "vector", path }) as const;
        await writeFile(join(base, "outside.geojson"), GEOJSON);
        await refused({ id: "../drape" }, /`id`/u);
        await refused({ id: ".baking-drape" }, /`id`/u);
        await refused({ source: vector("../outside.geojson") }, /inside the folder/u);
        await refused({ source: vector(join(base, "outside.geojson")) }, /not absolute/u);
        await refused({ source: vector("sources/none.geojson") }, /was not found/u);
        await refused({ source: vector("tileset.txt") }, /must be a .shp/u);
        await refused({ source: { kind: "raster", path: "sources/tenements.geojson" } }, /GeoTIFF/u);
        await refused({ project: "nowhere" }, /not a folder/u);
        await refused({ finest: 40 }, /`finest`/u);
        await refused({ attribution: " " }, /`attribution`/u);
        await refused({ style: { color: "red", width: 1, fillOpacity: 1, radius: 1 } }, /`style`/u);
        await refused({ filter: { field: "kind" } as never }, /`filter`/u);
        expect(await tree(layers())).toEqual([]);
    });

    it("refuses a folder that is not the one the caller has open", async () => {
        const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
        await file("contents/tiles/.witness", "one");
        const witness = { path: "contents/tiles/.witness", sha256: sha256("other") };
        await expect(new BakeJobs().start(entry, request({ witness }))).rejects.toThrow(/not the one the caller/u);
        expect((await bake({ witness: { ...witness, sha256: sha256("one") } })).status).toBe("completed");
    });

    it("is a tool of the service, its job followed and stopped by the tools of the jobs", async () => {
        const registry = await DatasetRegistry.open(join(base, "registry.json"));
        await registry.putTileset(entry);
        const bakes = new BakeJobs();
        const behavior = new TileServiceBehavior({
            registry,
            baseUrl: "http://127.0.0.1:1",
            slot: "tiles",
            broker: "ws://127.0.0.1:1",
            builtins: [],
            bakes,
        });
        expect(behavior.getTools().map((tool) => tool.name)).toContain("bake_layer");
        const call = async (name: string, args: Record<string, unknown>): Promise<{ job: IBakeJobView }> => {
            const answer = await behavior.executeToolAsync("", name, args);
            return answer!.structuredContent as unknown as { job: IBakeJobView };
        };
        const { job } = await call("bake_layer", request() as unknown as Record<string, unknown>);
        expect(job.status).toBe("running");
        await bakes.settled(job.id);
        expect((await call("job_status", { jobId: job.id })).job.status).toBe("completed");
        expect((await call("cancel_job", { jobId: job.id })).job.status).toBe("completed");
    });
});
