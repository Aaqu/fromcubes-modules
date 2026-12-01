import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { typesFor } = require("../../../lib/sql/types.js");
const { capability } = require("../../../lib/capabilities.js");

/**
 * Vitess stores rows in MySQL: MySQL's catalogue, every type accepted as a
 * column and listed by the MySQL behind vtgate (tests/integration/vitess.test.js).
 */
describe("vitess — MySQL's catalogue, MySQL's statements, no procedures through prepare", () => {
  it("has exactly MySQL's types, with MySQL's limits", () => {
    const vt = typesFor("vitess");
    const my = typesFor("mysql");
    expect(Object.keys(vt)).toEqual(Object.keys(my));
    for (const name of Object.keys(vt)) expect(vt[name], name).toBe(my[name]);
  });

  it("refuses result sets and output parameters, saying CALL cannot be prepared", () => {
    for (const name of ["resultSets", "outputs"]) {
      expect(capability("vitess", name).supported).toBe(false);
      expect(capability("vitess", name).reason).toMatch(/cannot run CALL as a prepared statement/);
    }
  });

  it("keeps transactions, DELETE and UPDATE", () => {
    for (const name of ["transactions", "delete", "update"]) expect(capability("vitess", name).supported).toBe(true);
  });
});
