import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { coerceParam } = require("../../../lib/params.js");
const { typesFor } = require("../../../lib/sql/types.js");
const { capability } = require("../../../lib/capabilities.js");
const { PREPARED_PER_CONNECTION } = require("../../../lib/adapters/mysql.js");

/**
 * OceanBase CE in MySQL mode: MySQL's catalogue, minus what the contract
 * measured as different (tests/integration/oceanbase.test.js).
 */
describe("oceanbase — MySQL's catalogue, as OceanBase stores it", () => {
  const ob = typesFor("oceanbase");
  const my = typesFor("mysql");

  it("has every MySQL type, with MySQL's limits but for TIMESTAMP and CHAR BYTE", () => {
    expect(Object.keys(ob)).toEqual(Object.keys(my));
    for (const name of Object.keys(ob)) {
      if (name === "binary" || name === "timestamp") continue;
      expect(ob[name], name).toBe(my[name]);
    }
  });

  it("takes a TIMESTAMP past 2038, which MySQL's catalogue refuses", () => {
    const later = new Date("2040-01-01T00:00:00Z");
    expect(() => coerceParam("t", later, "timestamp", "mysql")).toThrow(/:t/);
    expect(coerceParam("t", later, "timestamp", "oceanbase")).toEqual(later);
  });

  it("does not offer CHAR BYTE, a syntax error there", () => {
    expect(() => coerceParam("b", Buffer.from([1]), "char byte", "oceanbase")).toThrow(/no type "char byte"/);
  });

  it("keeps under OceanBase's 50 open prepared statements per session", () => {
    expect(PREPARED_PER_CONNECTION.oceanbase).toBeLessThan(50);
    expect(PREPARED_PER_CONNECTION.mysql).toBeUndefined();
  });

  it("returns result sets from CALL like MySQL", () => {
    expect(capability("oceanbase", "resultSets")).toEqual({ supported: true });
  });
});
