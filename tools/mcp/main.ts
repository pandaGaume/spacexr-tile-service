import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServerBuilder, type IMcpServer } from "@cyanmycelium/mcp-core";
import { DirectTransport } from "@cyanmycelium/mcp-broker-provider";
import { createBodyRouter } from "../tile-bodies";
import { TileServiceBehavior, type IBuiltinSet } from "./behavior";
import { createDatasetHandler, createTilesetHandler } from "./http";
import { DatasetRegistry } from "./registry";

const USAGE =
    "Usage: npm run tiles:mcp -- [--slot NAME] [--broker ws://HOST:PORT] [--host HOST] [--port PORT] " +
    "[--registry FILE] [--moon-root DIRECTORY] [--mars-root DIRECTORY]";
const REPOSITORY = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const options = {
    slot: "tiles",
    broker: "ws://127.0.0.1:3000",
    host: "127.0.0.1",
    port: 8795,
    registry: resolve(REPOSITORY, ".local/mcp-datasets.json"),
    moonRoot: process.env.LUNAR_DATA_ROOT ?? "F:/LunarData",
    marsRoot: process.env.MARS_DATA_ROOT ?? "F:/MarsData",
};
const args = process.argv.slice(2);
for (let index = 0; index < args.length; index += 2) {
    const value = args[index + 1];
    if (value === undefined) throw new Error(USAGE);
    if (args[index] === "--slot") options.slot = value;
    else if (args[index] === "--broker") options.broker = value.replace(/\/+$/u, "");
    else if (args[index] === "--host") options.host = value;
    else if (args[index] === "--port") options.port = Number(value);
    else if (args[index] === "--registry") options.registry = resolve(value);
    else if (args[index] === "--moon-root") options.moonRoot = value;
    else if (args[index] === "--mars-root") options.marsRoot = value;
    else throw new Error(USAGE);
}
if (!/^[A-Za-z0-9_-]{1,64}$/u.test(options.slot)) throw new Error(`"${options.slot}" is not a slot name`);
if (!/^wss?:\/\//u.test(options.broker))
    throw new Error(`--broker must be a ws:// or wss:// URL, not ${options.broker}`);
if (!Number.isInteger(options.port) || options.port < 1024 || options.port > 65535) throw new Error("Invalid port");

const baseUrl = `http://${options.host.includes(":") ? `[${options.host}]` : options.host}:${options.port}`;
const registry = await DatasetRegistry.open(options.registry);

const moonRoot = existsSync(options.moonRoot) ? resolve(options.moonRoot) : undefined;
const marsRoot = existsSync(options.marsRoot) ? resolve(options.marsRoot) : undefined;
const builtins: IBuiltinSet[] = [];
if (moonRoot)
    builtins.push({
        id: "moon",
        title: "Moon, global cube pyramid",
        root: moonRoot,
        urls: {
            preview: `${baseUrl}/moon/`,
            manifest: `${baseUrl}/moon/manifest.json`,
            elevation: `${baseUrl}/moon/elevation.json`,
            imagery: `${baseUrl}/moon/imagery.json`,
        },
    });
if (marsRoot)
    builtins.push({
        id: "mars",
        title: "Mars, global MOLA base and Jezero refinements",
        root: marsRoot,
        urls: { preview: `${baseUrl}/mars/`, manifest: `${baseUrl}/mars/manifest.json` },
    });

const bodies = createBodyRouter({ moon: moonRoot, mars: marsRoot });
const datasets = createDatasetHandler(registry, baseUrl);
const tilesets = createTilesetHandler(registry, baseUrl);
const http = createServer((request, response) => {
    const pathname = request.url?.split("?", 1)[0] ?? "/";
    if (pathname === "/") {
        response.writeHead(302, { Location: "/datasets", "Access-Control-Allow-Origin": "*" }).end();
    } else if (!datasets(request, response) && !tilesets(request, response) && !bodies(request, response)) {
        response
            .writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Access-Control-Allow-Origin": "*" })
            .end("Unknown tile set");
    }
});
await new Promise<void>((accept, reject) => {
    http.once("error", reject);
    http.listen(options.port, options.host, accept);
});
console.log(`[tiles] HTTP ${baseUrl}/datasets and ${baseUrl}/tilesets (registry ${registry.path})`);
for (const set of builtins) console.log(`[tiles] built-in ${set.id} from ${set.root}`);

const behavior = new TileServiceBehavior({
    registry,
    baseUrl,
    slot: options.slot,
    broker: options.broker,
    builtins,
});

/**
 * Publish the slot and keep it published: the provider transport does not reconnect, so a closed socket is opened
 * again after a pause, as long as the process runs.
 */
let stopped = false;
let current: IMcpServer | null = null;
const publish = async (): Promise<void> => {
    while (!stopped) {
        let server: IMcpServer | null = null;
        try {
            server = new McpServerBuilder()
                .withName("SpaceXR tiles")
                .withInitializer({
                    initialize: () => ({
                        serverInfo: {
                            name: "SpaceXR tiles",
                            version: "1.0.0",
                            description:
                                "Local planetary tile datasets and 3D tileset hierarchies served over HTTP, with a registry of folders.",
                        },
                        instructions:
                            `Serves tile folders of this machine over HTTP at ${baseUrl}. list_datasets gives the ` +
                            "descriptor URLs to hand to a renderer; register_dataset serves a new folder; " +
                            "describe_dataset scans one; list_tilesets and register_tileset do the same for 3D Tiles project " +
                            "folders, served unchanged under /tilesets/<id>/; server_info tells where everything lives.",
                    }),
                })
                .withTransport(new DirectTransport(`${options.broker}/provider/${encodeURIComponent(options.slot)}`))
                .register(behavior)
                .build();
            current = server;
            const closed = new Promise<void>((accept) => server!.onDisconnected?.subscribe(() => accept()));
            server.onTransportError?.subscribe((error) => console.log(`[tiles] transport: ${error.message}`));
            await server.start();
            console.log(`[tiles] slot ${options.slot} published on ${options.broker}`);
            await closed;
            if (!stopped) console.log(`[tiles] slot ${options.slot} closed, reconnecting`);
        } catch (error) {
            console.log(`[tiles] ${error instanceof Error ? error.message : String(error)}`);
        }
        await server?.stop().catch(() => undefined);
        current = null;
        if (!stopped) await new Promise((accept) => setTimeout(accept, 2000));
    }
};
void publish();

for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
        stopped = true;
        void current?.stop().catch(() => undefined);
        http.close();
        http.closeAllConnections();
        setTimeout(() => process.exit(0), 500).unref();
    });
