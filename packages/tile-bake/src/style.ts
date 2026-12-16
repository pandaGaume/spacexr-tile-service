/** How the features of a vector layer are painted on the ground. Widths and radii are pixels at the style level. */
export interface IDrapeStyle {
    /** Colour of lines, outlines and points, `#rrggbb`. */
    color: string;
    /** Width of lines and outlines. */
    width: number;
    /** Opacity of the inside of polygons, 0 for outlines only. */
    fillOpacity: number;
    /** Radius of points. */
    radius: number;
    /**
     * Colours by the value of a field of the features: each class paints the features whose value it holds (a list
     * of values) or falls in (from `min`, included, to `max`, excluded), the first class that matches. The other
     * features keep the colour of the layer, or are hidden with `others: "hide"`: a filter.
     */
    byField?: IDrapeFieldStyle;
}
export interface IDrapeFieldStyle {
    field: string;
    classes: IDrapeFieldClass[];
    others?: "show" | "hide";
}
export interface IDrapeFieldClass {
    color: string;
    /** Inside of its polygons, 0 to 1, and width of its lines: those of the layer without them. */
    fillOpacity?: number;
    width?: number;
    label?: string;
    values?: (string | number)[];
    min?: number;
    max?: number;
}
/** The class of a feature by the value it has for the field; undefined when none holds it. */
export function drapeFieldClass(style: IDrapeFieldStyle, properties: Record<string, unknown>): number | undefined {
    const value = properties[style.field];
    if (value === undefined || value === null) return undefined;
    const index = style.classes.findIndex((item) => {
        if (item.values) return item.values.some((given) => String(given) === String(value));
        const number = typeof value === "number" ? value : Number(value);
        return (
            Number.isFinite(number) &&
            (item.min === undefined || number >= item.min) &&
            (item.max === undefined || number < item.max)
        );
    });
    return index < 0 ? undefined : index;
}

/** Whether a class paints nothing: no fill and no width, as a filter that leaves values out makes it. */
export function drapeClassHidden(item: Pick<IDrapeFieldClass, "fillOpacity" | "width">): boolean {
    return item.fillOpacity === 0 && item.width === 0;
}

/** Whether a paint shows a feature: by its class, else as its others are shown or hidden. */
export function drapeShows(style: IDrapeStyle | undefined, properties: Record<string, unknown>): boolean {
    const by = style?.byField;
    if (!by) return true;
    const index = drapeFieldClass(by, properties);
    return index === undefined ? by.others !== "hide" : !drapeClassHidden(by.classes[index]!);
}

/**
 * The features of a vector a layer shows: those whose value of a field is one of `values`, or, with `exclude`, all
 * the others.
 */
export interface IDrapeFilter {
    field: string;
    values: (string | number)[];
    exclude?: boolean;
}

/** The paint of a vector that gives none. */
export const DEFAULT_DRAPE_STYLE: IDrapeStyle = { color: "#ffd43b", width: 2, fillOpacity: 0.25, radius: 4 };

/** The paint of a layer with its filter: the features it does not show are hidden. */
export function drapedStyle(layer: { style?: IDrapeStyle; filter?: IDrapeFilter }): IDrapeStyle | undefined {
    const filter = layer.filter;
    if (!filter) return layer.style;
    const style = layer.style ?? DEFAULT_DRAPE_STYLE;
    const values = filter.values;
    // Kept: the class of its values, painted as the layer, the others hidden. Left out: its values hidden, the others
    // painted as the layer.
    const byField: IDrapeFieldStyle = filter.exclude
        ? { field: filter.field, classes: [{ color: style.color, values, fillOpacity: 0, width: 0 }], others: "show" }
        : {
              field: filter.field,
              classes: [{ color: style.color, values, fillOpacity: style.fillOpacity, width: style.width }],
              others: "hide",
          };
    return { ...style, byField };
}
