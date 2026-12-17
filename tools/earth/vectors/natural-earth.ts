import { mkdir, readFile, stat } from "node:fs/promises";
import { atomicWrite, download, sha256, storagePath, writeJson } from "../../lunar/storage";
import { encodeVectorTile, type MvtValue } from "./mvt";
import { writePmTiles, type IPmTile } from "./pmtiles";
import { sliceLayers, type IGeoFeature, type ISliceLayer } from "./slicer";

/**
 * Natural Earth as vector tiles of the Web Mercator Earth: `import-vectors` downloads the GeoJSON sources, `build-vectors`
 * cuts them into one PMTiles archive, an immutable revision named by the hash of its bytes.
 */
export const NATURAL_EARTH = {
    id: "natural-earth-5.1.2",
    base: "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson/",
    page: "https://www.naturalearthdata.com/",
    credit: "Made with Natural Earth. Free vector and raster map data at naturalearthdata.com.",
    rights: "Public domain.",
    directory: "sources/earth/natural-earth-5.1.2",
} as const;

type Properties = Record<string, unknown>;

interface IVectorLayerSource {
    /** Name of the layer in the tiles. */
    name: string;
    /** Natural Earth file, without its extension. */
    file: string;
    maxBytes: number;
    /** Levels the layer has tiles at. */
    minZoom: number;
    maxZoom: number;
    /** Source properties kept on the features. */
    fields: readonly string[];
    /** Corrects the source properties of a feature before its fields are kept. */
    properties?: (properties: Properties) => Properties;
    /** Coarsest level of a feature, from its properties; that of the layer without it. */
    featureMinZoom?: (properties: Properties) => number;
}

/** Deepest level of the tiles: a pixel of a 256 pixel tile is about 600 m there, the detail of the 1:10 000 000 sources. */
export const VECTOR_MAX_ZOOM = 8;

/** Roads and railways come in with their rank: the main ones at level 4, one rank more at each level. */
const byRank = (properties: Properties): number =>
    Math.min(VECTOR_MAX_ZOOM, Math.max(4, Number(properties.scalerank ?? 8) - 1));

/**
 * Natural Earth gives no `ISO_A3` (`-99`) to a country whose code it holds apart, such as France and Norway, and to the
 * territories without one. `ISO_A3_EH` has the code of the first, and that of the country a dependent territory goes
 * with (Clipperton Island with France): it replaces a missing `ISO_A3`. What has neither keeps `-99`.
 */
export function countryProperties(properties: Properties): Properties {
    const code = properties.ISO_A3_EH;
    return properties.ISO_A3 === "-99" && typeof code === "string" && /^[A-Z]{3}$/.test(code)
        ? { ...properties, ISO_A3: code }
        : properties;
}

export const VECTOR_LAYERS: readonly IVectorLayerSource[] = [
    {
        name: "countries",
        file: "ne_10m_admin_0_countries",
        maxBytes: 20e6,
        minZoom: 0,
        maxZoom: VECTOR_MAX_ZOOM,
        fields: ["ADMIN", "NAME", "ISO_A3", "CONTINENT"],
        properties: countryProperties,
    },
    {
        name: "roads",
        file: "ne_10m_roads",
        maxBytes: 80e6,
        minZoom: 4,
        maxZoom: VECTOR_MAX_ZOOM,
        fields: ["type", "scalerank"],
        featureMinZoom: byRank,
    },
    {
        name: "rails",
        file: "ne_10m_railroads",
        maxBytes: 60e6,
        minZoom: 4,
        maxZoom: VECTOR_MAX_ZOOM,
        fields: ["scalerank"],
        featureMinZoom: byRank,
    },
];

const sourceKey = (layer: IVectorLayerSource): string => `${NATURAL_EARTH.directory}/${layer.file}.geojson`;

/** Downloads the Natural Earth sources and writes their catalogue `catalog/earth-vector-sources.json`. */
export async function importVectorSources(root: string): Promise<void> {
    for (const key of ["catalog", "datasets/earth", NATURAL_EARTH.directory])
        await mkdir(storagePath(root, key), { recursive: true });
    const files = [];
    for (const layer of VECTOR_LAYERS) {
        const key = sourceKey(layer);
        const receipt = await download(
            `${NATURAL_EARTH.base}${layer.file}.geojson`,
            storagePath(root, key),
            layer.maxBytes,
        );
        files.push({
            layer: layer.name,
            key,
            url: receipt.url,
            bytes: receipt.bytes,
            sha256: receipt.sha256,
            ...(receipt.etag ? { etag: receipt.etag } : {}),
        });
        console.log(`${layer.file}: ${(receipt.bytes / 1e6).toFixed(1)} MB.`);
    }
    const { id, page, credit, rights } = NATURAL_EARTH;
    await writeJson(storagePath(root, "catalog/earth-vector-sources.json"), {
        schema: "earth-vector-sources/1",
        updatedAt: new Date().toISOString(),
        id,
        page,
        credit,
        rights,
        files,
    });
}

interface IGeoJson {
    features: { properties: Properties | null; geometry: { type: string; coordinates: unknown } | null }[];
}
type Ring = [number, number][];

/** A country of the index: the values its features carry in the tiles, and its bounds in degrees. */
export interface ICountryEntry {
    ADMIN: string;
    NAME: string;
    ISO_A3: string;
    CONTINENT: string;
    /** West, south, east, north. A country crossing the antimeridian spans the whole longitudes. */
    bounds: [number, number, number, number];
}

/**
 * The countries of the source, one entry for each `ADMIN`, sorted by it: what a tool lists to choose countries without
 * reading a tile. The values are those of the tiles, `ISO_A3` as {@link countryProperties} corrects it.
 */
export function countryIndex(json: IGeoJson): ICountryEntry[] {
    const countries = new Map<string, ICountryEntry>();
    const text = (value: unknown): string => (typeof value === "string" ? value : "");
    for (const feature of json.features) {
        const geometry = feature.geometry;
        const properties = feature.properties ? countryProperties(feature.properties) : null;
        const admin = text(properties?.ADMIN);
        if (!geometry || !admin) continue;
        let entry = countries.get(admin);
        if (!entry) {
            entry = {
                ADMIN: admin,
                NAME: text(properties?.NAME),
                ISO_A3: text(properties?.ISO_A3),
                CONTINENT: text(properties?.CONTINENT),
                bounds: [Infinity, Infinity, -Infinity, -Infinity],
            };
            countries.set(admin, entry);
        }
        const polygons =
            geometry.type === "Polygon"
                ? [geometry.coordinates as Ring[]]
                : geometry.type === "MultiPolygon"
                  ? (geometry.coordinates as Ring[][])
                  : [];
        const bounds = entry.bounds;
        // The outer ring of a polygon holds its extent.
        for (const polygon of polygons)
            for (const [longitude, latitude] of polygon[0] ?? []) {
                bounds[0] = Math.min(bounds[0], longitude);
                bounds[1] = Math.min(bounds[1], latitude);
                bounds[2] = Math.max(bounds[2], longitude);
                bounds[3] = Math.max(bounds[3], latitude);
            }
    }
    return [...countries.values()]
        .filter(({ bounds }) => Number.isFinite(bounds[0]))
        .map((entry) => ({
            ...entry,
            bounds: entry.bounds.map((value) => Math.round(value * 1e4) / 1e4) as ICountryEntry["bounds"],
        }))
        .sort((a, b) => (a.ADMIN < b.ADMIN ? -1 : a.ADMIN > b.ADMIN ? 1 : 0));
}

/** The lines and polygons of a GeoJSON collection, a multi-polygon as one polygon for each of its parts. */
export function geoJsonFeatures(
    json: IGeoJson,
    layer: Pick<IVectorLayerSource, "fields" | "featureMinZoom" | "properties">,
): IGeoFeature[] {
    const features: IGeoFeature[] = [];
    for (const feature of json.features) {
        const geometry = feature.geometry;
        if (!geometry) continue;
        const properties = feature.properties ? (layer.properties?.(feature.properties) ?? feature.properties) : null;
        const kept: Record<string, MvtValue> = {};
        for (const field of layer.fields) {
            const value = properties?.[field];
            if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
                kept[field] = value;
        }
        const minZoom = layer.featureMinZoom?.(properties ?? {});
        const add = (type: IGeoFeature["type"], paths: Ring[]): void =>
            void features.push({ type, paths, properties: kept, ...(minZoom === undefined ? {} : { minZoom }) });
        const coordinates = geometry.coordinates;
        if (geometry.type === "Polygon") add("polygon", coordinates as Ring[]);
        else if (geometry.type === "MultiPolygon")
            for (const polygon of coordinates as Ring[][]) add("polygon", polygon);
        else if (geometry.type === "LineString") add("line", [coordinates as Ring]);
        else if (geometry.type === "MultiLineString") add("line", coordinates as Ring[]);
    }
    return features;
}

export interface IBuildVectorsOptions {
    /** Deepest level, {@link VECTOR_MAX_ZOOM} by default. */
    maxZoom?: number;
    /** Points `catalog/latest-vectors.json` at the revision. True by default. */
    activate?: boolean;
}

/**
 * Cuts the imported sources into `datasets/earth/vectors-<revision>/natural-earth.pmtiles`, with its descriptor
 * `vectors.json` and the index of its countries `countries.json`, and writes `catalog/latest-vectors.json` when activated. Nothing is published.
 */
export async function buildVectors(root: string, options: IBuildVectorsOptions = {}): Promise<string> {
    const maxZoom = options.maxZoom ?? VECTOR_MAX_ZOOM;
    if (!Number.isInteger(maxZoom) || maxZoom < 0 || maxZoom > VECTOR_MAX_ZOOM)
        throw new Error(`--max-zoom must be 0 to ${VECTOR_MAX_ZOOM}.`);
    const started = Date.now();
    const layers: ISliceLayer[] = [];
    const sources = [];
    let countries: ICountryEntry[] = [];
    for (const layer of VECTOR_LAYERS) {
        if (layer.minZoom > maxZoom) continue;
        const bytes = await readFile(storagePath(root, sourceKey(layer))).catch(() => {
            throw new Error(`${sourceKey(layer)} is missing: run import-vectors first.`);
        });
        sources.push({ layer: layer.name, key: sourceKey(layer), bytes: bytes.length, sha256: sha256(bytes) });
        const json = JSON.parse(bytes.toString("utf8")) as IGeoJson;
        if (layer.name === "countries") countries = countryIndex(json);
        const features = geoJsonFeatures(json, layer);
        layers.push({ name: layer.name, features, minZoom: layer.minZoom, maxZoom: Math.min(layer.maxZoom, maxZoom) });
        console.log(`${layer.name}: ${features.length} features.`);
    }
    const tiles: IPmTile[] = [];
    sliceLayers(layers, {
        onTile: (z, x, y, tileLayers) => {
            const bytes = encodeVectorTile(tileLayers);
            if (bytes) tiles.push({ z, x, y, bytes });
        },
    });
    const described = layers.map((layer) => ({
        name: layer.name,
        minLOD: layer.minZoom,
        maxLOD: layer.maxZoom,
        fields: VECTOR_LAYERS.find(({ name }) => name === layer.name)!.fields,
    }));
    const bounds = [-180, -85.0511288, 180, 85.0511288] as const;
    const archive = writePmTiles(tiles, {
        bounds,
        metadata: {
            name: "Natural Earth",
            description: `${NATURAL_EARTH.id}: countries, roads and railways`,
            attribution: NATURAL_EARTH.credit,
            type: "overlay",
            vector_layers: described.map((layer) => ({
                id: layer.name,
                minzoom: layer.minLOD,
                maxzoom: layer.maxLOD,
                fields: Object.fromEntries(
                    layer.fields.map((field) => [field, field === "scalerank" ? "Number" : "String"]),
                ),
            })),
        },
    });
    const hash = sha256(archive.bytes);
    const revision = hash.slice(0, 12);
    const directory = `datasets/earth/vectors-${revision}`;
    const file = storagePath(root, `${directory}/natural-earth.pmtiles`);
    const exists = await stat(file).then(
        () => true,
        () => false,
    );
    if (exists) console.log(`Revision ${revision} already exists; nothing written.`);
    else {
        await atomicWrite(file, archive.bytes);
        // The countries of the tiles, for the tools that choose among them: the same source, so the same revision.
        await writeJson(storagePath(root, `${directory}/countries.json`), {
            scheme: "spacexr-vector-countries/v1",
            revision,
            layer: "countries",
            countries,
        });
        await writeJson(storagePath(root, `${directory}/vectors.json`), {
            scheme: "spacexr-vector-tiles/v1",
            body: "Earth",
            content: "vectors",
            tiling: "web-mercator",
            encoding: "mvt",
            archive: "natural-earth.pmtiles",
            index: "countries.json",
            revision,
            minLOD: archive.minZoom,
            maxLOD: archive.maxZoom,
            extent: 4096,
            bounds: { west: bounds[0], south: bounds[1], east: bounds[2], north: bounds[3] },
            layers: described,
            attribution: NATURAL_EARTH.credit,
            source: { id: NATURAL_EARTH.id, page: NATURAL_EARTH.page, rights: NATURAL_EARTH.rights, files: sources },
            counts: { tiles: archive.tiles, contents: archive.contents, bytes: archive.bytes.length },
            sha256: hash,
        });
    }
    if (options.activate !== false)
        await writeJson(storagePath(root, "catalog/latest-vectors.json"), { directory, revision });
    console.log(
        `Earth vectors ${revision}: ${archive.tiles} tiles, ${archive.contents} stored, ${(archive.bytes.length / 1e6).toFixed(1)} MB, ${((Date.now() - started) / 1000).toFixed(0)} s.`,
    );
    return revision;
}
