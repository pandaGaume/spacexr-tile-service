import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, relative, resolve, sep } from "node:path";
import { checkDescriptor, rewriteTiles } from "./descriptor";
import type { DatasetRegistry, IDatasetEntry } from "./registry";
import { DEFAULT_TILESETS_PATH, isInside, TILESET_CONTENT_TYPES, tilesetUrls } from "./tileset";

/** Media types of the files a dataset folder may serve. Other files stay private. */
export const CONTENT_TYPES: Readonly<Record<string, string>> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".json": "application/json",
    ".bin": "application/octet-stream",
};

/** URL path segment under which datasets are served unless the process is launched with another one. */
export const DEFAULT_DATASETS_PATH = "datasets";

/**
 * Check the URL path segment given at launch for datasets or tilesets: one segment of letters, digits, "-" or "_".
 * `option` names the command line option in the error.
 */
export function checkPathSegment(value: string, option: string): string {
    if (!/^[A-Za-z0-9_-]{1,64}$/u.test(value))
        throw new Error(
            `${option} "${value}" is not a URL path segment: use 1 to 64 letters, digits, "-" or "_", ` +
                `without "/", for example ${option} ${option === "--datasets" ? "datasets" : "tilesets"}`,
        );
    return value;
}

/** Base URL of this server as the request reached it, so descriptors work behind any loopback alias. */
export function requestBase(request: IncomingMessage, fallback: string): string {
    const host = request.headers.host;
    if (!host) return fallback;
    const protocol = request.headers["x-forwarded-proto"] === "https" ? "https" : "http";
    return `${protocol}://${host}`;
}

/** Descriptor URLs of a dataset under a server base URL, with datasets served under `/<path>/`. */
export function descriptorUrls(
    entry: IDatasetEntry,
    base: string,
    path: string = DEFAULT_DATASETS_PATH,
): Record<string, string> {
    return Object.fromEntries(
        Object.entries(entry.descriptors).map(([role, file]) => [role, `${base}/${path}/${entry.id}/${file}`]),
    );
}

/** Set the CORS headers and answer OPTIONS and unsupported methods. Answers whether the response is done. */
function answerPreflight(request: IncomingMessage, response: ServerResponse): boolean {
    response.setHeader("Access-Control-Allow-Origin", "*");
    response.setHeader("X-Content-Type-Options", "nosniff");
    if (request.method === "OPTIONS") {
        response.writeHead(204, { "Access-Control-Allow-Methods": "GET, HEAD", "Access-Control-Max-Age": "86400" });
        response.end();
        return true;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405, { Allow: "GET, HEAD" }).end();
        return true;
    }
    return false;
}

function send(response: ServerResponse, status: number, body: string, type = "text/plain; charset=utf-8"): void {
    response.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
    response.end(body);
}

/**
 * Serve registered datasets: `GET /datasets` lists them, `GET /datasets/<id>/<descriptor>.json` returns a
 * descriptor with its `tiles` template made absolute, and `GET /datasets/<id>/<path>` streams a tile. Answers false
 * when the path is not under `/datasets`. `path` replaces the `datasets` segment.
 */
export function createDatasetHandler(
    registry: DatasetRegistry,
    fallbackBase: string,
    path: string = DEFAULT_DATASETS_PATH,
): (request: IncomingMessage, response: ServerResponse) => boolean {
    return (request, response) => {
        const pathname = request.url?.split("?", 1)[0] ?? "/";
        if (pathname !== `/${path}` && !pathname.startsWith(`/${path}/`)) return false;
        if (answerPreflight(request, response)) return true;
        const base = requestBase(request, fallbackBase);
        void serve(registry, base, path, pathname, request, response).catch((error) => {
            if (!response.headersSent) send(response, 500, error instanceof Error ? error.message : String(error));
            else response.destroy();
        });
        return true;
    };
}

async function serve(
    registry: DatasetRegistry,
    base: string,
    path: string,
    pathname: string,
    request: IncomingMessage,
    response: ServerResponse,
): Promise<void> {
    if (pathname === `/${path}` || pathname === `/${path}/`) {
        const body = registry.list().map((entry) => ({
            id: entry.id,
            title: entry.title,
            descriptors: descriptorUrls(entry, base, path),
        }));
        send(response, 200, JSON.stringify({ datasets: body }), "application/json");
        return;
    }
    let parts: string[];
    try {
        parts = pathname.slice(`/${path}/`.length).split("/").map(decodeURIComponent);
    } catch {
        send(response, 400, "Malformed path");
        return;
    }
    const entry = registry.get(parts[0] ?? "");
    if (!entry) {
        send(response, 404, `Unknown dataset ${parts[0] ?? ""}`);
        return;
    }
    const tilePath = parts.slice(1);
    if (
        tilePath.length === 0 ||
        tilePath.some((part) => part === "" || part === "." || part === ".." || /[\\/:]/u.test(part))
    ) {
        send(response, 404, "Not found");
        return;
    }
    const file = resolve(entry.folder, ...tilePath);
    const inside = relative(entry.folder, file);
    const type = CONTENT_TYPES[extname(file).toLowerCase()];
    if (inside.startsWith("..") || inside.split(sep).includes("..") || type === undefined) {
        send(response, 404, "Not found");
        return;
    }
    if (tilePath.length === 1 && Object.values(entry.descriptors).includes(tilePath[0]!)) {
        let value: unknown;
        try {
            value = JSON.parse(await readFile(file, "utf8"));
        } catch {
            send(response, 404, `Descriptor ${tilePath[0]} is missing or unreadable`);
            return;
        }
        const check = checkDescriptor(value);
        if (!check.descriptor) {
            send(response, 500, `Descriptor ${tilePath[0]} is refused: ${check.errors.join("; ")}`);
            return;
        }
        const body = JSON.stringify(rewriteTiles(check.descriptor, `${base}/${path}/${entry.id}/`));
        response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-cache" });
        response.end(request.method === "HEAD" ? undefined : body);
        return;
    }
    let info;
    try {
        info = await stat(file);
    } catch {
        send(response, 404, "Tile not found");
        return;
    }
    if (!info.isFile()) {
        send(response, 404, "Tile not found");
        return;
    }
    const etag = `"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
    const headers = {
        "Content-Type": type,
        "Cache-Control": "public, max-age=3600",
        ETag: etag,
        "Last-Modified": info.mtime.toUTCString(),
    };
    if (request.headers["if-none-match"] === etag) {
        response.writeHead(304, headers).end();
        return;
    }
    response.writeHead(200, { ...headers, "Content-Length": String(info.size) });
    if (request.method === "HEAD") {
        response.end();
        return;
    }
    const stream = createReadStream(file);
    stream.on("error", () => response.destroy());
    stream.pipe(response);
}

/**
 * Serve registered tilesets: `GET /tilesets` lists them and `GET /tilesets/<id>/<path>` streams any file of the
 * folder whose extension is allowed. Files are served as they are on disk, tileset JSON included, so relative URIs
 * resolve against the document URL as they do on disk, including `..` between project folders under the registered
 * folder. Answers false when the path is not under `/tilesets`. `path` replaces the `tilesets` segment.
 */
export function createTilesetHandler(
    registry: DatasetRegistry,
    fallbackBase: string,
    path: string = DEFAULT_TILESETS_PATH,
): (request: IncomingMessage, response: ServerResponse) => boolean {
    return (request, response) => {
        const pathname = request.url?.split("?", 1)[0] ?? "/";
        if (pathname !== `/${path}` && !pathname.startsWith(`/${path}/`)) return false;
        if (answerPreflight(request, response)) return true;
        const base = requestBase(request, fallbackBase);
        void serveTileset(registry, base, path, pathname, request, response).catch((error) => {
            if (!response.headersSent) send(response, 500, error instanceof Error ? error.message : String(error));
            else response.destroy();
        });
        return true;
    };
}

async function serveTileset(
    registry: DatasetRegistry,
    base: string,
    path: string,
    pathname: string,
    request: IncomingMessage,
    response: ServerResponse,
): Promise<void> {
    if (pathname === `/${path}` || pathname === `/${path}/`) {
        const body = registry
            .listTilesets()
            .map((entry) => ({ id: entry.id, title: entry.title, ...tilesetUrls(entry, base, path) }));
        send(response, 200, JSON.stringify({ tilesets: body }), "application/json");
        return;
    }
    let parts: string[];
    try {
        parts = pathname.slice(`/${path}/`.length).split("/").map(decodeURIComponent);
    } catch {
        send(response, 400, "Malformed path: a segment is not valid percent-encoding");
        return;
    }
    const entry = registry.getTileset(parts[0] ?? "");
    if (!entry) {
        send(response, 404, `Unknown tileset ${parts[0] ?? ""}: call list_tilesets for the ids`);
        return;
    }
    const filePath = parts.slice(1);
    if (
        filePath.length === 0 ||
        filePath.some(
            (part) => part === "" || part === "." || part === ".." || /[\\/:]/u.test(part) || part.includes("\u0000"),
        )
    ) {
        send(response, 400, 'Bad path: segments must be names, without "..", "\\", ":" or empty parts');
        return;
    }
    const file = resolve(entry.folder, ...filePath);
    const type = TILESET_CONTENT_TYPES[extname(file).toLowerCase()];
    if (!isInside(entry.folder, file) || type === undefined) {
        send(response, 404, "Not found");
        return;
    }
    let info;
    try {
        // A symbolic link inside the folder must not lead out of it.
        if (!isInside(await realpath(entry.folder), await realpath(file))) {
            send(response, 404, "Not found");
            return;
        }
        info = await stat(file);
    } catch {
        send(response, 404, "File not found");
        return;
    }
    if (!info.isFile()) {
        send(response, 404, "File not found");
        return;
    }
    // Studio rebuilds tiles in place: every request revalidates, and the ETag keeps it cheap.
    const etag = `"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
    const headers = {
        "Content-Type": type,
        "Cache-Control": "no-cache",
        ETag: etag,
        "Last-Modified": info.mtime.toUTCString(),
    };
    if (request.headers["if-none-match"] === etag) {
        response.writeHead(304, headers).end();
        return;
    }
    response.writeHead(200, { ...headers, "Content-Length": String(info.size) });
    if (request.method === "HEAD") {
        response.end();
        return;
    }
    const stream = createReadStream(file);
    stream.on("error", () => response.destroy());
    stream.pipe(response);
}
