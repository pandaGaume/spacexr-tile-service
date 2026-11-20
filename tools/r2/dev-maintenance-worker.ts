type IListed = { key: string; size: number };
type IMaintenanceBucket = {
    list(options: { prefix?: string; cursor?: string; limit?: number }): Promise<{
        objects: IListed[];
        truncated: boolean;
        cursor?: string;
    }>;
    put(
        key: string,
        value: ReadableStream<Uint8Array>,
        options: { httpMetadata: { contentType: string; cacheControl: string } },
    ): Promise<unknown>;
    delete(keys: string | string[]): Promise<void>;
};

type IEnv = { BUCKET: IMaintenanceBucket; MAINTENANCE_TOKEN: string };

/**
 * Temporary local endpoint for the development maintenance of a bound R2 bucket: list its objects, put one, delete a
 * batch. It runs only while `tools/r2/dev-maintenance.ts` needs it, behind a token generated for that run.
 */
export default {
    async fetch(request: Request, env: IEnv): Promise<Response> {
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname === "/health") return new Response("ok");
        if (request.headers.get("authorization") !== `Bearer ${env.MAINTENANCE_TOKEN}`)
            return new Response("Unauthorized", { status: 401 });
        if (request.method === "GET" && url.pathname === "/list") {
            const listed = await env.BUCKET.list({
                prefix: url.searchParams.get("prefix") ?? undefined,
                cursor: url.searchParams.get("cursor") ?? undefined,
                limit: 1000,
            });
            return Response.json({
                objects: listed.objects.map(({ key, size }) => ({ key, size })),
                cursor: listed.truncated ? listed.cursor : undefined,
            });
        }
        if (request.method === "POST" && url.pathname === "/delete") {
            const keys = (await request.json()) as string[];
            if (!Array.isArray(keys) || keys.length > 1000 || keys.some((key) => typeof key !== "string" || key === ""))
                return new Response("Expected at most 1000 keys", { status: 400 });
            await env.BUCKET.delete(keys);
            return Response.json({ deleted: keys.length });
        }
        if (request.method === "PUT") {
            let key: string;
            try {
                key = decodeURIComponent(url.pathname.slice(1));
            } catch {
                return new Response("Invalid object path", { status: 400 });
            }
            if (!key.startsWith("cube/"))
                return new Response("Object path is outside the publication namespace", { status: 400 });
            if (!request.body) return new Response("Missing object body", { status: 400 });
            await env.BUCKET.put(key, request.body, {
                httpMetadata: {
                    contentType: request.headers.get("content-type") ?? "application/octet-stream",
                    cacheControl: request.headers.get("cache-control") ?? "public, max-age=31536000, immutable",
                },
            });
            return new Response("uploaded", { status: 201 });
        }
        return new Response("Not found", { status: 404 });
    },
};
