/** The messages of the failures of this package, by code: a caller that speaks another language translates the code. */
const MESSAGES = {
    "vector.invalid": "The vector file cannot be read: it must be a shapefile, a GeoPackage or a GeoJSON file.",
    "vector.layer": 'The GeoPackage has no feature table "{layer}".',
    "raster.invalid": "The raster cannot be read: it must be a GeoTIFF.",
    "raster.not-georeferenced": "The GeoTIFF is not georeferenced.",
    "layer.empty": "The layer paints nothing: its source has no feature to show.",
    "layer.attribution": "The layer needs an attribution, the text its tiles are shown with.",
} as const;

export type TileBakeErrorCode = keyof typeof MESSAGES;

/** A source that cannot be baked, with the code of its message and what the message names. */
export class TileBakeError extends Error {
    override readonly name = "TileBakeError";
    constructor(
        readonly code: TileBakeErrorCode,
        readonly parameters: Record<string, string> = {},
    ) {
        super(MESSAGES[code].replace(/\{(\w+)\}/gu, (_, key: string) => parameters[key] ?? ""));
    }
}
