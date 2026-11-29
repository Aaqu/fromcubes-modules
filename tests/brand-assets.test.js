import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const read = (pkg, file) => readFileSync(join(ROOT, "packages", pkg, "nodes", "editor", file));

/**
 * The SQL Editor wears the React Editor's lockup (mark + Ark Pixel), copied
 * rather than shared — the two packages must not depend on each other. These
 * keep the copies byte-identical, so the brand cannot drift between them.
 */
describe("brand assets shared by the React and SQL editors", () => {
  for (const file of ["mark.svg", "ark-pixel.woff2", "ark-pixel.LICENSE.txt"]) {
    it(`${file} is the same file in both packages`, () => {
      expect(read("fromcubes-db", file).equals(read("fromcubes-react", file))).toBe(true);
    });
  }
});
