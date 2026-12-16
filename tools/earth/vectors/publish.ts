import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { sha256, storagePath } from "../../lunar/storage";

/** The bucket of the Moon and Mars tiles. */
export const VECTOR_BUCKET = "planetary-tiles";
/** Vector tiles lie below `vectors/`, a body each, beside `cube/`: `vectors/earth/` as `cube/moon/` and `cube/mars/`. */
export const VECTOR_PREFIX = "vectors/earth";

/** One file of the publication and its R2 object. */
export interface IVectorPublicationObject {
    key: string;
    file: string;
    bytes: number;
    contentType: string;
    cacheControl: string;
}

export interface IVectorPublication {
    revision: string;
    /** The archive, its descriptor and the index of its countries, immutable, then the pointer to the revision, sent last. */
    objects: IVectorPublicationObject[];
}

const IMMUTABLE = "public, max-age=31536000, immutable";

/**
 * The objects publishing the active vector revision (`catalog/latest-vectors.json`), with the relative paths of the data
 * root kept below `vectors/earth/`, as the Moon and Mars are below `cube/moon/` and `cube/mars/`. The archive is checked against
 * the SHA-256 of its descriptor. Nothing is sent.
 */
export async function collectVectorPublication(root: string): Promise<IVectorPublication> {
    const pointerFile = storagePath(root, "catalog/latest-vectors.json");
    const pointerBytes = await readFile(pointerFile).catch(() => {
        throw new Error("catalog/latest-vectors.json is missing: run build-vectors first.");
    });
    const pointer = JSON.parse(pointerBytes.toString("utf8")) as { directory: string; revision: string };
    if (!/^[a-f0-9]{12}$/.test(pointer.revision) || pointer.directory !== `datasets/earth/vectors-${pointer.revision}`)
        throw new Error("The latest-vectors pointer is invalid.");
    const descriptorFile = storagePath(root, `${pointer.directory}/vectors.json`);
    const descriptorBytes = await readFile(descriptorFile);
    const descriptor = JSON.parse(descriptorBytes.toString("utf8")) as {
        scheme: string;
        archive: string;
        /** The index of the countries, in the revisions that have one. */
        index?: string;
        revision: string;
        sha256: string;
    };
    if (descriptor.scheme !== "spacexr-vector-tiles/v1" || descriptor.revision !== pointer.revision)
        throw new Error("The vector descriptor does not describe the active revision.");
    if (!/^[a-z0-9][a-z0-9.-]*\.pmtiles$/.test(descriptor.archive)) throw new Error("Invalid archive name.");
    const archiveFile = storagePath(root, `${pointer.directory}/${descriptor.archive}`);
    const archiveBytes = await readFile(archiveFile);
    if (sha256(archiveBytes) !== descriptor.sha256) throw new Error("The archive does not match its descriptor.");
    if (descriptor.index !== undefined && descriptor.index !== "countries.json") throw new Error("Invalid index name.");
    const base = `${VECTOR_PREFIX}/${pointer.directory}`;
    const index: IVectorPublicationObject[] = [];
    if (descriptor.index) {
        const file = storagePath(root, `${pointer.directory}/${descriptor.index}`);
        const bytes = await readFile(file);
        if ((JSON.parse(bytes.toString("utf8")) as { revision?: string }).revision !== pointer.revision)
            throw new Error("The index of the countries is not that of the active revision.");
        index.push({
            key: `${base}/${descriptor.index}`,
            file,
            bytes: bytes.length,
            contentType: "application/json",
            cacheControl: IMMUTABLE,
        });
    }
    return {
        revision: pointer.revision,
        objects: [
            {
                key: `${base}/${descriptor.archive}`,
                file: archiveFile,
                bytes: archiveBytes.length,
                contentType: "application/vnd.pmtiles",
                cacheControl: IMMUTABLE,
            },
            {
                key: `${base}/vectors.json`,
                file: descriptorFile,
                bytes: descriptorBytes.length,
                contentType: "application/json",
                cacheControl: IMMUTABLE,
            },
            ...index,
            {
                key: `${VECTOR_PREFIX}/catalog/latest-vectors.json`,
                file: pointerFile,
                bytes: pointerBytes.length,
                contentType: "application/json",
                cacheControl: "public, max-age=60",
            },
        ],
    };
}

/** Wrangler with the local Cloudflare session, without a shell. */
function put(bucket: string, object: IVectorPublicationObject): Promise<void> {
    return new Promise<void>((accept, reject) => {
        const child = spawn(
            process.execPath,
            [
                resolve("node_modules/wrangler/bin/wrangler.js"),
                "r2",
                "object",
                "put",
                `${bucket}/${object.key}`,
                "--remote",
                "--file",
                object.file,
                "--content-type",
                object.contentType,
                "--cache-control",
                object.cacheControl,
            ],
            { stdio: "inherit" },
        );
        child.once("error", reject);
        child.once("exit", (code) => (code === 0 ? accept() : reject(new Error(`Upload failed: ${object.key}`))));
    });
}

export interface IPublishVectorsOptions {
    /** {@link VECTOR_BUCKET} by default. */
    bucket?: string;
    /** Lists the objects without sending any. */
    dryRun?: boolean;
}

/**
 * Sends the active vector revision to R2, the pointer last: a client following it never reads a revision still being
 * sent. A revision already sent is sent again as it is, its bytes being those of its hash.
 */
export async function publishVectors(root: string, options: IPublishVectorsOptions = {}): Promise<IVectorPublication> {
    const bucket = options.bucket ?? VECTOR_BUCKET;
    if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error("Invalid R2 bucket name.");
    const publication = await collectVectorPublication(root);
    console.log(`Earth vectors ${publication.revision} to ${bucket}/${VECTOR_PREFIX}/:`);
    for (const object of publication.objects)
        console.log(`  ${object.key} (${object.bytes} bytes, ${object.cacheControl})`);
    if (options.dryRun) {
        console.log("Dry run complete. No R2 objects were changed.");
        return publication;
    }
    for (const object of publication.objects) await put(bucket, object);
    console.log(`Complete: ${publication.objects.length} objects sent to ${bucket}/${VECTOR_PREFIX}/.`);
    return publication;
}
