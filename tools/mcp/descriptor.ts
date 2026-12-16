import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

/** Descriptor roles a dataset folder may hold. The role names the descriptor file the registry looks for first. */
export const DESCRIPTOR_ROLES = ["imagery", "elevation", "normals"] as const;
export type DescriptorRole = (typeof DESCRIPTOR_ROLES)[number];

/**
 * The fields the registry reads from a tile descriptor. Every other field is kept and served unchanged: the
 * registry is scheme-agnostic and serves what the descriptor declares, cube or projected.
 */
export interface ITileDescriptor {
    scheme: string;
    content: string;
    tiles: string;
    minLOD: number;
    maxLOD: number;
    [key: string]: unknown;
}

/** Outcome of a descriptor check. Errors refuse the descriptor; warnings only inform. */
export interface IDescriptorCheck {
    descriptor?: ITileDescriptor;
    errors: string[];
    warnings: string[];
}

const LEVEL = /\{(z|lod|level)\}/u;
const PLACEHOLDER = /\{([a-z]+)\}/giu;

const isInteger = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);
const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/**
 * Check the generic shape of a tile descriptor: `scheme`, `content` and a relative `tiles` template naming a level
 * and a column and row, with integer `minLOD` and `maxLOD`. Optional fields common to the known schemes
 * (`spacexr-cube-equiangular/v1`, `spacexr-web-mercator/v1`) are checked only when present.
 */
export function checkDescriptor(value: unknown): IDescriptorCheck {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (typeof value !== "object" || value === null || Array.isArray(value))
        return { errors: ["the descriptor must be a JSON object"], warnings };
    const record = value as Record<string, unknown>;
    if (typeof record.scheme !== "string" || record.scheme.length === 0)
        errors.push("`scheme` must be a non-empty string, for instance spacexr-cube-equiangular/v1");
    if (typeof record.content !== "string" || record.content.length === 0)
        errors.push("`content` must be a non-empty string: elevation, imagery or normals");
    else if (!(DESCRIPTOR_ROLES as readonly string[]).includes(record.content))
        warnings.push(`\`content\` is "${record.content}", which is none of ${DESCRIPTOR_ROLES.join(", ")}`);
    if (!isInteger(record.minLOD) || record.minLOD < 0) errors.push("`minLOD` must be a non-negative integer");
    if (!isInteger(record.maxLOD) || record.maxLOD < 0) errors.push("`maxLOD` must be a non-negative integer");
    if (isInteger(record.minLOD) && isInteger(record.maxLOD) && record.minLOD > record.maxLOD)
        errors.push(`\`minLOD\` (${record.minLOD}) is greater than \`maxLOD\` (${record.maxLOD})`);
    if (typeof record.tiles !== "string" || record.tiles.length === 0)
        errors.push('`tiles` must be a URL template string, for instance "./{z}/{x}/{y}.png"');
    else errors.push(...checkTemplate(record.tiles));
    if (record.tileSize !== undefined && (!isInteger(record.tileSize) || record.tileSize <= 0))
        errors.push("`tileSize`, when present, must be a positive integer");
    if (
        record.referenceRadii !== undefined &&
        (!Array.isArray(record.referenceRadii) ||
            record.referenceRadii.length !== 3 ||
            !record.referenceRadii.every((radius) => isFiniteNumber(radius) && radius > 0))
    )
        errors.push("`referenceRadii`, when present, must be three positive numbers");
    if (record.bounds !== undefined) {
        const bounds = record.bounds as Record<string, unknown> | null;
        if (
            typeof bounds !== "object" ||
            bounds === null ||
            !["west", "south", "east", "north"].every((side) => isFiniteNumber(bounds[side]))
        )
            errors.push("`bounds`, when present, must hold numeric west, south, east and north");
    }
    if (
        record.subdomains !== undefined &&
        (!Array.isArray(record.subdomains) || !record.subdomains.every((name) => typeof name === "string"))
    )
        errors.push("`subdomains`, when present, must be an array of strings");
    return errors.length === 0 ? { descriptor: record as ITileDescriptor, errors, warnings } : { errors, warnings };
}

/** Problems with a tile template that the registry must resolve inside a dataset folder. */
export function checkTemplate(template: string): string[] {
    const errors: string[] = [];
    if (/^[a-z][a-z0-9+.-]*:/iu.test(template) || template.startsWith("/") || template.startsWith("\\"))
        errors.push(
            `\`tiles\` is "${template}": it must be relative to the descriptor folder, for instance "./{z}/{x}/{y}.png"`,
        );
    if (relativeTemplate(template).split("/").includes(".."))
        errors.push("`tiles` must not leave the dataset folder with `..`");
    if (!LEVEL.test(template)) errors.push("`tiles` must name the level with {z} (or {lod})");
    if (!template.includes("{x}") || !template.includes("{y}"))
        errors.push("`tiles` must name the tile with {x} and {y}");
    return errors;
}

/** The template without its leading `./`, with forward slashes. */
export function relativeTemplate(template: string): string {
    return template.replace(/\\/gu, "/").replace(/^(\.\/)+/u, "");
}

/** The descriptor with its relative `tiles` template made absolute under `base`, which ends with a slash. */
export function rewriteTiles<T extends { tiles: string }>(descriptor: T, base: string): T {
    const root = base.endsWith("/") ? base : `${base}/`;
    return { ...descriptor, tiles: `${root}${relativeTemplate(descriptor.tiles)}` };
}

/** One tile file found under a dataset folder. */
export interface ITileFile {
    path: string;
    level: number;
    bytes: number;
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** A regular expression for one template path segment; the level group captures the level. */
function segmentPattern(segment: string, level: number | undefined): RegExp {
    let source = "";
    let last = 0;
    for (const match of segment.matchAll(PLACEHOLDER)) {
        source += escape(segment.slice(last, match.index));
        const name = match[1]!.toLowerCase();
        if (name === "z" || name === "lod" || name === "level")
            source += level === undefined ? "(?<level>\\d+)" : String(level);
        else if (name === "s") source += "[^/]+";
        else source += "\\d+";
        last = match.index! + match[0].length;
    }
    source += escape(segment.slice(last));
    return new RegExp(`^${source}$`, "u");
}

/**
 * Walk the dataset folder along the template, segment by segment, so only directories the template can reach are
 * read. With `level`, only that level is matched. `limit` stops the walk after that many tiles.
 */
export async function findTiles(
    folder: string,
    template: string,
    options: { level?: number; limit?: number } = {},
): Promise<ITileFile[]> {
    const segments = relativeTemplate(template)
        .split("/")
        .filter((segment) => segment !== "" && segment !== ".");
    const found: ITileFile[] = [];
    const limit = options.limit ?? Number.POSITIVE_INFINITY;
    const patterns = segments.map((segment) =>
        segment.includes("{") ? segmentPattern(segment, options.level) : undefined,
    );
    const walk = async (directory: string, relative: string[], index: number, level: number | undefined) => {
        if (found.length >= limit) return;
        const segment = segments[index]!;
        const pattern = patterns[index];
        const last = index === segments.length - 1;
        let names: string[];
        if (pattern === undefined) names = [segment];
        else {
            try {
                names = (await readdir(directory)).filter((name) => pattern.test(name)).sort();
            } catch {
                return;
            }
        }
        for (const name of names) {
            if (found.length >= limit) return;
            const levelText = pattern?.exec(name)?.groups?.level;
            const nextLevel = levelText === undefined ? level : Number(levelText);
            const path = join(directory, name);
            if (last) {
                try {
                    const info = await stat(path);
                    if (info.isFile())
                        found.push({
                            path: [...relative, name].join("/"),
                            level: nextLevel ?? options.level ?? -1,
                            bytes: info.size,
                        });
                } catch {
                    // A missing literal segment is no tile.
                }
            } else await walk(path, [...relative, name], index + 1, nextLevel);
        }
    };
    if (segments.length > 0) await walk(folder, [], 0, options.level);
    return found;
}

/** Tile count and bytes per level, from a full walk of the folder along the template. */
export async function tileStatistics(
    folder: string,
    template: string,
): Promise<{ levels: Record<string, { tiles: number; bytes: number }>; tiles: number; bytes: number }> {
    const levels: Record<string, { tiles: number; bytes: number }> = {};
    let tiles = 0;
    let bytes = 0;
    for (const tile of await findTiles(folder, template)) {
        const entry = (levels[String(tile.level)] ??= { tiles: 0, bytes: 0 });
        entry.tiles++;
        entry.bytes += tile.bytes;
        tiles++;
        bytes += tile.bytes;
    }
    return { levels, tiles, bytes };
}
