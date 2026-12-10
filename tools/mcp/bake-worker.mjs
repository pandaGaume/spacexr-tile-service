// Starts the bake worker from its TypeScript source; the published package has the bundled worker under this name.
import { register } from "tsx/esm/api";
register();
await import("./bake-worker.ts");
