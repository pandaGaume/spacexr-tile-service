import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";

/**
 * Development maintenance of the R2 buckets, while there is no publication management yet:
 *
 * - `inventory --bucket B [--prefix P]` lists every object and sums them by publication folder;
 * - `add-region --region ID` adds the tiles of a lunar region, built locally on top of the published revision, to that
 *   revision on R2, then its descriptors, sent without cache so that a reload reads them;
 * - `delete --bucket B --prefix P --yes` deletes every object under a prefix. It cannot be undone.
 */

const DEFAULT_MOON_ROOT = process.env.LUNAR_DATA_ROOT ?? "F:/LunarData";
const BUCKET = "planetary-tiles";
const MOON_DATASETS = "cube/moon/datasets/moon";

interface IMaintenance {
    baseUrl: string;
    token: string;
    stop: () => Promise<void>;
}

function options(): { command: string; values: Map<string, string>; flags: Set<string> } {
    const [command = "", ...rest] = process.argv.slice(2);
    const values = new Map<string, string>();
    const flags = new Set<string>();
    for (let index = 0; index < rest.length; index++) {
        const name = rest[index]!;
        const value = rest[index + 1];
        if (!name.startsWith("--")) throw new Error(`Unexpected argument ${name}.`);
        if (value === undefined || value.startsWith("--")) flags.add(name);
        else {
            values.set(name, value);
            index++;
        }
    }
    return { command, values, flags };
}

async function availablePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((accept) => server.listen(0, "127.0.0.1", accept));
    const address = server.address();
    await new Promise<void>((accept) => server.close(() => accept()));
    if (!address || typeof address === "string") throw new Error("No local port is available.");
    return address.port;
}

/** Starts the maintenance worker locally, bound to the remote bucket. */
async function startMaintenance(bucket: string): Promise<IMaintenance> {
    if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error("Invalid R2 bucket name.");
    const directory = resolve(".local/r2-maintenance");
    await mkdir(directory, { recursive: true });
    const port = await availablePort();
    const token = randomBytes(32).toString("hex");
    const configPath = resolve(directory, "wrangler-maintenance.jsonc");
    const main = relative(dirname(configPath), resolve("tools/r2/dev-maintenance-worker.ts")).split(sep).join("/");
    await writeFile(
        configPath,
        `${JSON.stringify(
            {
                name: "planetary-dev-maintenance-local",
                main,
                compatibility_date: "2026-11-07",
                vars: { MAINTENANCE_TOKEN: token },
                r2_buckets: [{ binding: "BUCKET", bucket_name: bucket, remote: true }],
            },
            null,
            2,
        )}\n`,
    );
    const child = spawn(
        process.execPath,
        [
            resolve("node_modules/wrangler/bin/wrangler.js"),
            "dev",
            "--config",
            configPath,
            "--ip",
            "127.0.0.1",
            "--port",
            String(port),
        ],
        { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    let output = "";
    const capture = (chunk: Buffer): void => {
        if (output.length < 6000) output += chunk.toString();
    };
    child.stdout?.on("data", capture);
    child.stderr?.on("data", capture);
    const stop = async (): Promise<void> => {
        if (child.exitCode === null) {
            child.kill();
            await Promise.race([
                new Promise<void>((accept) => child.once("exit", () => accept())),
                new Promise<void>((accept) => setTimeout(accept, 5000)),
            ]);
        }
        await unlink(configPath).catch(() => undefined);
    };
    const baseUrl = `http://127.0.0.1:${port}`;
    for (let attempt = 0; attempt < 60; attempt++) {
        if (child.exitCode !== null) {
            await stop();
            throw new Error(`The maintenance worker exited during startup: ${output}`);
        }
        try {
            const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
            if (response.ok && (await response.text()) === "ok") return { baseUrl, token, stop };
        } catch {
            /* Wrangler is still starting. */
        }
        await new Promise((accept) => setTimeout(accept, 500));
    }
    await stop();
    throw new Error(`The maintenance worker did not become ready: ${output}`);
}

async function* listAll(maintenance: IMaintenance, prefix: string): AsyncGenerator<{ key: string; size: number }> {
    let cursor: string | undefined;
    do {
        const query = new URLSearchParams({ prefix, ...(cursor ? { cursor } : {}) });
        const response = await fetch(`${maintenance.baseUrl}/list?${query}`, {
            headers: { authorization: `Bearer ${maintenance.token}` },
        });
        if (!response.ok) throw new Error(`Listing failed: HTTP ${response.status} ${await response.text()}`);
        const page = (await response.json()) as { objects: Array<{ key: string; size: number }>; cursor?: string };
        yield* page.objects;
        cursor = page.cursor;
    } while (cursor);
}

/** The publication folder of a key: the revision folder of a dataset, the first two levels otherwise. */
function folderOf(key: string): string {
    const parts = key.split("/");
    const datasets = parts.indexOf("datasets");
    if (datasets >= 0 && parts.length > datasets + 3) return parts.slice(0, datasets + 3).join("/");
    return parts.slice(0, Math.min(2, parts.length - 1)).join("/") || key;
}

async function inventory(maintenance: IMaintenance, prefix: string): Promise<void> {
    const folders = new Map<string, { objects: number; bytes: number }>();
    let total = 0,
        count = 0;
    for await (const { key, size } of listAll(maintenance, prefix)) {
        const folder = folderOf(key);
        const entry = folders.get(folder) ?? { objects: 0, bytes: 0 };
        entry.objects++;
        entry.bytes += size;
        folders.set(folder, entry);
        total += size;
        if (++count % 50000 === 0) console.error(`Listed ${count} objects...`);
    }
    for (const [folder, { objects, bytes }] of [...folders].sort((a, b) => b[1].bytes - a[1].bytes))
        console.log(`${(bytes / 1e9).toFixed(3).padStart(9)} GB ${String(objects).padStart(8)} objects  ${folder}`);
    console.log(`${(total / 1e9).toFixed(3).padStart(9)} GB ${String(count).padStart(8)} objects  total`);
}

async function put(
    maintenance: IMaintenance,
    key: string,
    file: string,
    contentType: string,
    cacheControl: string,
): Promise<void> {
    for (let attempt = 1; ; attempt++) {
        const response = await fetch(`${maintenance.baseUrl}/${key.split("/").map(encodeURIComponent).join("/")}`, {
            method: "PUT",
            headers: {
                authorization: `Bearer ${maintenance.token}`,
                "content-type": contentType,
                "cache-control": cacheControl,
            },
            body: await readFile(file),
            signal: AbortSignal.timeout(120000),
        });
        if (response.ok) return;
        if (attempt >= 3) throw new Error(`Upload failed for ${key}: HTTP ${response.status} ${await response.text()}`);
    }
}

/**
 * Adds a lunar region to the published revision it was built on: the local latest revision is that revision plus the
 * region, so only the region's tiles and the descriptors are sent.
 */
async function addRegion(maintenance: IMaintenance, root: string, region: string): Promise<void> {
    const pointer = JSON.parse(await readFile(resolve(root, "catalog/latest-global.json"), "utf8")) as {
        directory: string;
        revision: string;
    };
    const local = resolve(root, pointer.directory);
    const record = JSON.parse(await readFile(resolve(local, `${region}.json`), "utf8")) as {
        baseRevision: string;
        files: Array<{ path: string }>;
    };
    const target = `${MOON_DATASETS}/global-${record.baseRevision}`;
    // The published revision must be the one the region was built on.
    let published = 0;
    for await (const object of listAll(maintenance, `${target}/manifest.json`))
        if (object.key === `${target}/manifest.json`) published++;
    if (published !== 1) throw new Error(`${target} is not published: the region cannot be added to it.`);
    console.log(`Adding ${record.files.length} tiles of ${region} to ${target}.`);
    let next = 0,
        sent = 0;
    await Promise.all(
        Array.from({ length: 8 }, async () => {
            while (next < record.files.length) {
                const file = record.files[next++]!;
                await put(
                    maintenance,
                    `${target}/${file.path}`,
                    resolve(local, file.path),
                    "image/png",
                    "public, max-age=31536000, immutable",
                );
                if (++sent % 100 === 0) console.log(`${sent}/${record.files.length} tiles sent.`);
            }
        }),
    );
    // The descriptors last, without cache: a reload reads the tiles they now declare.
    const manifest = JSON.parse(await readFile(resolve(local, "manifest.json"), "utf8")) as { revision: string };
    manifest.revision = record.baseRevision;
    const staged = resolve(".local/r2-maintenance/manifest.json");
    await writeFile(staged, `${JSON.stringify(manifest, null, 2)}\n`);
    for (const [name, file] of [
        [`${region}.json`, resolve(local, `${region}.json`)],
        ["manifest.json", staged],
        ["elevation.json", resolve(local, "elevation.json")],
    ] as const)
        await put(maintenance, `${target}/${name}`, file, "application/json", "no-cache");
    console.log(`${region}: ${sent} tiles and its descriptors added to ${target}.`);
}

async function remove(maintenance: IMaintenance, prefix: string): Promise<void> {
    if (!prefix.endsWith("/")) throw new Error("A prefix to delete ends with a slash: it names a folder.");
    const keys: string[] = [];
    for await (const { key } of listAll(maintenance, prefix)) keys.push(key);
    console.log(`Deleting ${keys.length} objects under ${prefix}.`);
    for (let start = 0; start < keys.length; start += 1000) {
        const response = await fetch(`${maintenance.baseUrl}/delete`, {
            method: "POST",
            headers: { authorization: `Bearer ${maintenance.token}`, "content-type": "application/json" },
            body: JSON.stringify(keys.slice(start, start + 1000)),
        });
        if (!response.ok) throw new Error(`Delete failed: HTTP ${response.status} ${await response.text()}`);
        if ((start / 1000) % 20 === 19) console.log(`${start + 1000}/${keys.length} deleted.`);
    }
    console.log(`${prefix}: ${keys.length} objects deleted.`);
}

async function main(): Promise<void> {
    const { command, values, flags } = options();
    const bucket = values.get("--bucket") ?? BUCKET;
    if (!["inventory", "add-region", "delete"].includes(command))
        throw new Error(
            "Usage: tsx tools/r2/dev-maintenance.ts inventory|add-region|delete [--bucket B] [--prefix P] [--region ID] [--yes]",
        );
    if (command === "delete" && !flags.has("--yes")) throw new Error("delete cannot be undone: pass --yes.");
    const maintenance = await startMaintenance(bucket);
    try {
        if (command === "inventory") await inventory(maintenance, values.get("--prefix") ?? "");
        else if (command === "add-region")
            await addRegion(
                maintenance,
                resolve(values.get("--moon-root") ?? DEFAULT_MOON_ROOT),
                values.get("--region") ?? "tranquillitatis-pit",
            );
        else await remove(maintenance, values.get("--prefix") ?? "");
    } finally {
        await maintenance.stop();
    }
}

await main();
