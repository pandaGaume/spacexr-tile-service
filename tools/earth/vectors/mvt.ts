import { PBWriter, WireType } from "@cyanmycelium/protobuf";

/** Geometry types of the Mapbox Vector Tile format. */
export const enum MvtGeometry {
    Point = 1,
    Line = 2,
    Polygon = 3,
}

export type MvtValue = string | number | boolean;

/** A feature in the integer coordinates of its tile: the origin at the north-west corner, `extent` units a side. */
export interface IMvtFeature {
    type: MvtGeometry;
    /** Paths of the feature. A polygon ring is given open, exterior rings clockwise on screen and holes counter-clockwise. */
    geometry: readonly (readonly (readonly [number, number])[])[];
    properties?: Readonly<Record<string, MvtValue>>;
}

export interface IMvtLayer {
    name: string;
    /** Units a side of the tile, 4096 by default. */
    extent?: number;
    features: readonly IMvtFeature[];
}

const command = (id: number, count: number): number => (id & 7) | (count << 3);
const zigzag = (value: number): number => (value << 1) ^ (value >> 31);

/** The commands of a geometry: MoveTo, LineTo and ClosePath, with the moves relative to the point before. */
function geometryCommands(feature: IMvtFeature): number[] {
    const commands: number[] = [];
    let x = 0,
        y = 0;
    const move = (point: readonly [number, number]): void => {
        commands.push(zigzag(point[0] - x), zigzag(point[1] - y));
        x = point[0];
        y = point[1];
    };
    if (feature.type === MvtGeometry.Point) {
        const points = feature.geometry.flat();
        if (points.length === 0) return commands;
        commands.push(command(1, points.length));
        points.forEach(move);
        return commands;
    }
    for (const path of feature.geometry) {
        if (path.length < (feature.type === MvtGeometry.Polygon ? 3 : 2)) continue;
        commands.push(command(1, 1));
        move(path[0]!);
        commands.push(command(2, path.length - 1));
        for (let index = 1; index < path.length; index++) move(path[index]!);
        if (feature.type === MvtGeometry.Polygon) commands.push(command(7, 1));
    }
    return commands;
}

/**
 * Encodes layers as a Mapbox Vector Tile (version 2.1), uncompressed. Layers without a drawable feature are left out;
 * `undefined` when nothing remains, a place without a tile.
 */
export function encodeVectorTile(layers: readonly IMvtLayer[]): Uint8Array | undefined {
    const tile = new PBWriter({ initialCapacity: 65536 });
    for (const layer of layers) {
        const keys = new Map<string, number>(),
            values = new Map<string, { index: number; value: MvtValue }>();
        const features: { type: MvtGeometry; tags: number[]; commands: number[] }[] = [];
        for (const feature of layer.features) {
            const commands = geometryCommands(feature);
            if (commands.length === 0) continue;
            const tags: number[] = [];
            for (const [key, value] of Object.entries(feature.properties ?? {})) {
                if (!keys.has(key)) keys.set(key, keys.size);
                const id = `${typeof value}:${String(value)}`;
                if (!values.has(id)) values.set(id, { index: values.size, value });
                tags.push(keys.get(key)!, values.get(id)!.index);
            }
            features.push({ type: feature.type, tags, commands });
        }
        if (features.length === 0) continue;
        tile.writeTag(3, WireType.LEN);
        tile.writeSubMessage((writer) => {
            writer.writeTag(15, WireType.VARINT);
            writer.writeUint32(2);
            writer.writeTag(1, WireType.LEN);
            writer.writeString(layer.name);
            for (const feature of features) {
                writer.writeTag(2, WireType.LEN);
                writer.writeSubMessage((sub) => {
                    if (feature.tags.length > 0) {
                        sub.writeTag(2, WireType.LEN);
                        sub.writePacked(feature.tags, (packed, value) => packed.writeUint32(value));
                    }
                    sub.writeTag(3, WireType.VARINT);
                    sub.writeEnum(feature.type);
                    sub.writeTag(4, WireType.LEN);
                    sub.writePacked(feature.commands, (packed, value) => packed.writeUint32(value >>> 0));
                });
            }
            for (const key of keys.keys()) {
                writer.writeTag(3, WireType.LEN);
                writer.writeString(key);
            }
            for (const { value } of values.values()) {
                writer.writeTag(4, WireType.LEN);
                writer.writeSubMessage((sub) => {
                    if (typeof value === "string") {
                        sub.writeTag(1, WireType.LEN);
                        sub.writeString(value);
                    } else if (typeof value === "boolean") {
                        sub.writeTag(7, WireType.VARINT);
                        sub.writeBool(value);
                    } else if (Number.isSafeInteger(value)) {
                        // sint64 for a negative integer, uint64 otherwise.
                        sub.writeTag(value < 0 ? 6 : 5, WireType.VARINT);
                        if (value < 0) sub.writeSInt64(value);
                        else sub.writeUint64(value);
                    } else {
                        sub.writeTag(3, WireType.FIXED64);
                        sub.writeDouble(value);
                    }
                });
            }
            writer.writeTag(5, WireType.VARINT);
            writer.writeUint32(layer.extent ?? 4096);
        });
    }
    return tile.length === 0 ? undefined : tile.finishCopy();
}
