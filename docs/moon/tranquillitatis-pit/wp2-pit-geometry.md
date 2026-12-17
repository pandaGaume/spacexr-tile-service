# WP2: Mare Tranquillitatis pit geometry

The 3D geometry of the pit can be built with the excavation engine as it stands: a closed surface grown inside a void defined from the Wagner and Robinson (2022) point cloud, capped by the LROC NAC surface. The point cloud supports an inner diameter of about 93 m, a floor about 123 m below the surrounding mare and an undercut of about 13 m under the east wall. It does not support the lower walls below about 80 m, nor the south wall below 40 m: there the surface is a bridge between measured points, and is reported as such.

This document states what the data hold, the method, the checks and what code is still missing. No code was written for WP2.

## Sources

| Source                                                                                                            | Content                                                                                                                                               | Use here                |
| ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| [Wagner and Robinson (2022)](https://doi.org/10.5281/zenodo.6622042), file `NAC_PC_MTP_0834N03322.CSV`, CC BY 4.0 | 30 603 points: 732 from oblique NAC stereo on the walls and floor, 29 864 from the nadir NAC DTM, 7 alignment points                                  | Walls, floor, overhangs |
| [LROC NAC_DTM_TRANQPIT1](https://data.lroc.im-ldi.com/lroc/view_rdr/NAC_DTM_TRANQPIT1), 2 m posts                 | Surface around the pit; no data over 2 530 pixels inside it                                                                                           | Cap of the void, rim    |
| NAC_DTM_TRANQPIT1 confidence map                                                                                  | Quality class per DTM pixel                                                                                                                           | Rim screening           |
| [LROC Pits Atlas](https://lroc.im-ldi.com/atlases/pits/3)                                                         | Inner diameter 88 to 100 m, funnel 140 to 146 m, depth 105 m below a funnel about 20 m deep, overhangs of at least 10 to 15 m on the E, W and N sides | Checks                  |
| [Carrer et al. (2024)](https://doi.org/10.1038/s41550-024-02302-y)                                                | Radar-inferred conduit                                                                                                                                | WP3 only                |

All coordinates below are in the local frame of the point cloud: origin at 8.335009 N, 33.222459 E, radius 1 736 617 m (783 m below the 1 737 400 m sphere), `x` east, `y` north, `z` up. The mare around the pit lies at z of about -2 m (median of the DTM points 100 to 160 m from the axis: -1.4 to -2.3 m). Depths below the mare are `-z - 2`.

## What the point cloud holds

**Sub-models.** The oblique models are sparse and uneven; their uncertainty comes from the archive README.

| Sub-model          | Points | z range (m)    | Median nearest neighbour (m) | Max. vertical uncertainty (m) |
| ------------------ | -----: | -------------- | ---------------------------: | ----------------------------: |
| mtpe (east wall)   |    191 | -81.9 to -0.6  |                          4.3 |                           3.9 |
| mtpw (west wall)   |    304 | -89.9 to 1.2   |                          3.1 |                           0.5 |
| mtpe2              |     79 | -80.7 to -1.7  |                          5.7 |                           3.2 |
| mtpw2              |     31 | -36.9 to -1.8  |                          8.4 |                           0.5 |
| mtpef              |     40 | -140.6 to -0.6 |                          7.0 |                           2.4 |
| mtpwf              |     36 | -131.6 to -1.0 |                          7.7 |                           9.0 |
| mtpf (floor)       |     51 | -132.5 to -0.9 |                          6.5 |                           2.7 |
| All oblique points |    732 | -140.6 to 1.2  |                          3.2 |                               |

**Axis and inner diameter.** A least-squares circle through the 324 oblique points between z = -30 and -90 m has its centre at (-15.3, 14.8) m and a radius of 46.7 m: an inner diameter of 93 m. The centre is within 2 m of the Pits Atlas position (8.3355 N, 33.222 E, that is (-13.8, 14.9) m in this frame).

**Coverage by depth and azimuth.** Points within 90 m of the axis, counted per 10 m band and 45 degree sector (azimuth from north, clockwise), with the median distance to the axis in metres.

| Band (z, m)  | N        | NE       | E        | SE       | S        | SW       | W        | NW       |
| ------------ | -------- | -------- | -------- | -------- | -------- | -------- | -------- | -------- |
| 0 to -10     | 406 / 78 | 462 / 76 | 491 / 75 | 407 / 78 | 341 / 80 | 446 / 76 | 485 / 76 | 369 / 79 |
| -10 to -20   | 53 / 58  | 48 / 56  | 67 / 54  | 99 / 60  | 147 / 61 | 90 / 56  | 31 / 50  | 29 / 58  |
| -20 to -30   | 11 / 52  | 10 / 48  | 12 / 46  | 13 / 49  | 14 / 52  | 15 / 44  | 21 / 44  | 31 / 50  |
| -30 to -40   | 2 / 50   | 8 / 47   | 16 / 44  | 7 / 47   | 1 / 47   | 4 / 47   | 7 / 42   | 21 / 46  |
| -40 to -50   | 1 / 50   | 14 / 48  | 12 / 47  | 14 / 49  | none     | 4 / 49   | none     | 5 / 45   |
| -50 to -60   | none     | 16 / 47  | 19 / 48  | 7 / 49   | none     | 16 / 47  | 21 / 48  | 14 / 48  |
| -60 to -70   | none     | 12 / 45  | 16 / 47  | 8 / 48   | none     | none     | 15 / 44  | 10 / 47  |
| -70 to -80   | none     | 11 / 47  | 15 / 44  | 6 / 49   | none     | none     | 10 / 46  | 4 / 46   |
| -80 to -90   | 1 / 49   | 1 / 49   | 3 / 46   | none     | none     | none     | 3 / 49   | none     |
| -90 to -110  | none     | none     | none     | none     | none     | none     | none     | none     |
| -110 to -120 | 7 / 30   | 11 / 32  | 2 / 28   | none     | none     | none     | none     | none     |
| -120 to -130 | 7 / 26   | 22 / 40  | 46 / 40  | 9 / 22   | 5 / 14   | 4 / 26   | 3 / 19   | 8 / 31   |
| -130 to -140 | none     | none     | 9 / 53   | 2 / 48   | none     | none     | 1 / 30   | none     |

The gaps that matter: no point at all between z = -90 and -110 m (the foot of the walls); the south wall has no point below -40 m, the north wall none between -50 and -110 m (one at -85 m), the south-west none below -60 m.

**Floor.** 86 oblique points lie below z = -100 m, median z = -124.8 m, so the floor is about 123 m below the mare (Pits Atlas: about 20 m of funnel plus 105 m). The deepest point, -140.6 m, lies under the east wall: the floor slopes down under it, as the Atlas describes.

**Recess.** On the E, NE and W walls the median radius grows by 3 to 6 m between z = -40 and -70 m against the band -30 to -40 m (E: 44 to 48 m, W: 42 to 48 m). This matches the recess the Atlas reports at about 40 m depth.

**Overhangs.** Largest distance to the axis of a point deeper than z = -25 m, against the median radius of the lip band (z = -15 to -25 m):

| Sector        | Lip radius (m) | Deepest farthest point              | Beyond the lip (m) | Evidence                                   |
| ------------- | -------------: | ----------------------------------- | -----------------: | ------------------------------------------ |
| E             |           47.4 | 60.6 m at z = -140.6 (floor, mtpef) |               13.2 | Undercut confirmed                         |
| W             |           47.0 | 50.4 m at z = -52.4 (wall)          |                3.4 | Recess, no measured undercut               |
| SW            |           48.4 | 49.1 m at z = -50.8                 |                0.7 | None                                       |
| N             |           56.8 | 53.9 m at z = -27.1                 |               none | Not observable: no wall points below -50 m |
| NE, SE, S, NW |   49.9 to 54.7 | at most the lip radius              |               none | None, or no data (S)                       |

The point cloud confirms the east undercut of the Atlas (at least 10 to 15 m) and does not contradict the north and west ones: under an overhang the wall is hidden from orbit, so missing points there are expected, not a measured absence.

**The NAC gap.** The DTM has no data over 2 530 pixels (10 120 m², equivalent radius 56.8 m), from x = -72.8 to 37.0 m and y = -50.4 to 79.6 m. Its edge lies 35 to 73 m from the axis, at a median z of -12.9 m (5th to 95th percentile -126.7 to -6.1 m: the low values are the edge of a valid DTM island on the floor). 589 oblique points and 231 DTM points of the cloud fall inside it. The confidence map classes the 231 edge pixels as manually edited (94), suspicious (79) or correlated (58).

**Funnel.** The DTM points, by 5 m ring around the axis, fall from the mare level (-2.1 m beyond 100 m) to -2.6 m at 90 m, -5.4 m at 70 m, -8.1 m at 60 m and -14.3 m at 50 m. The Atlas funnel (diameter 140 to 146 m) corresponds to the ring where the surface is about 3 m below the mare; the funnel is measured by the DTM and needs no WP2 geometry.

## Method

The void is everything the DTM cannot hold: inside the walls, under the gap and below the lip. Its rock surface is grown with `@spacexr/ceiling`; the DTM keeps the funnel and the rim.

1. **Cap.** `createUnderSurfaceVolume(heightAt)`, with `heightAt` the NAC height where the DTM has data and, over the gap, the highest DTM height on its edge (-5.3 m). A reference that is `NaN` over the gap would exclude the whole void, so the cap over the gap is a rule from the data, not a free choice.
2. **Walls and floor.** The oblique points and the DTM points inside the gap, grouped in bands of 10 m: the smallest band height for which every band from the lip (z = -13 m) to z = -80 m holds points in at least five of the eight sectors (7.5 m bands leave one band with four, 5 m bands one with three). Below -80 m no band height reaches five sectors: those bands are bridges. Each band becomes a convex hull (`convexHull`, then `createHullVolume` with no margin) of the points of that band and of the band below, cut to its band height with `createBoxVolume`; the bands are joined with `uniteVolumes`. The empty bands (z = -90 to -110 m) take the hull of the bands above and below them: a straight bridge, flagged.
3. **Void.** `intersectVolumes([cap, walls])`.
4. **Surface.** `growSurface(void, { seed, edgeLength })`, seeded on the axis at mid-depth, (-15.3, 14.8, -69) m, where a ball of half an edge length lies inside the void. The void is star-shaped around the axis and has no hole, so the fronts are not expected to meet; `fuseByTexels` runs only if the report lists meetings.
5. **No procedural relief.** `buildRockFace` adds relief the data do not hold. It stays out of the scientific surface; a visual layer may use it, labelled as procedural.

**Settings, each from a rule.**

| Setting                | Value                | Rule                                                                                                                                           |
| ---------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `edgeLength`           | 3.2 m                | Median nearest-neighbour spacing of the oblique points; not finer than the 2 m NAC posts. A finer surface would show detail no point measures. |
| `step`                 | 0.8 m                | Engine default: a quarter of the edge length.                                                                                                  |
| `tolerance`            | 0.03 m               | Engine default: a hundredth of the edge length, far below the point uncertainties (0.5 to 9 m).                                                |
| Band height            | 10 m                 | Smallest height for which every band from the lip to z = -80 m holds points in at least five of eight sectors.                                 |
| Cap over the gap       | -5.3 m               | Highest DTM height on the gap edge.                                                                                                            |
| Seed                   | (-15.3, 14.8, -69) m | Circle-fit axis, halfway between the lip (-13 m) and the floor (-125 m).                                                                       |
| Hull margin, clearance | 0                    | The void holds no content to keep clear of.                                                                                                    |

The surface is expected to hold about 11 000 faces (about 50 000 m² of wall, floor and cap at 4.4 m² a face), well under the engine's default limit of 200 000 vertices.

## Checks

| Check             | How                                                                                                      | Expected                                                                                                                           |
| ----------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Fit to the points | Distance from every point inside the gap to the surface: median, 95th percentile, maximum, per sub-model | Within the vertical uncertainty of each sub-model (0.5 to 9 m)                                                                     |
| Bridged areas     | Area of the surface farther than one edge length from any point, per sector and band                     | Reported, mostly S, N and the band -90 to -110 m                                                                                   |
| Independent check | Build without one sub-model (mtpw2, then mtpe2), measure its points against the surface                  | Same order as the fit                                                                                                              |
| Diameter          | Width of the surface through the axis at z = -30, -60 and -90 m, N-S and E-W                             | 88 to 100 m (Atlas); 93 m from the circle fit                                                                                      |
| Depth             | Lowest floor of the surface below the mare                                                               | About 123 m; 125 m in the Atlas                                                                                                    |
| Volume            | Enclosed volume of the closed surface                                                                    | Of the order of 0.77 million m³ (a cylinder of 46.7 m radius from the lip to the floor); the bridges and the east undercut move it |
| Rim               | The surface meets the DTM at the gap edge                                                                | No step larger than the DTM precision (0.72 m) along the edge                                                                      |

## What the engine cannot do today

These need code, later, outside WP2:

- A void from a radial profile: the wall radius as a function of azimuth and depth, interpolated across sectors. Stacked convex hulls cannot hold a recess on one side of a band, and bridge a gap with a chord, which under-estimates the radius there.
- Weighting by sub-model uncertainty: hulls treat a point at 9 m uncertainty like one at 0.5 m.
- Distance from points to a mesh and the volume of a mesh, for the checks (the engine's distance functions are internal).
- Placing the surface on the body (local frame to MOON_ME) and writing it as 3D Tiles content beside the terrain tiles.
- Opening the cube terrain over the gap footprint and joining it to the mesh rim (WP4); this exists for Web Mercator only.

## Links to WP3 and WP4

- **WP3, conduit and rock cover.** Each conduit hypothesis (Carrer et al. 2024: 30 to 80 m long, 135 to 175 m below the surface) is a `createPathVolume` joined to the pit void with `uniteVolumes`, and grown with the same settings; where the two fronts meet, `fuseByTexels` joins them. The rock cover above the void is `buildCeiling` with the NAC heights as reference (`sampleTiledReference` on the pit tiles) and the void as content.
- **WP4, terrain opening.** The cut polygon is the edge of the NAC gap (2 530 pixels, 35 to 73 m from the axis). The tiles keep the funnel; the mesh fills the cut; the cap faces of the mesh over the gap are dropped so the camera passes from the tiles into the pit.

## Reproducibility

The measured numbers come from read-only scripts on the archived data, kept outside the repository history (`.local/wp2-analysis.mts`, `.local/wp2-gap.mts`). Source files and their SHA-256 are listed in `catalog/tranquillitatis-pit-sources.json` of the lunar data root.
