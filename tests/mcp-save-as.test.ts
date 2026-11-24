import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TileServiceBehavior } from "../tools/mcp/behavior";
import { checkProjectFolder, listFolders, savedTilesetId } from "../tools/mcp/folders";
import { PublishJobs, type IPublishJobView } from "../tools/mcp/publish-jobs";
import { DatasetError, DatasetRegistry } from "../tools/mcp/registry";

const BASE_URL = "http://127.0.0.1:8795";
const PROJECT_ID = "f31f51a6-c65b-4d51-abc2-c7c623e97ff6";
const ENTRY = JSON.stringify({ asset: { version: "1.1" }, geometricError: 10, root: { geometricError: 1, content: { uri: "contents/objects/pit.glb" } } });
const sha256 = (data: string): string => createHash("sha256").update(data).digest("hex");

let base: string;
/** A project of the Studio, laid out by the norm, and a folder chosen to save a publication into. */
let project: string;
let saves: string;

const file = async (path: string, data: string | Buffer): Promise<void> => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
};

beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "spacexr-save-as-"));
    project = join(base, "Eloro", "project");
    saves = join(base, "Publications");
    await mkdir(saves, { recursive: true });
    await file(join(project, ".geomodel", "settings.json"), JSON.stringify({ projectId: PROJECT_ID, name: "project" }));
    await file(join(project, "tileset.json"), ENTRY);
    await file(join(project, "contents", "objects", "pit.glb"), Buffer.from("glTF-pit"));
    for (const tile of ["0/0/0.png", "1/0/0.png"]) await file(join(project, "contents", "tiles", "layer", tile), Buffer.from(tile));
    await mkdir(join(base, "Eloro", ".hidden"), { recursive: true });
});
afterEach(async () => {
    await rm(base, { recursive: true, force: true });
});

describe("folders of the machine", () => {
    it("lists the roots, then the folders of a path with its parent, hidden folders apart", async () => {
        const roots = await listFolders();
        expect(roots.path).toBeNull();
        expect(roots.folders.length).toBeGreaterThan(0);
        const eloro = await listFolders(join(base, "Eloro"));
        expect(eloro.folders.map((folder) => folder.name)).toEqual(["project"]);
        expect(eloro.parent).toBe(base);
        await expect(listFolders("relative/path")).rejects.toBeInstanceOf(DatasetError);
    });

    it("knows a project folder by its id, and refuses another one", async () => {
        await expect(checkProjectFolder(project, PROJECT_ID)).resolves.toEqual({ folder: project, projectId: PROJECT_ID });
        await expect(checkProjectFolder(project, "another")).rejects.toThrow(/another project/);
        await expect(checkProjectFolder(saves, PROJECT_ID)).rejects.toThrow(/no GeoModels project/);
        expect(savedTilesetId("Iska Iska V2.2026")).toBe("iska-iska-v2-2026");
    });
});

describe("save as", () => {
    const behavior = async (): Promise<TileServiceBehavior> =>
        new TileServiceBehavior({
            registry: await DatasetRegistry.open(join(base, "registry.json")),
            baseUrl: BASE_URL,
            slot: "tiles",
            broker: "ws://127.0.0.1:3001",
            builtins: [],
            publications: new PublishJobs(),
        });
    const call = async (service: TileServiceBehavior, name: string, args: Record<string, unknown>) => {
        const result = await service.executeToolAsync("", name, args);
        return { isError: result.isError, value: result.structuredContent as Record<string, unknown> & { job: IPublishJobView } };
    };
    const finished = async (service: TileServiceBehavior, jobId: string): Promise<IPublishJobView> => {
        for (const deadline = Date.now() + 10_000; Date.now() < deadline;) {
            const { value } = await call(service, "job_status", { jobId });
            if (value.job.status !== "running") return value.job;
            await new Promise((accept) => setTimeout(accept, 10));
        }
        throw new Error(`job ${jobId} still running`);
    };

    it("serves the project once its folder is found, then saves a publication anywhere, served on its own", async () => {
        const service = await behavior();
        const refused = await call(service, "register_project", { folder: project, projectId: "another" });
        expect(refused.isError).toBe(true);
        const registered = await call(service, "register_project", { folder: project, projectId: PROJECT_ID });
        expect(registered.isError).toBe(false);
        expect(registered.value).toMatchObject({ id: "project-f31f51a6", folderUrl: `${BASE_URL}/tilesets/project-f31f51a6/` });

        const started = await call(service, "publish", {
            tileset: "project-f31f51a6",
            entrySha256: sha256(ENTRY),
            destination: saves,
            name: "iska-v2",
            copy: ["tileset.json", "contents/objects/pit.glb"],
            folders: ["contents/tiles/layer"],
            files: [{ path: "geomodel.project.json", text: '{"specVersion":"1.0"}' }],
        });
        expect(started.isError).toBe(false);
        const job = await finished(service, started.value.job.id);
        expect(job.error).toBeUndefined();
        expect(job.status).toBe("completed");
        expect(job.result).toMatchObject({ url: `${BASE_URL}/tilesets/iska-v2/`, copied: 4, generated: 1 });
        expect((await readdir(join(saves, "iska-v2"))).sort()).toEqual(["contents", "geomodel.project.json", "tileset.json"]);
        expect((await readdir(saves)).filter((name) => name.startsWith("."))).toEqual([]);
        const listed = await call(service, "list_tilesets", {});
        expect((listed.value.tilesets as { id: string }[]).map((tileset) => tileset.id).sort()).toEqual(["iska-v2", "project-f31f51a6"]);
    });

    it("refuses a destination that does not exist, or given with `into`", async () => {
        const service = await behavior();
        await call(service, "register_project", { folder: project, projectId: PROJECT_ID });
        const ask = { tileset: "project-f31f51a6", entrySha256: sha256(ENTRY), name: "v2", copy: ["tileset.json"] };
        expect((await call(service, "publish", { ...ask, destination: join(base, "missing") })).isError).toBe(true);
        expect((await call(service, "publish", { ...ask, destination: saves, into: "exports" })).isError).toBe(true);
        expect((await call(service, "publish", { ...ask, destination: "relative" })).isError).toBe(true);
    });
});
