import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { checkDescriptor, DESCRIPTOR_ROLES, findTiles, type DescriptorRole, type ITileDescriptor } from "./descriptor";
import type { ITilesetEntry } from "./tileset";

/** A dataset folder served under `/datasets/<id>/`. Descriptor names are file names inside the folder. */
export interface IDatasetEntry {
    id: string;
    title: string;
    folder: string;
    descriptors: Partial<Record<DescriptorRole, string>>;
    registeredAt: string;
}

/** What a registration asks for. Without descriptors, the folder is searched for them. */
export interface IDatasetRequest {
    id: string;
    title?: string;
    folder: string;
    descriptors?: Partial<Record<DescriptorRole, string>>;
}

/** A refused request, with a message that says what to change. */
export class DatasetError extends Error {}

const ID = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const DESCRIPTOR_FILE = /^[^/\\]+\.json$/u;

/** Check a dataset or tileset id: lower case letters, digits, `-` and `_`, as it appears in URLs. */
export function checkId(id: unknown, kind: "dataset" | "tileset" = "dataset"): string {
    if (typeof id !== "string" || !ID.test(id))
        throw new DatasetError(
            `"${String(id)}" is not a ${kind} id: use 1 to 64 lower case letters, digits, "-" or "_", starting with a letter or digit`,
        );
    return id;
}

/** Read and check one descriptor file of a dataset folder. */
export async function readDescriptor(
    folder: string,
    file: string,
): Promise<{ descriptor: ITileDescriptor; warnings: string[] }> {
    if (!DESCRIPTOR_FILE.test(file))
        throw new DatasetError(`descriptor "${file}" must be a .json file name directly inside the dataset folder`);
    let text: string;
    try {
        text = await readFile(join(folder, file), "utf8");
    } catch {
        throw new DatasetError(`descriptor "${file}" was not found in ${folder}`);
    }
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch (error) {
        throw new DatasetError(`descriptor "${file}" is not valid JSON: ${(error as Error).message}`);
    }
    const check = checkDescriptor(value);
    if (!check.descriptor) throw new DatasetError(`descriptor "${file}" is refused: ${check.errors.join("; ")}`);
    return { descriptor: check.descriptor, warnings: check.warnings };
}

/**
 * Find the descriptors of a folder: imagery.json, elevation.json and normals.json first; failing those, any
 * top-level .json file that checks as a descriptor, keyed by its `content`.
 */
export async function discoverDescriptors(folder: string): Promise<Partial<Record<DescriptorRole, string>>> {
    const names = await readdir(folder);
    const found: Partial<Record<DescriptorRole, string>> = {};
    for (const role of DESCRIPTOR_ROLES) if (names.includes(`${role}.json`)) found[role] = `${role}.json`;
    if (Object.keys(found).length > 0) return found;
    for (const name of names.filter((name) => DESCRIPTOR_FILE.test(name)).sort()) {
        try {
            const { descriptor } = await readDescriptor(folder, name);
            const role = descriptor.content as DescriptorRole;
            if ((DESCRIPTOR_ROLES as readonly string[]).includes(role) && found[role] === undefined) found[role] = name;
        } catch {
            // Not a descriptor.
        }
    }
    return found;
}

/**
 * Check a registration against the files: the folder exists, each descriptor checks, and at least one tile of
 * level minLOD exists where the template names it. Returns the entry to store and the warnings to report.
 */
export async function inspectDataset(
    request: IDatasetRequest,
    now: Date = new Date(),
): Promise<{ entry: IDatasetEntry; warnings: string[] }> {
    const id = checkId(request.id);
    if (typeof request.folder !== "string" || request.folder.trim() === "")
        throw new DatasetError("`folder` must be the absolute path of the dataset folder");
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
    const roles = Object.keys(request.descriptors ?? {}).filter(
        (role) => !(DESCRIPTOR_ROLES as readonly string[]).includes(role),
    );
    if (roles.length > 0)
        throw new DatasetError(`unknown descriptor role ${roles.join(", ")}: use ${DESCRIPTOR_ROLES.join(", ")}`);
    const descriptors =
        request.descriptors && Object.keys(request.descriptors).length > 0
            ? request.descriptors
            : await discoverDescriptors(folder);
    if (Object.keys(descriptors).length === 0)
        throw new DatasetError(
            `no descriptor in ${folder}: add imagery.json, elevation.json or normals.json, or name them in \`descriptors\``,
        );
    const warnings: string[] = [];
    for (const [role, file] of Object.entries(descriptors) as [DescriptorRole, string][]) {
        const { descriptor, warnings: found } = await readDescriptor(folder, file);
        warnings.push(...found.map((warning) => `${file}: ${warning}`));
        if (descriptor.content !== role)
            warnings.push(`${file}: registered as ${role} but declares content "${descriptor.content}"`);
        const [tile] = await findTiles(folder, descriptor.tiles, { level: descriptor.minLOD, limit: 1 });
        if (!tile)
            throw new DatasetError(
                `${file}: no tile of level minLOD ${descriptor.minLOD} matches "${descriptor.tiles}" under ${folder}; ` +
                    "check the template, minLOD and the folder layout",
            );
    }
    return {
        entry: {
            id,
            title: typeof request.title === "string" && request.title.trim() !== "" ? request.title.trim() : id,
            folder,
            descriptors,
            registeredAt: now.toISOString(),
        },
        warnings,
    };
}

/**
 * Datasets and tilesets served by this process, kept in one JSON file (`datasets` and `tilesets` arrays) so a restart
 * serves the same sets. A file without `tilesets` opens as before. Dataset and tileset ids are separate namespaces.
 */
export class DatasetRegistry {
    private readonly _entries = new Map<string, IDatasetEntry>();
    private readonly _tilesets = new Map<string, ITilesetEntry>();

    private constructor(readonly path: string) {}

    /** Open the registry file, or start an empty registry when the file does not exist yet. */
    static async open(path: string): Promise<DatasetRegistry> {
        const registry = new DatasetRegistry(resolve(path));
        let text: string | undefined;
        try {
            text = await readFile(registry.path, "utf8");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (text !== undefined) {
            const value = JSON.parse(text) as { datasets?: IDatasetEntry[]; tilesets?: ITilesetEntry[] };
            for (const entry of value.datasets ?? []) registry._entries.set(entry.id, entry);
            for (const entry of value.tilesets ?? []) registry._tilesets.set(entry.id, entry);
        }
        return registry;
    }

    list(): IDatasetEntry[] {
        return [...this._entries.values()].sort((a, b) => a.id.localeCompare(b.id));
    }

    get(id: string): IDatasetEntry | undefined {
        return this._entries.get(id);
    }

    /** Store an entry, replacing one with the same id, and write the file. */
    async put(entry: IDatasetEntry): Promise<void> {
        this._entries.set(entry.id, entry);
        await this._save();
    }

    /** Remove an entry and write the file. Answers whether it existed. */
    async remove(id: string): Promise<boolean> {
        const existed = this._entries.delete(id);
        if (existed) await this._save();
        return existed;
    }

    listTilesets(): ITilesetEntry[] {
        return [...this._tilesets.values()].sort((a, b) => a.id.localeCompare(b.id));
    }

    getTileset(id: string): ITilesetEntry | undefined {
        return this._tilesets.get(id);
    }

    /** Store a tileset entry, replacing one with the same id, and write the file. */
    async putTileset(entry: ITilesetEntry): Promise<void> {
        this._tilesets.set(entry.id, entry);
        await this._save();
    }

    /** Remove a tileset entry and write the file. Answers whether it existed. */
    async removeTileset(id: string): Promise<boolean> {
        const existed = this._tilesets.delete(id);
        if (existed) await this._save();
        return existed;
    }

    /** Write to a temporary file first, so a stopped process never leaves half a registry. */
    private async _save(): Promise<void> {
        await mkdir(dirname(this.path), { recursive: true });
        const temporary = `${this.path}.${process.pid}.tmp`;
        await writeFile(
            temporary,
            `${JSON.stringify({ datasets: this.list(), tilesets: this.listTilesets() }, null, 2)}\n`,
        );
        await rename(temporary, this.path);
    }
}
