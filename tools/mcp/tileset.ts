import { readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { checkDescriptor, findTiles } from "./descriptor";
import { checkId, DatasetError } from "./registry";

/**
 * A folder holding a 3D Tiles hierarchy, served file by file under `/tilesets/<id>/`. `root` and `imagery` are paths
 * relative to the folder, with forward slashes.
 */
export interface ITilesetEntry {
    id: string;
    title: string;
    folder: string;
    root: string;
    imagery: string[];
    registeredAt: string;
}

/** What a registration asks for. `root` defaults to {@link DEFAULT_TILESET_ROOT}. */
export interface ITilesetRequest {
    id: string;
    title?: string;
    folder: string;
    root?: string;
    imagery?: string[];
}

/** The root tileset of a GeoModels Studio project folder. */
export const DEFAULT_TILESET_ROOT = "tiles/3d/tileset.json";

/** Media types of the files a tileset folder may serve. Other files stay private. */
export const TILESET_CONTENT_TYPES: Readonly<Record<string, string>> = {
    ".json": "application/json",
    ".glb": "model/gltf-binary",
    ".b3dm": "application/octet-stream",
    ".pnts": "application/octet-stream",
    ".i3dm": "application/octet-stream",
    ".cmpt": "application/octet-stream",
    ".subtree": "application/octet-stream",
    ".bin": "application/octet-stream",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ktx2": "image/ktx2",
};

/** Whether `file` lies inside `folder` (or is the folder itself), both absolute. */
export function isInside(folder: string, file: string): boolean {
    const inside = relative(folder, file);
    return inside === "" || (!isAbsolute(inside) && !inside.split(sep).includes(".."));
}

/**
 * Check a path given relative to the tileset folder: relative, inside the folder, each part a plain name (no "..",
 * no empty part, no ":" that Windows reads as a drive or a stream), and a file of `extension` unless it is null.
 * Returns it with forward slashes and without a leading `./`.
 */
export function checkRelativePath(path: unknown, field: string, extension: string | null = ".json"): string {
    if (typeof path !== "string" || path.trim() === "")
        throw new DatasetError(
            `\`${field}\` must be a path relative to the folder, for instance "${DEFAULT_TILESET_ROOT}"`,
        );
    const normal = path
        .trim()
        .replace(/\\/gu, "/")
        .replace(/^(\.\/)+/u, "");
    if (isAbsolute(path) || /^[a-z][a-z0-9+.-]*:/iu.test(normal) || normal.startsWith("/"))
        throw new DatasetError(`\`${field}\` is "${path}": give it relative to the folder, not absolute`);
    if (normal.split("/").some((part) => part === ".." || part === ""))
        throw new DatasetError(
            `\`${field}\` is "${path}": it must stay inside the folder, without ".." or empty parts`,
        );
    if (normal.includes(":") || normal.includes("\u0000"))
        throw new DatasetError(`\`${field}\` is "${path}": a part of it holds ":" or a null character`);
    if (extension !== null && !normal.toLowerCase().endsWith(extension))
        throw new DatasetError(`\`${field}\` is "${path}": it must name a ${extension} file`);
    return normal;
}

/** Read a JSON file of the tileset folder, with a message naming the field that pointed at it. */
async function readJson(folder: string, path: string, field: string): Promise<unknown> {
    let text: string;
    try {
        text = await readFile(join(folder, path), "utf8");
    } catch {
        throw new DatasetError(`\`${field}\` "${path}" was not found in ${folder}`);
    }
    try {
        return JSON.parse(text) as unknown;
    } catch (error) {
        throw new DatasetError(`\`${field}\` "${path}" is not valid JSON: ${(error as Error).message}`);
    }
}

/** Check the 3D Tiles shape the registry relies on: an `asset.version` string and a `root` tile object. */
export function checkTileset(value: unknown): string[] {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        return ["the tileset must be a JSON object"];
    const record = value as { asset?: { version?: unknown }; root?: unknown };
    const errors: string[] = [];
    if (typeof record.asset !== "object" || record.asset === null || typeof record.asset.version !== "string")
        errors.push('`asset.version` must be a string, for instance "1.1"');
    if (typeof record.root !== "object" || record.root === null || Array.isArray(record.root))
        errors.push("`root` must be the root tile object");
    return errors;
}

interface ITileNode {
    content?: { uri?: unknown; url?: unknown };
    contents?: { uri?: unknown }[];
    children?: ITileNode[];
}

/**
 * The content URIs of a tileset that name an external tileset (a .json file), walking every tile. Absolute URLs and
 * data URIs are left out: they do not point into the folder.
 */
export function externalTilesetUris(tileset: unknown): string[] {
    const found: string[] = [];
    const visit = (tile: ITileNode | undefined) => {
        if (typeof tile !== "object" || tile === null) return;
        const uris = [tile.content?.uri, tile.content?.url, ...(tile.contents ?? []).map((content) => content?.uri)];
        for (const uri of uris) {
            if (typeof uri !== "string" || /^[a-z][a-z0-9+.-]*:/iu.test(uri) || uri.startsWith("/")) continue;
            if (uri.split(/[?#]/u, 1)[0]!.toLowerCase().endsWith(".json")) found.push(uri);
        }
        for (const child of Array.isArray(tile.children) ? tile.children : []) visit(child);
    };
    visit((tileset as { root?: ITileNode }).root);
    return found;
}

/**
 * Warnings for external tileset URIs of the root that do not resolve, against the root file, to an existing file
 * inside the folder. They are only warnings: the client follows the links, and a child may be built later.
 */
export async function checkExternalTilesets(folder: string, root: string, tileset: unknown): Promise<string[]> {
    const warnings: string[] = [];
    const base = dirname(join(folder, root));
    for (const uri of externalTilesetUris(tileset)) {
        let path: string;
        try {
            path = decodeURIComponent(uri.split(/[?#]/u, 1)[0]!);
        } catch {
            warnings.push(`external tileset "${uri}" is not a valid URI`);
            continue;
        }
        const file = resolve(base, path);
        if (!isInside(folder, file)) {
            warnings.push(
                `external tileset "${uri}" leaves the folder and will answer 404: register a parent folder that holds it`,
            );
            continue;
        }
        try {
            if ((await stat(file)).isFile()) continue;
        } catch {
            // Reported below.
        }
        warnings.push(`external tileset "${uri}" does not exist under ${folder}`);
    }
    return warnings;
}

/**
 * Check a registration against the files: the folder exists, the root parses as a 3D Tiles tileset, and each
 * imagery path is a tile descriptor. Missing external tilesets and imagery without a minLOD tile give warnings.
 */
export async function inspectTileset(
    request: ITilesetRequest,
    now: Date = new Date(),
): Promise<{ entry: ITilesetEntry; warnings: string[] }> {
    const id = checkId(request.id, "tileset");
    if (typeof request.folder !== "string" || request.folder.trim() === "")
        throw new DatasetError("`folder` must be the absolute path of the project folder");
    if (!isAbsolute(request.folder))
        throw new DatasetError(
            `folder "${request.folder}" must be an absolute path on the machine running the tile service`,
        );
    const folder = resolve(request.folder);
    let isDirectory = false;
    try {
        isDirectory = (await stat(folder)).isDirectory();
    } catch {
        throw new DatasetError(`folder ${folder} does not exist`);
    }
    if (!isDirectory) throw new DatasetError(`${folder} is a file, not a folder`);
    const root = checkRelativePath(request.root ?? DEFAULT_TILESET_ROOT, "root");
    const tileset = await readJson(folder, root, "root");
    const errors = checkTileset(tileset);
    if (errors.length > 0) throw new DatasetError(`root "${root}" is not a 3D Tiles tileset: ${errors.join("; ")}`);
    const warnings = await checkExternalTilesets(folder, root, tileset);
    if (request.imagery !== undefined && !Array.isArray(request.imagery))
        throw new DatasetError("`imagery` must be an array of descriptor paths relative to the folder");
    const imagery: string[] = [];
    for (const item of request.imagery ?? []) {
        const path = checkRelativePath(item, "imagery");
        const check = checkDescriptor(await readJson(folder, path, "imagery"));
        if (!check.descriptor) throw new DatasetError(`imagery "${path}" is refused: ${check.errors.join("; ")}`);
        warnings.push(...check.warnings.map((warning) => `${path}: ${warning}`));
        const [tile] = await findTiles(dirname(join(folder, path)), check.descriptor.tiles, {
            level: check.descriptor.minLOD,
            limit: 1,
        });
        if (!tile)
            warnings.push(
                `${path}: no tile of level minLOD ${check.descriptor.minLOD} matches "${check.descriptor.tiles}"`,
            );
        if (!imagery.includes(path)) imagery.push(path);
    }
    return {
        entry: {
            id,
            title: typeof request.title === "string" && request.title.trim() !== "" ? request.title.trim() : id,
            folder,
            root,
            imagery,
            registeredAt: now.toISOString(),
        },
        warnings,
    };
}

/** A path relative to the tileset folder as a URL path, each segment encoded. */
function urlPath(path: string): string {
    return path.split("/").map(encodeURIComponent).join("/");
}

/**
 * The URL a folder of a tileset is served at, `relative` to its registered folder with forward slashes, ending with a
 * slash so that relative URIs resolve inside it.
 */
export function tilesetFolderUrl(
    entry: ITilesetEntry,
    base: string,
    relative: string,
    path: string = DEFAULT_TILESETS_PATH,
): string {
    const inner = relative === "" ? "" : `${urlPath(relative)}/`;
    return `${base}/${path}/${entry.id}/${inner}`;
}

/** URL path segment under which tilesets are served unless the process is launched with another one. */
export const DEFAULT_TILESETS_PATH = "tilesets";

/**
 * The root tileset URL and the imagery descriptor URLs of a tileset under a server base URL, with tilesets served
 * under `/<path>/`.
 */
export function tilesetUrls(
    entry: ITilesetEntry,
    base: string,
    path: string = DEFAULT_TILESETS_PATH,
): { root: string; imagery: string[] } {
    const prefix = `${base}/${path}/${entry.id}/`;
    return {
        root: `${prefix}${urlPath(entry.root)}`,
        imagery: entry.imagery.map((path) => `${prefix}${urlPath(path)}`),
    };
}
