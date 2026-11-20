import { describe, expect, it } from "vitest";
import { deepestLevel, LUNAR_REGIONS, lunarRegion } from "../tools/lunar/regional-refinement";

describe("lunar regional refinement levels", () => {
    it("ends each source at the deepest level whose samples are not finer than its own", () => {
        // A level-0 sample spans a quarter turn of the 1737400 m sphere over 256 samples, about 10661 m.
        expect(deepestLevel((2 * Math.PI * 1737400) / (360 * 512))).toBe(7);
        expect(deepestLevel(2)).toBe(12);
        expect(deepestLevel(5)).toBe(11);
        expect(deepestLevel(10000)).toBe(0);
    });

    it("gives every region and source a distinct identifier", () => {
        const regions = LUNAR_REGIONS.map((region) => region.id);
        expect(new Set(regions).size).toBe(regions.length);
        const sources = LUNAR_REGIONS.flatMap((region) => region.sources.map((source) => source.id));
        expect(new Set(sources).size).toBe(sources.length);
    });

    it("names an unknown region with the known ones", () => {
        expect(lunarRegion("tranquillitatis-pit").name).toBe("Mare Tranquillitatis pit");
        expect(() => lunarRegion("nowhere")).toThrow(/tranquillitatis-pit/);
    });
});
