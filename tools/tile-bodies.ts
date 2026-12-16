import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { createJezeroServer } from "./mars/jezero-server";
import { createGlobalServer } from "./lunar/global-server";

/** Hand a request to a body server when its path starts with the body prefix, which the body server does not see. */
export function routeTo(
    server: NodeJS.EventEmitter,
    prefix: string,
    request: IncomingMessage,
    response: ServerResponse,
): boolean {
    const original = request.url ?? "/";
    const pathname = original.split("?", 1)[0] ?? "/";
    if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return false;
    const stripped = original.slice(prefix.length);
    request.url = stripped.startsWith("/") ? stripped : `/${stripped}`;
    server.emit("request", request, response);
    return true;
}

/** Roots of the built-in body sets. A missing root leaves its body out. */
export interface IBodyRoots {
    moon?: string;
    mars?: string;
}

/** The built-in `/moon` and `/mars` sets, as one request handler that answers false when no prefix matches. */
export function createBodyRouter(roots: IBodyRoots): (request: IncomingMessage, response: ServerResponse) => boolean {
    const moon = roots.moon === undefined ? undefined : createGlobalServer(resolve(roots.moon), "/moon");
    const mars = roots.mars === undefined ? undefined : createJezeroServer(resolve(roots.mars));
    return (request, response) =>
        (moon !== undefined && routeTo(moon, "/moon", request, response)) ||
        (mars !== undefined && routeTo(mars, "/mars", request, response));
}
