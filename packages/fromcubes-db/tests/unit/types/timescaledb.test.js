import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { typesFor } = require("../../../lib/sql/types.js");
const { capabilitiesOf } = require("../../../lib/capabilities.js");

/**
 * TimescaleDB is PostgreSQL with an extension: PostgreSQL's catalogue, every
 * type accepted as a column by the contract suite on its image
 * (tests/integration/timescaledb.test.js).
 */
describe("timescaledb — PostgreSQL's catalogue and capabilities", () => {
  it("has exactly PostgreSQL's types, with PostgreSQL's limits", () => {
    const ts = typesFor("timescaledb");
    const pg = typesFor("postgres");
    expect(Object.keys(ts)).toEqual(Object.keys(pg));
    for (const name of Object.keys(ts)) expect(ts[name], name).toBe(pg[name]);
  });

  it("can do what PostgreSQL can", () => {
    expect(capabilitiesOf("timescaledb")).toEqual(capabilitiesOf("postgres"));
  });
});
