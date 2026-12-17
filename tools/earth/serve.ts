import { createServer, type Server } from "node:http";
import { open, readFile, stat } from "node:fs/promises";
import { extname, relative, resolve, sep } from "node:path";
import { storagePath } from "../lunar/storage";

const TYPES: Record<string, string> = {
    ".json": "application/json",
    ".png": "image/png",
    ".webp": "image/webp",
    ".pmtiles": "application/vnd.pmtiles",
};

/**
 * The bytes a `Range` header asks of a file: one range, `first-last`, `first-` or `-suffix`. `undefined` without a header,
 * `null` for a range the file cannot satisfy.
 */
export function byteRange(
    header: string | undefined,
    size: number,
): { first: number; last: number } | null | undefined {
    if (header === undefined) return undefined;
    const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
    if (!match || (match[1] === "" && match[2] === "")) return null;
    if (match[1] === "") {
        const suffix = Number(match[2]);
        return suffix > 0 && size > 0 ? { first: Math.max(0, size - suffix), last: size - 1 } : null;
    }
    const first = Number(match[1]),
        last = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
    return first <= last ? { first, last } : null;
}

/**
 * Serves the Earth revisions on loopback, read-only, with open CORS like the R2 bucket: `/earth/` is the cap revision of
 * `catalog/latest-caps.json`, `/earth/caps-<revision>/` any cap revision; `/earth/vectors/` is the vector revision of
 * `catalog/latest-vectors.json`, `/earth/vectors-<revision>/` any vector revision. Only descriptors, tiles and vector
 * archives are served; an archive answers `Range` requests, which is how it is read.
 */
export async function serveEarth(root: string, port: number): Promise<Server> {
    // Port 0 lets the system choose, for tests.
    if (!Number.isInteger(port) || (port !== 0 && port < 1024) || port > 65535) throw new Error("Invalid port");
    const datasets = storagePath(root, "datasets/earth");
    const server = createServer(async (request, response) => {
        response.setHeader("Access-Control-Allow-Origin", "*");
        response.setHeader("Access-Control-Allow-Headers", "Range");
        response.setHeader("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges, ETag");
        try {
            const url = new URL(request.url ?? "/", "http://127.0.0.1");
            if (request.method === "OPTIONS") {
                response
                    .writeHead(204, { "Access-Control-Allow-Methods": "GET, HEAD", "Access-Control-Max-Age": "86400" })
                    .end();
                return;
            }
            if (request.method !== "GET" && request.method !== "HEAD") {
                response.writeHead(405).end();
                return;
            }
            let path = decodeURIComponent(url.pathname);
            if (path.startsWith("/earth/caps-") || path.startsWith("/earth/vectors-"))
                path = path.slice("/earth/".length);
            else if (path.startsWith("/earth/vectors/")) {
                const pointer = JSON.parse(
                    await readFile(storagePath(root, "catalog/latest-vectors.json"), "utf8"),
                ) as { directory: string };
                path = `${pointer.directory.replace(/^datasets\/earth\//, "")}/${path.slice("/earth/vectors/".length)}`;
            } else if (path.startsWith("/earth/")) {
                const pointer = JSON.parse(await readFile(storagePath(root, "catalog/latest-caps.json"), "utf8")) as {
                    directory: string;
                };
                path = `${pointer.directory.replace(/^datasets\/earth\//, "")}/${path.slice("/earth/".length)}`;
            } else {
                response.writeHead(404).end();
                return;
            }
            const file = resolve(datasets, path);
            const inside = relative(datasets, file);
            const type = TYPES[extname(file)];
            if (
                !type ||
                inside.startsWith("..") ||
                inside.split(sep).includes("..") ||
                (extname(file) === ".json" &&
                    inside.endsWith("manifest.json") === false &&
                    !/(elevation|normals|imagery|vectors|countries)\.json$/.test(file))
            ) {
                response.writeHead(404).end();
                return;
            }
            const details = await stat(file).catch(() => undefined);
            if (!details?.isFile()) {
                response.writeHead(404).end();
                return;
            }
            const range = byteRange(request.headers.range, details.size);
            if (range === null) {
                response.writeHead(416, { "Content-Range": `bytes */${details.size}` }).end();
                return;
            }
            // A revision never changes: its size and date tell a reader that its cached ranges still hold.
            const headers = {
                "Content-Type": type,
                "Cache-Control": "no-cache",
                "Accept-Ranges": "bytes",
                ETag: `"${details.size}-${Math.round(details.mtimeMs)}"`,
            };
            if (range) {
                const length = range.last - range.first + 1;
                response.writeHead(206, {
                    ...headers,
                    "Content-Length": length,
                    "Content-Range": `bytes ${range.first}-${range.last}/${details.size}`,
                });
                if (request.method === "HEAD") response.end();
                else {
                    const handle = await open(file, "r");
                    try {
                        const bytes = Buffer.alloc(length);
                        await handle.read(bytes, 0, length, range.first);
                        response.end(bytes);
                    } finally {
                        await handle.close();
                    }
                }
                return;
            }
            response.writeHead(200, { ...headers, "Content-Length": details.size });
            if (request.method === "HEAD") response.end();
            else response.end(await readFile(file));
        } catch (error) {
            response.writeHead(500).end(String(error));
        }
    });
    await new Promise<void>((accept) => server.listen(port, "127.0.0.1", accept));
    console.log(
        `Earth caps on http://127.0.0.1:${port}/earth/ (elevation.json, normals.json, imagery.json, north/, south/).`,
    );
    console.log(`Earth vectors on http://127.0.0.1:${port}/earth/vectors/ (vectors.json, natural-earth.pmtiles).`);
    return server;
}
