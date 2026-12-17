import { parentPort, workerData } from "node:worker_threads";
import { capTileSamples, type IAddress, type VerticalReference } from "./caps";
import { loadGeoid, type ILatLonGrid } from "./rasters";

/** Computes tile samples from rasters in shared memory: levels of the heights and colours pyramids, by index. */
interface IWorkerData {
    root: string;
    vertical: VerticalReference;
}

const { root, vertical } = workerData as IWorkerData;
const geoid = await loadGeoid(root);
let heights: ILatLonGrid[] = [];
let colours: ILatLonGrid[] = [];

parentPort!.on("message", (message: { rasters?: { heights: ILatLonGrid[]; colours: ILatLonGrid[] }; address?: IAddress; level?: number; id?: number }) => {
    if (message.rasters) {
        heights = message.rasters.heights;
        colours = message.rasters.colours;
        parentPort!.postMessage({ ready: true });
        return;
    }
    try {
        const samples = capTileSamples(message.address!, { heights: heights[message.level!]!, colours: colours[message.level!]!, geoid, vertical });
        parentPort!.postMessage({ id: message.id, samples }, [samples.heights.buffer as ArrayBuffer, samples.normals.buffer as ArrayBuffer, samples.colours.buffer as ArrayBuffer]);
    } catch (error) {
        parentPort!.postMessage({ id: message.id, error: String(error) });
    }
});
parentPort!.postMessage({ started: true });
