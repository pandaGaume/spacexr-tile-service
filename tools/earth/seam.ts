import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import sharp from "sharp";
import { cubeFaceCoordinates } from "@spacexr/tiles/cube";
import { storagePath, writeJson } from "../lunar/storage";
import { MAPZEN_TERRARIUM, PER_DEGREE, SIDE, TILE_SIZE, WGS84_A, WGS84_E2 } from "./config";
import { loadGeoid } from "./rasters";
import { gebcoAreaName, type IGebcoAreaReceipt } from "./sources";

/** Latitude of the edge of the Web Mercator square, atan(sinh(pi)), in degrees. */
export const MERCATOR_LIMIT = (Math.atan(Math.sinh(Math.PI)) * 180) / Math.PI;

const terrarium = (data: Uint8Array | Buffer, index: number, channels: number): number =>
    data[index * channels]! * 256 + data[index * channels + 1]! + data[index * channels + 2]! / 256 - 32768;

async function cached(root: string, key: string, url: string): Promise<Buffer> {
    const file = storagePath(root, key);
    try {
        return await readFile(file);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    for (let attempt = 1; ; attempt++) {
        try {
            const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
            if (!response.ok) throw new Error(`${url} answered ${response.status}`);
            const bytes = Buffer.from(await response.arrayBuffer());
            await mkdir(dirname(file), { recursive: true });
            await writeFile(file, bytes);
            return bytes;
        } catch (error) {
            if (attempt >= 4) throw error;
            await new Promise((accept) => setTimeout(accept, 1000 * attempt));
        }
    }
}

function statistics(values: number[]) {
    const sorted = [...values].sort((a, b) => a - b);
    const absolute = values.map(Math.abs).sort((a, b) => a - b);
    const at = (list: number[], q: number) => list[Math.min(list.length - 1, Math.floor(q * list.length))]!;
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    return {
        count: values.length,
        mean: +mean.toFixed(2),
        median: +at(sorted, 0.5).toFixed(2),
        p5: +at(sorted, 0.05).toFixed(2),
        p95: +at(sorted, 0.95).toFixed(2),
        meanAbs: +(absolute.reduce((sum, value) => sum + value, 0) / values.length).toFixed(2),
        rms: +Math.sqrt(values.reduce((sum, value) => sum + value * value, 0) / values.length).toFixed(2),
        p95Abs: +at(absolute, 0.95).toFixed(2),
        maxAbs: +absolute[absolute.length - 1]!.toFixed(2),
    };
}

/**
 * Measures the heights along the edge of the Web Mercator square: Mapzen Terrarium on its first (or last) pixel row
 * at `zoom`, against the cap elevation tiles at their deepest level, the GEBCO source itself and the EGM2008 geoid, at
 * the same geodetic points. Writes `reports/seam-<revision>.json` and one CSV per pole.
 */
export async function measureSeam(root: string, options: { zoom: number; revision?: string }): Promise<void> {
    const pointer = JSON.parse(await readFile(storagePath(root, "catalog/latest-caps.json"), "utf8")) as { directory: string; revision: string };
    const revision = options.revision ?? pointer.revision;
    const directory = storagePath(root, `datasets/earth/caps-${revision}`);
    const manifest = JSON.parse(await readFile(resolve(directory, "manifest.json"), "utf8")) as {
        levels: { caps: [number, number] };
        vertical: "ellipsoid" | "msl";
    };
    const lod = manifest.levels.caps[1];
    const geoid = await loadGeoid(root);
    const zoom = options.zoom;
    const count = 2 ** zoom;
    const tiles = new Map<string, Float32Array>();
    const capHeights = async (face: number, x: number, y: number): Promise<Float32Array> => {
        const key = `${face}/${lod}/${x}/${y}`;
        let heights = tiles.get(key);
        if (!heights) {
            const { data, info } = await sharp(resolve(directory, `elevation/${key}.png`)).raw().toBuffer({ resolveWithObject: true });
            heights = new Float32Array(SIDE * SIDE);
            for (let index = 0; index < SIDE * SIDE; index++) heights[index] = terrarium(data, index, info.channels);
            tiles.set(key, heights);
        }
        return heights;
    };
    const report: Record<string, unknown> = {
        revision,
        vertical: manifest.vertical,
        capLevel: lod,
        mapzen: { template: MAPZEN_TERRARIUM, zoom, note: "Mapzen heights refer to mean sea level; the Web Mercator Earth reads them as heights above WGS84." },
        mercatorLimit: MERCATOR_LIMIT,
    };
    for (const pole of ["north", "south"] as const) {
        const y = pole === "north" ? 0 : count - 1;
        const row = pole === "north" ? 0 : TILE_SIZE - 1;
        // GEBCO rows next to the parallel, read straight from the area GeoTIFF of the cap.
        const area = pole === "north" ? { north: 90, south: 62 } : { north: -62, south: -90 };
        const key = `sources/earth/gebco-2026/${gebcoAreaName(area)}`;
        const receipt = JSON.parse(await readFile(storagePath(root, `${key}.json`), "utf8")) as IGebcoAreaReceipt;
        const gebco = await readFile(storagePath(root, key));
        const gebcoAt = (latitude: number, longitude: number): number => {
            const fx = (longitude + 180) * PER_DEGREE - 0.5;
            const fy = (area.north - latitude) * PER_DEGREE - 0.5;
            const x0 = Math.floor(fx),
                y0 = Math.floor(fy),
                tx = fx - x0,
                ty = fy - y0;
            const value = (column: number, line: number) =>
                gebco.readInt16LE(receipt.firstStripOffset + (line * receipt.width + ((column + receipt.width) % receipt.width)) * 2);
            return (value(x0, y0) * (1 - tx) + value(x0 + 1, y0) * tx) * (1 - ty) + (value(x0, y0 + 1) * (1 - tx) + value(x0 + 1, y0 + 1) * tx) * ty;
        };
        const rows: string[] = ["longitude,latitude,mapzen,cap,cap_minus_geoid,gebco,geoid"];
        const asRendered: number[] = [];
        const sameDatum: number[] = [];
        const gebcoVsMapzen: number[] = [];
        const tilingEffect: number[] = [];
        const undulations: number[] = [];
        for (let x = 0; x < count; x++) {
            const bytes = await cached(root, `cache/mapzen-terrarium/${zoom}/${x}/${y}.png`, MAPZEN_TERRARIUM.replace("{z}", String(zoom)).replace("{x}", String(x)).replace("{y}", String(y)));
            const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
            for (let column = 0; column < TILE_SIZE; column++) {
                const mx = (x * TILE_SIZE + column + 0.5) / (count * TILE_SIZE);
                const my = (y * TILE_SIZE + row + 0.5) / (count * TILE_SIZE);
                const longitude = mx * 360 - 180;
                const latitude = (Math.atan(Math.sinh(Math.PI * (1 - 2 * my))) * 180) / Math.PI;
                const mapzen = terrarium(data, row * info.width + column, info.channels);
                const phi = (latitude * Math.PI) / 180,
                    lambda = (longitude * Math.PI) / 180;
                const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * Math.sin(phi) ** 2);
                const direction = { x: n * Math.cos(phi) * Math.cos(lambda), y: n * Math.cos(phi) * Math.sin(lambda), z: n * (1 - WGS84_E2) * Math.sin(phi) };
                const { face, u, v } = cubeFaceCoordinates(direction);
                const tiles = 2 ** lod;
                const tx = Math.min(tiles - 1, Math.floor(u * tiles)),
                    ty = Math.min(tiles - 1, Math.floor(v * tiles));
                const heights = await capHeights(face, tx, ty);
                const px = (u * tiles - tx) * TILE_SIZE,
                    py = (v * tiles - ty) * TILE_SIZE;
                const c0 = Math.min(TILE_SIZE - 1, Math.floor(px)),
                    r0 = Math.min(TILE_SIZE - 1, Math.floor(py));
                const fx = px - c0,
                    fy = py - r0;
                const cap =
                    (heights[r0 * SIDE + c0]! * (1 - fx) + heights[r0 * SIDE + c0 + 1]! * fx) * (1 - fy) +
                    (heights[(r0 + 1) * SIDE + c0]! * (1 - fx) + heights[(r0 + 1) * SIDE + c0 + 1]! * fx) * fy;
                const undulation = geoid(latitude, longitude);
                const capMsl = manifest.vertical === "ellipsoid" ? cap - undulation : cap;
                const source = gebcoAt(latitude, longitude);
                asRendered.push(cap - mapzen);
                sameDatum.push(capMsl - mapzen);
                gebcoVsMapzen.push(source - mapzen);
                tilingEffect.push(capMsl - source);
                undulations.push(undulation);
                rows.push([longitude.toFixed(5), latitude.toFixed(5), mapzen.toFixed(2), cap.toFixed(2), capMsl.toFixed(2), source.toFixed(2), undulation.toFixed(2)].join(","));
            }
        }
        await writeFile(storagePath(root, `reports/seam-${revision}-${pole}-z${zoom}.csv`), rows.join("\n") + "\n");
        report[pole] = {
            latitude: pole === "north" ? "first pixel row of the Mercator square" : "last pixel row of the Mercator square",
            capMinusMapzenAsRendered: statistics(asRendered),
            capMinusMapzenSameDatum: statistics(sameDatum),
            gebcoSourceMinusMapzen: statistics(gebcoVsMapzen),
            capMinusGebcoSource: statistics(tilingEffect),
            egm2008Undulation: statistics(undulations),
        };
        console.log(pole, JSON.stringify(report[pole], null, 1));
    }
    await writeJson(storagePath(root, `reports/seam-${revision}-z${zoom}.json`), report);
}
