// Builds @spacexr/tile-service-mcp: the MCP tile service as one bundled file, the local packages inlined, so that it
// installs from npm without the sibling repositories. Native packages stay real dependencies.
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(resolve(here, "package.json"), "utf8"));
const external = [
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
    "bufferutil",
    "utf-8-validate",
];

await build({
    entryPoints: [resolve(here, "../main.ts")],
    outfile: resolve(here, "dist/main.mjs"),
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    external,
    banner: {
        js: [
            "#!/usr/bin/env node",
            'import { createRequire as __createRequire } from "node:module";',
            "const require = __createRequire(import.meta.url);",
        ].join("\n"),
    },
    legalComments: "none",
    logLevel: "info",
});
