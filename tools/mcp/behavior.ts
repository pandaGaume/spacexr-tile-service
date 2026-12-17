import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { checkProjectFolder, listFolders, savedTilesetId } from "./folders";
import {
    McpBehaviorBase,
    type McpResource,
    type McpResourceTemplate,
    type McpTool,
    type McpToolResult,
} from "@cyanmycelium/mcp-core";
import { DESCRIPTOR_ROLES, rewriteTiles, tileStatistics } from "./descriptor";
import { DEFAULT_DATASETS_PATH, descriptorUrls } from "./http";
import { DEFAULT_PUBLISH_ENTRY, DEFAULT_PUBLISH_INTO, type IPublishRequest } from "./publish";
import { BakeJobs } from "./bake-jobs";
import type { IBakeRequest } from "./bake-request";
import { PublishJobs } from "./publish-jobs";
import { RESIZE_MAX_WIDTH, RESIZE_MIN_WIDTH, RESIZE_QUALITY, resizeImage, type IResizeRequest } from "./resize-image";
import { checkId, DatasetError, inspectDataset, type DatasetRegistry, type IDatasetRequest } from "./registry";
import {
    checkExternalTilesets,
    checkTileset,
    DEFAULT_TILESET_ROOT,
    DEFAULT_TILESETS_PATH,
    externalTilesetUris,
    inspectTileset,
    tilesetFolderUrl,
    tilesetUrls,
    type ITilesetRequest,
} from "./tileset";

/** A built-in body set served next to the registered datasets, with its entry points. */
export interface IBuiltinSet {
    id: string;
    title: string;
    root: string;
    urls: Record<string, string>;
}

/** What the tools report about this process. */
export interface ITileServiceContext {
    registry: DatasetRegistry;
    baseUrl: string;
    slot: string;
    broker: string;
    builtins: IBuiltinSet[];
    /** URL path segment of the served datasets, `datasets` when absent. */
    datasetsPath?: string;
    /** URL path segment of the served tilesets, `tilesets` when absent. */
    tilesetsPath?: string;
    /** The publications this process writes; a registry of its own when absent. */
    publications?: PublishJobs;
    /** The layers this process bakes; a registry of its own when absent. */
    bakes?: BakeJobs;
}

const json = (value: Record<string, unknown>): McpToolResult => ({
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
    isError: false,
});

const failure = (message: string): McpToolResult => ({
    content: [{ type: "text", text: message }],
    structuredContent: { error: message },
    isError: true,
});

const NO_ARGUMENTS = { type: "object", properties: {}, additionalProperties: false } as const;
const ID_ARGUMENT = {
    type: "string",
    description: 'Dataset id as it appears in URLs: lower case letters, digits, "-" or "_".',
} as const;

const TILESET_ID_ARGUMENT = {
    type: "string",
    description: 'Tileset id as it appears in URLs: lower case letters, digits, "-" or "_".',
} as const;

const JOB_ID_ARGUMENT = {
    type: "object",
    properties: { jobId: { type: "string", description: "Job id returned by publish or bake_layer." } },
    required: ["jobId"],
    additionalProperties: false,
} as const;

const RELATIVE_PATHS = (description: string) => ({ type: "array", items: { type: "string" }, description }) as const;

const RESIZE_ARGUMENTS = {
    type: "object",
    properties: {
        tileset: TILESET_ID_ARGUMENT,
        project: {
            type: "string",
            description: 'Folder of the project in the registered folder; "" (default) for the folder itself.',
        },
        source: { type: "string", description: "The photo, relative to the project: JPEG, PNG, WebP or TIFF." },
        target: { type: "string", description: "The .jpg to write, relative to the project; not the source." },
        width: {
            type: "integer",
            minimum: RESIZE_MIN_WIDTH,
            maximum: RESIZE_MAX_WIDTH,
            description: "Width of the copy in pixels, smaller than that of the photo; its height follows.",
        },
        quality: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: `Quality of the JPEG, ${RESIZE_QUALITY} by default.`,
        },
        overwrite: { type: "boolean", description: "Replace the file already at target; refused by default." },
        witness: {
            type: "object",
            description: "A file the caller has just written in the project: proof that this is the folder it has open.",
            properties: { path: { type: "string" }, sha256: { type: "string" } },
            required: ["path", "sha256"],
            additionalProperties: false,
        },
    },
    required: ["tileset", "source", "target", "width"],
    additionalProperties: false,
} as const;

const BAKE_ARGUMENTS = {
    type: "object",
    properties: {
        tileset: TILESET_ID_ARGUMENT,
        project: {
            type: "string",
            description: 'Folder of the project in the registered folder; "" (default) for the folder itself.',
        },
        id: { type: "string", description: "Id of the layer: the name of its folder." },
        source: {
            type: "object",
            description: "The file to bake, its paths relative to the project.",
            properties: {
                kind: { type: "string", enum: ["vector", "raster"] },
                path: { type: "string" },
                crs: {
                    type: "string",
                    description:
                        "Reference system of the file: an EPSG code (EPSG:3006) or the text of its .prj. Without it the " +
                        "file is read as longitude and latitude; the system a file names itself is not looked up.",
                },
                layer: { type: "string", description: "Table of a GeoPackage, its first one by default." },
                companions: RELATIVE_PATHS("The .dbf and .cpg of a shapefile: without them it has no attribute."),
                noData: {
                    type: ["number", "null"],
                    description: "Value of a raster that shows nothing: that of the file by default, null for none.",
                },
            },
            required: ["kind", "path"],
            additionalProperties: false,
        },
        style: {
            type: "object",
            description:
                "Paint of a vector: color (#rrggbb), width and radius in pixels, fillOpacity (0 to 1), and byField " +
                "{ field, classes: [{ color, values or min and max, width, fillOpacity }], others: show or hide } to " +
                "colour by the value of a field.",
        },
        filter: {
            type: "object",
            description: "Features of a vector to show: { field, values }, or all the others with exclude: true.",
        },
        finest: {
            type: "integer",
            description: "Deepest level to bake; a raster stops at the level of its own pixels.",
        },
        attribution: { type: "string", description: "Text the tiles are shown with, such as a copyright." },
        extras: { type: "object", description: "Written as given in the extras of imagery.json." },
        witness: {
            type: "object",
            description:
                "A file the caller has just written in the project, { path, sha256 }: proof that the registered " +
                "folder is the one it has open, not a copy of it.",
        },
    },
    required: ["tileset", "id", "source", "finest", "attribution"],
    additionalProperties: false,
} as const;

/** The tools of the `tiles` slot: a registry of local tile folders served over HTTP by this process. */
export class TileServiceBehavior extends McpBehaviorBase {
    private readonly _publications: PublishJobs;
    private readonly _bakes: BakeJobs;

    constructor(private readonly _context: ITileServiceContext) {
        super({ domain: "spacexr", namespace: "tiles", name: "SpaceXR tiles" });
        this._publications = _context.publications ?? new PublishJobs();
        this._bakes = _context.bakes ?? new BakeJobs();
    }

    /** The jobs an id belongs to: the bakes, else the publications, which also answer for an unknown id. */
    private _jobsOf(id: unknown): BakeJobs | PublishJobs {
        return this._bakes.has(id) ? this._bakes : this._publications;
    }

    override getResources(): McpResource[] {
        return [];
    }

    override getResourceTemplates(): McpResourceTemplate[] {
        return [];
    }

    override getTools(): McpTool[] {
        return [
            {
                name: "list_datasets",
                description:
                    "List the tile datasets this local tile service serves, with the HTTP URL of each descriptor " +
                    "(imagery, elevation, normals) ready to hand to a renderer. Includes the built-in Moon and Mars " +
                    "sets when their data roots are present. Call this first to find a dataset id or a descriptor URL.",
                inputSchema: NO_ARGUMENTS,
            },
            {
                name: "register_dataset",
                description:
                    "Serve a folder of tiles from this machine over HTTP. The folder must hold tile descriptors " +
                    "(imagery.json, elevation.json, normals.json, or the files named in `descriptors`) whose `tiles` " +
                    "field is a template relative to the folder, such as ./{z}/{x}/{y}.png or " +
                    "./imagery/{face}/{z}/{x}/{y}.webp. Each descriptor is checked (scheme, content, tiles, integer " +
                    "minLOD and maxLOD) and at least one tile of level minLOD must exist. Any scheme is accepted; the " +
                    "service serves what the descriptor declares. Registering an existing id replaces it. Returns the " +
                    "descriptor URLs, whose `tiles` template is rewritten to absolute URLs of this server.",
                inputSchema: {
                    type: "object",
                    properties: {
                        id: ID_ARGUMENT,
                        title: { type: "string", description: "Human-readable name. Defaults to the id." },
                        folder: {
                            type: "string",
                            description: "Absolute path of the dataset folder on the machine running the tile service.",
                        },
                        descriptors: {
                            type: "object",
                            description:
                                "Descriptor file names inside the folder, by role. Omit to look for imagery.json, " +
                                "elevation.json and normals.json, then any .json descriptor in the folder.",
                            properties: Object.fromEntries(
                                DESCRIPTOR_ROLES.map((role) => [
                                    role,
                                    { type: "string", description: `${role} descriptor file name` },
                                ]),
                            ),
                            additionalProperties: false,
                        },
                    },
                    required: ["id", "folder"],
                    additionalProperties: false,
                },
            },
            {
                name: "describe_dataset",
                description:
                    "Describe one registered dataset: the folder, each descriptor as served (with absolute tile URLs), " +
                    "and a scan of the folder giving the tile count and bytes per level. Use it to check what a dataset " +
                    "actually holds before rendering it. The scan reads the whole folder and may take a while on large sets.",
                inputSchema: {
                    type: "object",
                    properties: { id: ID_ARGUMENT },
                    required: ["id"],
                    additionalProperties: false,
                },
            },
            {
                name: "unregister_dataset",
                description:
                    "Stop serving a registered dataset. Its files are left untouched; only the registry entry is removed.",
                inputSchema: {
                    type: "object",
                    properties: { id: ID_ARGUMENT },
                    required: ["id"],
                    additionalProperties: false,
                },
            },
            {
                name: "list_folders",
                description:
                    "List the folders of this machine, for a caller that cannot see its disk (a page in a browser) to " +
                    "choose where to save a publication: with no path, the roots (the drives on Windows); with an " +
                    "absolute path, the folders in it. Hidden and system folders are left out. Returns the path, its " +
                    "parent, its folders and the home folder.",
                inputSchema: {
                    type: "object",
                    properties: { path: { type: "string", description: "Absolute path of the folder to list; the roots without it." } },
                    additionalProperties: false,
                },
            },
            {
                name: "register_project",
                description:
                    "Serve the folder of a GeoModels Studio project, chosen by the caller (list_folders), once it is " +
                    "checked to be that project: its .geomodel/settings.json (or .geomodels/) must name projectId. Its " +
                    "id is its name followed by the start of the project id. Publications then copy from it (publish).",
                inputSchema: {
                    type: "object",
                    properties: {
                        folder: { type: "string", description: "Absolute path of the folder of the project." },
                        projectId: { type: "string", description: "The id of the project, as its settings write it." },
                        title: { type: "string", description: "Human-readable name. Defaults to the folder name." },
                    },
                    required: ["folder", "projectId"],
                    additionalProperties: false,
                },
            },
            {
                name: "list_tilesets",
                description:
                    "List the 3D tileset hierarchies this local tile service serves, each with the HTTP URL of its root " +
                    "3D Tiles tileset and of the 2D imagery descriptors it advertises. Call this first to find a " +
                    "tileset id or a root URL to hand to a renderer.",
                inputSchema: NO_ARGUMENTS,
            },
            {
                name: "register_tileset",
                description:
                    "Serve a project folder of this machine that holds a 3D Tiles hierarchy, for instance a GeoModels " +
                    `Studio project with ${DEFAULT_TILESET_ROOT} and tiles/2d/*.json. Every file of the folder with a ` +
                    "tile extension (.json, .glb, .b3dm, .pnts, .i3dm, .cmpt, .subtree, .bin, .png, .jpg, .jpeg, .webp, " +
                    `.ktx2) is served unchanged under /${this._context.tilesetsPath ?? DEFAULT_TILESETS_PATH}/<id>/, ` +
                    "so relative URIs between tilesets, such as " +
                    "../../other/tiles/3d/tileset.json, keep working as long as their target is inside the folder: " +
                    "register the parent folder when a tileset links to a sibling project. The root must parse as a " +
                    "3D Tiles tileset (asset.version and root); external tilesets it names that are missing or outside " +
                    "the folder give warnings. Registering an existing id replaces it. Returns the root and imagery URLs.",
                inputSchema: {
                    type: "object",
                    properties: {
                        id: TILESET_ID_ARGUMENT,
                        title: { type: "string", description: "Human-readable name. Defaults to the id." },
                        folder: {
                            type: "string",
                            description:
                                "Absolute path of the folder to serve on the machine running the tile service.",
                        },
                        root: {
                            type: "string",
                            description: `Path of the root 3D tileset, relative to the folder. Defaults to ${DEFAULT_TILESET_ROOT}.`,
                        },
                        imagery: {
                            type: "array",
                            items: { type: "string" },
                            description:
                                "Paths of 2D tile descriptors to advertise, relative to the folder, for instance " +
                                "tiles/2d/orthophoto.json. Their relative `tiles` template is served unchanged and " +
                                "resolves against the descriptor URL.",
                        },
                    },
                    required: ["id", "folder"],
                    additionalProperties: false,
                },
            },
            {
                name: "describe_tileset",
                description:
                    "Describe one registered tileset: the folder, the root and imagery URLs, the root asset version, " +
                    "the external tilesets the root names, and warnings for those that are missing or outside the folder.",
                inputSchema: {
                    type: "object",
                    properties: { id: TILESET_ID_ARGUMENT },
                    required: ["id"],
                    additionalProperties: false,
                },
            },
            {
                name: "unregister_tileset",
                description:
                    "Stop serving a registered tileset. Its files are left untouched; only the registry entry is removed.",
                inputSchema: {
                    type: "object",
                    properties: { id: TILESET_ID_ARGUMENT },
                    required: ["id"],
                    additionalProperties: false,
                },
            },
            {
                name: "publish",
                description:
                    "Write a publication (for instance a GeoModels V2 package) into a registered tileset folder, " +
                    "copying files of a project of that folder with Node instead of the caller writing them one by " +
                    "one. Returns at once with a job: follow it with job_status, stop it with cancel_job. The " +
                    "publication is a new folder `<into>/<name>`: files of `copy` and folders of `folders` are " +
                    "copied from the project at the same path, files of `files` are written as given. It is " +
                    "written into a staging folder renamed last, so it exists whole or not at all. Every path must " +
                    "stay inside the registered folder; `entrySha256` must be the SHA-256 of the entry file as the " +
                    "caller read it, which proves the registered folder is the one being published. A refused " +
                    "request starts no job and writes nothing.",
                inputSchema: {
                    type: "object",
                    properties: {
                        tileset: TILESET_ID_ARGUMENT,
                        project: {
                            type: "string",
                            description:
                                'Folder of the published project, relative to the registered folder; "" (the ' +
                                "default) for the registered folder itself.",
                        },
                        entry: {
                            type: "string",
                            description: `Entry tileset, relative to the project. Defaults to ${DEFAULT_PUBLISH_ENTRY}.`,
                        },
                        entrySha256: {
                            type: "string",
                            description: "SHA-256 of the entry file's bytes, 64 hexadecimal digits.",
                        },
                        into: {
                            type: "string",
                            description:
                                "Folder that receives the publication, relative to the registered folder. " +
                                `Defaults to <project>/${DEFAULT_PUBLISH_INTO}.`,
                        },
                        name: {
                            type: "string",
                            description:
                                'Name of the new folder: letters, digits, ".", "-" or "_", starting with a letter ' +
                                "or a digit. It must not exist.",
                        },
                        copy: RELATIVE_PATHS("Files copied unchanged, relative to the project."),
                        folders: RELATIVE_PATHS(
                            "Folders copied whole with everything below, relative to the project (the pyramid of " +
                                "a layer, say). A folder that does not exist is reported in `missing`.",
                        ),
                        files: {
                            type: "array",
                            description: "Files the caller made, written at their path in the publication.",
                            items: {
                                type: "object",
                                properties: {
                                    path: { type: "string", description: "Path in the publication." },
                                    text: { type: "string", description: "Content as text, written in UTF-8." },
                                    base64: { type: "string", description: "Content as bytes, in base64." },
                                },
                                required: ["path"],
                                additionalProperties: false,
                            },
                        },
                    },
                    required: ["tileset", "entrySha256", "name"],
                    additionalProperties: false,
                },
            },
            {
                name: "bake_layer",
                description:
                    "Bake a vector (.shp, .gpkg, .geojson) or a GeoTIFF of a project into a layer laid over the " +
                    "imagery of the Earth: a pyramid of transparent PNG tiles {z}/{x}/{y}.png of 256 pixels with its " +
                    "imagery.json, in contents/tiles/<id>/ of the project. Returns at once with a job: follow it with " +
                    "job_status, stop it with cancel_job. One source and one paint per layer. A tile that shows " +
                    "nothing is not written. The layer is baked aside and takes the place of the last one at the end. " +
                    "A refused request starts no job and writes nothing.",
                inputSchema: BAKE_ARGUMENTS,
            },
            {
                name: "resize_image",
                description:
                    "Write a reduced copy of a photo of a project, such as a 360 panorama, as a JPEG that keeps its " +
                    "Exif and XMP (place, height, heading) and its colour profile. The photo itself is left as it is, " +
                    "and a photo is never enlarged. Answers once the file is written, with both sizes.",
                inputSchema: RESIZE_ARGUMENTS,
            },
            {
                name: "job_status",
                description:
                    "Where a bake or a publication stands. A bake: status, progress (phase, tiles done and in all), " +
                    "then its bounds, its levels and the tiles written and empty. A publication: status (running, completed, failed, cancelled), progress " +
                    "(phase, files done and in all, bytes), and once completed the folder written, its served URL, " +
                    "the counts, the folders that were missing and the files this service does not serve by their " +
                    "extension; once failed, the step and the file.",
                inputSchema: JOB_ID_ARGUMENT,
            },
            {
                name: "cancel_job",
                description:
                    "Stop a running bake or publication: its staging folder is removed and nothing is left; the " +
                    "last bake of the layer stays as it was. A " +
                    "finished job is answered as it is.",
                inputSchema: JOB_ID_ARGUMENT,
            },
            {
                name: "server_info",
                description:
                    "Where this tile service runs: the HTTP base URL tiles are served from, the broker slot and broker " +
                    "address it is published on, the path of the registry file, and the registered datasets and tilesets.",
                inputSchema: NO_ARGUMENTS,
            },
        ];
    }

    override async executeToolAsync(_uri: string, name: string, args: Record<string, unknown>): Promise<McpToolResult> {
        try {
            const { registry, baseUrl } = this._context;
            const datasetsPath = this._context.datasetsPath ?? DEFAULT_DATASETS_PATH;
            const tilesetsPath = this._context.tilesetsPath ?? DEFAULT_TILESETS_PATH;
            switch (name) {
                case "list_datasets":
                    return json({
                        datasets: registry.list().map((entry) => ({
                            id: entry.id,
                            title: entry.title,
                            folder: entry.folder,
                            registeredAt: entry.registeredAt,
                            descriptors: descriptorUrls(entry, baseUrl, datasetsPath),
                        })),
                        builtin: this._context.builtins.map(({ id, title, urls }) => ({ id, title, urls })),
                    });
                case "register_dataset": {
                    const { entry, warnings } = await inspectDataset(args as unknown as IDatasetRequest);
                    const replaced = registry.get(entry.id) !== undefined;
                    await registry.put(entry);
                    return json({
                        id: entry.id,
                        title: entry.title,
                        folder: entry.folder,
                        replaced,
                        descriptors: descriptorUrls(entry, baseUrl, datasetsPath),
                        warnings,
                    });
                }
                case "describe_dataset": {
                    const entry = registry.get(checkId(args.id));
                    if (!entry)
                        throw new DatasetError(`no dataset "${String(args.id)}": call list_datasets for the ids`);
                    const urls = descriptorUrls(entry, baseUrl, datasetsPath);
                    const descriptors: Record<string, unknown> = {};
                    let bytes = 0;
                    for (const [role, file] of Object.entries(entry.descriptors)) {
                        const descriptor = JSON.parse(await readFile(join(entry.folder, file), "utf8")) as {
                            tiles: string;
                        };
                        const statistics = await tileStatistics(entry.folder, descriptor.tiles);
                        bytes += statistics.bytes;
                        descriptors[role] = {
                            file,
                            url: urls[role],
                            descriptor: rewriteTiles(descriptor, `${baseUrl}/${datasetsPath}/${entry.id}/`),
                            ...statistics,
                        };
                    }
                    return json({
                        id: entry.id,
                        title: entry.title,
                        folder: entry.folder,
                        registeredAt: entry.registeredAt,
                        bytes,
                        descriptors,
                    });
                }
                case "unregister_dataset": {
                    const id = checkId(args.id);
                    if (!(await registry.remove(id)))
                        throw new DatasetError(`no dataset "${id}" to unregister: call list_datasets for the ids`);
                    return json({ id, unregistered: true });
                }
                case "list_folders":
                    return json({ ...(await listFolders(typeof args.path === "string" && args.path ? args.path : undefined)) });
                case "register_project": {
                    const { folder, projectId } = await checkProjectFolder(args.folder, args.projectId);
                    const name = basename(folder);
                    const root = (await readFile(join(folder, "tileset.json")).then(() => true, () => false)) ? "tileset.json" : "tiles/3d/tileset.json";
                    const { entry, warnings } = await inspectTileset({
                        id: savedTilesetId(`${name}-${projectId.slice(0, 8)}`),
                        title: typeof args.title === "string" && args.title ? args.title : name,
                        folder,
                        root,
                    } as ITilesetRequest);
                    const replaced = registry.getTileset(entry.id) !== undefined;
                    await registry.putTileset(entry);
                    return json({ id: entry.id, title: entry.title, folder: entry.folder, replaced, ...tilesetUrls(entry, baseUrl, tilesetsPath), folderUrl: tilesetFolderUrl(entry, baseUrl, "", tilesetsPath), warnings });
                }
                case "list_tilesets":
                    return json({
                        tilesets: registry.listTilesets().map((entry) => ({
                            id: entry.id,
                            title: entry.title,
                            folder: entry.folder,
                            registeredAt: entry.registeredAt,
                            ...tilesetUrls(entry, baseUrl, tilesetsPath),
                        })),
                    });
                case "register_tileset": {
                    const { entry, warnings } = await inspectTileset(args as unknown as ITilesetRequest);
                    const replaced = registry.getTileset(entry.id) !== undefined;
                    await registry.putTileset(entry);
                    return json({
                        id: entry.id,
                        title: entry.title,
                        folder: entry.folder,
                        replaced,
                        ...tilesetUrls(entry, baseUrl, tilesetsPath),
                        warnings,
                    });
                }
                case "describe_tileset": {
                    const entry = registry.getTileset(checkId(args.id, "tileset"));
                    if (!entry)
                        throw new DatasetError(`no tileset "${String(args.id)}": call list_tilesets for the ids`);
                    let tileset: unknown;
                    try {
                        tileset = JSON.parse(await readFile(join(entry.folder, entry.root), "utf8"));
                    } catch (error) {
                        throw new DatasetError(
                            `root ${entry.root} of tileset "${entry.id}" is unreadable: ${(error as Error).message}; ` +
                                "register the tileset again once the root is rebuilt",
                        );
                    }
                    const errors = checkTileset(tileset);
                    return json({
                        id: entry.id,
                        title: entry.title,
                        folder: entry.folder,
                        registeredAt: entry.registeredAt,
                        rootPath: entry.root,
                        imageryPaths: entry.imagery,
                        ...tilesetUrls(entry, baseUrl, tilesetsPath),
                        assetVersion: (tileset as { asset?: { version?: unknown } } | null)?.asset?.version ?? null,
                        externalTilesets: errors.length === 0 ? externalTilesetUris(tileset) : [],
                        warnings:
                            errors.length === 0
                                ? await checkExternalTilesets(entry.folder, entry.root, tileset)
                                : errors.map((error) => `root: ${error}`),
                    });
                }
                case "unregister_tileset": {
                    const id = checkId(args.id, "tileset");
                    if (!(await registry.removeTileset(id)))
                        throw new DatasetError(`no tileset "${id}" to unregister: call list_tilesets for the ids`);
                    return json({ id, unregistered: true });
                }
                case "publish": {
                    const id = checkId(args.tileset, "tileset");
                    const entry = registry.getTileset(id);
                    if (!entry) throw new DatasetError(`no tileset "${id}": call list_tilesets for the ids`);
                    const request = args as unknown as IPublishRequest;
                    const job = await this._publications.start(entry, request, async (path, written) => {
                        if (request.destination === undefined) return tilesetFolderUrl(entry, baseUrl, path, tilesetsPath);
                        // Saved outside the registered folder: the publication is served on its own, under its name.
                        const name = basename(written);
                        const saved = await inspectTileset({ id: savedTilesetId(name), title: name, folder: written, root: request.entry ?? "tileset.json" } as ITilesetRequest);
                        await registry.putTileset(saved.entry);
                        return tilesetFolderUrl(saved.entry, baseUrl, "", tilesetsPath);
                    });
                    return json({ job });
                }
                case "bake_layer": {
                    const id = checkId(args.tileset, "tileset");
                    const entry = registry.getTileset(id);
                    if (!entry) throw new DatasetError(`no tileset "${id}": call list_tilesets for the ids`);
                    return json({ job: await this._bakes.start(entry, args as unknown as IBakeRequest) });
                }
                case "resize_image": {
                    const id = checkId(args.tileset, "tileset");
                    const entry = registry.getTileset(id);
                    if (!entry) throw new DatasetError(`no tileset "${id}": call list_tilesets for the ids`);
                    return json({ image: await resizeImage(entry, args as unknown as IResizeRequest) });
                }
                case "job_status":
                    return json({ job: this._jobsOf(args.jobId).status(args.jobId) });
                case "cancel_job":
                    return json({ job: this._jobsOf(args.jobId).cancel(args.jobId) });
                case "server_info":
                    return json({
                        baseUrl,
                        datasetsUrl: `${baseUrl}/${datasetsPath}`,
                        datasetsPath,
                        tilesetsUrl: `${baseUrl}/${tilesetsPath}`,
                        tilesetsPath,
                        slot: this._context.slot,
                        broker: this._context.broker,
                        registry: registry.path,
                        datasets: registry.list().map(({ id, title }) => ({ id, title })),
                        tilesets: registry.listTilesets().map((entry) => ({
                            id: entry.id,
                            title: entry.title,
                            root: tilesetUrls(entry, baseUrl, tilesetsPath).root,
                        })),
                        builtin: this._context.builtins.map(({ id, root }) => ({ id, root })),
                    });
                default:
                    return failure(
                        `unknown tool ${name}: call list_datasets, register_dataset, describe_dataset, unregister_dataset, ` +
                            "list_tilesets, register_tileset, describe_tileset, unregister_tileset, publish, bake_layer, resize_image, " +
                            "job_status, cancel_job or server_info",
                    );
            }
        } catch (error) {
            return failure(error instanceof Error ? error.message : String(error));
        }
    }
}
