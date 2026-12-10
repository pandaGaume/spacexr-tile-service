// Builds @spacexr/tile-bake into dist/, the folder that is published: one module, its declarations and its manifest.
// In this repository the package is read from its sources. The versions of its dependencies are those of the root.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(here, "dist");
const read = (path) => JSON.parse(readFileSync(resolve(here, path), "utf8"));
const { private: _private, scripts: _scripts, exports: _exports, ...manifest } = read("package.json");
const versions = read("../../package.json").dependencies;
const dependencies = Object.fromEntries(Object.keys(manifest.dependencies).map((name) => [name, versions[name]]));

rmSync(dist, { recursive: true, force: true });
await build({
    entryPoints: [resolve(here, "src/index.ts")],
    outfile: resolve(dist, "index.js"),
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    packages: "external",
    sourcemap: true,
    logLevel: "info",
});
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
execFileSync(process.execPath, [tsc, "-p", resolve(here, "tsconfig.build.json")], { stdio: "inherit" });
writeFileSync(
    resolve(dist, "package.json"),
    `${JSON.stringify(
        {
            ...manifest,
            exports: { ".": { types: "./types/index.d.ts", default: "./index.js" } },
            sideEffects: false,
            dependencies,
        },
        null,
        4,
    )}\n`,
);
copyFileSync(resolve(here, "README.md"), resolve(dist, "README.md"));
