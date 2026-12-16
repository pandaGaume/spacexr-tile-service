# @spacexr/tile-bake

Bakes a vector file (shapefile, GeoPackage, GeoJSON) or a GeoTIFF into a pyramid of 2D tiles laid over the imagery of a
terrain: `{z}/{x}/{y}.png` of 256 pixels, transparent where the source shows nothing, and the descriptor of the pyramid
(`spacexr-web-mercator/v1`).

The package reads, reprojects and paints. It has no DOM, no file system and no image encoder of its own: the caller
brings them, so a page and a Node service bake with the same code.

```ts
import { layerBaker, layerDescriptor, layerTileCount, layerTiles, openLayer } from "@spacexr/tile-bake";

const layer = await openLayer(
    {
        source: { kind: "vector", path: "geology.shp", companions: ["geology.dbf"], crs: "EPSG:3006" },
        style: { color: "#ffd43b", width: 2, fillOpacity: 0.25, radius: 4 },
        finest: 17,
    },
    { read: (path) => readAsBlob(path) },
    (size) => new OffscreenCanvas(size, size),
);
console.log(layerTileCount(layer), "tiles");
const bake = layerBaker(layer, { encode: encodePng, write: (path, bytes) => save(path, bytes), concurrency: 4 });
const { written, empty } = await bake(layerTiles(layer));
await save("imagery.json", JSON.stringify(layerDescriptor(layer, "© Geological Survey")));
```

- `crs` is an EPSG code, the text of a `.prj` or a PROJ string, read by `@spacexr/geodesy`. Without one the file is
  read as longitude and latitude; the package does not look up the system a file names itself.
- `bake` takes any part of the tiles: several workers, each with its own `openLayer`, share a pyramid.
- A tile that shows nothing is counted in `empty` and not written. Write the descriptor last: a pyramid without one is
  unfinished.
- A source that cannot be baked throws a `TileBakeError` with a `code`; a reference system that cannot be read throws
  the `CrsError` of `@spacexr/geodesy`.

`npm run build` writes the package to publish in `dist/`. In its repository the package is read from its sources.
