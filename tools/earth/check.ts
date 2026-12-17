import sharp from "sharp";
import { CelestialTileSource, loadTileDataset, type ICelestialDataset } from "@spacexr/tiles";

/**
 * Loads every descriptor of the served caps with `loadTileDataset`, the loader the viewer uses, opens a
 * `CelestialTileSource` on each one it accepts, checks the declared availability and fetches and decodes tiles of
 * every level through the source. A descriptor the loader refuses is reported with its error, never adapted.
 */
export async function checkDescriptors(service: string): Promise<void> {
    const results: Array<Record<string, unknown>> = [];
    for (const scope of ["", "north/", "south/"])
        for (const name of ["elevation", "normals", "imagery"]) {
            const url = `${service}${scope}${name}.json`;
            const result: Record<string, unknown> = { url };
            results.push(result);
            let dataset: ICelestialDataset;
            try {
                dataset = (await loadTileDataset(url)) as ICelestialDataset;
                result.loaded = true;
            } catch (error) {
                result.loaded = false;
                result.error = String(error);
                continue;
            }
            const source = new CelestialTileSource(dataset);
            result.deepestLOD = source.deepestLOD;
            result.tiles = dataset.tiles;
            result.attributionKept = "attribution" in dataset;
            const faces = (scope === "north/" ? [4] : scope === "south/" ? [5] : [4, 5]) as number[];
            const declared = {
                level0AllFaces: [0, 1, 2, 3, 4, 5].every((face) => source.isAvailable({ face, lod: 0, x: 0, y: 0 })),
                capsToDeepest: faces.every((face) => source.isAvailable({ face, lod: source.deepestLOD, x: 5, y: 7 })),
                equatorialLevel1: [0, 1, 2, 3].some((face) => source.isAvailable({ face, lod: 1, x: 0, y: 0 })),
                otherCap: scope ? source.isAvailable({ face: scope === "north/" ? 5 : 4, lod: 1, x: 0, y: 0 }) : false,
                belowDeepest: source.isAvailable({ face: faces[0]!, lod: source.deepestLOD + 1, x: 0, y: 0 }),
            };
            result.declared = declared;
            const addresses = [0, 1, 2, 3, 4, 5].map((face) => ({ face, lod: 0, x: 0, y: 0 }));
            for (const face of faces)
                for (let lod = 1; lod <= source.deepestLOD; lod++) {
                    const n = 2 ** lod;
                    addresses.push({ face, lod, x: 0, y: 0 }, { face, lod, x: n - 1, y: n >> 1 }, { face, lod, x: n >> 1, y: n >> 1 });
                }
            let fetched = 0;
            const failures: string[] = [];
            for (const address of addresses) {
                const tile = await source.fetchTile(address);
                if (tile.status !== "ok") {
                    failures.push(`${address.face}/${address.lod}/${address.x}/${address.y}: ${tile.status}`);
                    continue;
                }
                const { width, height } = await sharp(Buffer.from(tile.bytes)).metadata();
                if (width !== dataset.tileSize + 1 || height !== dataset.tileSize + 1) failures.push(`${source.urlOf(address)}: ${width} x ${height}`);
                fetched++;
            }
            result.fetched = fetched;
            result.failures = failures;
        }
    console.log(JSON.stringify(results, null, 2));
}

/**
 * Compares the normals of tiles with the slopes of their own heights: for each inner sample, the central differences
 * of the decoded Terrarium heights along the columns and rows, over the true distances between the vertices, give the
 * expected tangent-frame normal (x along the columns, y against the rows, z up). Reports the angle between the two.
 */
export async function checkNormals(directory: string, addresses: Array<{ face: number; lod: number; x: number; y: number }>): Promise<void> {
    const { cubeTileDirection } = await import("@spacexr/tiles/cube");
    const { WGS84_A, WGS84_C, SIDE, TILE_SIZE } = await import("./config");
    const radius = (d: { x: number; y: number; z: number }) => 1 / Math.sqrt((d.x * d.x + d.y * d.y) / WGS84_A ** 2 + (d.z * d.z) / WGS84_C ** 2);
    const report: Array<Record<string, unknown>> = [];
    for (const address of addresses) {
        const name = `${address.face}/${address.lod}/${address.x}/${address.y}`;
        const elevation = await sharp(`${directory}/elevation/${name}.png`).raw().toBuffer({ resolveWithObject: true });
        const normals = await sharp(`${directory}/normals/${name}.png`).raw().toBuffer({ resolveWithObject: true });
        const h = (c: number, r: number) => {
            const i = (r * SIDE + c) * elevation.info.channels;
            return elevation.data[i]! * 256 + elevation.data[i + 1]! + elevation.data[i + 2]! / 256 - 32768;
        };
        const position = (c: number, r: number) => {
            const d = cubeTileDirection(address, c / TILE_SIZE, r / TILE_SIZE);
            const s = radius(d);
            return [d.x * s, d.y * s, d.z * s];
        };
        const angles: number[] = [];
        for (let r = 8; r < SIDE - 8; r += 8)
            for (let c = 8; c < SIDE - 8; c += 8) {
                const [ax, ay, az] = position(c - 1, r),
                    [bx, by, bz] = position(c + 1, r),
                    [cx, cy, cz] = position(c, r - 1),
                    [dx, dy, dz] = position(c, r + 1);
                const du = Math.hypot(bx! - ax!, by! - ay!, bz! - az!);
                const dv = Math.hypot(dx! - cx!, dy! - cy!, dz! - cz!);
                const gx = (h(c + 1, r) - h(c - 1, r)) / du;
                const gy = -(h(c, r + 1) - h(c, r - 1)) / dv;
                const expected = [-gx, -gy, 1];
                const el = Math.hypot(...expected);
                const i = (r * SIDE + c) * normals.info.channels;
                const n = [normals.data[i]! / 128 - 1, normals.data[i + 1]! / 128 - 1, normals.data[i + 2]! / 128 - 1];
                const nl = Math.hypot(...n);
                const dot = (expected[0]! * n[0]! + expected[1]! * n[1]! + expected[2]! * n[2]!) / (el * nl);
                angles.push((Math.acos(Math.min(1, dot)) * 180) / Math.PI);
            }
        angles.sort((a, b) => a - b);
        report.push({ tile: name, samples: angles.length, medianDegrees: +angles[angles.length >> 1]!.toFixed(3), p95Degrees: +angles[Math.floor(angles.length * 0.95)]!.toFixed(3) });
    }
    console.log(JSON.stringify(report, null, 2));
}
