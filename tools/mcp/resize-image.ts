import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import sharp from "sharp";
import { checkWitness, isFolder, realAncestor } from "./bake-request";
import { PUBLISH_COMMIT_ATTEMPTS, retried } from "./publish";
import { DatasetError } from "./registry";
import { checkRelativePath, isInside, type ITilesetEntry } from "./tileset";

/** The quality of the JPEG written, out of 100, when the caller names none. */
export const RESIZE_QUALITY = 85;
/** The widths a photo is reduced to, in pixels: below, a panorama is unreadable; above, a JPEG cannot be written. */
export const RESIZE_MIN_WIDTH = 256;
export const RESIZE_MAX_WIDTH = 65535;
/** The largest photo read, in pixels: a panorama of 46,000 by 23,000. Past it, decoding takes gigabytes. */
export const RESIZE_MAX_INPUT_PIXELS = 2 ** 30;

/** What a `resize_image` call asks for, as the tool receives it. Paths are relative to the project. */
export interface IResizeRequest {
    /** Id of the registered tileset folder. */
    tileset: string;
    /** Folder of the project, relative to the registered folder; "" or absent for the folder itself. */
    project?: string;
    /** The photo to reduce: it is read, never written. */
    source: string;
    /** The JPEG to write; it must not be the source. */
    target: string;
    /** Width of the JPEG, in pixels; its height keeps the proportions. */
    width: number;
    /** Quality of the JPEG, 1 to 100; {@link RESIZE_QUALITY} by default. */
    quality?: number;
    /** Whether the file already at `target` may be replaced: refused by default. */
    overwrite?: boolean;
    /** A file the caller has just written, proof that it has this folder open; see `bake_layer`. */
    witness?: { path: string; sha256: string };
}

/** A photo, as it is and as it was written. */
export interface IResizedImage {
    path: string;
    width: number;
    height: number;
    bytes: number;
}
/** What a `resize_image` call wrote. */
export interface IResizeResult extends IResizedImage {
    source: IResizedImage;
    elapsedMs: number;
}

/**
 * The XMP of a reduced panorama: its `GPano` sizes are counted in pixels of the photo (the whole sphere, the part the
 * photo covers), so they are reduced as it is. The angles and the rest are left as they are.
 */
export function scaledPanoramaXmp(xmp: string, ratio: number): string {
    return xmp.replace(
        /(GPano:(?:CroppedArea|FullPano)\w*Pixels(?:\s*=\s*["']|>)\s*)(\d+)/gu,
        (_, before: string, pixels: string) => `${before}${Math.round(Number(pixels) * ratio)}`,
    );
}

/**
 * Write a reduced copy of a photo of a project, as a JPEG that keeps its Exif, its XMP and its colour profile: the
 * place, the height and the heading a panorama is set by. The source is left as it is. The JPEG is written aside, then
 * takes its place. The pixels are worked on in the threads of sharp: the HTTP server keeps answering.
 */
export async function resizeImage(entry: ITilesetEntry, request: IResizeRequest): Promise<IResizeResult> {
    const started = performance.now();
    const real = await realAncestor(entry.folder);
    const projectPath = request.project ? checkRelativePath(request.project, "project", null) : "";
    const project = resolve(entry.folder, projectPath);
    if (!(await isFolder(project)))
        throw new DatasetError(`\`project\` "${projectPath}" is not a folder of ${entry.folder}`);
    const source = checkRelativePath(request.source, "source", null),
        target = checkRelativePath(request.target, "target", null);
    if (!/\.jpe?g$/iu.test(target)) throw new DatasetError(`\`target\` "${target}" must be a .jpg or .jpeg file`);
    const { width, quality = RESIZE_QUALITY } = request;
    if (!Number.isInteger(width) || width < RESIZE_MIN_WIDTH || width > RESIZE_MAX_WIDTH)
        throw new DatasetError(`\`width\` must be a whole number from ${RESIZE_MIN_WIDTH} to ${RESIZE_MAX_WIDTH}`);
    if (!Number.isInteger(quality) || quality < 1 || quality > 100)
        throw new DatasetError("`quality` must be a whole number from 1 to 100");

    const from = join(project, source),
        to = join(project, target);
    for (const [field, path] of Object.entries({ source: from, target: to }))
        if (!isInside(real, await realAncestor(path)))
            throw new DatasetError(`\`${field}\` leads out of the registered folder`);
    const read = await stat(from).catch(() => undefined);
    if (!read?.isFile()) throw new DatasetError(`\`source\` "${source}" was not found in ${project}`);
    const there = await stat(to).catch(() => undefined);
    // The same file under another spelling (case, a link) is the source too.
    if (there && there.ino === read.ino && there.dev === read.dev)
        throw new DatasetError("`target` is the source: name another file, the photo itself is never replaced");
    if (there && request.overwrite !== true)
        throw new DatasetError(`\`target\` "${target}" already exists: name another file, or set \`overwrite\``);
    await checkWitness(entry, real, project, request.witness);

    const image = sharp(from, { limitInputPixels: RESIZE_MAX_INPUT_PIXELS });
    const metadata = await image.metadata().catch((error: unknown) => {
        throw new DatasetError(
            `\`source\` "${source}" is not an image that can be read: ${error instanceof Error ? error.message : String(error)}`,
        );
    });
    if (metadata.width <= width)
        throw new DatasetError(
            `"${source}" is ${metadata.width} pixels wide: \`width\` must be smaller, a photo is never enlarged`,
        );

    const staging = join(dirname(to), `.${basename(to)}-${randomUUID()}`);
    await mkdir(dirname(to), { recursive: true });
    try {
        let writer = image.resize({ width }).keepMetadata().jpeg({ quality });
        if (metadata.xmp)
            writer = writer.withXmp(scaledPanoramaXmp(metadata.xmp.toString("utf8"), width / metadata.width));
        const written = await writer.toFile(staging);
        await retried(() => rename(staging, to), PUBLISH_COMMIT_ATTEMPTS);
        return {
            path: target,
            width: written.width,
            height: written.height,
            bytes: written.size,
            source: { path: source, width: metadata.width, height: metadata.height, bytes: read.size },
            elapsedMs: Math.round(performance.now() - started),
        };
    } catch (error) {
        await rm(staging, { force: true }).catch(() => undefined);
        throw error;
    }
}
