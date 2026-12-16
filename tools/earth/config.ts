/**
 * Constants of the Earth polar caps: sources, storage layout, reference surface. The caps are the two polar faces of
 * the equi-angular cube (faces 4 and 5), on which the Earth continues beyond the Web Mercator square (+/-85.0511 deg).
 */

/** WGS84 semi-axes, in metres: `referenceRadii` of every Earth cube descriptor. */
export const WGS84_A = 6378137;
export const WGS84_C = 6356752.314245179;
export const WGS84_RADII: readonly [number, number, number] = [WGS84_A, WGS84_A, WGS84_C];
export const WGS84_E2 = 1 - (WGS84_C * WGS84_C) / (WGS84_A * WGS84_A);
/** Body-fixed frame named in the descriptors: the WGS84 realization of the ITRS, as GEBCO and Blue Marble use it. */
export const FRAME = "WGS84";

export const TILE_SIZE = 256;
export const SIDE = TILE_SIZE + 1;
/** Deepest level of every cap dataset: the last level whose cells (about 611 m) are not finer than the 15 arc-second sources. */
export const CAP_MAX_LOD = 6;
/** Faces of the caps. */
export const NORTH_FACE = 4;
export const SOUTH_FACE = 5;

/**
 * Source rows are read from the pole down to this latitude: the polar faces reach 35.26 deg at their corners, and the
 * footprint of a level-0 sample adds about 0.3 deg.
 */
export const CAP_LIMIT_LATITUDE = 34;
/** Samples per degree of the 15 arc-second grids (GEBCO and Blue Marble Next Generation). */
export const PER_DEGREE = 240;
/** Rows of a 15 arc-second global grid, from 90 N. */
export const GLOBAL_ROWS = 180 * PER_DEGREE;
export const GLOBAL_COLUMNS = 360 * PER_DEGREE;
/** Rows a cap holds, from its pole to {@link CAP_LIMIT_LATITUDE}. */
export const CAP_ROWS = (90 - CAP_LIMIT_LATITUDE) * PER_DEGREE;
/** Coarsest level of the source pyramids: 2^5 samples, 1/7.5 deg, the level the level-0 tiles read. */
export const SOURCE_MAX_K = 5;

/** GEBCO_2026, ice surface elevation, 15 arc-second Data GeoTIFF tiles of 90 x 90 degrees. */
export const GEBCO = {
    id: "gebco-2026",
    base: "https://dap.ceda.ac.uk/bodc/gebco/global/gebco_2026/ice_surface_elevation/geotiff/",
    page: "https://www.gebco.net/data-products/gridded-bathymetry-data",
    terms: "https://www.gebco.net/data-products/gridded-bathymetry/terms-of-use",
    credit:
        "GEBCO Compilation Group (2026) GEBCO_2026 Grid, a continuous terrain model for oceans and land at 15 arc-second intervals, doi:10.5285/4f68d5c7-45eb-f999-e063-7086abc036fa",
    rights: "Public domain; use accepts the GEBCO terms of use and disclaimer. Heights refer to mean sea level.",
    resolutionMetres: 463,
} as const;

/** GEBCO tile names, west to east, for a hemisphere. */
export function gebcoTiles(hemisphere: "north" | "south"): Array<{ name: string; west: number }> {
    const ns = hemisphere === "north" ? "n90.0_s0.0" : "n0.0_s-90.0";
    return [-180, -90, 0, 90].map((west) => ({
        name: `gebco_2026_${ns}_w${west.toFixed(1)}_e${(west + 90).toFixed(1)}_geotiff.tif`,
        west,
    }));
}

/** NASA Blue Marble Next Generation, base surface without relief shading or bathymetry, 2004. */
export const BMNG = {
    id: "nasa-bmng-2004",
    base: "https://assets.science.nasa.gov/content/dam/science/esd/eo/images/bmng/bmng-base/",
    page: "https://science.nasa.gov/earth/earth-observatory/blue-marble-next-generation/",
    credit: "NASA Earth Observatory, Blue Marble Next Generation (Stöckli et al. 2005), MODIS Terra 2004",
    rights: "NASA imagery, public domain; NASA media usage guidelines apply and imply no NASA endorsement.",
    resolutionMetres: 463,
    /** Month shown on each cap: its summer, when the surface is lit. */
    month: { north: { name: "july", code: "200407" }, south: { name: "january", code: "200401" } },
} as const;

/** Blue Marble 90 x 90 degree tile letters, west to east, and the row digit of a hemisphere. */
export function bmngTiles(hemisphere: "north" | "south"): Array<{ name: string; url: string; west: number }> {
    const month = BMNG.month[hemisphere];
    const row = hemisphere === "north" ? "1" : "2";
    return ["A", "B", "C", "D"].map((letter, index) => {
        const name = `world.${month.code}.3x21600x21600.${letter}${row}_geo.tif`;
        return { name, url: `${BMNG.base}${month.name}/${name}`, west: -180 + 90 * index };
    });
}

/** Global 5400 x 2700 Blue Marble of July, for the level-0 tiles of the four equatorial faces only. */
export const BMNG_GLOBAL = {
    name: "world.200407.3x5400x2700_geo.tif",
    url: `${BMNG.base}july/world.200407.3x5400x2700_geo.tif`,
} as const;

/** EGM2008 geoid undulations, 2.5 arc-minute grid, as redistributed by the PROJ data CDN from NGA. */
export const EGM2008 = {
    id: "egm2008-2.5min",
    name: "us_nga_egm08_25.tif",
    url: "https://cdn.proj.org/us_nga_egm08_25.tif",
    credit: "NGA EGM2008 geoid model (Pavlis et al. 2012), 2.5 arc-minute grid redistributed by PROJ-data",
    rights: "NGA product, public domain; PROJ-data packaging.",
} as const;

/** Mapzen Terrarium tiles, the relief of the Web Mercator Earth, read only to measure the seam. */
export const MAPZEN_TERRARIUM = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";

/** Root of the Earth data. */
export const DEFAULT_ROOT = process.env.EARTH_DATA_ROOT ?? "F:/EarthData";

export const SOURCE_DIRS = {
    gebco: "sources/earth/gebco-2026",
    bmng: "sources/earth/bmng-2004",
    egm: "sources/earth/egm2008",
} as const;
