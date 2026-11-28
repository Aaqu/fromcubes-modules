import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { coerceParam } = require("../../../lib/params.js");
const { typesFor } = require("../../../lib/sql/types.js");

/**
 * YugabyteDB's YSQL is PostgreSQL's query layer: every PostgreSQL type, checked
 * in postgres.test.js, and accepted as a column by the contract suite
 * (tests/integration/yugabyte.test.js). This file pins only what differs.
 */
describe("yugabytedb — PostgreSQL's catalogue", () => {
  const yb = typesFor("yugabytedb");
  const pg = typesFor("postgres");

  it("has exactly PostgreSQL's types, with PostgreSQL's limits but for numeric", () => {
    expect(Object.keys(yb)).toEqual(Object.keys(pg));
    for (const name of Object.keys(yb)) if (!["numeric", "xml"].includes(name)) expect(yb[name], name).toBe(pg[name]);
  });

  it("has xml values from 2026.1 only — 2025.2 has no libxml", () => {
    const { availableIn } = require("../../../lib/sql/types.js");
    expect(availableIn(yb.xml, "2025.2")).toBe(false);
    expect(availableIn(yb.xml, "2026.1")).toBe(true);
  });

  it("refuses NaN and ±Infinity in numeric, which YugabyteDB does not support yet", () => {
    for (const special of ["NaN", "Infinity", "-Infinity"]) {
      expect(coerceParam("n", special, "numeric", "postgres")).toBe(special);
      expect(() => coerceParam("n", special, "numeric", "yugabytedb"), special).toThrow(/:n/);
    }
    expect(coerceParam("n", "1.5", "numeric", "yugabytedb")).toBe("1.5");
  });
});
