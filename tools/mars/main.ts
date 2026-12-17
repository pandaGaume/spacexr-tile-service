import { resolve } from "node:path";
import { buildGlobalMars } from "./global-cube";
import { buildJezeroCtxCorrection, buildRegionalRefinement, MARS_REGIONS } from "./regional-refinement";
import { createJezeroServer } from "./jezero-server";
import { buildMoricImagery, MORIC_WINDOWS } from "./imagery/moric-imagery";

const USAGE = `Usage: npm run mars -- global-cube|imagery-moric|refine|jezero-refine-ctx-corrected|jezero-serve [--root DIRECTORY] [--region ${MARS_REGIONS.map((region) => region.id).join("|")}] [--port PORT] [--coverage global|jezero] [--refinement-root DIRECTORY] [--output-root DIRECTORY] [--no-activate]`;

const [command, ...args] = process.argv.slice(2);
let root = process.env.MARS_DATA_ROOT ?? "F:/MarsData";
let regionId: string | undefined;
let port = 8794;
let coverage: string | undefined;
let refinementRoot: string | undefined;
let outputRoot: string | undefined;
let activate = true;
for (let index = 0; index < args.length; index++) {
    const option = args[index];
    if (option === "--no-activate" && command === "global-cube") {
        activate = false;
        continue;
    }
    const value = args[++index];
    if (!value || value.startsWith("--")) throw new Error(USAGE);
    if (option === "--root") root = value;
    else if (option === "--region") regionId = value;
    else if (option === "--port") port = Number(value);
    else if (option === "--coverage") coverage = value;
    else if (option === "--refinement-root" && (command === "refine" || command === "global-cube"))
        refinementRoot = resolve(value);
    else if (option === "--output-root" && command === "global-cube") outputRoot = resolve(value);
    else throw new Error(USAGE);
}

if (command === "global-cube") {
    await buildGlobalMars(resolve(root), { refinementRoot, outputRoot, activate });
} else if (command === "imagery-moric") {
    if (coverage === "global") await buildMoricImagery(resolve(root), "global");
    else {
        const windows = MORIC_WINDOWS.filter((window) => coverage === undefined || window.id === coverage);
        if (windows.length === 0) throw new Error(USAGE);
        await buildMoricImagery(resolve(root), windows);
    }
} else if (command === "refine") {
    const regions = regionId ? MARS_REGIONS.filter((region) => region.id === regionId) : MARS_REGIONS;
    if (regions.length === 0) throw new Error(USAGE);
    for (const region of regions) await buildRegionalRefinement(resolve(root), region, refinementRoot);
} else if (command === "jezero-refine-ctx-corrected") {
    await buildJezeroCtxCorrection(resolve(root));
} else if (command === "jezero-serve") {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid port");
    const server = createJezeroServer(resolve(root));
    await new Promise<void>((accept, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", accept);
    });
    console.log(`Jezero terrain: http://127.0.0.1:${port}/`);
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => server.close());
} else {
    throw new Error(USAGE);
}
