import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

/** A tile of an archive: its address and its bytes, not yet compressed. */
export interface IPmTile {
    z: number;
    x: number;
    y: number;
    bytes: Uint8Array;
}

export interface IPmTilesOptions {
    /** Bounds of the tiles, in degrees: west, south, east, north. */
    bounds: readonly [number, number, number, number];
    /** Where a viewer opens the archive: longitude, latitude, zoom. The middle of the bounds at the coarsest level by default. */
    center?: readonly [number, number, number];
    /** The JSON metadata of the archive, such as the `vector_layers` of a vector tile set. */
    metadata: Record<string, unknown>;
}

const HEADER_BYTES = 127;
/** The header and the root directory fit the first 16 KiB of an archive, which a reader fetches at once. */
const ROOT_BYTES = 16384 - HEADER_BYTES;

/** The id of a tile in an archive: its position on the Hilbert curve of its level, after every coarser level. */
export function tileId(z: number, x: number, y: number): number {
    if (!Number.isInteger(z) || z < 0 || z > 26) throw new RangeError("PMTiles levels run from 0 to 26.");
    const side = 2 ** z;
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= side || y >= side)
        throw new RangeError(`No tile ${z}/${x}/${y}.`);
    let id = (4 ** z - 1) / 3;
    let tx = x,
        ty = y;
    for (let half = side / 2; half >= 1; half /= 2) {
        const rx = tx >= half ? 1 : 0,
            ry = ty >= half ? 1 : 0;
        id += half * half * ((3 * rx) ^ ry);
        tx -= rx * half;
        ty -= ry * half;
        if (ry === 0) {
            if (rx === 1) {
                tx = half - 1 - tx;
                ty = half - 1 - ty;
            }
            [tx, ty] = [ty, tx];
        }
    }
    return id;
}

interface IEntry {
    id: number;
    run: number;
    offset: number;
    length: number;
}

function varints(values: number[], out: number[]): void {
    for (let value of values) {
        while (value >= 128) {
            out.push((value % 128) | 128);
            value = Math.floor(value / 128);
        }
        out.push(value);
    }
}

/** A directory as the format lays it out: the count, then the ids as differences, the runs, the lengths and the offsets. */
function directory(entries: readonly IEntry[]): Uint8Array {
    const out: number[] = [];
    varints([entries.length], out);
    varints(
        entries.map((entry, index) => entry.id - (index === 0 ? 0 : entries[index - 1]!.id)),
        out,
    );
    varints(
        entries.map((entry) => entry.run),
        out,
    );
    varints(
        entries.map((entry) => entry.length),
        out,
    );
    varints(
        // Zero says the entry follows the one before; any other offset is written plus one.
        entries.map((entry, index) =>
            index > 0 && entry.offset === entries[index - 1]!.offset + entries[index - 1]!.length
                ? 0
                : entry.offset + 1,
        ),
        out,
    );
    return gzipSync(Uint8Array.from(out));
}

/**
 * Writes a PMTiles archive, version 3: clustered, its tiles and directories compressed with gzip, identical tiles stored
 * once. The whole archive is built in memory, which suits a tile set of tens of megabytes.
 *
 * @returns The bytes of the archive, and what it holds.
 */
export function writePmTiles(
    tiles: readonly IPmTile[],
    options: IPmTilesOptions,
): { bytes: Uint8Array; tiles: number; contents: number; minZoom: number; maxZoom: number } {
    if (tiles.length === 0) throw new Error("An archive needs a tile.");
    const sorted = tiles.map((tile) => ({ id: tileId(tile.z, tile.x, tile.y), tile })).sort((a, b) => a.id - b.id);
    const contents = new Map<string, { offset: number; length: number }>();
    const data: Uint8Array[] = [];
    const entries: IEntry[] = [];
    let dataLength = 0;
    for (const { id, tile } of sorted) {
        if (entries.length > 0 && entries[entries.length - 1]!.id === id)
            throw new Error(`Tile ${tile.z}/${tile.x}/${tile.y} is given twice.`);
        const hash = createHash("sha256").update(tile.bytes).digest("base64");
        let stored = contents.get(hash);
        if (!stored) {
            const compressed = gzipSync(tile.bytes, { level: 9 });
            stored = { offset: dataLength, length: compressed.length };
            contents.set(hash, stored);
            data.push(compressed);
            dataLength += compressed.length;
        }
        const last = entries[entries.length - 1];
        if (last && last.offset === stored.offset && last.id + last.run === id) last.run++;
        else entries.push({ id, run: 1, offset: stored.offset, length: stored.length });
    }

    // One root directory when it fits the first read; otherwise leaves, as few as leave the root its room.
    let root = directory(entries);
    const leaves: Uint8Array[] = [];
    if (root.length > ROOT_BYTES) {
        for (let size = 4096; ; size *= 2) {
            leaves.length = 0;
            const pointers: IEntry[] = [];
            let offset = 0;
            for (let start = 0; start < entries.length; start += size) {
                const leaf = directory(entries.slice(start, start + size));
                pointers.push({ id: entries[start]!.id, run: 0, offset, length: leaf.length });
                leaves.push(leaf);
                offset += leaf.length;
            }
            root = directory(pointers);
            if (root.length <= ROOT_BYTES) break;
        }
    }
    const leafLength = leaves.reduce((sum, leaf) => sum + leaf.length, 0);
    const metadata = gzipSync(new TextEncoder().encode(JSON.stringify(options.metadata)));
    const minZoom = Math.min(...tiles.map((tile) => tile.z)),
        maxZoom = Math.max(...tiles.map((tile) => tile.z));
    const [west, south, east, north] = options.bounds;
    const center = options.center ?? [(west + east) / 2, (south + north) / 2, minZoom];

    const header = new Uint8Array(HEADER_BYTES);
    const view = new DataView(header.buffer);
    header.set(new TextEncoder().encode("PMTiles"));
    header[7] = 3;
    const rootOffset = HEADER_BYTES,
        metadataOffset = rootOffset + root.length,
        leafOffset = metadataOffset + metadata.length,
        tileOffset = leafOffset + leafLength;
    [
        rootOffset,
        root.length,
        metadataOffset,
        metadata.length,
        leafOffset,
        leafLength,
        tileOffset,
        dataLength,
        tiles.length,
        entries.length,
        contents.size,
    ].forEach((value, index) => view.setBigUint64(8 + 8 * index, BigInt(value), true));
    header[96] = 1; // clustered: the tiles lie in the order of their ids
    header[97] = 2; // directories and metadata: gzip
    header[98] = 2; // tiles: gzip
    header[99] = 1; // tiles: MVT
    header[100] = minZoom;
    header[101] = maxZoom;
    [west, south, east, north].forEach((value, index) => view.setInt32(102 + 4 * index, Math.round(value * 1e7), true));
    header[118] = center[2];
    view.setInt32(119, Math.round(center[0] * 1e7), true);
    view.setInt32(123, Math.round(center[1] * 1e7), true);

    const bytes = new Uint8Array(tileOffset + dataLength);
    let position = 0;
    for (const part of [header, root, metadata, ...leaves, ...data]) {
        bytes.set(part, position);
        position += part.length;
    }
    return { bytes, tiles: tiles.length, contents: contents.size, minZoom, maxZoom };
}
