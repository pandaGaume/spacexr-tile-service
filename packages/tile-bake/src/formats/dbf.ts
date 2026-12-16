/**
 * dBASE tables (`.dbf`): the attributes of a shapefile, one row per shape, in file order.
 *
 * Field types: C (text), N and F (number, or `null` when blank), L (boolean, or `null` when unknown), D (date, as
 * `YYYY-MM-DD`); other types keep their text. Text is decoded with the encoding of the `.cpg` beside the table;
 * without one, as UTF-8, or Windows-1252 when the bytes are not valid UTF-8.
 */

/** A field of the table: name, type letter and width in bytes. */
export interface IDbfField {
    name: string;
    type: string;
    length: number;
}
export interface IDbfTable {
    fields: IDbfField[];
    rows: Record<string, unknown>[];
}

/** TextDecoder labels of the encodings a `.cpg` names: `UTF-8`, `1252`, `ANSI 1252`, `ISO 8859-1`, `88591`... */
function encodingLabel(cpg: string): string {
    const text = cpg
        .trim()
        .toLowerCase()
        .replace(/^ansi\s*/, "");
    if (/^utf-?8$/.test(text)) return "utf-8";
    if (/^\d{3,4}$/.test(text)) return text.startsWith("125") ? `windows-${text}` : `ibm${text}`;
    const iso = /^(?:iso[-_ ]?)?8859[-_ ]?(\d{1,2})$/.exec(text) ?? /^8859(\d)$/.exec(text);
    if (iso) return `iso-8859-${iso[1]}`;
    return text;
}
/** A decoder for the table's text: the `.cpg` encoding, else UTF-8, else Windows-1252. */
function textDecoder(bytes: Uint8Array, cpg: string | undefined): TextDecoder {
    if (cpg?.trim()) {
        try {
            return new TextDecoder(encodingLabel(cpg));
        } catch {
            // An encoding the platform does not know: fall back to the guess below.
        }
    }
    try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        return new TextDecoder("utf-8");
    } catch {
        return new TextDecoder("windows-1252");
    }
}

/** Reads a dBASE table, or throws on a malformed one. */
export function readDbf(buffer: ArrayBuffer, cpg?: string): IDbfTable {
    const bytes = new Uint8Array(buffer);
    if (bytes.length < 33) throw new Error("dBASE table too short.");
    const view = new DataView(buffer);
    const count = view.getUint32(4, true);
    const headerLength = view.getUint16(8, true);
    const recordLength = view.getUint16(10, true);
    if (headerLength < 33 || headerLength > bytes.length || recordLength < 1) throw new Error("Invalid dBASE header.");
    const decoder = textDecoder(bytes.subarray(headerLength), cpg);
    const text = (start: number, length: number) => decoder.decode(bytes.subarray(start, start + length));

    const fields: (IDbfField & { offset: number })[] = [];
    let offset = 1;
    for (let at = 32; at + 32 <= headerLength && bytes[at] !== 0x0d; at += 32) {
        const raw = bytes.subarray(at, at + 11);
        const end = raw.indexOf(0);
        const name = decoder.decode(raw.subarray(0, end < 0 ? 11 : end)).trim();
        const field = {
            name,
            type: String.fromCharCode(bytes[at + 11]!).toUpperCase(),
            length: bytes[at + 16]!,
            offset,
        };
        offset += field.length;
        fields.push(field);
    }
    if (offset > recordLength) throw new Error("dBASE fields longer than their records.");

    const rows: Record<string, unknown>[] = [];
    for (let index = 0; index < count; index++) {
        const start = headerLength + index * recordLength;
        if (start + recordLength > bytes.length) throw new Error("dBASE table truncated.");
        const row: Record<string, unknown> = {};
        for (const field of fields) row[field.name] = fieldValue(field.type, text(start + field.offset, field.length));
        rows.push(row);
    }
    return { fields: fields.map(({ name, type, length }) => ({ name, type, length })), rows };
}

function fieldValue(type: string, raw: string): unknown {
    const value = raw.replace(/\0+$/, "").trim();
    switch (type) {
        case "N":
        case "F": {
            if (!value || /^\*+$/.test(value)) return null;
            const number = Number(value);
            return Number.isFinite(number) ? number : null;
        }
        case "L":
            return /^[YyTt]$/.test(value) ? true : /^[NnFf]$/.test(value) ? false : null;
        case "D":
            return /^\d{8}$/.test(value)
                ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`
                : value || null;
        default:
            return value;
    }
}
