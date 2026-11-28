import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { coerceParam, bindParam } = require("../../../lib/params.js");
const { typesFor, availableIn } = require("../../../lib/sql/types.js");
const { toMysql } = require("../../../lib/adapters/mysql.js");

/**
 * TiDB documents MySQL's types "except the Spatial type". Everything else is
 * MySQL's entry, checked in mysql.test.js; this file pins only what differs,
 * each difference measured by the contract suite (tests/integration/tidb.test.js).
 */
const SPATIAL = [
  "geometry",
  "point",
  "linestring",
  "polygon",
  "multipoint",
  "multilinestring",
  "multipolygon",
  "geometrycollection",
];

describe("tidb — MySQL's catalogue, minus what TiDB has not got", () => {
  const tidb = typesFor("tidb");
  const mysql = typesFor("mysql");

  it("has every MySQL type but the spatial ones", () => {
    expect(Object.keys(tidb).sort()).toEqual(
      Object.keys(mysql)
        .filter((t) => !SPATIAL.includes(t))
        .sort(),
    );
  });

  it("keeps MySQL's limits for everything it shares", () => {
    for (const name of Object.keys(tidb)) {
      if (name === "binary" || name === "vector") continue;
      expect(tidb[name], name).toBe(mysql[name]);
    }
  });

  it("refuses a spatial type by name", () => {
    expect(() => coerceParam("g", "POINT(1 2)", "point", "tidb")).toThrow(/tidb has no type "point"/);
  });

  it("does not offer CHAR BYTE, which TiDB parses as a syntax error", () => {
    expect(typesFor("mysql").binary.aliases).toContain("char byte");
    expect(() => coerceParam("b", Buffer.from([1]), "char byte", "tidb")).toThrow(/no type "char byte"/);
  });
});

describe("vector(n) — TiDB 8.4+, bound as text", () => {
  it("is newer than 8.1", () => {
    expect(availableIn(typesFor("tidb").vector, "8.1")).toBe(false);
    expect(availableIn(typesFor("tidb").vector, "8.5")).toBe(true);
  });

  it("goes to the driver as [..] text where MySQL gets float32 bytes", () => {
    expect(toMysql(bindParam("v", [1, 2.5, -3], "vector(3)", "tidb"))).toBe("[1,2.5,-3]");
    expect(Buffer.isBuffer(toMysql(bindParam("v", [1, 2.5, -3], "vector(3)", "mysql")))).toBe(true);
  });
});
