import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TileServiceBehavior } from "../tools/mcp/behavior";
import { checkPathSegment, createTilesetHandler } from "../tools/mcp/http";
import { DatasetError, DatasetRegistry } from "../tools/mcp/registry";
import {
    checkRelativePath,
    externalTilesetUris,
    inspectTileset,
    isInside,
    tilesetUrls,
    type ITilesetEntry,
} from "../tools/mcp/tileset";

const GLB = Buffer.from("glTF\u0002\u0000\u0000\u0000", "binary");

/** A 3D Tiles 1.1 tileset whose root has one glb and, optionally, external child tilesets. */
const tileset = (...children: string[]) => ({
    asset: { version: "1.1" },
    geometricError: 100,
    root: {
        boundingVolume: { box: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1] },
        geometricError: 10,
        refine: "ADD",
        content: { uri: "model.glb" },
        children: children.map((uri) => ({
            boundingVolume: { box: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1] },
            geometricError: 5,
            content: { uri },
        })),
    },
});

const mercator = {
    scheme: "spacexr-web-mercator/v1",
    content: "imagery",
    minLOD: 1,
    maxLOD: 2,
    tiles: "./ortho/{z}/{x}/{y}.png",
};

let folder: string;

async function file(path: string, body: string | Buffer): Promise<void> {
    await mkdir(join(folder, path, ".."), { recursive: true });
    await writeFile(join(folder, path), body);
}

/**
 * Two projects under one workspace: `nordx` links its sub-project `nordx/portfolio` and its sibling `south` by
 * relative URIs climbing out of `tiles/3d`.
 */
async function workspace(): Promise<void> {
    await file(
        "nordx/tiles/3d/tileset.json",
        JSON.stringify(tileset("../../portfolio/tiles/3d/tileset.json", "../../../south/tiles/3d/tileset.json")),
    );
    await file("nordx/tiles/3d/model.glb", GLB);
    await file("nordx/portfolio/tiles/3d/tileset.json", JSON.stringify(tileset()));
    await file("nordx/portfolio/tiles/3d/model.glb", GLB);
    await file("south/tiles/3d/tileset.json", JSON.stringify(tileset()));
    await file("south/tiles/3d/model.glb", GLB);
    await file("nordx/tiles/2d/ortho.json", JSON.stringify(mercator));
    await file("nordx/tiles/2d/ortho/1/0/0.png", Buffer.from([0x89, 0x50]));
}

beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "spacexr-tilesets-"));
});
afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
});

describe("tileset paths", () => {
    it("keeps relative paths inside the folder", () => {
        expect(checkRelativePath("./tiles\\3d/tileset.json", "root")).toBe("tiles/3d/tileset.json");
        expect(() => checkRelativePath("../x/tileset.json", "root")).toThrow(/inside the folder/u);
        expect(() => checkRelativePath("/x/tileset.json", "root")).toThrow(/relative/u);
        expect(() => checkRelativePath("C:/x/tileset.json", "root")).toThrow(/relative/u);
        expect(() => checkRelativePath("tiles/3d/model.glb", "root")).toThrow(/\.json/u);
        expect(isInside(join(folder, "a"), join(folder, "a", "b"))).toBe(true);
        expect(isInside(join(folder, "a"), join(folder, "ab"))).toBe(false);
        expect(isInside(join(folder, "a"), folder)).toBe(false);
    });

    it("lists external tileset URIs only", () => {
        const value = tileset("child/tileset.json", "https://elsewhere/tileset.json", "part.glb");
        expect(externalTilesetUris(value)).toEqual(["child/tileset.json"]);
    });
});

describe("tileset registration", () => {
    it("checks the root and the imagery, and warns for children outside the folder", async () => {
        await workspace();
        const now = new Date("2026-11-19T00:00:00Z");
        const { entry, warnings } = await inspectTileset(
            { id: "nordx", folder: join(folder, "nordx"), imagery: ["tiles/2d/ortho.json"] },
            now,
        );
        expect(entry).toEqual({
            id: "nordx",
            title: "nordx",
            folder: join(folder, "nordx"),
            root: "tiles/3d/tileset.json",
            imagery: ["tiles/2d/ortho.json"],
            registeredAt: now.toISOString(),
        });
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatch(/south.*leaves the folder.*parent folder/u);
        const parent = await inspectTileset({ id: "workspace", folder, root: "nordx/tiles/3d/tileset.json" });
        expect(parent.warnings).toEqual([]);
    });

    it("warns for a missing child and a descriptor without its minLOD tile", async () => {
        await file("tiles/3d/tileset.json", JSON.stringify(tileset("sub/tiles/3d/tileset.json")));
        await file("tiles/2d/empty.json", JSON.stringify(mercator));
        const { warnings } = await inspectTileset({ id: "a", folder, imagery: ["tiles/2d/empty.json"] });
        expect(warnings.join("\n")).toMatch(/does not exist/u);
        expect(warnings.join("\n")).toMatch(/no tile of level minLOD 1/u);
    });

    it("refuses with actionable messages", async () => {
        await expect(inspectTileset({ id: "Bad Id", folder })).rejects.toThrow(/tileset id/u);
        await expect(inspectTileset({ id: "a", folder: "relative/path" })).rejects.toThrow(/absolute/u);
        await expect(inspectTileset({ id: "a", folder: join(folder, "missing") })).rejects.toThrow(/does not exist/u);
        await expect(inspectTileset({ id: "a", folder })).rejects.toThrow(/tiles\/3d\/tileset\.json.*not found/u);
        await file("tiles/3d/tileset.json", "{ not json");
        await expect(inspectTileset({ id: "a", folder })).rejects.toThrow(/not valid JSON/u);
        await file("tiles/3d/tileset.json", JSON.stringify({ asset: {} }));
        await expect(inspectTileset({ id: "a", folder })).rejects.toThrow(/asset\.version.*root/u);
        await file("tiles/3d/tileset.json", JSON.stringify(tileset()));
        await file("tiles/2d/bad.json", JSON.stringify({ ...mercator, tiles: "https://x/{z}/{x}/{y}.png" }));
        await expect(inspectTileset({ id: "a", folder, imagery: ["tiles/2d/bad.json"] })).rejects.toBeInstanceOf(
            DatasetError,
        );
    });

    it("persists tilesets beside datasets and opens an older file without them", async () => {
        const path = join(folder, "state", "registry.json");
        await mkdir(join(folder, "state"));
        await writeFile(path, JSON.stringify({ datasets: [] }));
        const registry = await DatasetRegistry.open(path);
        expect(registry.listTilesets()).toEqual([]);
        const entry: ITilesetEntry = {
            id: "a",
            title: "A",
            folder,
            root: "tiles/3d/tileset.json",
            imagery: [],
            registeredAt: "x",
        };
        await registry.putTileset(entry);
        const reopened = await DatasetRegistry.open(path);
        expect(reopened.listTilesets()).toEqual([entry]);
        expect(reopened.list()).toEqual([]);
        expect(JSON.parse(await readFile(path, "utf8")).tilesets).toHaveLength(1);
        expect(await reopened.removeTileset("a")).toBe(true);
        expect(await reopened.removeTileset("a")).toBe(false);
    });

    it("encodes each path segment in the URLs", () => {
        const entry: ITilesetEntry = {
            id: "a",
            title: "A",
            folder,
            root: "my project/tiles/3d/tileset.json",
            imagery: ["tiles/2d/ortho.json"],
            registeredAt: "x",
        };
        expect(tilesetUrls(entry, "http://host")).toEqual({
            root: "http://host/tilesets/a/my%20project/tiles/3d/tileset.json",
            imagery: ["http://host/tilesets/a/tiles/2d/ortho.json"],
        });
        expect(tilesetUrls(entry, "http://host", "projects").imagery).toEqual([
            "http://host/projects/a/tiles/2d/ortho.json",
        ]);
    });

    it("accepts one URL path segment as the served path", () => {
        expect(checkPathSegment("my_projects-2", "--tilesets")).toBe("my_projects-2");
        for (const bad of ["", "a/b", "../x", "with space", "é"])
            expect(() => checkPathSegment(bad, "--tilesets")).toThrow(/--tilesets .*letters, digits/u);
    });
});

describe("tileset HTTP handler", () => {
    let server: Server;
    let base: string;

    beforeEach(async () => {
        await workspace();
        await file("notes.txt", "private");
        const registry = await DatasetRegistry.open(join(folder, "registry.json"));
        await registry.putTileset(
            (await inspectTileset({ id: "workspace", folder, root: "nordx/tiles/3d/tileset.json" })).entry,
        );
        await registry.putTileset((await inspectTileset({ id: "nordx", folder: join(folder, "nordx") })).entry);
        const handler = createTilesetHandler(registry, "http://unused");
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

    it("serves the root unchanged and follows relative child URIs between projects", async () => {
        const rootUrl = `${base}/tilesets/workspace/nordx/tiles/3d/tileset.json`;
        const root = await fetch(rootUrl);
        expect(root.status).toBe(200);
        expect(root.headers.get("access-control-allow-origin")).toBe("*");
        expect(root.headers.get("content-type")).toBe("application/json");
        const body = (await root.json()) as ReturnType<typeof tileset>;
        expect(body).toEqual(tileset("../../portfolio/tiles/3d/tileset.json", "../../../south/tiles/3d/tileset.json"));
        for (const child of body.root.children) {
            const childUrl = new URL(child.content.uri, rootUrl);
            const response = await fetch(childUrl);
            expect(response.status, childUrl.href).toBe(200);
            const glb = await fetch(new URL("model.glb", childUrl));
            expect(glb.headers.get("content-type")).toBe("model/gltf-binary");
            expect(Buffer.from(await glb.arrayBuffer())).toEqual(GLB);
        }
        const descriptor = await (await fetch(`${base}/tilesets/workspace/nordx/tiles/2d/ortho.json`)).json();
        expect(descriptor.tiles).toBe("./ortho/{z}/{x}/{y}.png");
        const tileUrl = new URL(
            descriptor.tiles.replace("{z}", "1").replace("{x}", "0").replace("{y}", "0"),
            `${base}/tilesets/workspace/nordx/tiles/2d/ortho.json`,
        );
        expect((await fetch(tileUrl)).status).toBe(200);
    });

    it("answers HEAD, revalidates and lists the registry", async () => {
        const head = await fetch(`${base}/tilesets/nordx/tiles/3d/model.glb`, { method: "HEAD" });
        expect(head.status).toBe(200);
        expect(head.headers.get("content-length")).toBe(String(GLB.length));
        expect(head.headers.get("cache-control")).toBe("no-cache");
        const again = await fetch(`${base}/tilesets/nordx/tiles/3d/model.glb`, {
            headers: { "If-None-Match": head.headers.get("etag")! },
        });
        expect(again.status).toBe(304);
        const list = await (await fetch(`${base}/tilesets`)).json();
        expect(list.tilesets.map((entry: { root: string }) => entry.root)).toEqual([
            `${base}/tilesets/nordx/tiles/3d/tileset.json`,
            `${base}/tilesets/workspace/nordx/tiles/3d/tileset.json`,
        ]);
        expect((await fetch(`${base}/tilesets/nordx/tiles/3d/tileset.json`, { method: "POST" })).status).toBe(405);
    });

    it("keeps requests inside the registered folder", async () => {
        expect((await fetch(`${base}/tilesets/nothing/tiles/3d/tileset.json`)).status).toBe(404);
        expect((await fetch(`${base}/tilesets/workspace/notes.txt`)).status).toBe(404);
        expect((await fetch(`${base}/tilesets/workspace/registry.json`)).status).toBe(200);
        expect((await fetch(`${base}/tilesets/nordx/..%2F..%2Fregistry.json`)).status).toBe(400);
        // The URL parser folds an encoded ".." segment before sending: the id becomes "registry.json".
        expect((await fetch(`${base}/tilesets/nordx/%2E%2E/registry.json`)).status).toBe(404);
        expect((await fetch(`${base}/tilesets/nordx/..%5Csouth%5Ctiles%5C3d%5Ctileset.json`)).status).toBe(400);
        expect((await fetch(`${base}/tilesets/nordx/%E0%A4%A/tileset.json`)).status).toBe(400);
        expect((await fetch(`${base}/tilesets/nordx/tiles/3d/missing.glb`)).status).toBe(404);
        expect((await fetch(`${base}/tilesets/nordx/tiles/3d`)).status).toBe(404);
        expect((await fetch(`${base}/other`)).status).toBe(418);
    });

    it("does not follow a symbolic link out of the folder", async (context) => {
        try {
            await symlink(join(folder, "south"), join(folder, "nordx", "linked"), "junction");
        } catch {
            context.skip();
        }
        expect((await fetch(`${base}/tilesets/workspace/nordx/linked/tiles/3d/tileset.json`)).status).toBe(200);
        expect((await fetch(`${base}/tilesets/nordx/linked/tiles/3d/tileset.json`)).status).toBe(404);
    });
});

describe("tilesets under a path named at launch", () => {
    let server: Server;
    let base: string;
    let registry: DatasetRegistry;

    const serve = async (path?: string): Promise<void> => {
        await workspace();
        registry = await DatasetRegistry.open(join(folder, "registry.json"));
        await registry.putTileset((await inspectTileset({ id: "nordx", folder: join(folder, "nordx") })).entry);
        const handler = createTilesetHandler(registry, "http://unused", path);
        server = createServer((request, response) => {
            if (!handler(request, response)) response.writeHead(418).end();
        });
        await new Promise<void>((accept) => server.listen(0, "127.0.0.1", accept));
        const address = server.address();
        base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    };
    const behavior = (tilesetsPath?: string) =>
        new TileServiceBehavior({
            registry,
            baseUrl: base,
            slot: "tiles",
            broker: "ws://x",
            builtins: [],
            tilesetsPath,
        });
    afterEach(async () => {
        await new Promise((accept) => server.close(accept));
    });

    it("serves, lists and describes under the custom path only", async () => {
        await serve("projects");
        const root = `${base}/projects/nordx/tiles/3d/tileset.json`;
        expect((await fetch(root)).status).toBe(200);
        expect((await fetch(`${base}/tilesets/nordx/tiles/3d/tileset.json`)).status).toBe(418);
        expect((await fetch(`${base}/projectsx/nordx/tiles/3d/tileset.json`)).status).toBe(418);
        const list = await (await fetch(`${base}/projects/`)).json();
        expect(list.tilesets[0].root).toBe(root);
        const tools = behavior("projects");
        const described = await tools.executeToolAsync("", "describe_tileset", { id: "nordx" });
        expect(described.isError).toBe(false);
        expect(described.structuredContent).toMatchObject({ root, imagery: [] });
        const listed = await tools.executeToolAsync("", "list_tilesets", {});
        expect(listed.structuredContent).toMatchObject({ tilesets: [{ id: "nordx", root }] });
        const info = await tools.executeToolAsync("", "server_info", {});
        expect(info.structuredContent).toMatchObject({
            tilesetsUrl: `${base}/projects`,
            tilesetsPath: "projects",
            datasetsUrl: `${base}/datasets`,
            datasetsPath: "datasets",
            tilesets: [{ id: "nordx", root }],
        });
        expect(tools.getTools().find((tool) => tool.name === "register_tileset")?.description).toMatch(
            /under \/projects\/<id>\//u,
        );
    });

    it("keeps tilesets as the default path", async () => {
        await serve();
        expect((await fetch(`${base}/tilesets/nordx/tiles/3d/tileset.json`)).status).toBe(200);
        const info = await behavior().executeToolAsync("", "server_info", {});
        expect(info.structuredContent).toMatchObject({ tilesetsUrl: `${base}/tilesets`, tilesetsPath: "tilesets" });
    });
});
