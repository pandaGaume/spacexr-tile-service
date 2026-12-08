import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { DatasetError } from "./registry";
import { checkRelativePath, isInside, TILESET_CONTENT_TYPES, type ITilesetEntry } from "./tileset";

/**
 * How many copies run at once. Copying many small files is bound by the time to open, create and close each file
 * (and by the on-access scan of Windows Defender on each new file), not by bandwidth. Measured on NordX-V2 (Windows
 * 11, NTFS, Defender on, 2026-11-23): about 1,000 tile files a second whatever the pool from 4 to 32, a little less
 * at 64; the whole publication, 58,316 files and 1 GB, was copied in about 53 s with 16. A few in flight hide the
 * latency of each file; more only queue on the disk.
 */
export const PUBLISH_COPY_CONCURRENCY = 16;

/**
 * How many times a copy or a write is tried before its refusal is reported. Another process (an antivirus, an indexer)
 * may hold a file that has just been created, and Windows then refuses it for a moment; the GeoModels Studio meets
 * that about once in a few thousand files and retries as many times (`FILE_WRITE_ATTEMPTS`).
 */
export const PUBLISH_WRITE_ATTEMPTS = 4;

/** How long the first retry of a refused copy or write waits, in milliseconds; each one waits twice as long. */
export const PUBLISH_RETRY_MILLISECONDS = 100;

/**
 * How many times the staging folder is renamed to its final name before the failure is reported. A scan may still
 * hold a handle on a file inside the folder just after it was written, which makes Windows refuse to move the folder
 * for longer than a single file is held: more attempts than for a file, with the same doubling wait.
 */
export const PUBLISH_COMMIT_ATTEMPTS = 8;

/**
 * The prefix of the folder a publication is written into before it gets its name. It starts with a dot, which no
 * publication name may: a staging folder is never taken for a publication, and one left by a stopped process is
 * recognised and removed ({@link sweepStaging}).
 */
export const PUBLISH_STAGING_PREFIX = ".publishing-";

/** Error codes with which Windows refuses a file another process holds for a moment. */
const RETRYABLE_CODES: ReadonlySet<string> = new Set(["EBUSY", "EPERM", "EACCES"]);

/** A publication name: one plain folder name, starting with a letter or a digit, as `v2-<time>-<id>`. */
const PUBLICATION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/u;

/** A file the caller made, written in the publication: text as UTF-8, or bytes in base64. */
export interface IPublishedFile {
    path: string;
    text?: string;
    base64?: string;
}

/** What a `publish` call asks for, as the tool receives it. Paths use forward slashes. */
export interface IPublishRequest {
    /** Id of the registered tileset folder the publication is copied from and written into. */
    tileset: string;
    /** Folder of the published project, relative to the registered folder; "" or absent for the folder itself. */
    project?: string;
    /** Entry tileset, relative to the project. */
    entry?: string;
    /** SHA-256 of the entry file as the caller read it, in hexadecimal: proof the folder is the one it read. */
    entrySha256: string;
    /** Folder that receives the publication, relative to the registered folder; `<project>/exports` when absent. */
    into?: string;
    /**
     * Absolute folder of this machine that receives the publication instead, outside the registered folder ("save
     * as"): it must exist. The publication is served on its own once written. Not with `into`.
     */
    destination?: string;
    /** Name of the new folder; it must not exist. */
    name: string;
    /** Files copied unchanged, relative to the project; each lands at the same path in the publication. */
    copy?: string[];
    /** Folders copied whole with everything below, relative to the project, at the same path in the publication. */
    folders?: string[];
    /** Files the caller made, at their path in the publication. */
    files?: IPublishedFile[];
}

/** Default entry tileset of a project laid out by the norm (T1). */
export const DEFAULT_PUBLISH_ENTRY = "tileset.json";
/** Default folder of a project that receives its publications, as the GeoModels Studio writes them. */
export const DEFAULT_PUBLISH_INTO = "exports";

/** A source file and where it lands, relative to the publication folder. */
interface ICopyItem {
    source: string;
    path: string;
    /** Found while listing a folder copied whole, its real path already checked inside the registered folder. */
    listed?: boolean;
}

/** A checked publication, every path resolved: what {@link writePublication} writes. */
export interface IPublicationPlan {
    /** The registered folder as given, and as its real path, which confinement compares against. */
    folder: string;
    realFolder: string;
    /** The publication's folder relative to the registered folder, forward slashes. */
    path: string;
    /** The folder that receives it, its final folder, and the staging folder it is written in first. */
    into: string;
    /** Saved into a folder the caller chose (`destination`): it may lie outside the registered folder, its sources not. */
    saveAs?: boolean;
    target: string;
    staging: string;
    copies: ICopyItem[];
    folders: ICopyItem[];
    files: { path: string; data: Buffer }[];
}

/** Where a publication stands, read while it runs. */
export interface IPublishProgress {
    phase: "listing" | "copying" | "writing" | "committing" | "done";
    /** Files copied or written so far, and in all (known once the folders are listed). */
    done: number;
    total: number;
    bytes: number;
}

/** What a written publication holds. */
export interface IPublishResult {
    /** The publication's folder: absolute, and relative to the registered folder with forward slashes. */
    folder: string;
    path: string;
    copied: number;
    generated: number;
    bytes: number;
    elapsedMs: number;
    /** Folders asked to be copied whole that do not exist: reported, as the Studio reports a layer it cannot read. */
    missing: string[];
    /** Written files the tileset handler does not serve (its extension is not a tile extension), by extension. */
    unserved: { extension: string; count: number; example: string }[];
}

/** A copy of one file to another that must not exist yet. */
export type CopyFunction = (source: string, destination: string) => Promise<void>;

/** Copy-on-write where the file system can (Node falls back to a plain copy), never over an existing file. */
export const defaultCopy: CopyFunction = (source, destination) =>
    copyFile(source, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);

export interface IWriteOptions {
    signal?: AbortSignal;
    /** Read while the publication runs; updated in place. */
    progress?: IPublishProgress;
    copy?: CopyFunction;
    concurrency?: number;
    attempts?: number;
    commitAttempts?: number;
    retryMilliseconds?: number;
}

/** The relative path of a folder with forward slashes; "" for the registered folder itself (absent, "", "." or "./"). */
function checkFolderPath(path: unknown, field: string): string {
    if (path === undefined || path === "" || path === "." || path === "./") return "";
    return checkRelativePath(path, field, null);
}

/** Join relative paths with forward slashes, leaving out empty ones. */
const joinRelative = (...parts: string[]): string => parts.filter((part) => part !== "").join("/");

/** The nearest existing folder at or above `path`, as a real path. */
async function realAncestor(path: string): Promise<string> {
    for (let current = path; ; current = dirname(current)) {
        try {
            return await realpath(current);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(current) === current) throw error;
        }
    }
}

/** Whether a path exists, without following anything else. */
async function exists(path: string): Promise<boolean> {
    try {
        await stat(path);
        return true;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
    }
}

/**
 * Check a `publish` request against the registered folder and resolve every path, before anything is written. Any
 * path outside the registered folder, an entry that is not the one the caller read, a name already taken or a
 * destination given twice is refused with a {@link DatasetError} that says what to change.
 */
export async function preparePublication(entry: ITilesetEntry, request: IPublishRequest): Promise<IPublicationPlan> {
    const folder = entry.folder;
    const realFolder = await realpath(folder).catch(() => {
        throw new DatasetError(`folder ${folder} of tileset "${entry.id}" no longer exists: register it again`);
    });
    const project = checkFolderPath(request.project, "project");
    const projectFolder = resolve(folder, project);
    if (request.destination !== undefined && request.into !== undefined)
        throw new DatasetError("give either `into` (inside the registered folder) or `destination` (an absolute folder), not both");
    let intoPath: string, into: string;
    if (request.destination !== undefined) {
        // Saved as: a folder of the machine the caller chose, outside the registered folder or not.
        if (typeof request.destination !== "string" || !isAbsolute(request.destination))
            throw new DatasetError("`destination` must be the absolute path of an existing folder");
        into = resolve(request.destination);
        if (!(await stat(into).then((info) => info.isDirectory(), () => false)))
            throw new DatasetError(`\`destination\` ${into} is not an existing folder`);
        intoPath = into.split(sep).join("/");
    } else {
        intoPath = request.into === undefined ? joinRelative(project, DEFAULT_PUBLISH_INTO) : checkFolderPath(request.into, "into");
        into = resolve(folder, intoPath);
        if (!isInside(realFolder, await realAncestor(into)))
            throw new DatasetError(`\`into\` "${intoPath}" leads out of the registered folder ${folder}`);
    }

    if (typeof request.name !== "string" || !PUBLICATION_NAME.test(request.name))
        throw new DatasetError(
            `\`name\` "${String(request.name)}" must be one folder name of letters, digits, ".", "-" or "_", ` +
                "starting with a letter or a digit",
        );
    const target = join(into, request.name);
    if (await exists(target)) throw new DatasetError(`${joinRelative(intoPath, request.name)} exists already`);

    // The entry the caller read must be the one on disk: the registered folder is then the one it publishes.
    const entryPath = checkRelativePath(request.entry ?? DEFAULT_PUBLISH_ENTRY, "entry");
    const entryFile = resolve(projectFolder, entryPath);
    let bytes: Buffer;
    try {
        if (!isInside(realFolder, await realpath(entryFile))) throw new Error("outside");
        bytes = await readFile(entryFile);
    } catch {
        throw new DatasetError(`entry ${joinRelative(project, entryPath)} was not found in ${folder}`);
    }
    const expected = typeof request.entrySha256 === "string" ? request.entrySha256.toLowerCase() : "";
    if (!SHA256_HEX.test(expected))
        throw new DatasetError("`entrySha256` must be the SHA-256 of the entry file, 64 hexadecimal digits");
    if (createHash("sha256").update(bytes).digest("hex") !== expected)
        throw new DatasetError(
            `entry ${joinRelative(project, entryPath)} of ${folder} is not the one read: the folder registered as ` +
                `"${entry.id}" is not the folder being published, or the entry changed since`,
        );

    const destinations = new Set<string>();
    const claim = (path: string, field: string): string => {
        if (destinations.has(path)) throw new DatasetError(`\`${field}\` names "${path}" a second time`);
        destinations.add(path);
        return path;
    };
    const list = (value: unknown, field: string): unknown[] => {
        if (value === undefined) return [];
        if (!Array.isArray(value)) throw new DatasetError(`\`${field}\` must be an array`);
        return value;
    };
    const copies = list(request.copy, "copy").map((item) => {
        const path = claim(checkRelativePath(item, "copy", null), "copy");
        return { source: resolve(projectFolder, path), path };
    });
    const folderPaths = list(request.folders, "folders").map((item) => checkRelativePath(item, "folders", null));
    const folders = [...new Set(folderPaths)].map((path) => ({ source: resolve(projectFolder, path), path }));
    const files = list(request.files, "files").map((item) => {
        const file = item as IPublishedFile;
        if (typeof file !== "object" || file === null) throw new DatasetError("each of `files` must be an object");
        const path = claim(checkRelativePath(file.path, "files", null), "files");
        const inFolder = folders.find((folder) => path.startsWith(`${folder.path}/`));
        if (inFolder)
            throw new DatasetError(`\`files\` names "${path}", inside "${inFolder.path}" which is copied whole`);
        if (typeof file.text === "string" && file.base64 === undefined)
            return { path, data: Buffer.from(file.text, "utf8") };
        if (typeof file.base64 === "string" && file.text === undefined) {
            if (file.base64.length % 4 !== 0 || !BASE64.test(file.base64))
                throw new DatasetError(`\`files\` "${path}": \`base64\` is not valid base64`);
            return { path, data: Buffer.from(file.base64, "base64") };
        }
        throw new DatasetError(`\`files\` "${path}" must carry either \`text\` or \`base64\``);
    });
    for (const item of [...copies, ...folders])
        if (!isInside(folder, item.source))
            throw new DatasetError(`"${item.path}" leads out of the registered folder ${folder}`);

    return {
        folder,
        realFolder,
        path: joinRelative(intoPath, request.name),
        into,
        ...(request.destination !== undefined ? { saveAs: true } : {}),
        target,
        staging: join(into, `${PUBLISH_STAGING_PREFIX}${request.name}`),
        copies,
        folders,
        files,
    };
}

/**
 * Run an action again while Windows refuses its file for a moment (`EBUSY`, `EPERM`, `EACCES`), up to `attempts`
 * times, waiting `wait` milliseconds doubled each time. Any other failure, or the last refusal, is thrown.
 */
export async function retried<T>(
    action: () => Promise<T>,
    attempts: number = PUBLISH_WRITE_ATTEMPTS,
    wait: number = PUBLISH_RETRY_MILLISECONDS,
    signal?: AbortSignal,
): Promise<T> {
    for (let attempt = 1; ; attempt++) {
        try {
            return await action();
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (attempt >= attempts || code === undefined || !RETRYABLE_CODES.has(code)) throw error;
        }
        signal?.throwIfAborted();
        await new Promise((accept) => setTimeout(accept, wait * 2 ** (attempt - 1)));
    }
}

/** Run `work` on each item with at most `concurrency` at once; the first failure stops the others and is thrown. */
async function pool<T>(
    items: readonly T[],
    concurrency: number,
    work: (item: T) => Promise<void>,
    signal?: AbortSignal,
): Promise<void> {
    let next = 0;
    let failure: { error: unknown } | undefined;
    const worker = async (): Promise<void> => {
        while (failure === undefined && next < items.length) {
            const item = items[next++]!;
            try {
                signal?.throwIfAborted();
                await work(item);
            } catch (error) {
                failure ??= { error };
            }
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
    if (failure) throw failure.error;
}

/** A failure that names the step and the file it happened on. */
const stepError = (step: string, path: string, error: unknown): Error =>
    new Error(`${step} ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });

/**
 * The files of the folders copied whole, each at its path in the publication. A folder that does not exist is
 * reported in `missing`; any entry, symbolic links included, must stay inside the registered folder.
 */
async function listFolders(
    plan: IPublicationPlan,
    signal: AbortSignal | undefined,
): Promise<{ items: ICopyItem[]; missing: string[] }> {
    const items: ICopyItem[] = [];
    const missing: string[] = [];
    const visited = new Set<string>();
    const walk = async (directory: string, path: string): Promise<void> => {
        signal?.throwIfAborted();
        const real = await realpath(directory);
        if (!isInside(plan.realFolder, real)) throw new Error(`${path} leads out of the registered folder`);
        if (visited.has(real)) return;
        visited.add(real);
        for (const entry of await readdir(directory, { withFileTypes: true })) {
            const source = join(directory, entry.name);
            const inner = `${path}/${entry.name}`;
            let isDirectory = entry.isDirectory();
            if (entry.isSymbolicLink()) {
                if (!isInside(plan.realFolder, await realpath(source)))
                    throw new Error(`${inner} leads out of the registered folder`);
                isDirectory = (await stat(source)).isDirectory();
            }
            if (isDirectory) await walk(source, inner);
            else items.push({ source, path: inner, listed: true });
        }
    };
    for (const folder of plan.folders) {
        try {
            if (!(await stat(folder.source)).isDirectory()) throw stepError("listing", folder.path, "not a folder");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            missing.push(folder.path);
            continue;
        }
        try {
            await walk(folder.source, folder.path);
        } catch (error) {
            throw stepError("listing", folder.path, error);
        }
    }
    return { items, missing };
}

/** Group the written paths whose extension the tileset handler does not serve. */
function unservedFiles(paths: readonly string[]): IPublishResult["unserved"] {
    const found = new Map<string, { extension: string; count: number; example: string }>();
    for (const path of paths) {
        const extension = extname(path).toLowerCase();
        if (TILESET_CONTENT_TYPES[extension] !== undefined) continue;
        const group = found.get(extension) ?? { extension, count: 0, example: path };
        group.count++;
        found.set(extension, group);
    }
    return [...found.values()];
}

/**
 * Write a checked publication: everything goes into the staging folder first, which is renamed to the final name
 * as the last step. A failure or a cancel removes the staging folder before it is thrown: a publication is there
 * whole or not at all. A file named in `copy` that is missing fails the publication (what the caller checked would
 * not be what is written); a folder to copy whole that is missing is only reported.
 */
export async function writePublication(plan: IPublicationPlan, options: IWriteOptions = {}): Promise<IPublishResult> {
    const started = performance.now();
    const signal = options.signal;
    const progress = options.progress ?? { phase: "listing", done: 0, total: 0, bytes: 0 };
    const attempts = options.attempts ?? PUBLISH_WRITE_ATTEMPTS;
    const wait = options.retryMilliseconds ?? PUBLISH_RETRY_MILLISECONDS;
    const copy = options.copy ?? defaultCopy;
    progress.phase = "listing";
    const { items: listed, missing } = await listFolders(plan, signal);
    // A file named in `copy` and found again in a folder copied whole is copied once.
    const named = new Set(plan.copies.map((item) => item.path));
    const generated = new Set(plan.files.map((file) => file.path));
    const copies = [...plan.copies];
    for (const item of listed) {
        if (named.has(item.path)) continue;
        if (generated.has(item.path)) throw stepError("listing", item.path, "it is also a file given in `files`");
        named.add(item.path);
        copies.push(item);
    }
    progress.total = copies.length + plan.files.length;

    await mkdir(plan.into, { recursive: true });
    if (!plan.saveAs && !isInside(plan.realFolder, await realpath(plan.into)))
        throw new Error(`${plan.into} leads out of the registered folder`);
    await mkdir(plan.staging);
    try {
        const folders = [
            ...new Set([...copies.map((item) => item.path), ...generated].map((path) => dirname(path))),
        ].filter((path) => path !== ".");
        // Parents before children, so each folder is made once.
        folders.sort((a, b) => a.length - b.length);
        for (const folder of folders) await mkdir(join(plan.staging, folder), { recursive: true });

        progress.phase = "copying";
        await pool(
            copies,
            options.concurrency ?? PUBLISH_COPY_CONCURRENCY,
            async (item) => {
                try {
                    // A listed file was checked while listing; a named one is checked here.
                    if (!item.listed && !isInside(plan.realFolder, await realpath(item.source)))
                        throw new Error("it leads out of the registered folder");
                    const info = await stat(item.source);
                    if (!info.isFile()) throw new Error("it is not a file");
                    await retried(() => copy(item.source, join(plan.staging, item.path)), attempts, wait, signal);
                    progress.bytes += info.size;
                    progress.done++;
                } catch (error) {
                    if (signal?.aborted) throw signal.reason;
                    throw stepError("copying", item.path, error);
                }
            },
            signal,
        );

        progress.phase = "writing";
        for (const file of plan.files) {
            signal?.throwIfAborted();
            try {
                await retried(
                    () => writeFile(join(plan.staging, file.path), file.data, { flag: "wx" }),
                    attempts,
                    wait,
                    signal,
                );
            } catch (error) {
                throw stepError("writing", file.path, error);
            }
            progress.bytes += file.data.length;
            progress.done++;
        }

        progress.phase = "committing";
        signal?.throwIfAborted();
        if (await exists(plan.target)) throw stepError("committing", plan.path, "a folder of that name appeared");
        try {
            await retried(
                () => rename(plan.staging, plan.target),
                options.commitAttempts ?? PUBLISH_COMMIT_ATTEMPTS,
                wait,
                signal,
            );
        } catch (error) {
            throw stepError("committing", plan.path, error);
        }
    } catch (error) {
        await removeFolder(plan.staging, attempts, wait);
        throw error;
    }
    progress.phase = "done";
    return {
        folder: plan.target,
        path: plan.path,
        copied: copies.length,
        generated: plan.files.length,
        bytes: progress.bytes,
        elapsedMs: Math.round(performance.now() - started),
        missing,
        unserved: unservedFiles([...copies.map((item) => item.path), ...generated]),
    };
}

/** Remove a folder and all below, retried while Windows holds a file of it for a moment. */
async function removeFolder(path: string, attempts: number, wait: number): Promise<void> {
    await rm(path, { recursive: true, force: true, maxRetries: attempts, retryDelay: wait }).catch(() => undefined);
}

/**
 * Remove the staging folders a stopped process left in `into`, except those named in `keep` (the ones of the
 * publications running now). Answers the names removed. A missing `into` has none.
 */
export async function sweepStaging(
    into: string,
    keep: ReadonlySet<string> = new Set(),
    attempts: number = PUBLISH_WRITE_ATTEMPTS,
    wait: number = PUBLISH_RETRY_MILLISECONDS,
): Promise<string[]> {
    let entries;
    try {
        entries = await readdir(into, { withFileTypes: true });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
    }
    const swept: string[] = [];
    for (const entry of entries) {
        if (!entry.isDirectory() || !entry.name.startsWith(PUBLISH_STAGING_PREFIX) || keep.has(entry.name)) continue;
        await removeFolder(join(into, entry.name), attempts, wait);
        swept.push(entry.name);
    }
    return swept;
}
