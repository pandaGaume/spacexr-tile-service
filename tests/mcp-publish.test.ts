import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
    defaultCopy,
    preparePublication,
    PUBLISH_STAGING_PREFIX,
    retried,
    sweepStaging,
    writePublication,
    type CopyFunction,
    type IPublishProgress,
    type IPublishRequest,
} from "../tools/mcp/publish";
import { DatasetError } from "../tools/mcp/registry";
import { checkRelativePath, type ITilesetEntry } from "../tools/mcp/tileset";

/** The entry tileset of the synthetic project: a sub-project and a GLB. */
const ENTRY = JSON.stringify({
    asset: { version: "1.1" },
    geometricError: 100,
    root: { geometricError: 10, content: { uri: "projects/south/tileset.json" } },
});
const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

let base: string;
/** The registered folder, and a folder beside it that a publication must never read or write. */
let folder: string;
let outside: string;
let entry: ITilesetEntry;

const file = async (path: string, data: string | Buffer): Promise<void> => {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), data);
};

/** A request for the whole synthetic project at the root of the registered folder. */
const request = (overrides: Partial<IPublishRequest> = {}): IPublishRequest => ({
    tileset: "nordx",
    entrySha256: sha256(ENTRY),
    name: "v2-test",
    copy: ["tileset.json", "projects/south/tileset.json", "contents/models/pit.glb", "photos/pano.jpg"],
    folders: ["contents/tiles/ortho"],
    files: [
        { path: "geomodel.project.json", text: '{"projectId":"nordx"}' },
        { path: "profiles/assets/icon.png", base64: Buffer.from([1, 2, 3]).toString("base64") },
    ],
    ...overrides,
});

/** What the exports folder of the project holds; nothing when it was never made. */
async function published(): Promise<string[]> {
    return (await readdir(join(folder, "exports")).catch(() => [] as string[])).sort();
}

/** The files of a folder and below, by path with forward slashes. */
async function tree(path: string): Promise<string[]> {
    const found: string[] = [];
    const walk = async (directory: string, prefix: string): Promise<void> => {
        for (const item of await readdir(directory, { withFileTypes: true })) {
            const inner = prefix ? `${prefix}/${item.name}` : item.name;
            if (item.isDirectory()) await walk(join(directory, item.name), inner);
            else found.push(inner);
        }
    };
    await walk(path, "");
    return found.sort();
}

beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "spacexr-publish-"));
    folder = join(base, "registered");
    outside = join(base, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "secret.png"), "secret");
    await file("tileset.json", ENTRY);
    await file("projects/south/tileset.json", '{"asset":{"version":"1.1"}}');
    await file("contents/models/pit.glb", Buffer.from("glTF-pit"));
    await file("photos/pano.jpg", Buffer.from("jpeg"));
    await file("contents/tiles/ortho/layer.json", '{"tiles":"./{z}/{x}/{y}.webp"}');
    for (const tile of ["0/0/0.webp", "1/0/0.webp", "1/1/0.webp", "1/1/1.webp"])
        await file(`contents/tiles/ortho/${tile}`, Buffer.from(tile));
    await file("contents/tiles/unpublished/0/0/0.webp", Buffer.from("not named"));
    entry = { id: "nordx", title: "NordX", folder, root: "tileset.json", imagery: [], registeredAt: "" };
});
afterEach(async () => {
    await rm(base, { recursive: true, force: true });
});

describe("relative paths of any file", () => {
    it("takes any extension when asked, and refuses colons", () => {
        expect(checkRelativePath("contents\\tiles/a.webp", "copy", null)).toBe("contents/tiles/a.webp");
        expect(() => checkRelativePath("contents/a.webp", "root")).toThrow(/\.json/u);
        expect(() => checkRelativePath("a/b.png:stream", "copy", null)).toThrow(/":"/u);
    });
});

describe("preparePublication", () => {
    it("resolves every path inside the registered folder, into exports of the project", async () => {
        const plan = await preparePublication(entry, request());
        expect(plan.path).toBe("exports/v2-test");
        expect(plan.target).toBe(join(folder, "exports", "v2-test"));
        expect(plan.staging).toBe(join(folder, "exports", `${PUBLISH_STAGING_PREFIX}v2-test`));
        expect(plan.copies.map((item) => item.path)).toContain("photos/pano.jpg");
        expect(plan.files.find((item) => item.path === "profiles/assets/icon.png")?.data).toEqual(
            Buffer.from([1, 2, 3]),
        );
    });

    it("publishes a sub-project from its own folder", async () => {
        await file("projects/south/model.glb", "glb");
        const plan = await preparePublication(
            entry,
            request({
                project: "projects/south",
                entrySha256: sha256('{"asset":{"version":"1.1"}}'),
                copy: ["tileset.json", "model.glb"],
                folders: [],
            }),
        );
        expect(plan.path).toBe("projects/south/exports/v2-test");
        expect(plan.copies[1]!.source).toBe(join(folder, "projects", "south", "model.glb"));
    });

    it.each([
        ["copy", { copy: ["../outside/secret.png"] }, /inside the folder/u],
        ["copy", { copy: [join(tmpdir(), "secret.png")] }, /relative/u],
        ["folders", { folders: ["contents/../../outside"] }, /inside the folder/u],
        ["files", { files: [{ path: "../escape.json", text: "{}" }] }, /inside the folder/u],
        ["project", { project: "../outside" }, /inside the folder/u],
        ["into", { into: "C:/elsewhere" }, /relative/u],
        ["name", { name: "../v2" }, /one folder name/u],
        ["name", { name: `${PUBLISH_STAGING_PREFIX}v2` }, /one folder name/u],
    ])("refuses a %s that leaves the folder or is not a name", async (_field, overrides, message) => {
        await expect(preparePublication(entry, request(overrides as Partial<IPublishRequest>))).rejects.toThrow(
            message,
        );
    });

    it("refuses with a DatasetError, which says what to change", async () => {
        await expect(preparePublication(entry, request({ name: "" }))).rejects.toBeInstanceOf(DatasetError);
    });

    it("refuses an entry other than the one read: another folder of the same name", async () => {
        await expect(preparePublication(entry, request({ entrySha256: sha256("other") }))).rejects.toThrow(
            /not the one read/u,
        );
        await expect(preparePublication(entry, request({ entrySha256: "abc" }))).rejects.toThrow(/64 hexadecimal/u);
        await expect(preparePublication(entry, request({ entry: "missing.json" }))).rejects.toThrow(/not found/u);
    });

    it("refuses a name taken, a destination given twice, and a file inside a folder copied whole", async () => {
        await mkdir(join(folder, "exports", "v2-test"), { recursive: true });
        await expect(preparePublication(entry, request())).rejects.toThrow(/exists already/u);
        await expect(
            preparePublication(entry, request({ name: "v2-b", copy: ["tileset.json", "./tileset.json"] })),
        ).rejects.toThrow(/second time/u);
        await expect(
            preparePublication(entry, request({ name: "v2-b", files: [{ path: "tileset.json", text: "{}" }] })),
        ).rejects.toThrow(/second time/u);
        await expect(
            preparePublication(
                entry,
                request({ name: "v2-b", files: [{ path: "contents/tiles/ortho/x.json", text: "{}" }] }),
            ),
        ).rejects.toThrow(/copied whole/u);
        await expect(
            preparePublication(entry, request({ name: "v2-b", files: [{ path: "a.json", base64: "@@" }] })),
        ).rejects.toThrow(/base64/u);
    });

    it("refuses an `into` that a link leads out of the folder", async (context) => {
        try {
            await symlink(outside, join(folder, "exports"), "junction");
        } catch {
            context.skip();
        }
        await expect(preparePublication(entry, request())).rejects.toThrow(/leads out/u);
    });
});

describe("writePublication", () => {
    it("copies the files named, the folders whole and writes the files made, at the same paths", async () => {
        const progress: IPublishProgress = { phase: "listing", done: 0, total: 0, bytes: 0 };
        const result = await writePublication(await preparePublication(entry, request()), { progress });
        const target = join(folder, "exports", "v2-test");
        expect(await tree(target)).toEqual([
            "contents/models/pit.glb",
            "contents/tiles/ortho/0/0/0.webp",
            "contents/tiles/ortho/1/0/0.webp",
            "contents/tiles/ortho/1/1/0.webp",
            "contents/tiles/ortho/1/1/1.webp",
            "contents/tiles/ortho/layer.json",
            "geomodel.project.json",
            "photos/pano.jpg",
            "profiles/assets/icon.png",
            "projects/south/tileset.json",
            "tileset.json",
        ]);
        for (const path of ["tileset.json", "contents/models/pit.glb", "contents/tiles/ortho/1/1/1.webp"])
            expect(await readFile(join(target, path))).toEqual(await readFile(join(folder, path)));
        expect(await readFile(join(target, "geomodel.project.json"), "utf8")).toBe('{"projectId":"nordx"}');
        expect(result).toMatchObject({ folder: target, path: "exports/v2-test", copied: 9, generated: 2, missing: [] });
        expect(result.bytes).toBe(progress.bytes);
        expect(progress).toMatchObject({ phase: "done", done: 11, total: 11 });
        expect(await published()).toEqual(["v2-test"]);
    });

    it("copies once a file named and found again in a folder copied whole", async () => {
        const result = await writePublication(
            await preparePublication(
                entry,
                request({ copy: ["tileset.json", "contents/tiles/ortho/layer.json"], files: [] }),
            ),
        );
        expect(result.copied).toBe(6);
    });

    it("reports a folder to copy whole that is missing, and the files the tileset handler does not serve", async () => {
        const result = await writePublication(
            await preparePublication(
                entry,
                request({
                    folders: ["contents/tiles/ortho", "contents/tiles/gone"],
                    files: [
                        { path: "information/a.md", text: "a" },
                        { path: "information/b.md", text: "b" },
                    ],
                }),
            ),
        );
        expect(result.missing).toEqual(["contents/tiles/gone"]);
        expect(result.unserved).toEqual([{ extension: ".md", count: 2, example: "information/a.md" }]);
    });

    it("leaves nothing when a file named in `copy` is gone by the time it is copied", async () => {
        const plan = await preparePublication(entry, request());
        await rm(join(folder, "photos", "pano.jpg"));
        await expect(writePublication(plan)).rejects.toThrow(/copying photos\/pano\.jpg/u);
        expect(await published()).toEqual([]);
    });

    it("leaves nothing when a copy fails midway", async () => {
        let count = 0;
        const copy: CopyFunction = async (source, destination) => {
            if (++count === 5) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
            await defaultCopy(source, destination);
        };
        await expect(writePublication(await preparePublication(entry, request()), { copy })).rejects.toThrow(
            /disk full/u,
        );
        expect(await published()).toEqual([]);
    });

    it("retries a copy Windows refuses for a moment, and fails one it keeps refusing", async () => {
        const refusals = new Map<string, number>();
        const flaky: CopyFunction = async (source, destination) => {
            const seen = refusals.get(source) ?? 0;
            refusals.set(source, seen + 1);
            if (seen < 2) throw Object.assign(new Error("busy"), { code: "EBUSY" });
            await defaultCopy(source, destination);
        };
        const result = await writePublication(await preparePublication(entry, request()), {
            copy: flaky,
            retryMilliseconds: 1,
        });
        expect(result.copied).toBe(9);

        const stuck: CopyFunction = async () => {
            throw Object.assign(new Error("busy"), { code: "EBUSY" });
        };
        await expect(
            writePublication(await preparePublication(entry, request({ name: "v2-b" })), {
                copy: stuck,
                retryMilliseconds: 1,
            }),
        ).rejects.toThrow(/busy/u);
        expect(await published()).toEqual(["v2-test"]);
    });

    it("leaves nothing when it is cancelled midway", async () => {
        const controller = new AbortController();
        let count = 0;
        const copy: CopyFunction = async (source, destination) => {
            if (++count === 3) controller.abort();
            await defaultCopy(source, destination);
        };
        await expect(
            writePublication(await preparePublication(entry, request()), {
                copy,
                signal: controller.signal,
                concurrency: 1,
            }),
        ).rejects.toThrow(/abort/iu);
        expect(await published()).toEqual([]);
    });

    it("fails, leaving nothing, when a link inside a folder copied whole leads out", async (context) => {
        try {
            await symlink(outside, join(folder, "contents", "tiles", "ortho", "escape"), "junction");
        } catch {
            context.skip();
        }
        await expect(writePublication(await preparePublication(entry, request()))).rejects.toThrow(/leads out/u);
        expect(await published()).toEqual([]);
    });
});

describe("sweepStaging", () => {
    it("removes the staging folders a stopped process left, except those kept", async () => {
        const into = join(folder, "exports");
        for (const name of [`${PUBLISH_STAGING_PREFIX}old`, `${PUBLISH_STAGING_PREFIX}running`, "v2-done"])
            await mkdir(join(into, name, "tiles"), { recursive: true });
        expect(await sweepStaging(into, new Set([`${PUBLISH_STAGING_PREFIX}running`]))).toEqual([
            `${PUBLISH_STAGING_PREFIX}old`,
        ]);
        expect((await readdir(into)).sort()).toEqual([`${PUBLISH_STAGING_PREFIX}running`, "v2-done"]);
        expect(await sweepStaging(join(folder, "none"))).toEqual([]);
    });
});

describe("retried", () => {
    it("does not retry a failure other than a refusal for a moment", async () => {
        let calls = 0;
        await expect(
            retried(
                async () => {
                    calls++;
                    throw Object.assign(new Error("missing"), { code: "ENOENT" });
                },
                4,
                1,
            ),
        ).rejects.toThrow(/missing/u);
        expect(calls).toBe(1);
    });
});
