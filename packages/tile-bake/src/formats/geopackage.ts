import type {
    GeoJsonCoordinate,
    IGeoJsonFeature,
    IGeoJsonFeatureCollection,
    IGeoJsonGeometry,
} from "./geojson.interfaces";

/**
 * OGC GeoPackage files, read without any dependency: a GeoPackage is a SQLite database whose feature tables hold
 * geometries as a small header and WKB. Only reading is supported: the SQLite B-tree pages, overflow pages and
 * records, then the GeoPackage tables `gpkg_contents`, `gpkg_geometry_columns` and `gpkg_spatial_ref_sys`.
 */

/** A feature table of a GeoPackage, as GeoJSON in the coordinates of its system. */
export interface IGeoPackageLayer {
    name: string;
    /** `srs_id` of the table: an EPSG code for the systems of the EPSG organization. */
    srsId: number;
    /** Organization and code of the system (`EPSG`, 3006), and its WKT definition, from `gpkg_spatial_ref_sys`. */
    organization?: string;
    organizationCode?: number;
    definition?: string;
    geometryType: string;
    collection: IGeoJsonFeatureCollection;
}

type SqlValue = null | number | string | Uint8Array;

/** The pages, records and tables of a SQLite database file. */
class SqliteReader {
    private readonly view: DataView;
    private readonly pageSize: number;
    private readonly usable: number;
    private readonly decoder = new TextDecoder();

    constructor(private readonly bytes: Uint8Array) {
        if (this.decoder.decode(bytes.subarray(0, 15)) !== "SQLite format 3") throw new Error("Not a SQLite database.");
        this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const size = this.view.getUint16(16);
        this.pageSize = size === 1 ? 65536 : size;
        this.usable = this.pageSize - bytes[20]!;
    }

    private varint(offset: number): [number, number] {
        let value = 0;
        for (let index = 0; index < 9; index++) {
            const byte = this.bytes[offset + index]!;
            if (index === 8) return [value * 256 + byte, 9];
            value = value * 128 + (byte & 0x7f);
            if (byte < 0x80) return [value, index + 1];
        }
        return [value, 9];
    }

    /** The payload of a table leaf cell, its overflow pages followed. */
    private payload(offset: number, length: number): Uint8Array {
        const maxLocal = this.usable - 35,
            minLocal = Math.floor(((this.usable - 12) * 32) / 255) - 23;
        if (length <= maxLocal) return this.bytes.subarray(offset, offset + length);
        let local = minLocal + ((length - minLocal) % (this.usable - 4));
        if (local > maxLocal) local = minLocal;
        const out = new Uint8Array(length);
        out.set(this.bytes.subarray(offset, offset + local));
        let written = local,
            page = this.view.getUint32(offset + local);
        while (written < length && page) {
            const start = (page - 1) * this.pageSize,
                take = Math.min(this.usable - 4, length - written);
            out.set(this.bytes.subarray(start + 4, start + 4 + take), written);
            written += take;
            page = this.view.getUint32(start);
        }
        return out;
    }

    private record(payload: Uint8Array): SqlValue[] {
        const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        const varint = (offset: number): [number, number] => {
            let value = 0;
            for (let index = 0; index < 9; index++) {
                const byte = payload[offset + index]!;
                if (index === 8) return [value * 256 + byte, 9];
                value = value * 128 + (byte & 0x7f);
                if (byte < 0x80) return [value, index + 1];
            }
            return [value, 9];
        };
        const [headerSize, first] = varint(0);
        const types: number[] = [];
        for (let offset = first; offset < headerSize;) {
            const [type, size] = varint(offset);
            types.push(type);
            offset += size;
        }
        const values: SqlValue[] = [];
        let offset = headerSize;
        // Big-endian two's complement integers of 1 to 8 bytes.
        const integer = (bytes: number) => {
            let unsigned = 0;
            for (let index = 0; index < bytes; index++) unsigned = unsigned * 256 + payload[offset + index]!;
            const value = payload[offset]! & 0x80 ? unsigned - 2 ** (8 * bytes) : unsigned;
            offset += bytes;
            return value;
        };
        for (const type of types) {
            if (type === 0) values.push(null);
            else if (type >= 1 && type <= 4) values.push(integer([1, 2, 3, 4][type - 1]!));
            else if (type === 5) values.push(integer(6));
            else if (type === 6) values.push(integer(8));
            else if (type === 7) {
                values.push(view.getFloat64(offset));
                offset += 8;
            } else if (type === 8 || type === 9) values.push(type - 8);
            else if (type >= 12) {
                const size = Math.floor((type - (type % 2 ? 13 : 12)) / 2);
                const bytes = payload.subarray(offset, offset + size);
                values.push(type % 2 ? this.decoder.decode(bytes) : bytes);
                offset += size;
            } else values.push(null);
        }
        return values;
    }

    /** Every row of the table rooted at a page: its rowid and its values. */
    rows(root: number): { rowid: number; values: SqlValue[] }[] {
        const out: { rowid: number; values: SqlValue[] }[] = [];
        const visit = (page: number) => {
            const start = (page - 1) * this.pageSize,
                header = page === 1 ? start + 100 : start;
            const kind = this.bytes[header]!,
                cells = this.view.getUint16(header + 3);
            const pointers = header + (kind === 0x05 ? 12 : 8);
            for (let index = 0; index < cells; index++) {
                const cell = start + this.view.getUint16(pointers + 2 * index);
                if (kind === 0x05) visit(this.view.getUint32(cell));
                else if (kind === 0x0d) {
                    const [length, a] = this.varint(cell),
                        [rowid, b] = this.varint(cell + a);
                    out.push({ rowid, values: this.record(this.payload(cell + a + b, length)) });
                }
            }
            if (kind === 0x05) visit(this.view.getUint32(header + 8));
        };
        visit(root);
        return out;
    }

    /** The tables of the database: their root page and the SQL that created them. */
    tables(): Map<string, { root: number; sql: string }> {
        const tables = new Map<string, { root: number; sql: string }>();
        for (const { values } of this.rows(1))
            if (values[0] === "table")
                tables.set(String(values[1]), { root: Number(values[3]), sql: String(values[4] ?? "") });
        return tables;
    }
}

/** Column names of a `CREATE TABLE` statement, in order, and the integer primary key that aliases the rowid. */
function columnsOf(sql: string): { names: string[]; rowid?: string } {
    const body = sql.slice(sql.indexOf("(") + 1, sql.lastIndexOf(")"));
    const parts: string[] = [];
    let depth = 0,
        current = "";
    for (const char of body) {
        if (char === "(") depth++;
        if (char === ")") depth--;
        if (char === "," && depth === 0) {
            parts.push(current);
            current = "";
        } else current += char;
    }
    parts.push(current);
    const names: string[] = [];
    let rowid: string | undefined;
    for (const part of parts.map((item) => item.trim())) {
        if (/^(constraint|primary|unique|check|foreign)\b/i.test(part)) continue;
        const match = /^("([^"]+)"|`([^`]+)`|\[([^\]]+)\]|(\S+))\s*(.*)$/s.exec(part);
        if (!match) continue;
        const name = match[2] ?? match[3] ?? match[4] ?? match[5]!;
        names.push(name);
        if (/^integer\b/i.test(match[6]!) && /primary\s+key/i.test(match[6]!)) rowid = name;
    }
    return { names, rowid };
}

/** A WKB geometry (ISO or extended), as GeoJSON. */
function wkbGeometry(bytes: Uint8Array): IGeoJsonGeometry {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 0;
    const read = (): IGeoJsonGeometry => {
        const little = bytes[offset] === 1;
        offset += 1;
        let type = view.getUint32(offset, little);
        offset += 4;
        const hasZ = (type & 0x80000000) !== 0 || [1, 3].includes(Math.floor((type & 0x0fffffff) / 1000));
        const hasM = (type & 0x40000000) !== 0 || [2, 3].includes(Math.floor((type & 0x0fffffff) / 1000));
        const dimensions = 2 + (hasZ ? 1 : 0) + (hasM ? 1 : 0);
        if (type & 0x20000000) offset += 4; // EWKB SRID
        type = (type & 0x0fffffff) % 1000;
        const uint = () => {
            const value = view.getUint32(offset, little);
            offset += 4;
            return value;
        };
        const position = (): GeoJsonCoordinate => {
            const values = Array.from({ length: dimensions }, (_v, index) =>
                view.getFloat64(offset + 8 * index, little),
            );
            offset += 8 * dimensions;
            return hasZ ? [values[0]!, values[1]!, values[2]!] : [values[0]!, values[1]!];
        };
        const ring = () => Array.from({ length: uint() }, position);
        switch (type) {
            case 1:
                return { type: "Point", coordinates: position() };
            case 2:
                return { type: "LineString", coordinates: ring() };
            case 3:
                return { type: "Polygon", coordinates: Array.from({ length: uint() }, ring) };
            case 4:
                return {
                    type: "MultiPoint",
                    coordinates: Array.from(
                        { length: uint() },
                        () => (read() as { coordinates: GeoJsonCoordinate }).coordinates,
                    ),
                };
            case 5:
                return {
                    type: "MultiLineString",
                    coordinates: Array.from(
                        { length: uint() },
                        () => (read() as { coordinates: GeoJsonCoordinate[] }).coordinates,
                    ),
                };
            case 6:
                return {
                    type: "MultiPolygon",
                    coordinates: Array.from(
                        { length: uint() },
                        () => (read() as { coordinates: GeoJsonCoordinate[][] }).coordinates,
                    ),
                };
            case 7:
                return { type: "GeometryCollection", geometries: Array.from({ length: uint() }, read) };
            default:
                throw new Error(`Unsupported WKB geometry type ${type}.`);
        }
    };
    return read();
}

/** A GeoPackage geometry blob: its header (magic, flags, srs, envelope), then WKB. */
export function geoPackageGeometry(blob: Uint8Array): IGeoJsonGeometry | null {
    if (blob[0] !== 0x47 || blob[1] !== 0x50) return null;
    const flags = blob[3]!,
        empty = (flags & 0x10) !== 0,
        envelope = (flags >> 1) & 0x07;
    if (empty) return null;
    const size = [0, 32, 48, 48, 64][envelope] ?? 0;
    return wkbGeometry(blob.subarray(8 + size));
}

/** The feature tables of a GeoPackage, each as GeoJSON in the coordinates of its system. */
export function readGeoPackage(data: ArrayBuffer): IGeoPackageLayer[] {
    const reader = new SqliteReader(new Uint8Array(data));
    const tables = reader.tables();
    const table = (name: string) => {
        const entry = tables.get(name);
        if (!entry) return [];
        const { names, rowid } = columnsOf(entry.sql);
        return reader
            .rows(entry.root)
            .map(({ rowid: id, values }) =>
                Object.fromEntries(
                    names.map((column, index) => [column, column === rowid ? id : (values[index] ?? null)]),
                ),
            );
    };
    const systems = new Map(table("gpkg_spatial_ref_sys").map((row) => [Number(row.srs_id), row]));
    const contents = table("gpkg_contents").filter((row) => row.data_type === "features");
    const columns = new Map(table("gpkg_geometry_columns").map((row) => [String(row.table_name), row]));
    return contents.map((content) => {
        const name = String(content.table_name),
            geometry = columns.get(name),
            column = String(geometry?.column_name ?? "geom");
        const srsId = Number(geometry?.srs_id ?? content.srs_id ?? 0),
            system = systems.get(srsId);
        const features: IGeoJsonFeature[] = table(name).flatMap((row) => {
            const blob = row[column];
            const shape = blob instanceof Uint8Array ? geoPackageGeometry(blob) : null;
            if (!shape) return [];
            const properties = Object.fromEntries(
                Object.entries(row).filter(([key, value]) => key !== column && !(value instanceof Uint8Array)),
            );
            return [{ type: "Feature" as const, geometry: shape, properties }];
        });
        return {
            name,
            srsId,
            geometryType: String(geometry?.geometry_type_name ?? "GEOMETRY"),
            collection: { type: "FeatureCollection", features },
            ...(system
                ? {
                      organization: String(system.organization ?? ""),
                      organizationCode: Number(system.organization_coordsys_id),
                      definition: String(system.definition ?? ""),
                  }
                : {}),
        };
    });
}
