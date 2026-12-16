import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { fromFile, fromUrl } from "geotiff";
import { download, hashFile, storagePath, writeJson } from "../lunar/storage";
import {
    BMNG,
    BMNG_GLOBAL,
    CAP_ROWS,
    EGM2008,
    GEBCO,
    SOURCE_DIRS,
    SOURCE_MAX_K,
    bmngTiles,
    gebcoTiles,
} from "./config";

const GEBCO_SIDE = 21600;
const ROW_BYTES = GEBCO_SIDE * 2;
/** Rows of a band sample: four rows of 8 spread over each 32 rows of the coarsest source level, centred on it. */
export const BAND_OFFSETS = [4, 12, 19, 27] as const;
/** Global rows of the coarsest level from the north cap to the south cap: the band of the four equatorial faces. */
export const BAND_K_ROWS = { first: CAP_ROWS / 2 ** SOURCE_MAX_K, last: (180 * 240 - CAP_ROWS) / 2 ** SOURCE_MAX_K - 1 };

/** Layout of a GEBCO GeoTIFF tile, read from its header before any range of rows is requested. */
interface IGebcoLayout {
    url: string;
    etag: string;
    lastModified: string;
    bytes: number;
    width: number;
    height: number;
    littleEndian: boolean;
    firstStripOffset: number;
    rowBytes: number;
    noData: string;
    origin: number[];
    resolution: number[];
}

export interface IGebcoRowsReceipt extends IGebcoLayout {
    tile: string;
    /** Rows of the tile in the file, in order. */
    rows: { first: number; count: number } | { list: number[] };
    file: string;
    fileBytes: number;
    sha256: string;
    retrievedAt: string;
}

/**
 * Reads the header of a GEBCO tile and checks the layout the range requests rely on: uncompressed signed 16-bit
 * samples, one row per strip, strips in row order without gaps.
 */
async function gebcoLayout(url: string): Promise<IGebcoLayout> {
    const head = await fetch(url, { method: "HEAD" });
    if (!head.ok) throw new Error(`${url} answered ${head.status}`);
    const etag = head.headers.get("etag") ?? "";
    if (!/^"[^"]+"$/.test(etag)) throw new Error(`${url} has no strong ETag.`);
    const tiff = await fromUrl(url);
    const image = await tiff.getImage();
    const directory = image.fileDirectory as unknown as { loadValue(name: string): Promise<unknown> };
    const value = (name: string) => directory.loadValue(name);
    const [compression, rowsPerStrip, sampleFormat, offsets, counts, noData] = await Promise.all([
        value("Compression"),
        value("RowsPerStrip"),
        value("SampleFormat"),
        value("StripOffsets"),
        value("StripByteCounts"),
        value("GDAL_NODATA"),
    ]);
    const width = image.getWidth();
    const height = image.getHeight();
    const strips = offsets as ArrayLike<number>;
    const sizes = counts as ArrayLike<number>;
    const format = (sampleFormat as ArrayLike<number>)[0];
    if (width !== GEBCO_SIDE || height !== GEBCO_SIDE || compression !== 1 || rowsPerStrip !== 1 || format !== 2)
        throw new Error(`${url}: unexpected layout ${width}x${height}, compression ${compression}, format ${format}.`);
    if (image.getBitsPerSample() !== 16 || !tiff.littleEndian) throw new Error(`${url}: expected little-endian Int16.`);
    if (strips.length !== GEBCO_SIDE) throw new Error(`${url}: expected one strip per row.`);
    for (let row = 0; row < GEBCO_SIDE; row++)
        if (strips[row] !== strips[0]! + row * ROW_BYTES || sizes[row] !== ROW_BYTES)
            throw new Error(`${url}: strip ${row} is not contiguous.`);
    const bytes = Number(head.headers.get("content-length"));
    if (strips[0]! + GEBCO_SIDE * ROW_BYTES > bytes) throw new Error(`${url}: strips run past the file.`);
    return {
        url,
        etag,
        lastModified: head.headers.get("last-modified") ?? "",
        bytes,
        width,
        height,
        littleEndian: true,
        firstStripOffset: strips[0]!,
        rowBytes: ROW_BYTES,
        noData: String(noData).replace(/\0/g, ""),
        origin: image.getOrigin(),
        resolution: image.getResolution(),
    };
}

/** A cap area requested from the GEBCO download application: 360 degrees of longitude between two latitudes. */
export interface IGebcoArea {
    north: number;
    south: number;
}

/** Areas of a cap, each under the 14,400 square degrees the application accepts per item. */
export function gebcoCapAreas(hemisphere: "north" | "south"): IGebcoArea[] {
    return hemisphere === "north"
        ? [
              { north: 90, south: 62 },
              { north: 62, south: 34 },
          ]
        : [
              { north: -34, south: -62 },
              { north: -62, south: -90 },
          ];
}

export const gebcoAreaName = ({ north, south }: IGebcoArea): string =>
    `gebco_2026_n${north.toFixed(1)}_s${south.toFixed(1)}_w-180.0_e180.0_geotiff.tif`;

export interface IGebcoAreaReceipt {
    area: IGebcoArea;
    application: string;
    request: unknown;
    basketId: string;
    zip: { bytes: number; sha256: string };
    file: string;
    fileBytes: number;
    sha256: string;
    width: number;
    height: number;
    origin: number[];
    resolution: number[];
    firstStripOffset: number;
    rowBytes: number;
    retrievedAt: string;
}

const GEBCO_APPLICATION = "https://download.gebco.net";

/** Copies one stored (uncompressed) member of a zip archive to a file, and returns the names of all members. */
async function extractStored(zip: string, member: string, target: string): Promise<string[]> {
    const handle = await open(zip, "r");
    try {
        const size = (await handle.stat()).size;
        const tail = Buffer.alloc(Math.min(size, 65557));
        await handle.read(tail, 0, tail.length, size - tail.length);
        const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
        if (end < 0) throw new Error(`${zip} has no central directory.`);
        const entries = tail.readUInt16LE(end + 10);
        const directorySize = tail.readUInt32LE(end + 12);
        const directoryOffset = tail.readUInt32LE(end + 16);
        const directory = Buffer.alloc(directorySize);
        await handle.read(directory, 0, directorySize, directoryOffset);
        const names: string[] = [];
        let found: { method: number; compressed: number; local: number } | undefined;
        for (let position = 0, index = 0; index < entries; index++) {
            if (directory.readUInt32LE(position) !== 0x02014b50) throw new Error(`${zip}: invalid directory entry.`);
            const method = directory.readUInt16LE(position + 10);
            const compressed = directory.readUInt32LE(position + 20);
            const nameLength = directory.readUInt16LE(position + 28);
            const extraLength = directory.readUInt16LE(position + 30);
            const commentLength = directory.readUInt16LE(position + 32);
            const local = directory.readUInt32LE(position + 42);
            const name = directory.toString("utf8", position + 46, position + 46 + nameLength);
            names.push(name);
            if (name === member) found = { method, compressed, local };
            position += 46 + nameLength + extraLength + commentLength;
        }
        if (!found) throw new Error(`${zip} holds no ${member}: ${names.join(", ")}.`);
        if (found.method !== 0) throw new Error(`${member} is compressed with method ${found.method}.`);
        const header = Buffer.alloc(30);
        await handle.read(header, 0, 30, found.local);
        const start = found.local + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
        const output = await open(`${target}.part`, "w");
        try {
            const chunk = Buffer.alloc(16 * 1024 * 1024);
            for (let done = 0; done < found.compressed; ) {
                const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, found.compressed - done), start + done);
                if (bytesRead === 0) throw new Error(`${zip} ends inside ${member}.`);
                await output.write(chunk.subarray(0, bytesRead));
                done += bytesRead;
            }
        } finally {
            await output.close();
        }
        await rename(`${target}.part`, target);
        return names;
    } finally {
        await handle.close();
    }
}

/** Reads and checks the layout of a GeoTIFF the application wrote: uncompressed Int16 rows, one strip each, in order. */
async function areaLayout(file: string, area: IGebcoArea): Promise<Pick<IGebcoAreaReceipt, "width" | "height" | "origin" | "resolution" | "firstStripOffset" | "rowBytes">> {
    const tiff = await fromFile(file);
    const image = await tiff.getImage();
    const directory = image.fileDirectory as unknown as { loadValue(name: string): Promise<unknown> };
    const [compression, rowsPerStrip, sampleFormat, offsets, counts] = await Promise.all(
        ["Compression", "RowsPerStrip", "SampleFormat", "StripOffsets", "StripByteCounts"].map((name) => directory.loadValue(name)),
    );
    const width = image.getWidth();
    const height = image.getHeight();
    const rowBytes = width * 2;
    const strips = offsets as ArrayLike<number>;
    const sizes = counts as ArrayLike<number>;
    if (width !== 360 * 240 || height !== (area.north - area.south) * 240) throw new Error(`${file} is ${width} x ${height}.`);
    if (compression !== 1 || rowsPerStrip !== 1 || (sampleFormat as ArrayLike<number>)[0] !== 2 || image.getBitsPerSample() !== 16 || !tiff.littleEndian)
        throw new Error(`${file}: expected uncompressed little-endian Int16 rows.`);
    for (let row = 0; row < height; row++)
        if (strips[row] !== strips[0]! + row * rowBytes || sizes[row] !== rowBytes) throw new Error(`${file}: strip ${row} is not contiguous.`);
    const origin = image.getOrigin();
    const resolution = image.getResolution();
    if (Math.abs(origin[0]! + 180) > 1e-9 || Math.abs(origin[1]! - area.north) > 1e-9 || Math.abs(resolution[0]! - 1 / 240) > 1e-12)
        throw new Error(`${file} is not on the 15 arc-second grid from (-180, ${area.north}).`);
    return { width, height, origin, resolution, firstStripOffset: strips[0]!, rowBytes };
}

/**
 * Imports the GEBCO areas of both caps through the GEBCO download application, which cuts the global grid to a
 * requested rectangle: from each pole to 34 degrees, in two areas per cap.
 */
export async function importGebcoCaps(root: string): Promise<IGebcoAreaReceipt[]> {
    const receipts: IGebcoAreaReceipt[] = [];
    for (const hemisphere of ["north", "south"] as const)
        for (const area of gebcoCapAreas(hemisphere)) {
            const name = gebcoAreaName(area);
            const key = `${SOURCE_DIRS.gebco}/${name}`;
            const existing = await existingReceipt<IGebcoAreaReceipt>(root, `${key}.json`);
            if (existing) {
                receipts.push(existing);
                continue;
            }
            const started = Date.now();
            const request = {
                id: "0",
                email: null,
                submission_date: new Date().toISOString().slice(0, 19),
                processing_status: "new",
                items: [{ id: 0, grid_id: 1, data_source_ids: [1], formats: [2], left: -180, right: 180, top: area.north, bottom: area.south }],
            };
            const queued = await fetch(`${GEBCO_APPLICATION}/api/queue`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(request),
            });
            if (!queued.ok) throw new Error(`The GEBCO application refused ${name}: HTTP ${queued.status}.`);
            const { basketId } = (await queued.json()) as { basketId: string };
            if (!/^[A-Za-z0-9_]+$/.test(basketId)) throw new Error(`Unexpected GEBCO basket ${basketId}.`);
            for (;;) {
                const status = (await (await fetch(`${GEBCO_APPLICATION}/api/queue/status/${basketId}`)).json()) as { status: string };
                if (status.status === "finished") break;
                if (status.status !== "processing" && status.status !== "new" && status.status !== "queued")
                    throw new Error(`GEBCO basket ${basketId}: ${JSON.stringify(status)}.`);
                await new Promise((accept) => setTimeout(accept, 10000));
            }
            const zipKey = `${SOURCE_DIRS.gebco}/${basketId}.zip`;
            let zip: Awaited<ReturnType<typeof download>> | undefined;
            for (let attempt = 1; !zip; attempt++) {
                try {
                    zip = await download(`${GEBCO_APPLICATION}/api/queue/download/${basketId}`, storagePath(root, zipKey), 1.5e9, undefined, fetch, {
                        timeoutMs: 3 * 3600 * 1000,
                    });
                } catch (error) {
                    // A dropped connection restarts the archive, or resumes it when the server gave a strong ETag.
                    if (attempt >= 4) throw error;
                    console.log(`${basketId}: ${String(error)}; attempt ${attempt + 1}.`);
                }
            }
            const file = storagePath(root, key);
            const members = await extractStored(storagePath(root, zipKey), name, file);
            if (members.includes("GEBCO_Grid_terms_of_use.pdf"))
                await extractStored(storagePath(root, zipKey), "GEBCO_Grid_terms_of_use.pdf", storagePath(root, `${SOURCE_DIRS.gebco}/GEBCO_Grid_terms_of_use.pdf`));
            const receipt: IGebcoAreaReceipt = {
                area,
                application: GEBCO_APPLICATION,
                request: request.items[0],
                basketId,
                zip: { bytes: zip.bytes, sha256: zip.sha256 },
                file: key,
                fileBytes: (await stat(file)).size,
                sha256: await hashFile(file),
                ...(await areaLayout(file, area)),
                retrievedAt: new Date().toISOString(),
            };
            await writeJson(storagePath(root, `${key}.json`), receipt);
            // The archive only carried the GeoTIFF, now checked and hashed: its own hash stays in the receipt.
            await unlink(storagePath(root, zipKey));
            await unlink(storagePath(root, `${zipKey}.json`));
            receipts.push(receipt);
            console.log(`${key}: ${(receipt.fileBytes / 1e6).toFixed(1)} MB in ${((Date.now() - started) / 1000).toFixed(0)} s.`);
        }
    return receipts;
}

/** Fetches separate rows of a tile, each its own range, into one file in the given order. */
async function downloadRows(layout: IGebcoLayout, rows: readonly number[], file: string): Promise<void> {
    const buffer = Buffer.alloc(rows.length * ROW_BYTES);
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < rows.length) {
            const index = next++;
            const start = layout.firstStripOffset + rows[index]! * ROW_BYTES;
            for (let attempt = 1; ; attempt++) {
                try {
                    const response = await fetch(layout.url, {
                        headers: { Range: `bytes=${start}-${start + ROW_BYTES - 1}`, "If-Range": layout.etag },
                        signal: AbortSignal.timeout(120000),
                    });
                    if (response.status !== 206 || response.headers.get("etag") !== layout.etag)
                        throw new Error(`HTTP ${response.status} for row ${rows[index]}`);
                    const bytes = Buffer.from(await response.arrayBuffer());
                    if (bytes.length !== ROW_BYTES) throw new Error(`row ${rows[index]} has ${bytes.length} bytes`);
                    bytes.copy(buffer, index * ROW_BYTES);
                    break;
                } catch (error) {
                    if (attempt >= 4) throw error;
                    await new Promise((accept) => setTimeout(accept, 1000 * attempt));
                }
            }
        }
    };
    await Promise.all(Array.from({ length: 12 }, worker));
    await mkdir(dirname(file), { recursive: true });
    await writeFileAtomic(file, buffer);
}

async function writeFileAtomic(file: string, bytes: Uint8Array): Promise<void> {
    const temporary = `${file}.part`;
    const handle = await open(temporary, "w");
    try {
        await handle.write(bytes);
    } finally {
        await handle.close();
    }
    await rename(temporary, file);
}

async function existingReceipt<T extends { file: string; sha256: string; fileBytes: number }>(
    root: string,
    receiptKey: string,
): Promise<T | undefined> {
    try {
        const receipt = JSON.parse(await readFile(storagePath(root, receiptKey), "utf8")) as T;
        const file = storagePath(root, receipt.file);
        if ((await stat(file)).size === receipt.fileBytes && (await hashFile(file)) === receipt.sha256) return receipt;
    } catch (error) {
        if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return undefined;
}

/** Rows of a GEBCO tile that the band of the four equatorial faces reads, for one hemisphere. */
export function bandRows(hemisphere: "north" | "south"): number[] {
    const rows: number[] = [];
    for (let k = BAND_K_ROWS.first; k <= BAND_K_ROWS.last; k++) {
        const top = k * 2 ** SOURCE_MAX_K - (hemisphere === "north" ? 0 : GEBCO_SIDE);
        if (top < 0 || top >= GEBCO_SIDE) continue;
        for (const offset of BAND_OFFSETS) rows.push(top + offset);
    }
    return rows;
}

/**
 * Imports the sparse GEBCO rows of the band between the caps, which only the level-0 tiles of the equatorial faces
 * read: one range request per row of the uncompressed 90 x 90 degree tiles.
 */
export async function importGebcoBand(root: string): Promise<IGebcoRowsReceipt[]> {
    const receipts: IGebcoRowsReceipt[] = [];
    for (const hemisphere of ["north", "south"] as const)
        for (const tile of gebcoTiles(hemisphere)) {
            const url = `${GEBCO.base}${tile.name}`;
            const stem = tile.name.replace(/_geotiff\.tif$/, "");
            const parts: Array<{ key: string; rows: IGebcoRowsReceipt["rows"] }> = [
                { key: `${SOURCE_DIRS.gebco}/${stem}.band.i16`, rows: { list: bandRows(hemisphere) } },
            ];
            let layout: IGebcoLayout | undefined;
            for (const part of parts) {
                const receiptKey = `${part.key}.json`;
                const existing = await existingReceipt<IGebcoRowsReceipt>(root, receiptKey);
                if (existing) {
                    receipts.push(existing);
                    continue;
                }
                layout ??= await gebcoLayout(url);
                const file = storagePath(root, part.key);
                const started = Date.now();
                if ("first" in part.rows) throw new Error("The band is read as separate rows.");
                await downloadRows(layout, part.rows.list, file);
                const receipt: IGebcoRowsReceipt = {
                    ...layout,
                    tile: tile.name,
                    rows: part.rows,
                    file: part.key,
                    fileBytes: (await stat(file)).size,
                    sha256: await hashFile(file),
                    retrievedAt: new Date().toISOString(),
                };
                await writeJson(storagePath(root, receiptKey), receipt);
                receipts.push(receipt);
                console.log(
                    `${part.key}: ${(receipt.fileBytes / 1e6).toFixed(1)} MB in ${((Date.now() - started) / 1000).toFixed(0)} s.`,
                );
            }
        }
    return receipts;
}

/** Imports whole files: the eight Blue Marble tiles of the caps, the small global Blue Marble, the EGM2008 grid. */
export async function importFiles(root: string): Promise<Array<{ key: string; url: string; bytes: number; sha256: string }>> {
    const files: Array<{ key: string; url: string; maxBytes: number }> = [];
    for (const hemisphere of ["north", "south"] as const)
        for (const tile of bmngTiles(hemisphere))
            files.push({ key: `${SOURCE_DIRS.bmng}/${tile.name}`, url: tile.url, maxBytes: 800e6 });
    files.push({ key: `${SOURCE_DIRS.bmng}/${BMNG_GLOBAL.name}`, url: BMNG_GLOBAL.url, maxBytes: 50e6 });
    files.push({ key: `${SOURCE_DIRS.egm}/${EGM2008.name}`, url: EGM2008.url, maxBytes: 100e6 });
    const results: Array<{ key: string; url: string; bytes: number; sha256: string }> = [];
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < files.length) {
            const { key, url, maxBytes } = files[next++]!;
            const started = Date.now();
            const receipt = await download(url, storagePath(root, key), maxBytes, undefined, fetch, {
                timeoutMs: 4 * 3600 * 1000,
            });
            results.push({ key, url, bytes: receipt.bytes, sha256: receipt.sha256 });
            console.log(`${key}: ${(receipt.bytes / 1e6).toFixed(1)} MB, ${((Date.now() - started) / 1000).toFixed(0)} s.`);
        }
    };
    await Promise.all(Array.from({ length: 3 }, worker));
    return results.sort((a, b) => (a.key < b.key ? -1 : 1));
}

/** Imports every source and writes the source catalogue `catalog/earth-sources.json`. */
export async function importEarthSources(root: string): Promise<void> {
    for (const key of ["catalog", "cache", "work", "datasets/earth", "reports", ...Object.values(SOURCE_DIRS)])
        await mkdir(storagePath(root, key), { recursive: true });
    const [caps, gebco, files] = await Promise.all([importGebcoCaps(root), importGebcoBand(root), importFiles(root)]);
    const catalog = {
        schema: "earth-sources/1",
        updatedAt: new Date().toISOString(),
        gebco: {
            id: GEBCO.id,
            page: GEBCO.page,
            terms: GEBCO.terms,
            credit: GEBCO.credit,
            rights: GEBCO.rights,
            caps: caps.map(({ area, application, request, basketId, zip, file, fileBytes, sha256: hash }) => ({
                area,
                application,
                request,
                basketId,
                zip,
                file,
                bytes: fileBytes,
                sha256: hash,
            })),
            band: gebco.map(({ tile, url, etag, lastModified, rows, file, fileBytes, sha256: hash }) => ({
                tile,
                url,
                etag,
                lastModified,
                rows: "first" in rows ? rows : { count: rows.list.length, offsets: BAND_OFFSETS },
                file,
                bytes: fileBytes,
                sha256: hash,
            })),
        },
        files: files.map((file) => ({ ...file, credit: file.key.includes("egm") ? EGM2008.credit : BMNG.credit })),
        downloadedBytes:
            caps.reduce((sum, part) => sum + part.fileBytes, 0) +
            gebco.reduce((sum, part) => sum + part.fileBytes, 0) +
            files.reduce((sum, file) => sum + file.bytes, 0),
    };
    await writeJson(storagePath(root, "catalog/earth-sources.json"), catalog);
    console.log(`Sources: ${(catalog.downloadedBytes / 1e9).toFixed(2)} GB on disk.`);
}
