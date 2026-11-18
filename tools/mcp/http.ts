import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, relative, resolve, sep } from "node:path";
import { checkDescriptor, rewriteTiles } from "./descriptor";
import type { DatasetRegistry, IDatasetEntry } from "./registry";

/** Media types of the files a dataset folder may serve. Other files stay private. */
export const CONTENT_TYPES: Readonly<Record<string, string>> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".json": "application/json",
    ".bin": "application/octet-stream",
};

/** Base URL of this server as the request reached it, so descriptors work behind any loopback alias. */
export function requestBase(request: IncomingMessage, fallback: string): string {
    const host = request.headers.host;
    if (!host) return fallback;
    const protocol = request.headers["x-forwarded-proto"] === "https" ? "https" : "http";
    return `${protocol}://${host}`;
}

/** Descriptor URLs of a dataset under a server base URL. */
export function descriptorUrls(entry: IDatasetEntry, base: string): Record<string, string> {
    return Object.fromEntries(
        Object.entries(entry.descriptors).map(([role, file]) => [role, `${base}/datasets/${entry.id}/${file}`]),
    );
}

function send(response: ServerResponse, status: number, body: string, type = "text/plain; charset=utf-8"): void {
    response.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
    response.end(body);
}

/**
 * Serve registered datasets: `GET /datasets` lists them, `GET /datasets/<id>/<descriptor>.json` returns a
 * descriptor with its `tiles` template made absolute, and `GET /datasets/<id>/<path>` streams a tile. Answers false
 * when the path is not under `/datasets`.
 */
export function createDatasetHandler(
    registry: DatasetRegistry,
    fallbackBase: string,
): (request: IncomingMessage, response: ServerResponse) => boolean {
    return (request, response) => {
        const pathname = request.url?.split("?", 1)[0] ?? "/";
        if (pathname !== "/datasets" && !pathname.startsWith("/datasets/")) return false;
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
        void serve(registry, requestBase(request, fallbackBase), pathname, request, response).catch((error) => {
            if (!response.headersSent) send(response, 500, error instanceof Error ? error.message : String(error));
            else response.destroy();
        });
        return true;
    };
}

async function serve(
    registry: DatasetRegistry,
    base: string,
    pathname: string,
    request: IncomingMessage,
    response: ServerResponse,
): Promise<void> {
    if (pathname === "/datasets" || pathname === "/datasets/") {
        const body = registry.list().map((entry) => ({
            id: entry.id,
            title: entry.title,
            descriptors: descriptorUrls(entry, base),
        }));
        send(response, 200, JSON.stringify({ datasets: body }), "application/json");
        return;
    }
    let parts: string[];
    try {
        parts = pathname.slice("/datasets/".length).split("/").map(decodeURIComponent);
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
        const body = JSON.stringify(rewriteTiles(check.descriptor, `${base}/datasets/${entry.id}/`));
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
