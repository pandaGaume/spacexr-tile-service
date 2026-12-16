import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkDescriptor, findTiles, rewriteTiles, tileStatistics } from "../tools/mcp/descriptor";
import { createDatasetHandler } from "../tools/mcp/http";
import { DatasetError, DatasetRegistry, inspectDataset } from "../tools/mcp/registry";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const cube = {
    scheme: "spacexr-cube-equiangular/v1",
    body: "moon",
    frame: "IAU_MOON",
    referenceRadii: [1737400, 1737400, 1737400],
    content: "imagery",
    encoding: "webp",
    tileSize: 256,
    minLOD: 0,
    maxLOD: 1,
    subtrees: [],
    tiles: "./imagery/{face}/{z}/{x}/{y}.webp",
};

const mercator = {
    scheme: "spacexr-web-mercator/v1",
    body: "earth",
    referenceRadii: [6378137, 6378137, 6356752.314245],
    content: "imagery",
    encoding: "png",
    tileSize: 256,
    minLOD: 1,
    maxLOD: 2,
    bounds: { west: -180, south: -85.05, east: 180, north: 85.05 },
    tiles: "./{z}/{x}/{y}.png",
    attribution: "Test tiles",
};

let folder: string;

async function tile(path: string, bytes: Buffer = PNG): Promise<void> {
    await mkdir(join(folder, path, ".."), { recursive: true });
    await writeFile(join(folder, path), bytes);
}

beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "spacexr-mcp-"));
});
afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
});

describe("tile descriptor check", () => {
    it("accepts the cube and Web Mercator schemes", () => {
        expect(checkDescriptor(cube).errors).toEqual([]);
        expect(checkDescriptor(mercator).errors).toEqual([]);
        expect(checkDescriptor({ ...mercator, content: "normals" }).warnings).toEqual([]);
    });

    it("refuses missing or malformed fields with a message per field", () => {
        const { errors, descriptor } = checkDescriptor({
            content: "imagery",
            tiles: "./{z}/{x}.png",
            minLOD: 1.5,
            maxLOD: 0,
        });
        expect(descriptor).toBeUndefined();
        expect(errors.join("\n")).toMatch(/scheme/u);
        expect(errors.join("\n")).toMatch(/minLOD/u);
        expect(errors.join("\n")).toMatch(/\{x\} and \{y\}/u);
        expect(checkDescriptor({ ...mercator, minLOD: 3 }).errors.join()).toMatch(/greater than/u);
        expect(checkDescriptor({ ...mercator, bounds: { west: 0 } }).errors.join()).toMatch(/bounds/u);
        expect(checkDescriptor([]).errors).toHaveLength(1);
    });

    it("refuses templates that leave the folder", () => {
        expect(checkDescriptor({ ...mercator, tiles: "https://tiles.example/{z}/{x}/{y}.png" }).errors.join()).toMatch(
            /relative/u,
        );
        expect(checkDescriptor({ ...mercator, tiles: "/{z}/{x}/{y}.png" }).errors.join()).toMatch(/relative/u);
        expect(checkDescriptor({ ...mercator, tiles: "../{z}/{x}/{y}.png" }).errors.join()).toMatch(/\.\./u);
    });
});

describe("tile URL rewriting", () => {
    it("makes a relative template absolute and keeps every other field", () => {
        const rewritten = rewriteTiles(cube, "http://127.0.0.1:8795/datasets/moon-test/");
        expect(rewritten.tiles).toBe("http://127.0.0.1:8795/datasets/moon-test/imagery/{face}/{z}/{x}/{y}.webp");
        expect(rewritten.subtrees).toBe(cube.subtrees);
        expect(cube.tiles).toBe("./imagery/{face}/{z}/{x}/{y}.webp");
        expect(rewriteTiles({ tiles: "{z}/{x}/{y}.png" }, "http://host/d").tiles).toBe("http://host/d/{z}/{x}/{y}.png");
    });
});

describe("tile scan", () => {
    it("walks the folder along the template", async () => {
        await tile("1/0/0.png");
        await tile("1/1/1.png");
        await tile("2/3/1.png", Buffer.alloc(100));
        await tile("2/notes.txt");
        expect((await findTiles(folder, mercator.tiles, { level: 1 })).map((t) => t.path)).toEqual([
            "1/0/0.png",
            "1/1/1.png",
        ]);
        expect(await findTiles(folder, mercator.tiles, { level: 5 })).toEqual([]);
        const statistics = await tileStatistics(folder, mercator.tiles);
        expect(statistics.levels).toEqual({ "1": { tiles: 2, bytes: 16 }, "2": { tiles: 1, bytes: 100 } });
        expect(statistics.bytes).toBe(116);
    });

    it("reads the level from a cube template with a face segment", async () => {
        await tile("imagery/0/0/0/0.webp");
        await tile("imagery/5/1/1/0.webp");
        const statistics = await tileStatistics(folder, cube.tiles);
        expect(statistics.levels).toEqual({ "0": { tiles: 1, bytes: 8 }, "1": { tiles: 1, bytes: 8 } });
    });
});

describe("dataset registration", () => {
    it("finds the descriptors, checks the minLOD tile and returns the entry", async () => {
        await writeFile(join(folder, "imagery.json"), JSON.stringify(mercator));
        await tile("1/0/0.png");
        const now = new Date("2026-11-18T00:00:00Z");
        const { entry, warnings } = await inspectDataset({ id: "earth-test", folder }, now);
        expect(entry).toEqual({
            id: "earth-test",
            title: "earth-test",
            folder,
            descriptors: { imagery: "imagery.json" },
            registeredAt: now.toISOString(),
        });
        expect(warnings).toEqual([]);
    });

    it("finds a descriptor under another name by its content", async () => {
        await writeFile(join(folder, "dem.json"), JSON.stringify({ ...mercator, content: "elevation" }));
        await writeFile(join(folder, "other.json"), "{}");
        await tile("1/0/0.png");
        const { entry } = await inspectDataset({ id: "dem", folder });
        expect(entry.descriptors).toEqual({ elevation: "dem.json" });
    });

    it("refuses with actionable messages", async () => {
        await expect(inspectDataset({ id: "Bad Id", folder })).rejects.toThrow(/dataset id/u);
        await expect(inspectDataset({ id: "a", folder: "relative/path" })).rejects.toThrow(/absolute/u);
        await expect(inspectDataset({ id: "a", folder: join(folder, "missing") })).rejects.toThrow(/does not exist/u);
        await expect(inspectDataset({ id: "a", folder })).rejects.toThrow(/no descriptor/u);
        await writeFile(join(folder, "imagery.json"), JSON.stringify(mercator));
        await expect(inspectDataset({ id: "a", folder })).rejects.toThrow(/no tile of level minLOD 1/u);
        await writeFile(join(folder, "imagery.json"), "{ not json");
        await expect(inspectDataset({ id: "a", folder })).rejects.toBeInstanceOf(DatasetError);
    });

    it("persists entries, replaces an id and removes it", async () => {
        const path = join(folder, "state", "registry.json");
        const registry = await DatasetRegistry.open(path);
        const entry = { id: "a", title: "A", folder, descriptors: { imagery: "imagery.json" }, registeredAt: "x" };
        await registry.put(entry);
        await registry.put({ ...entry, title: "A2" });
        const reopened = await DatasetRegistry.open(path);
        expect(reopened.list()).toEqual([{ ...entry, title: "A2" }]);
        expect(JSON.parse(await readFile(path, "utf8")).datasets).toHaveLength(1);
        expect(await reopened.remove("a")).toBe(true);
        expect(await reopened.remove("a")).toBe(false);
        expect((await DatasetRegistry.open(path)).list()).toEqual([]);
    });
});

describe("dataset HTTP handler", () => {
    let server: Server;
    let base: string;

    beforeEach(async () => {
        await writeFile(join(folder, "imagery.json"), JSON.stringify(mercator));
        await tile("1/0/0.png");
        await writeFile(join(folder, "secret.txt"), "private");
        const registry = await DatasetRegistry.open(join(folder, "registry.json"));
        await registry.put((await inspectDataset({ id: "earth", folder })).entry);
        const handler = createDatasetHandler(registry, "http://unused");
        server = createServer((request, response) => {
            if (!handler(request, response)) response.writeHead(418).end();
        });
        await new Promise<void>((accept) => server.listen(0, "127.0.0.1", accept));
        const address = server.address();
        base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    });
    afterEach(async () => {
        await new Promise((accept) => server.close(accept));
    });

    it("serves the descriptor with absolute tile URLs and streams tiles", async () => {
        const descriptor = await fetch(`${base}/datasets/earth/imagery.json`);
        expect(descriptor.headers.get("access-control-allow-origin")).toBe("*");
        expect((await descriptor.json()).tiles).toBe(`${base}/datasets/earth/{z}/{x}/{y}.png`);
        const found = await fetch(`${base}/datasets/earth/1/0/0.png`);
        expect(found.status).toBe(200);
        expect(found.headers.get("content-type")).toBe("image/png");
        expect(found.headers.get("cache-control")).toMatch(/max-age/u);
        expect(Buffer.from(await found.arrayBuffer())).toEqual(PNG);
        const again = await fetch(`${base}/datasets/earth/1/0/0.png`, {
            headers: { "If-None-Match": found.headers.get("etag")! },
        });
        expect(again.status).toBe(304);
    });

    it("answers 404 for missing tiles, unknown sets, private files and escapes", async () => {
        expect((await fetch(`${base}/datasets/earth/1/9/9.png`)).status).toBe(404);
        expect((await fetch(`${base}/datasets/nothing/1/0/0.png`)).status).toBe(404);
        expect((await fetch(`${base}/datasets/earth/secret.txt`)).status).toBe(404);
        expect((await fetch(`${base}/datasets/earth/..%2Fregistry.json`)).status).toBe(404);
        expect((await fetch(`${base}/other`)).status).toBe(418);
        const list = await (await fetch(`${base}/datasets`)).json();
        expect(list.datasets[0].descriptors.imagery).toBe(`${base}/datasets/earth/imagery.json`);
    });

    it("serves under a path named at launch", async () => {
        const registry = await DatasetRegistry.open(join(folder, "registry.json"));
        const handler = createDatasetHandler(registry, "http://unused", "layers");
        const named = createServer((request, response) => {
            if (!handler(request, response)) response.writeHead(418).end();
        });
        await new Promise<void>((accept) => named.listen(0, "127.0.0.1", accept));
        const address = named.address();
        const root = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
        try {
            const descriptor = await (await fetch(`${root}/layers/earth/imagery.json`)).json();
            expect(descriptor.tiles).toBe(`${root}/layers/earth/{z}/{x}/{y}.png`);
            expect((await fetch(`${root}/layers/earth/1/0/0.png`)).status).toBe(200);
            expect((await fetch(`${root}/datasets/earth/1/0/0.png`)).status).toBe(418);
            const list = await (await fetch(`${root}/layers`)).json();
            expect(list.datasets[0].descriptors.imagery).toBe(`${root}/layers/earth/imagery.json`);
        } finally {
            await new Promise((accept) => named.close(accept));
        }
    });
});
