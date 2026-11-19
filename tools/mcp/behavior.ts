import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
    McpBehaviorBase,
    type McpResource,
    type McpResourceTemplate,
    type McpTool,
    type McpToolResult,
} from "@cyanmycelium/mcp-core";
import { DESCRIPTOR_ROLES, rewriteTiles, tileStatistics } from "./descriptor";
import { DEFAULT_DATASETS_PATH, descriptorUrls } from "./http";
import { checkId, DatasetError, inspectDataset, type DatasetRegistry, type IDatasetRequest } from "./registry";
import {
    checkExternalTilesets,
    checkTileset,
    DEFAULT_TILESET_ROOT,
    DEFAULT_TILESETS_PATH,
    externalTilesetUris,
    inspectTileset,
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

/** The tools of the `tiles` slot: a registry of local tile folders served over HTTP by this process. */
export class TileServiceBehavior extends McpBehaviorBase {
    constructor(private readonly _context: ITileServiceContext) {
        super({ domain: "spacexr", namespace: "tiles", name: "SpaceXR tiles" });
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
                            "list_tilesets, register_tileset, describe_tileset, unregister_tileset or server_info",
                    );
            }
        } catch (error) {
            return failure(error instanceof Error ? error.message : String(error));
        }
    }
}
