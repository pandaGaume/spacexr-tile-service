import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { DatasetError } from "./registry";

/**
 * The folders of this machine, for a caller that cannot see its disk (a page in a browser): it chooses through
 * {@link listFolders} where its project lies (`register_project`) and where to save a publication (`publish` with a
 * `destination`), and this service, which knows the paths, does the rest.
 */

/** A folder the caller may choose, as {@link listFolders} answers. */
export interface IFolderEntry {
    name: string;
    path: string;
}

/** What {@link listFolders} answers: the folder listed (null for the roots), its parent, its folders, the home folder. */
export interface IFolderListing {
    path: string | null;
    parent: string | null;
    folders: IFolderEntry[];
    home: string;
}

/** Whether a folder is listed: hidden folders (`.git`, `$Recycle.Bin`...) and those of the system are left out. */
const listed = (name: string): boolean => !name.startsWith(".") && !name.startsWith("$") && name !== "System Volume Information";

/**
 * The folders the caller may choose from: with no path, the roots of the machine (the drives on Windows, `/`
 * elsewhere); with a path, the folders in it, sorted by name. Files are not listed.
 */
export async function listFolders(path?: string): Promise<IFolderListing> {
    const home = homedir();
    if (!path) {
        if (process.platform !== "win32") return { path: null, parent: null, folders: [{ name: "/", path: "/" }], home };
        const drives: IFolderEntry[] = [];
        for (const letter of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
            const root = `${letter}:\\`;
            if (await stat(root).then((info) => info.isDirectory(), () => false)) drives.push({ name: `${letter}:`, path: root });
        }
        return { path: null, parent: null, folders: drives, home };
    }
    if (!isAbsolute(path)) throw new DatasetError(`folder ${path} is not an absolute path`);
    const folder = resolve(path);
    const entries = await readdir(folder, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        throw new DatasetError(`folder ${folder} cannot be listed: ${error.code ?? error.message}`);
    });
    const folders = entries
        .filter((entry) => entry.isDirectory() && listed(entry.name))
        .map((entry) => ({ name: entry.name, path: join(folder, entry.name) }))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    const top = parse(folder).root;
    return { path: folder, parent: folder === top ? null : dirname(folder), folders, home };
}

/** The id a folder is served under, from a name: as tileset ids are written. */
export function savedTilesetId(name: string): string {
    const id = name
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 64);
    return id || "publication";
}

/**
 * The folder of a GeoModels Studio project, checked to be the one the caller means: its settings (`.geomodel/` in the
 * layout of the norm, `.geomodels/` before) name `projectId`. A caller in a browser knows its project by that id only.
 */
export async function checkProjectFolder(folder: unknown, projectId: unknown): Promise<{ folder: string; projectId: string }> {
    if (typeof folder !== "string" || !isAbsolute(folder)) throw new DatasetError("folder must be an absolute path");
    if (typeof projectId !== "string" || !projectId.trim()) throw new DatasetError("projectId must be the id of the project");
    const path = resolve(folder);
    for (const settings of [join(path, ".geomodel", "settings.json"), join(path, ".geomodels", "settings.json")]) {
        let read: { projectId?: unknown };
        try {
            read = JSON.parse(await readFile(settings, "utf8")) as { projectId?: unknown };
        } catch {
            continue;
        }
        if (read.projectId === projectId) return { folder: path, projectId };
        throw new DatasetError(`${path} holds another project (${String(read.projectId)}), not ${projectId}: choose the folder of this project`);
    }
    throw new DatasetError(`${path} holds no GeoModels project (.geomodel/settings.json): choose the folder of the project`);
}
