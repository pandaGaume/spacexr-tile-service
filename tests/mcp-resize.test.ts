import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resizeImage, scaledPanoramaXmp, type IResizeRequest, type IResizeResult } from "../tools/mcp/resize-image";
import type { ITilesetEntry } from "../tools/mcp/tileset";

const XMP =
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    '<rdf:Description rdf:about="" xmlns:drone-dji="http://www.dji.com/drone-dji/1.0/" ' +
    'xmlns:GPano="http://ns.google.com/photos/1.0/panorama/" drone-dji:RelativeAltitude="+29.800" ' +
    'GPano:PoseHeadingDegrees="12.5" GPano:FullPanoWidthPixels="1200" GPano:CroppedAreaLeftPixels="0"/>' +
    "</rdf:RDF></x:xmpmeta>";
const PHOTO = "contents/360views/été 030m.jpg";
const COPY = "contents/360views/été 030m-600.jpg";

let base: string;
let entry: ITilesetEntry;
const path = (file: string): string => join(entry.folder, "project", file);
const resize = (overrides: Partial<IResizeRequest> = {}): Promise<IResizeResult> =>
    resizeImage(entry, {
        tileset: "site",
        project: "project",
        source: PHOTO,
        target: COPY,
        width: 600,
        ...overrides,
    });

beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "mcp-resize-"));
    entry = {
        id: "site",
        title: "Site",
        folder: base,
        root: "tileset.json",
        imagery: [],
        registeredAt: new Date(0).toISOString(),
    };
    await mkdir(path("contents/360views"), { recursive: true });
    await sharp({ create: { width: 1200, height: 600, channels: 3, background: "#3377aa" } })
        .withExif({ IFD3: { GPSLatitudeRef: "N", GPSLatitude: "62/1 48/1 2/1" } })
        .withXmp(XMP)
        .jpeg({ quality: 100 })
        .toFile(path(PHOTO));
});
afterEach(() => rm(base, { recursive: true, force: true }));

describe("resize_image", () => {
    it("writes a smaller copy with its metadata, and leaves the photo as it is", async () => {
        const before = await readFile(path(PHOTO));
        const result = await resize();
        expect(result).toMatchObject({
            path: COPY,
            width: 600,
            height: 300,
            source: { path: PHOTO, width: 1200, height: 600, bytes: before.length },
        });
        const copy = await readFile(path(COPY));
        expect(result.bytes).toBe(copy.length);
        expect(await readFile(path(PHOTO))).toEqual(before);
        const metadata = await sharp(copy).metadata();
        expect([metadata.format, metadata.width, metadata.height]).toEqual(["jpeg", 600, 300]);
        const xmp = metadata.xmp!.toString("utf8");
        expect(xmp).toContain('drone-dji:RelativeAltitude="+29.800"');
        expect(xmp).toContain('GPano:PoseHeadingDegrees="12.5"');
        expect(xmp).toContain('GPano:FullPanoWidthPixels="600"');
        const exif = await sharp(before).metadata();
        expect(exif.exif).toBeDefined();
        expect(metadata.exif).toBeDefined();
        // Nothing written aside is left.
        expect((await readdir(path("contents/360views"))).length).toBe(2);
    });

    it("replaces a file only when asked, and never the photo", async () => {
        await resize();
        await expect(resize({ width: 400 })).rejects.toThrow(/already exists/u);
        expect((await resize({ width: 400, overwrite: true })).width).toBe(400);
        await expect(resize({ target: PHOTO, overwrite: true })).rejects.toThrow(/is the source/u);
    });

    it("refuses what it cannot do, and writes nothing", async () => {
        await writeFile(path("note.txt"), "no image");
        for (const [overrides, message] of [
            [{ width: 1200 }, /never enlarged/u],
            [{ width: 12.5 }, /whole number/u],
            [{ quality: 0 }, /quality/u],
            [{ target: "copy.png" }, /\.jpg/u],
            [{ target: "../out.jpg" }, /inside the folder/u],
            [{ source: "missing.jpg" }, /was not found/u],
            [{ source: "note.txt" }, /not an image/u],
            [{ witness: { path: "note.txt", sha256: "0".repeat(64) } }, /not the one the caller has open/u],
        ] as [Partial<IResizeRequest>, RegExp][])
            await expect(resize(overrides)).rejects.toThrow(message);
        expect(await readdir(path("contents/360views"))).toHaveLength(1);
    });

    it("reduces the sizes of a panorama written as elements too", () => {
        expect(scaledPanoramaXmp("<GPano:FullPanoHeightPixels>6000</GPano:FullPanoHeightPixels>", 0.5)).toBe(
            "<GPano:FullPanoHeightPixels>3000</GPano:FullPanoHeightPixels>",
        );
    });
});
