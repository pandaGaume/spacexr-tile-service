# R2 publication scripts

Run these commands from the repository root with Node.js 22 or later. Wrangler uses your local Cloudflare OAuth session. No credentials belong in this directory.

## Cloudflare setup

```powershell
npx wrangler login
npx wrangler r2 bucket create planetary-tiles-test
npx wrangler r2 bucket cors set planetary-tiles-test --file deployments/r2-test-cors.json
npx wrangler r2 bucket dev-url enable planetary-tiles-test
```

Create the bucket once. Enabling its development URL exposes all its objects publicly. This test bucket contains only public fixtures and NASA-derived maps. Its CORS policy permits GET and HEAD from any origin. The r2.dev URL is for development, without the custom-domain CDN cache.

## Synthetic fixtures

```powershell
npm run r2:smoke
npm run r2:smoke -- --upload planetary-tiles-test
```

Generates global level-zero imagery and Terrarium DEMs for Moon and Mars. These are explicitly synthetic, not NASA measurements. The receipt is `.local/r2-smoke/latest.json`.

## NASA lunar imagery and elevation

```powershell
npm run r2:moon
npm run r2:moon -- --upload planetary-tiles-test
```

The first command generates files locally. The second generates a fresh revision and uploads it. Each revision has a UUID prefix; previous publications are preserved. Uploads use two concurrent Wrangler processes, and the preview page is uploaded last. The receipt is `.local/r2-nasa-moon/latest.json`. Files and downloaded sources stay under ignored `.local/` directories.

The publication contains:

- 42 WebP imagery tiles, 256 by 256, levels 0 through 2.
- 10 Terrarium PNG elevation tiles, 257 by 257 vertices, levels 0 and 1.
- The same 10 elevation grids as little-endian Float32 metres.
- `manifest.json`, `source.json` and an interactive `index.html` preview with imagery and DEM modes.

Source: [NASA SVS CGI Moon Kit](https://svs.gsfc.nasa.gov/4720/). The exact input bytes are pinned by SHA-256 in `nasa-moon.ts`.

`lroc_color_2k.jpg` is a 2048 by 1024 visualization derived from LROC observations. Its exposure and white balance are adjusted; missing polar areas use LOLA albedo, and gaps may be inpainted. It is not calibrated radiometry. The complete dataset therefore uses visualization provenance even though its elevation source is numeric LOLA data.

`ldem_4.tif` contains 1440 by 720 Float32 heights in kilometres, relative to a lunar reference sphere of radius 1,737,400 metres. Output values multiply the samples by 1,000. They are not derived from the JPEG displacement preview. The TIFF does not contain georeferencing tags; this adapter explicitly interprets the global cylindrical atlas as pixel-centred over longitude -180 to 180 and latitude 90 to -90. This registration convention must be checked against the original PDS labels before precision applications.

Sampling is bilinear, periodic in longitude, clamped at the source polar rows. Exact pole vertices use the corresponding row mean to avoid multiple elevations at one pole. The source's zero-filled first row is preserved, with this limitation recorded in `source.json`; finite zero values are not guessed to be NoData. Terrarium quantization is 1/256 metre and does not imply that level of measurement accuracy. Float32 grids preserve the sampled heights before Terrarium quantization.

Both channels have independent availability. DEM level 2 is absent; consumers must select the available parent and its correct UV window. Its target lattice is intentionally coarser than the source, rather than advertising oversampled detail.

The source datum is explicit and is not silently replaced by the celestial catalogue ellipsoid. On this source sphere, planetocentric and planetographic latitudes coincide. There is no conversion to another ellipsoid or rotational reference frame. Engine integration must honor this source frame or perform an explicit conversion.

Credit: NASA's Scientific Visualization Studio, LRO LROC and LOLA instrument teams. [NASA media usage guidelines](https://www.nasa.gov/nasa-brand-center/images-and-media/) apply; the maps do not imply NASA endorsement.

## Verify public downloads

```powershell
npm run r2:verify -- https://YOUR-PUBLIC-HOST.r2.dev
```

Checks every object against its local original: HTTP status, MIME type, SHA-256 and browser CORS. For the synthetic receipt:

```powershell
npm run r2:verify -- https://YOUR-PUBLIC-HOST.r2.dev .local/r2-smoke/latest.json
```

Open the public host followed by the receipt's prefix and `/index.html`. The bucket root does not list objects. In the lunar preview select the DEM mode and move the pointer across the map to read heights in metres. Hillshading is an illustrative display, not an additional elevation product.

## Resume an interrupted upload

```powershell
npx tsx tools/r2/resume.ts https://YOUR-PUBLIC-HOST.r2.dev
```

The existing receipt identifies the exact revision. Matching public bytes are retained; missing objects are uploaded. A conflicting existing object stops the operation. Uploads retry a failed Wrangler operation up to three times.

Verify the numeric DEM and every shared edge locally:

```powershell
npx tsx tools/r2/verify-dem.ts
```

## Generated Moon and Mars cube data

To publish the current verified lunar pyramid, its Shackleton refinement, and the Jezero tile inventory to the `planetary-tiles` R2 bucket:

```powershell
npx tsx tools/r2/publish-generated-cube.ts
```

The script reads `F:/LunarData` and `F:/MarsData`, then preserves their relative dataset paths below `cube/moon/` and `cube/mars/`. It uploads the selected lunar revision only, validates manifest tile sizes, excludes source GeoTIFFs, and stores a resumable receipt under `.local/r2-cube/`. If an upload is interrupted, rerun the command. Use `--concurrency 8` to adjust parallel uploads. The publication index is `cube/catalog.json`.

Mars is also published as one global revision on the cube, readable by a cube client from its `elevation.json`. Build it first:

```powershell
npm run mars -- global-cube
```

It writes `datasets/mars/global-<revision>/` under the Mars root: MOLA MEGR 16 ppd on every face down to level 4, then the regional refinements, in one tree with the template `./elevation/{face}/{z}/{x}/{y}.png`. Heights are radial above the Mars 2000 ellipsoid, `referenceRadii` 3396190, 3396190 and 3376200 metres.

The regions are listed in `tools/mars/regional-refinement.ts` and built with `npm run mars -- refine` (or `--region jezero`, `--region utopia`):

| Region                                  | Sources, coarsest first      | Levels            |
| --------------------------------------- | ---------------------------- | ----------------- |
| Jezero crater                           | CTX DEM 20 m, HiRISE DTM 1 m | 5 to 10, 11 to 14 |
| Utopia Planitia, Zhurong landing region | Tianwen-1 HiRIC DEM 3.5 m    | 5 to 12           |

Each region is a cascade: a source gives the heights where it has data, the coarser sources of its region below it, then MOLA MEGR 16 ppd, each blending into the next over one sample of it. The heights of every source are measured from the MOLA areoid. The first source of a region starts right below the global levels, each next one right below the previous, and each ends at the deepest level whose samples are not finer than its own. A tile holding no sample of its own source is not written. Each region keeps its manifest, `datasets/mars/<region>/manifest.json` (schema `mars-regional-refinement/1`).

The global build refuses a regional tile without data of its own, compares every tile below the global levels with the deepest tile containing it, and verifies every border two tiles of a level share. The descriptor declares the regions as subtrees only as deep as each is complete. `catalog/latest-global.json` then points at the revision, and the publication uploads it below `cube/mars/` with its pointer `cube/mars/catalog/latest-global.json`, and each regional manifest. Mars has no imagery tiles yet.

Use `--dry-run` to validate the current source manifests and print the destination prefix without uploading:

```powershell
npx tsx tools/r2/publish-generated-cube.ts --dry-run
```

The uploader omits `.rows` build-time indexes because the HTTP tile server does not expose or read them.
Uploads use a temporary loopback Wrangler dev server with a remote R2 binding. The Worker is never deployed; its random bearer token and configuration are removed when the transfer finishes.

## Development maintenance

While publications have no management yet, `tools/r2/dev-maintenance.ts` lists, extends and cleans a bucket through the same kind of temporary loopback Worker (`tools/r2/dev-maintenance-worker.ts`), never deployed, behind a token generated for the run.

```powershell
npx tsx tools/r2/dev-maintenance.ts inventory --bucket planetary-tiles
npx tsx tools/r2/dev-maintenance.ts add-region --region tranquillitatis-pit
npx tsx tools/r2/dev-maintenance.ts delete --bucket planetary-tiles --prefix cube/mars/datasets/mars/global-<revision>/ --yes
```

- `inventory` sums the objects of a bucket, or of a prefix, by publication folder: the revision folder of a dataset, the first two levels of a key otherwise.
- `add-region` adds a lunar region, built locally on top of the published revision, to that revision: its tiles, at addresses that did not exist, then `manifest.json`, `elevation.json` and the region record, sent with `no-cache`. It refuses a revision that is not published.
- `delete` removes every object under a folder prefix, which must end with a slash. It cannot be undone and requires `--yes`.
