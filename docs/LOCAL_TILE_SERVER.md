# Local planetary tile server

The local server exposes planetary tile sets from one loopback address. The current registry contains the global Moon dataset and the Jezero refinement on Mars.

## Start and stop

From the repository root, run:

```powershell
npm run tiles:serve -- --port 8794
```

The defaults read lunar data from `F:/LunarData` and Mars data from `F:/MarsData`. Override either location when needed:

```powershell
npm run tiles:serve -- --moon-root F:/LunarData --mars-root F:/MarsData --port 8794
```

Stop the foreground process with `Ctrl+C`. The service listens only on `127.0.0.1`.

## Endpoints

Open `http://127.0.0.1:8794/` for the service index.

| Tile set     | Preview  | Manifest and descriptors                                            |
| ------------ | -------- | ------------------------------------------------------------------- |
| Moon         | `/moon/` | `/moon/manifest.json`, `/moon/elevation.json`, `/moon/imagery.json` |
| Mars, Jezero | `/mars/` | `/mars/manifest.json`                                               |

The lunar elevation and imagery descriptors contain their tile URL templates. The Jezero manifest lists every tile and provides a URL template rooted at `/mars/`. Both sets retain their own schema, metadata, and tile paths.

## Current coverage

The Moon endpoint serves the verified global lunar pyramid and its imported refinements. The Mars endpoint adds a global MOLA MEGR base at 16 pixels per degree (about 3.7 km) when `sources/mola/meg016/megr90n000eb.img` is available under the Mars root. It declares 2046 point-registered cube tiles over levels 0 to 4 and generates their Terrarium PNGs on demand, with a bounded in-memory cache. MOLA radii use the PDS offset of 3396000 metres and are converted to radial heights over Mars 2000. Longitude sampling wraps; polar sampling clamps to the available rows.

The same inventory retains the Jezero CTX refinement at 20 m per pixel and HiRISE refinement at 1 m per pixel. Without the MOLA raster, the manifest remains regional. The generated global URLs use the `global-mola-16ppd-v1` prefix; existing Jezero files and their immutable URLs are unchanged. The Mars preview colorizes DEM heights. Orthomosaic source files are not yet published as Mars imagery tiles.

Some CTX source heights contain an internal oblique line and isolated spikes near Jezero. These are visible when shading a continuous mosaic of the source tiles without any 3D engine. The service retains those source measurements; it does not silently smooth or correct them.

## Adding another tile set

Register the set in `tools/tile-server.ts`, provide its request handler, and add its route and index entry. Keep the body prefix in resource templates so a client can switch bodies without changing its host.

## Broker slot and dataset registry

`tiles:mcp` runs the same body sets beside a registry of local tile folders, and publishes its tools into a running MCP broker slot. Start it from the repository root:

```powershell
npm run tiles:mcp -- --slot tiles --broker ws://127.0.0.1:3000 --port 8795
```

These values are the defaults. `--host`, `--registry`, `--moon-root` and `--mars-root` are also accepted. The process connects to `ws://<broker>/provider/<slot>` and opens the socket again two seconds after it closes, so it survives a broker restart. It serves `/moon` and `/mars` only when their roots exist.

Registered datasets are served under `/datasets/<id>/`. A descriptor request returns the file with its relative `tiles` template rewritten to an absolute URL of this server; any other path streams a PNG, JPEG, WebP, JSON or `.bin` file from the dataset folder. Missing tiles answer 404. `GET /datasets` lists the registry.

| Tool                 | Arguments                                                             | Result                                                    |
| -------------------- | --------------------------------------------------------------------- | --------------------------------------------------------- |
| `list_datasets`      | none                                                                  | Registered datasets and served body sets, with their URLs |
| `register_dataset`   | `id`, `folder` (absolute), optional `title` and `descriptors` by role | Descriptor URLs; an existing id is replaced               |
| `describe_dataset`   | `id`                                                                  | Descriptors as served, tile count and bytes per level     |
| `unregister_dataset` | `id`                                                                  | Removes the entry; the files are untouched                |
| `server_info`        | none                                                                  | HTTP base URL, slot, broker and registry path             |

Without `descriptors`, registration looks for `imagery.json`, `elevation.json` and `normals.json`, then for any top-level descriptor keyed by its `content`. Each descriptor needs a string `scheme`, a `content`, a relative `tiles` template naming `{z}`, `{x}` and `{y}`, and integer `minLOD` and `maxLOD`. At least one tile of level `minLOD` must exist where the template names it. The check is scheme-agnostic: cube descriptors (`spacexr-cube-equiangular/v1`) and projected ones (`spacexr-web-mercator/v1`) pass alike, and the service serves what each declares.

The registry is kept in `.local/mcp-datasets.json`, which is not versioned. Each entry records `id`, `title`, the absolute `folder`, its `descriptors` by role and `registeredAt`.

### 3D tileset hierarchies

A project folder holding a 3D Tiles hierarchy, such as a GeoModels Studio project with `tiles/3d/tileset.json` and `tiles/2d/*.json`, is registered as a tileset and served under `/tilesets/<id>/<path>`. Every file of the folder whose extension is `.json`, `.glb`, `.b3dm`, `.pnts`, `.i3dm`, `.cmpt`, `.subtree`, `.bin`, `.png`, `.jpg`, `.jpeg`, `.webp` or `.ktx2` is served as it is on disk: tileset JSON is never rewritten, so the client resolves relative URIs against the document URL exactly as on disk, and a 2D descriptor keeps its relative `tiles` template. A URI may climb with `..` into a sibling or child project as long as its target stays inside the registered folder; when a project links to a sibling, register their common parent with `root` pointing at the project's tileset. Paths are checked segment by segment (no `..`, `\`, `:` or empty segment, 400 otherwise, and 400 for bad percent-encoding), must stay inside the folder after symbolic links are resolved, and answer `Cache-Control: no-cache` with an ETag, since Studio rebuilds tiles in place. `GET /tilesets` lists the registry.

| Tool                 | Arguments                                                                                           | Result                                                         |
| -------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `list_tilesets`      | none                                                                                                | Registered tilesets with their root and imagery URLs           |
| `register_tileset`   | `id`, `folder` (absolute), optional `title`, `root` (default `tiles/3d/tileset.json`) and `imagery` | Root and imagery URLs and warnings; an existing id is replaced |
| `describe_tileset`   | `id`                                                                                                | URLs, root asset version, external tilesets and warnings       |
| `unregister_tileset` | `id`                                                                                                | Removes the entry; the files are untouched                     |

The root must parse as a 3D Tiles tileset (`asset.version` and `root`). External tilesets it names that are missing or outside the folder give warnings, not refusals. Each `imagery` path must be a tile descriptor; a missing `minLOD` tile is a warning. Tilesets are kept in the same registry file, in a `tilesets` array beside `datasets`; a file without it opens unchanged.

### Publications

`publish` writes a publication, such as a GeoModels V2 package, into a registered tileset folder with Node, so a caller in a browser does not write tens of thousands of files one by one. The caller says what the publication is: files of a project to copy unchanged (`copy`), folders to copy whole (`folders`, the pyramid of a layer for instance) and the files it made itself (`files`, as text or base64). The service copies and writes them into a new folder `<into>/<name>`, by default `<project>/exports/<name>`, each at the same path as in the project.

| Tool         | Arguments                                                                                                                                 | Result                                                                  |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `publish`    | `tileset`, `entrySha256`, `name`, optional `project` (default `""`), `entry` (default `tileset.json`), `into`, `copy`, `folders`, `files` | A job, at once; a refused request starts none and writes nothing        |
| `job_status` | `jobId`                                                                                                                                   | Status, progress (phase, files done and in all, bytes), result or error |
| `cancel_job` | `jobId`                                                                                                                                   | The job, cancelled when it was running; nothing is left of it           |

- **Refusals.** Every path is relative and checked segment by segment (no `..`, `:` or empty segment), must stay inside the registered folder after links are resolved, and a destination may be named once. `entrySha256` is the SHA-256 of the entry file as the caller read it: a mismatch means the registered folder is not the one the caller publishes. The new folder must not exist, and only one publication at a time writes into a given folder.
- **Whole or nothing.** Everything is written into `<into>/.publishing-<name>`, renamed to `<name>` as the last step. A failure or a cancel removes it; one left by a stopped process is removed by the next publication into the same folder. A file of `copy` missing at copy time fails the job; a folder of `folders` that does not exist is reported in `missing`.
- **Speed.** Files are copied by a bounded pool (`PUBLISH_COPY_CONCURRENCY`), copy-on-write where the file system can, never over an existing file. A copy or write Windows refuses for a moment (`EBUSY`, `EPERM`, `EACCES`, an antivirus scanning a new file) is retried with a doubling wait. No hard links: a publication must not change when a project tile is later rewritten in place.
- **Result.** The folder written (absolute and relative to the registered folder), its URL under `/tilesets/<id>/`, the files copied and written, bytes, time, the missing folders, and the written files this service does not serve by their extension (`unserved`). Jobs live in memory: a restarted service knows none.

The constants are documented in `tools/mcp/publish.ts` and `tools/mcp/publish-jobs.ts`.

### Baked layers

`bake_layer` turns a vector file or a GeoTIFF of a project into a layer laid over the imagery of the Earth: transparent PNG tiles of 256 pixels, `contents/tiles/<id>/{z}/{x}/{y}.png`, and their `imagery.json` (`spacexr-web-mercator/v1`). The reading, the reprojection and the painting are those of `packages/tile-bake` (`@spacexr/tile-bake`), which GeoModels Studio also runs in the browser for small layers; only the canvas differs, `@napi-rs/canvas` (Skia) here.

| Tool         | Arguments                                                                                                                     | Result                                                                                                      |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `bake_layer` | `tileset`, `id`, `source`, `finest`, `attribution`, optional `project` (default `""`), `style`, `filter`, `extras`, `witness` | A job, at once; a refused request starts none and writes nothing                                            |
| `job_status` | `jobId`                                                                                                                       | Status, progress (phase, tiles done and in all), then bounds, levels, tiles written and empty, or the error |
| `cancel_job` | `jobId`                                                                                                                       | The job, cancelled when it was running; the last bake of the layer stays as it was                          |

- **Source.** `{ kind: "vector", path, crs, layer, companions }` for a `.shp`, `.gpkg` or `.geojson`, `{ kind: "raster", path, crs, noData }` for a GeoTIFF, paths relative to the project. `crs` is an EPSG code or the text of a `.prj`; without it the file is read as longitude and latitude, and the system a file names itself is not looked up. Name the `.dbf` and `.cpg` of a shapefile in `companions`: without them its features have no attribute.
- **One layer, one source, one paint.** Layers are never mixed: the renderer lays them over each other.
- **Levels.** From the first level where the extent is worth a tile down to `finest`; a raster stops at the level of its own pixels. A tile that shows nothing is not written.
- **Whole or nothing.** Tiles are written into `contents/tiles/.baking-<id>`, `imagery.json` last, then the folder takes the place of the last bake. A failure or a cancel removes it and leaves the last bake. A second bake of a layer being baked is refused; bakes of other layers wait for their turn, one at a time.
- **Right folder.** Paths are checked as for `publish`. `witness` names a file the caller has just written in the project, with its SHA-256: a copy of a project has the same ids, and this file tells them apart.
- **Speed.** Worker threads share the tiles, at most `BAKE_MAX_WORKERS` of them. The surficial geology of Bergby (319 polygons, levels 6 to 17, 47,284 tiles visited, 37,216 written) takes 30 to 40 s on 16 cores.

The constants are documented in `tools/mcp/bake.ts` and `tools/mcp/bake-request.ts`.

### Reduced photos

`resize_image` writes a reduced copy of a photo of a project, such as a 360 panorama of tens of megabytes, with sharp.

| Tool           | Arguments                                                                                                         | Result                                                                                |
| -------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `resize_image` | `tileset`, `source`, `target`, `width`, optional `project` (default `""`), `quality` (85), `overwrite`, `witness` | Once the file is written: path, width, height and bytes of the copy and of its source |

- **The photo is kept.** `target` is another file, a `.jpg`; naming the source, or a file already there without `overwrite`, is refused. A photo is never enlarged.
- **Metadata.** The copy keeps the Exif, the XMP and the colour profile: the place, the height above the take-off point and the heading a panorama is set by. The `GPano` sizes, counted in pixels, are reduced with it.
- **Size.** A drone panorama of 12,000 by 6,000 pixels and 35 MB gives 4.4 MB at 8,192 pixels and quality 85, in about half a second.

## Jezero CTX diagnostic

[Rapport de diagnostic et de correction expérimentale](mars/jezero/Rapport_Jezero_CTX_diagnostic_correction.docx) : analyse de la discontinuité CTX, méthode de correction et limites de validation. La correction reste expérimentale et doit être comparée à la source avant intégration.

The Jezero CTX manifest also exposes `ctx-20m-corrected`, an experimental variant generated from the corrected GeoTIFF in `sources/jezero/ctx/`. It is separate from `ctx-20m`, which remains unchanged. Select the source in the Mars preview to compare the corrected and original terrain. The correction is not scientifically validated; see [the diagnostic report](mars/jezero/Rapport_Jezero_CTX_diagnostic_correction.docx).

Open `http://127.0.0.1:8794/mars/?source=ctx-20m-corrected` to preview the corrected CTX source. Restart the service after regeneration so its in-memory tile inventory reloads the updated manifest.
