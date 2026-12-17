import { resolve } from "node:path";
import { DEFAULT_ROOT } from "./config";
import { importEarthSources } from "./sources";

/**
 * Earth polar caps on the cube: `import` downloads the sources, `build` writes a revision, `seam` measures the heights
 * against Mapzen along the Web Mercator limit, `serve` serves the revisions on loopback, `check` loads the descriptors.
 * Vectors of the Web Mercator Earth: `import-vectors` downloads Natural Earth, `build-vectors` writes a PMTiles revision,
 * `publish-vectors` sends the active one to R2.
 */
async function main(): Promise<void> {
    const [command, ...args] = process.argv.slice(2);
    const options = new Map<string, string>();
    const flags = new Set<string>();
    for (let index = 0; index < args.length; index++) {
        const name = args[index]!;
        if (!name.startsWith("--")) throw new Error(`Unexpected argument ${name}`);
        const value = args[index + 1];
        if (value === undefined || value.startsWith("--")) flags.add(name);
        else {
            options.set(name, value);
            index++;
        }
    }
    const root = resolve(options.get("--root") ?? DEFAULT_ROOT);
    switch (command) {
        case "import":
            await importEarthSources(root);
            break;
        case "build": {
            const { buildEarthCaps } = await import("./caps");
            await buildEarthCaps(root, {
                maxLOD: options.has("--max-lod") ? Number(options.get("--max-lod")) : undefined,
                vertical: (options.get("--vertical") as "ellipsoid" | "msl" | undefined) ?? "ellipsoid",
                activate: !flags.has("--no-activate"),
            });
            break;
        }
        case "import-vectors": {
            const { importVectorSources } = await import("./vectors/natural-earth");
            await importVectorSources(root);
            break;
        }
        case "build-vectors": {
            const { buildVectors } = await import("./vectors/natural-earth");
            await buildVectors(root, {
                ...(options.has("--max-zoom") ? { maxZoom: Number(options.get("--max-zoom")) } : {}),
                activate: !flags.has("--no-activate"),
            });
            break;
        }
        case "publish-vectors": {
            const { publishVectors } = await import("./vectors/publish");
            await publishVectors(root, {
                ...(options.has("--bucket") ? { bucket: options.get("--bucket")! } : {}),
                // Dry even when a value follows the flag: a publication is never sent by a mistyped dry run.
                dryRun: flags.has("--dry-run") || options.has("--dry-run"),
            });
            break;
        }
        case "seam": {
            const { measureSeam } = await import("./seam");
            await measureSeam(root, {
                zoom: Number(options.get("--zoom") ?? "7"),
                revision: options.get("--revision"),
            });
            break;
        }
        case "serve": {
            const { serveEarth } = await import("./serve");
            await serveEarth(root, Number(options.get("--port") ?? "8795"));
            break;
        }
        case "check": {
            const { checkDescriptors } = await import("./check");
            await checkDescriptors(options.get("--service") ?? "http://127.0.0.1:8795/earth/");
            break;
        }
        case "check-normals": {
            const { checkNormals } = await import("./check");
            const { readFile } = await import("node:fs/promises");
            const pointer = JSON.parse(await readFile(resolve(root, "catalog/latest-caps.json"), "utf8")) as {
                directory: string;
            };
            const tiles = (options.get("--tiles") ?? "4/6/31/31,4/6/10/50,5/6/40/12,5/4/3/9,4/3/2/5")
                .split(",")
                .map((text) => {
                    const [face, lod, x, y] = text.split("/").map(Number) as [number, number, number, number];
                    return { face, lod, x, y };
                });
            await checkNormals(resolve(root, pointer.directory), tiles);
            break;
        }
        default:
            throw new Error(
                "Expected import, build [--max-lod 6] [--vertical ellipsoid|msl], import-vectors, build-vectors [--max-zoom 8], publish-vectors [--bucket planetary-tiles] [--dry-run], seam, serve or check.",
            );
    }
}

main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
});
