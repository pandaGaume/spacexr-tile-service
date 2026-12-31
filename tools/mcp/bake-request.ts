import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ILayerSpec } from "@spacexr/tile-bake";
import { DatasetError } from "./registry";
import { checkRelativePath, isInside, type ITilesetEntry } from "./tileset";

/** Where the layers of a project are baked: one folder each, by id. */
export const LAYERS_FOLDER = "contents/tiles";
/** The prefix of the folder a layer is baked into before it takes the place of the last one. */
export const BAKE_STAGING_PREFIX = ".baking-";
/** The prefix of the folder of the last layer while the new one takes its place. */
export const BAKE_REPLACED_PREFIX = ".replaced-";
/** The deepest level a bake takes: past it, the number of tiles is a mistake rather than a wish. */
export const BAKE_MAX_LOD = 24;

/** The id of a layer: one plain folder name, which a staging folder is not. */
const LAYER_ID = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const HEX_COLOUR = /^#[0-9a-f]{6}$/iu;

/** What a `bake_layer` call asks for, as the tool receives it. Paths use forward slashes. */
export interface IBakeRequest {
    /** Id of the registered tileset folder. */
    tileset: string;
    /** Folder of the project, relative to the registered folder; "" or absent for the folder itself. */
    project?: string;
    /** Id of the layer: it is baked into `contents/tiles/<id>/` of the project, in place of the last one. */
    id: string;
    source: ILayerSpec["source"];
    style?: ILayerSpec["style"];
    filter?: ILayerSpec["filter"];
    finest: number;
    /** The text the tiles must be shown with. */
    attribution: string;
    /** Written as given in the `extras` of the descriptor. */
    extras?: Record<string, unknown>;
    /**
     * A file the caller has just written in the project, and the SHA-256 of its content: proof that the folder is the
     * one it has open, and not a copy of it.
     */
    witness?: { path: string; sha256: string };
}

/** A checked bake, every path resolved. */
export interface IBakePlan {
    /** The folder of the project. */
    project: string;
    /** The folder of the layer, relative to the registered folder with forward slashes. */
    path: string;
    /** The folder of the layer, the one it is baked into first, and the one the last layer is set aside in. */
    target: string;
    staging: string;
    replaced: string;
    layer: ILayerSpec;
    attribution: string;
    extras?: Record<string, unknown>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
const optional = (value: unknown, check: (value: unknown) => boolean): boolean => value === undefined || check(value);
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isSize = (value: unknown): boolean => isNumber(value) && value >= 0;
const isShare = (value: unknown): boolean => isNumber(value) && value >= 0 && value <= 1;
const isText = (value: unknown): value is string => typeof value === "string";
const isColour = (value: unknown): boolean => isText(value) && HEX_COLOUR.test(value);
const isValues = (value: unknown): boolean =>
    Array.isArray(value) && value.every((item) => isText(item) || isNumber(item));

function checkStyle(style: unknown): void {
    if (
        !isRecord(style) ||
        !isColour(style.color) ||
        !isSize(style.width) ||
        !isShare(style.fillOpacity) ||
        !isSize(style.radius)
    )
        throw new DatasetError(
            "`style` must have `color` (#rrggbb), `width`, `fillOpacity` (0 to 1) and `radius`, and may have `byField`",
        );
    const by = style.byField;
    if (by === undefined) return;
    const valid =
        isRecord(by) &&
        isText(by.field) &&
        optional(by.others, (value) => value === "show" || value === "hide") &&
        Array.isArray(by.classes) &&
        by.classes.every(
            (item: unknown) =>
                isRecord(item) &&
                isColour(item.color) &&
                optional(item.width, isSize) &&
                optional(item.fillOpacity, isShare) &&
                optional(item.values, isValues) &&
                optional(item.min, isNumber) &&
                optional(item.max, isNumber),
        );
    if (!valid)
        throw new DatasetError(
            "`style.byField` must have `field` and `classes`, each with a `color` (#rrggbb) and `values`, or `min` and " +
                '`max`; its `others` is "show" or "hide"',
        );
}

function checkFilter(filter: unknown): void {
    if (
        !isRecord(filter) ||
        !isText(filter.field) ||
        !filter.field ||
        !isValues(filter.values) ||
        !optional(filter.exclude, (value) => typeof value === "boolean")
    )
        throw new DatasetError(
            "`filter` must have `field` and `values`, a list of texts or numbers, and may have `exclude`, true or false",
        );
}

/** The layer of a request, its members checked and no other one kept. */
function checkLayer(request: IBakeRequest): ILayerSpec {
    const source: unknown = request.source;
    if (!isRecord(source) || (source.kind !== "vector" && source.kind !== "raster"))
        throw new DatasetError('`source.kind` must be "vector" or "raster"');
    const path = checkRelativePath(source.path, "source.path", null);
    if (source.kind === "vector" && !/\.(shp|gpkg|geojson|json)$/iu.test(path))
        throw new DatasetError(`\`source.path\` "${path}" must be a .shp, .gpkg or .geojson file`);
    if (source.kind === "raster" && !/\.tiff?$/iu.test(path))
        throw new DatasetError(`\`source.path\` "${path}" must be a GeoTIFF, .tif or .tiff`);
    if (!optional(source.crs, isText))
        throw new DatasetError("`source.crs` must be an EPSG code (EPSG:3006) or the text of a .prj");
    const crs = isText(source.crs) && source.crs.trim() ? { crs: source.crs } : {};
    const { finest } = request;
    if (!Number.isInteger(finest) || finest < 0 || finest > BAKE_MAX_LOD)
        throw new DatasetError(`\`finest\` must be a level from 0 to ${BAKE_MAX_LOD}`);
    if (source.kind === "raster") {
        const { noData } = source;
        if (noData !== undefined && noData !== null && !isNumber(noData))
            throw new DatasetError("`source.noData` must be a number, or null for none");
        return { source: { kind: "raster", path, ...crs, ...(noData === undefined ? {} : { noData }) }, finest };
    }
    if (request.style !== undefined) checkStyle(request.style);
    if (request.filter !== undefined) checkFilter(request.filter);
    if (!optional(source.layer, isText)) throw new DatasetError("`source.layer` must be the name of a table");
    if (!optional(source.companions, Array.isArray)) throw new DatasetError("`source.companions` must be a list");
    const companions = (source.companions as unknown[] | undefined)?.map((item) =>
        checkRelativePath(item, "source.companions", null),
    );
    return {
        source: {
            kind: "vector",
            path,
            ...crs,
            ...(isText(source.layer) ? { layer: source.layer } : {}),
            ...(companions ? { companions } : {}),
        },
        ...(request.style ? { style: request.style } : {}),
        ...(request.filter ? { filter: request.filter } : {}),
        finest,
    };
}

/** Whether a path names a folder. */
export const isFolder = (path: string): Promise<boolean> =>
    stat(path).then(
        (info) => info.isDirectory(),
        () => false,
    );

/** The real path of the nearest existing folder at or above `path`. */
export async function realAncestor(path: string): Promise<string> {
    for (let current = path; ; current = dirname(current)) {
        try {
            return await realpath(current);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(current) === current) throw error;
        }
    }
}

/** The real path of a file of the project, which must stay inside the registered folder (`real`, its real path). */
async function fileInside(real: string, project: string, path: string, field: string): Promise<string> {
    const file = await realpath(resolve(project, path)).catch(() => {
        throw new DatasetError(`\`${field}\` "${path}" was not found in ${project}`);
    });
    if (!isInside(real, file)) throw new DatasetError(`\`${field}\` "${path}" leads out of the registered folder`);
    return file;
}

/** Check the witness of a request, when it has one: the caller has the registered folder open, and not a copy of it. */
export async function checkWitness(
    entry: ITilesetEntry,
    real: string,
    project: string,
    witness: unknown,
): Promise<void> {
    if (witness === undefined) return;
    if (!isRecord(witness) || !isText(witness.sha256) || !SHA256_HEX.test(witness.sha256))
        throw new DatasetError("`witness` must have `path` and `sha256`, 64 hexadecimal digits");
    const file = await fileInside(real, project, checkRelativePath(witness.path, "witness.path", null), "witness.path");
    if (
        createHash("sha256")
            .update(await readFile(file))
            .digest("hex") !== witness.sha256
    )
        throw new DatasetError(`the folder registered as "${entry.id}" is not the one the caller has open`);
}

/**
 * Check a `bake_layer` request against the registered folder and resolve every path, before anything is written. A
 * refusal is a {@link DatasetError} that says what to change.
 */
export async function prepareBake(entry: ITilesetEntry, request: IBakeRequest): Promise<IBakePlan> {
    const real = await realpath(entry.folder).catch(() => {
        throw new DatasetError(`folder ${entry.folder} of tileset "${entry.id}" no longer exists: register it again`);
    });
    const projectPath = request.project ? checkRelativePath(request.project, "project", null) : "";
    const project = resolve(entry.folder, projectPath);
    if (!(await isFolder(project)))
        throw new DatasetError(`\`project\` "${projectPath}" is not a folder of ${entry.folder}`);
    if (!isText(request.id) || !LAYER_ID.test(request.id))
        throw new DatasetError(
            `\`id\` "${String(request.id)}" must be one folder name of letters, digits, ".", "-" or "_"`,
        );
    const layer = checkLayer(request);
    if (!isText(request.attribution) || !request.attribution.trim())
        throw new DatasetError("`attribution` must be the text the tiles are shown with, such as a copyright");
    if (!optional(request.extras, isRecord)) throw new DatasetError("`extras` must be an object");

    await fileInside(real, project, layer.source.path, "source.path");
    if (layer.source.kind === "vector")
        for (const path of layer.source.companions ?? []) await fileInside(real, project, path, "source.companions");
    await checkWitness(entry, real, project, request.witness);
    const layers = join(project, ...LAYERS_FOLDER.split("/"));
    const target = join(layers, request.id);
    if (!isInside(real, await realAncestor(target)))
        throw new DatasetError(`${LAYERS_FOLDER}/${request.id} leads out of the registered folder`);
    return {
        project,
        path: [projectPath, LAYERS_FOLDER, request.id].filter(Boolean).join("/"),
        target,
        staging: join(layers, `${BAKE_STAGING_PREFIX}${request.id}`),
        replaced: join(layers, `${BAKE_REPLACED_PREFIX}${request.id}`),
        layer,
        attribution: request.attribution,
        ...(request.extras ? { extras: request.extras } : {}),
    };
}
