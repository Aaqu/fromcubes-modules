import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { coerceParam } = require("../../../lib/params.js");
const { ParameterError } = require("../../../lib/errors.js");
const { typesFor } = require("../../../lib/sql/types.js");

/**
 * Value validation for every column type the product `mariadb` offers.
 *
 * The user's sentence is "column x is varchar(25)" — after that, a value that
 * the column could not hold has to fail here, with the parameter's name, and
 * not four layers down as a driver error about a column nobody mentioned.
 *
 * MariaDB rides on the MySQL engine but is its own product, and three things
 * are genuinely different. Each has a test whose only job is to fail if
 * MariaDB were handed MySQL's numbers:
 *
 *   VARCHAR   n <= 65532, where MySQL allows 65535
 *   DECIMAL   scale up to 38 (since 10.2.1), where MySQL stops at 30
 *   UUID / INET4 / INET6   real column types here, absent on MySQL
 *
 * Every limit below traces to docs/column-types.md or to the MariaDB page named
 * in the comment above it.
 */

const MAX = "mariadb";
const bad = (name, value, type) => () => coerceParam(name, value, type, MAX);
const ok = (name, value, type) => coerceParam(name, value, type, MAX);

describe("mariadb — the catalogue is covered in full", () => {
  // A type nobody wrote a case for is a type the user can pick and get no
  // checking on. Adding one to lib/sql/types.js has to break this test.
  const COVERED = [
    "bigint",
    "binary",
    "bit",
    "blob",
    "bool",
    "char",
    "date",
    "datetime",
    "decimal",
    "double",
    "enum",
    "float",
    "geometry",
    "inet4",
    "inet6",
    "int",
    "json",
    "linestring",
    "longblob",
    "longtext",
    "mediumblob",
    "mediumint",
    "mediumtext",
    "point",
    "polygon",
    "set",
    "smallint",
    "text",
    "time",
    "timestamp",
    "tinyblob",
    "tinyint",
    "tinytext",
    "uuid",
    "varbinary",
    "varchar",
    "year",
    "multipoint",
    "multilinestring",
    "multipolygon",
    "geometrycollection",
    "vector",
    "xmltype",
  ];

  it("has a case for every type mariadb offers", () => {
    expect(Object.keys(typesFor(MAX)).sort()).toEqual([...COVERED].sort());
  });

  it("refuses a type mariadb does not have", () => {
    // `inet` is PostgreSQL's spelling; MariaDB calls them inet4 and inet6.
    expect(bad("x", "10.0.0.1", "inet")).toThrow(/mariadb has no type "inet"/);
    expect(bad("x", "a", "varchar2(10)")).toThrow(ParameterError);
  });

  it("resolves the aliases saved flows are full of", () => {
    expect(ok("x", 7, "integer")).toBe(7);
    expect(ok("x", 1.5, "numeric(10,2)")).toBe(1.5);
    expect(ok("x", 1.5, "dec(10,2)")).toBe(1.5);
    expect(ok("x", 1.5, "fixed(10,2)")).toBe(1.5);
    expect(ok("x", 1.5, "real")).toBe(1.5);
    expect(ok("x", 1.5, "double precision")).toBe(1.5);
    expect(ok("x", true, "boolean")).toBe(true);
  });
});

/* ------------------------------------------------------------------ integers */

describe("mariadb — tinyint", () => {
  it("accepts the range and both boundaries", () => {
    expect(ok("x", -128, "tinyint")).toBe(-128);
    expect(ok("x", 0, "tinyint")).toBe(0);
    expect(ok("x", 127, "tinyint")).toBe(127);
  });

  it("rejects each boundary plus one", () => {
    expect(bad("x", 128, "tinyint")).toThrow(/outside tinyint \(-128 to 127\)/);
    expect(bad("x", -129, "tinyint")).toThrow(ParameterError);
  });

  it("rejects a value of the wrong kind", () => {
    expect(bad("x", "abc", "tinyint")).toThrow(/expected an integer/);
    expect(bad("x", 1.5, "tinyint")).toThrow(/expected an integer/);
  });
});

describe("mariadb — smallint, mediumint, int", () => {
  it("accepts each width up to its own boundary", () => {
    expect(ok("x", 32767, "smallint")).toBe(32767);
    expect(ok("x", -32768, "smallint")).toBe(-32768);
    expect(ok("x", 8388607, "mediumint")).toBe(8388607);
    expect(ok("x", -8388608, "mediumint")).toBe(-8388608);
    expect(ok("x", 2147483647, "int")).toBe(2147483647);
    expect(ok("x", -2147483648, "int")).toBe(-2147483648);
  });

  it("rejects boundary plus one on each width", () => {
    expect(bad("x", 32768, "smallint")).toThrow(/outside smallint/);
    expect(bad("x", 8388608, "mediumint")).toThrow(/outside mediumint/);
    expect(bad("x", 2147483648, "int")).toThrow(/outside int/);
  });

  it("takes a numeric string as the number it spells", () => {
    expect(ok("x", "42", "int")).toBe(42);
    expect(bad("x", "3000000000", "int")).toThrow(/outside int/);
  });
});

describe("mariadb — the unsigned modifier, on every integer width", () => {
  // 200 is the case the user named: out of range for TINYINT, in range for
  // TINYINT UNSIGNED. One modifier, a different column.
  it("shifts the range rather than widening it", () => {
    expect(bad("x", 200, "tinyint")).toThrow(/outside tinyint \(-128 to 127\)/);
    expect(ok("x", 200, "tinyint unsigned")).toBe(200);
    expect(ok("x", 255, "tinyint unsigned")).toBe(255);
    expect(bad("x", 256, "tinyint unsigned")).toThrow(/outside tinyint \(0 to 255\)/);
  });

  it("holds the unsigned ceiling of every width", () => {
    expect(ok("x", 65535, "smallint unsigned")).toBe(65535);
    expect(bad("x", 65536, "smallint unsigned")).toThrow(ParameterError);
    expect(ok("x", 16777215, "mediumint unsigned")).toBe(16777215);
    expect(bad("x", 16777216, "mediumint unsigned")).toThrow(ParameterError);
    expect(ok("x", 4294967295, "int unsigned")).toBe(4294967295);
    expect(bad("x", 4294967296, "int unsigned")).toThrow(ParameterError);
  });

  it("rejects -1 for every unsigned width", () => {
    for (const type of [
      "tinyint unsigned",
      "smallint unsigned",
      "mediumint unsigned",
      "int unsigned",
      "bigint unsigned",
    ]) {
      expect(bad("x", -1, type)).toThrow(ParameterError);
    }
  });

  it("reads the modifier however the dialog wrote it", () => {
    expect(ok("x", 200, "TINYINT UNSIGNED")).toBe(200);
    expect(ok("x", 200, "tinyint(3) unsigned")).toBe(200);
  });
});

describe("mariadb — bigint, where a double stops being the value", () => {
  // 9223372036854775807 is not representable as a double: Number() rounds it up
  // to 9223372036854775808, which is the one value the range check exists to
  // catch. So the check has to happen in BigInt, and the value that comes back
  // has to still be the value that went in.
  const SIGNED_MAX = 9223372036854775807n;
  const SIGNED_MIN = -9223372036854775808n;
  const UNSIGNED_MAX = 18446744073709551615n;

  it("returns a BigInt unrounded", () => {
    const got = ok("id", SIGNED_MAX, "bigint");
    expect(got).toBe(SIGNED_MAX);
    expect(typeof got).toBe("bigint");
    expect(ok("id", SIGNED_MIN, "bigint")).toBe(SIGNED_MIN);
  });

  it("returns a numeric string as an exact integer, not as a rounded double", () => {
    const got = ok("id", "9223372036854775807", "bigint");
    expect(typeof got).toBe("bigint");
    expect(got).toBe(SIGNED_MAX);
    // The failure this pins: Number('9223372036854775807') is 9223372036854775808.
    expect(String(got)).toBe("9223372036854775807");
    expect(String(got)).not.toBe("9223372036854775808");
  });

  it("rejects max plus one, as a BigInt and as a string", () => {
    expect(bad("id", SIGNED_MAX + 1n, "bigint")).toThrow(/outside bigint/);
    expect(bad("id", "9223372036854775808", "bigint")).toThrow(/outside bigint/);
    expect(bad("id", SIGNED_MIN - 1n, "bigint")).toThrow(ParameterError);
    expect(bad("id", "-9223372036854775809", "bigint")).toThrow(ParameterError);
  });

  it("carries the unsigned 64-bit ceiling exactly", () => {
    const got = ok("id", UNSIGNED_MAX, "bigint unsigned");
    expect(got).toBe(UNSIGNED_MAX);
    expect(String(ok("id", "18446744073709551615", "bigint unsigned"))).toBe("18446744073709551615");
  });

  it("rejects the unsigned ceiling plus one in both forms", () => {
    expect(bad("id", UNSIGNED_MAX + 1n, "bigint unsigned")).toThrow(/outside bigint/);
    expect(bad("id", "18446744073709551616", "bigint unsigned")).toThrow(/outside bigint/);
  });

  it("rejects a signed value on an unsigned column", () => {
    expect(bad("id", -1n, "bigint unsigned")).toThrow(ParameterError);
  });

  it("rejects a value of the wrong kind", () => {
    expect(bad("id", "nine", "bigint")).toThrow(ParameterError);
    expect(bad("id", 1.5, "bigint")).toThrow(/expected an integer/);
  });
});

describe("mariadb — year", () => {
  // 1901 … 2155, per the MySQL table in docs/column-types.md that MariaDB shares.
  it("accepts the two boundary years and a string", () => {
    expect(ok("y", 1901, "year")).toBe(1901);
    expect(ok("y", 2155, "year")).toBe(2155);
    expect(ok("y", "2026", "year")).toBe(2026);
  });

  it("rejects a year one outside on either side", () => {
    expect(bad("y", 1900, "year")).toThrow(/outside year \(1901 to 2155\)/);
    expect(bad("y", 2156, "year")).toThrow(ParameterError);
  });

  it("rejects a value of the wrong kind", () => {
    expect(bad("y", "nineteen", "year")).toThrow(ParameterError);
  });
});

/* ------------------------------------------------------------- fixed point */

describe("mariadb — decimal, where the digits outlive the double", () => {
  // https://mariadb.com/docs/server/reference/data-types/numeric-data-types/decimal
  // M <= 65, D <= 38. A 40-digit value has no exact double, so digit counting
  // has to work on the string the user sent and give the string back.
  const FORTY_DIGITS = "1234567890123456789012345678901234567890";

  it("keeps a 40-digit string exactly as it was written", () => {
    const got = ok("amount", FORTY_DIGITS, "decimal(65,0)");
    expect(got).toBe(FORTY_DIGITS);
    expect(String(got)).not.toContain("e+");
  });

  it("counts the digits of a string against the declared precision", () => {
    expect(ok("amount", "12345678.90", "decimal(10,2)")).toBe("12345678.90");
    expect(bad("amount", "123456789.00", "decimal(10,2)")).toThrow(
      /9 digits before the point, decimal\(10,2\) allows 8/,
    );
    expect(bad("amount", FORTY_DIGITS, "decimal(39,0)")).toThrow(/digits before the point/);
  });

  it("counts the digits of a number too", () => {
    expect(ok("amount", 123.456, "decimal(5,2)")).toBe(123.456);
    expect(bad("amount", 12345.6, "decimal(5,2)")).toThrow(/digits before the point/);
  });

  it("accepts a negative value and its sign is not a digit", () => {
    expect(ok("amount", "-12345678.90", "decimal(10,2)")).toBe("-12345678.90");
  });

  it("holds M to 65 and rejects 66", () => {
    expect(ok("amount", 1, "decimal(65,0)")).toBe(1);
    expect(bad("amount", 1, "decimal(66,0)")).toThrow(/precision of at most 65/);
  });

  // The MariaDB difference, kept clear of anything else that could fail: scale
  // 38 is legal here and illegal on MySQL, and if MariaDB ever inherited
  // MySQL's 30 this is the line that would notice.
  it("allows scale 38, which MySQL does not", () => {
    expect(ok("amount", 0.1, "decimal(65,38)")).toBe(0.1);
    expect(ok("amount", 0.1, "decimal(40,38)")).toBe(0.1);
    expect(() => coerceParam("amount", 0.1, "decimal(40,38)", "mysql")).toThrow(/scale of at most 30/);
  });

  it("rejects scale 39, which is past MariaDB too", () => {
    expect(bad("amount", 0.1, "decimal(65,39)")).toThrow(/scale of at most 38/);
    expect(bad("amount", 0.1, "decimal(65,-1)")).toThrow(/scale of at least 0/);
  });

  it("rejects a value of the wrong kind", () => {
    expect(bad("amount", "abc", "decimal(10,2)")).toThrow(ParameterError);
    expect(bad("amount", {}, "decimal(10,2)")).toThrow(ParameterError);
  });
});

describe("mariadb — float and double", () => {
  it("accepts numbers and numeric strings", () => {
    expect(ok("x", 1.5, "float")).toBe(1.5);
    expect(ok("x", -1.5e30, "double")).toBe(-1.5e30);
    expect(ok("x", "2.5", "double")).toBe(2.5);
  });

  it("rejects what is not a number at all", () => {
    expect(bad("x", "abc", "float")).toThrow(ParameterError);
    expect(bad("x", NaN, "double")).toThrow(ParameterError);
    expect(bad("x", Infinity, "double")).toThrow(ParameterError);
  });
});

describe("mariadb — bool", () => {
  it("accepts booleans and the words a flow arrives with", () => {
    expect(ok("flag", true, "bool")).toBe(true);
    expect(ok("flag", "no", "bool")).toBe(false);
    expect(ok("flag", 1, "bool")).toBe(true);
    expect(ok("flag", 0, "bool")).toBe(false);
  });

  it("rejects anything it would have to guess at", () => {
    expect(bad("flag", "maybe", "bool")).toThrow(ParameterError);
    expect(bad("flag", 2, "bool")).toThrow(ParameterError);
  });
});

/* -------------------------------------------------------------- characters */

describe("mariadb — varchar, whose ceiling is not MySQL’s", () => {
  it("accepts a value that exactly fills the declaration", () => {
    expect(ok("name", "a".repeat(25), "varchar(25)")).toBe("a".repeat(25));
    expect(ok("name", "", "varchar(25)")).toBe("");
  });

  it("rejects one character past the declaration", () => {
    expect(bad("name", "a".repeat(26), "varchar(25)")).toThrow(
      /expected at most 25 characters for varchar\(25\), got 26/,
    );
  });

  // The MariaDB difference. The ceiling itself is too big to test with a value
  // per column, so it is the DECLARATION that has to be refused.
  it("allows varchar(65532) and refuses varchar(65533)", () => {
    expect(ok("name", "a", "varchar(65532)")).toBe("a");
    expect(bad("name", "a", "varchar(65533)")).toThrow(/varchar\(65533\) exceeds the maximum of 65532/);
  });

  it("refuses at 65533 where MySQL still accepts it", () => {
    expect(coerceParam("name", "a", "varchar(65533)", "mysql")).toBe("a");
    expect(bad("name", "a", "varchar(65533)")).toThrow(ParameterError);
  });

  it("measures a value that really is 65532 characters long", () => {
    const full = "a".repeat(65532);
    expect(ok("name", full, "varchar(65532)")).toBe(full);
    expect(bad("name", full + "a", "varchar(65532)")).toThrow(/got 65533/);
  });

  it("rejects a value of the wrong kind", () => {
    expect(bad("name", { a: 1 }, "varchar(25)")).toThrow(/expected a string/);
  });
});

describe("mariadb — char", () => {
  it("accepts up to 255 and refuses a longer declaration", () => {
    expect(ok("code", "a".repeat(255), "char(255)")).toBe("a".repeat(255));
    expect(bad("code", "a", "char(256)")).toThrow(/char\(256\) exceeds the maximum of 255/);
  });

  it("rejects one character past the declaration", () => {
    expect(bad("code", "abcd", "char(3)")).toThrow(/at most 3 characters/);
  });
});

describe("mariadb — length is counted in characters here and in bytes there", () => {
  // 'ółć' is three characters and six UTF-8 bytes. '🙈' is one code point, four
  // UTF-8 bytes and two UTF-16 units. Which number the check uses is the whole
  // difference between a correct varchar(3) and a wrong one, and MariaDB counts
  // characters for the text types — docs/column-types.md, length semantics.
  it("counts characters for varchar and char", () => {
    expect(ok("x", "ółć", "varchar(3)")).toBe("ółć");
    expect(bad("x", "ółć", "varchar(2)")).toThrow(/at most 2 characters for varchar\(2\), got 3/);
    expect(ok("x", "ółć", "char(3)")).toBe("ółć");
  });

  it("counts an astral character once, not twice", () => {
    expect(ok("x", "🙈", "varchar(1)")).toBe("🙈");
    expect(bad("x", "🙈🙈", "varchar(1)")).toThrow(/got 2/);
  });

  it("counts bytes for binary and varbinary", () => {
    expect(ok("x", Buffer.from("ółć", "utf8"), "varbinary(6)")).toEqual(Buffer.from("ółć", "utf8"));
    expect(bad("x", Buffer.from("ółć", "utf8"), "varbinary(5)")).toThrow(/at most 5 bytes for varbinary\(5\), got 6/);
    expect(ok("x", Buffer.from("🙈", "utf8"), "binary(4)")).toEqual(Buffer.from("🙈", "utf8"));
    expect(bad("x", Buffer.from("🙈", "utf8"), "binary(3)")).toThrow(/at most 3 bytes/);
  });
});

describe("mariadb — the text family", () => {
  // 255 / 65 535 / 16 777 215 / 4 294 967 295 characters — the MySQL table in
  // docs/column-types.md, which MariaDB shares for everything but varchar.
  it("holds tinytext to 255 characters", () => {
    expect(ok("t", "a".repeat(255), "tinytext")).toBe("a".repeat(255));
    expect(bad("t", "a".repeat(256), "tinytext")).toThrow(/at most 255 characters for tinytext/);
  });

  it("holds text to 65535 characters", () => {
    expect(ok("t", "a".repeat(65535), "text")).toBe("a".repeat(65535));
    expect(bad("t", "a".repeat(65536), "text")).toThrow(/at most 65535 characters for text/);
  });

  // The mediumtext and longtext ceilings are 16 MB and 4 GB; building a value
  // that big to prove a limit would cost more than the limit is worth. A few
  // hundred KB proves the check does not fire early, which is the risk here.
  it("lets a few hundred KB through mediumtext and longtext", () => {
    const big = "a".repeat(200_000);
    expect(ok("t", big, "mediumtext")).toBe(big);
    expect(ok("t", big, "longtext")).toBe(big);
  });

  it("rejects a value of the wrong kind", () => {
    expect(bad("t", { a: 1 }, "text")).toThrow(/expected a string/);
  });
});

describe("mariadb — the blob family", () => {
  it("holds tinyblob to 255 bytes and blob to 65535", () => {
    expect(ok("b", Buffer.alloc(255), "tinyblob")).toHaveLength(255);
    expect(bad("b", Buffer.alloc(256), "tinyblob")).toThrow(/at most 255 bytes for tinyblob/);
    expect(ok("b", Buffer.alloc(65535), "blob")).toHaveLength(65535);
    expect(bad("b", Buffer.alloc(65536), "blob")).toThrow(/at most 65535 bytes for blob/);
  });

  it("lets a few hundred KB through mediumblob and longblob", () => {
    expect(ok("b", Buffer.alloc(200_000), "mediumblob")).toHaveLength(200_000);
    expect(ok("b", Buffer.alloc(200_000), "longblob")).toHaveLength(200_000);
  });

  it("accepts a Uint8Array and a base64 string", () => {
    expect(ok("b", new Uint8Array([1, 2]), "blob")).toEqual(Buffer.from([1, 2]));
    expect(ok("b", Buffer.from("hi").toString("base64"), "blob").toString()).toBe("hi");
  });

  it("rejects a value of the wrong kind", () => {
    expect(bad("b", 5, "blob")).toThrow(/expected a buffer/);
  });
});

describe("mariadb — enum and set", () => {
  it("takes a single string for enum", () => {
    expect(ok("size", "small", "enum")).toBe("small");
  });

  it("rejects a value enum could not name", () => {
    expect(bad("size", { a: 1 }, "enum")).toThrow(/expected a string/);
    expect(bad("size", Buffer.from("small"), "enum")).toThrow(ParameterError);
  });

  // A SET column holds one value however many members it names, so an array has
  // to arrive at the driver as the comma list SET is. Left as an array it would
  // reach the compiler looking like a spread parameter, which is a different
  // statement from the one the user wrote.
  it("takes a list of strings for set, written either way", () => {
    expect(ok("flags", "read,write", "set")).toBe("read,write");
    expect(ok("flags", ["read", "write"], "set")).toBe("read,write");
  });

  it("rejects a set member that is not a string", () => {
    expect(bad("flags", [{ a: 1 }], "set")).toThrow(/Parameter :flags\[0\]/);
  });
});

/* ------------------------------------------------------------ dates and time */

describe("mariadb — date", () => {
  // https://mariadb.com/docs/server/reference/data-types/date-and-time-data-types/date
  // "The supported range is '1000-01-01' to '9999-12-31'."
  it("accepts both ends of the supported range", () => {
    expect(ok("d", "1000-01-01T00:00:00Z", "date")).toEqual(new Date("1000-01-01T00:00:00Z"));
    expect(ok("d", "9999-12-31T00:00:00Z", "date")).toEqual(new Date("9999-12-31T00:00:00Z"));
    expect(ok("d", new Date("2026-08-07T00:00:00Z"), "date")).toEqual(new Date("2026-08-07T00:00:00Z"));
  });

  it("rejects a day outside it on either side", () => {
    expect(bad("d", "0999-12-31T23:59:59Z", "date")).toThrow(/outside date/);
    expect(bad("d", "+010000-01-01T00:00:00Z", "date")).toThrow(/outside date/);
  });

  it("rejects an Invalid Date rather than passing it on", () => {
    expect(bad("d", new Date("nope"), "date")).toThrow(/expected a valid date/);
    expect(bad("d", "not a date", "date")).toThrow(ParameterError);
  });

  // JS runs out of Date at ±8.64e15 ms; past that every constructor gives
  // Invalid Date, and an Invalid Date bound as a parameter is a NULL nobody asked for.
  it("rejects a millisecond count past what a JS Date can hold", () => {
    expect(bad("d", 8.64e15 + 1, "date")).toThrow(ParameterError);
    expect(bad("d", -8.64e15 - 1, "date")).toThrow(ParameterError);
  });
});

describe("mariadb — datetime", () => {
  // https://mariadb.com/docs/server/reference/data-types/date-and-time-data-types/datetime
  // '1000-01-01 00:00:00.000000' … '9999-12-31 23:59:59.999999', precision 0..6.
  it("accepts both ends of the supported range", () => {
    expect(ok("t", "1000-01-01T00:00:00.000Z", "datetime")).toEqual(new Date("1000-01-01T00:00:00.000Z"));
    expect(ok("t", "9999-12-31T23:59:59.999Z", "datetime")).toEqual(new Date("9999-12-31T23:59:59.999Z"));
  });

  it("rejects one millisecond outside on either side", () => {
    expect(bad("t", "0999-12-31T23:59:59.999Z", "datetime")).toThrow(/outside datetime/);
    expect(bad("t", "+010000-01-01T00:00:00.000Z", "datetime")).toThrow(/outside datetime/);
  });

  it("allows a fractional-second precision of 0 to 6", () => {
    expect(ok("t", "2026-08-07T10:00:00Z", "datetime(0)")).toBeInstanceOf(Date);
    expect(ok("t", "2026-08-07T10:00:00Z", "datetime(6)")).toBeInstanceOf(Date);
  });

  it("rejects a precision of 7", () => {
    expect(bad("t", "2026-08-07T10:00:00Z", "datetime(7)")).toThrow(/precision of at most 6/);
  });

  it("rejects a value of the wrong kind", () => {
    expect(bad("t", { a: 1 }, "datetime")).toThrow(ParameterError);
  });
});

describe("mariadb — timestamp, which stops in 2106 on 11.5 and later", () => {
  // https://mariadb.com/docs/server/reference/data-types/date-and-time-data-types/timestamp
  // '1970-01-01 00:00:01' UTC … '2038-01-19 03:14:07' UTC. The type is a signed
  // 32-bit epoch, so its range has nothing to do with datetime's — a column that
  // takes 9999-12-31 as DATETIME rejects it as TIMESTAMP.
  it("accepts the first and last second it can hold", () => {
    expect(ok("t", "1970-01-01T00:00:01Z", "timestamp")).toEqual(new Date("1970-01-01T00:00:01Z"));
    expect(ok("t", "2038-01-19T03:14:07Z", "timestamp")).toEqual(new Date("2038-01-19T03:14:07Z"));
  });

  it("rejects a second outside on either side", () => {
    expect(bad("t", "1969-12-31T23:59:59Z", "timestamp")).toThrow(/outside timestamp/);
    // 11.5 moved the ceiling from 2038 to 2106, and the catalogue holds the
    // later one: refusing a row a current server takes is the worse mistake.
    expect(ok("t", "2038-01-19T03:14:08Z", "timestamp")).toBeInstanceOf(Date);
    expect(bad("t", "2106-02-07T06:28:16Z", "timestamp")).toThrow(/outside timestamp/);
  });

  it("rejects a date datetime would have taken", () => {
    expect(ok("t", "2100-01-01T00:00:00Z", "datetime")).toBeInstanceOf(Date);
    expect(ok("t", "2100-01-01T00:00:00Z", "timestamp")).toBeInstanceOf(Date);
    expect(bad("t", "2200-01-01T00:00:00Z", "timestamp")).toThrow(/outside timestamp/);
  });

  it("allows a precision of 0 to 6 and no more", () => {
    expect(ok("t", "2026-08-07T10:00:00Z", "timestamp(6)")).toBeInstanceOf(Date);
    expect(bad("t", "2026-08-07T10:00:00Z", "timestamp(7)")).toThrow(/precision of at most 6/);
  });
});

describe("mariadb — time", () => {
  // TIME is a duration, not an instant: '-838:59:59.999999' … '838:59:59.999999'.
  // A clock string is the only shape a flow can send it, so `new Date(value)`
  // is the wrong reader for this one type.
  it("accepts a clock string", () => {
    expect(ok("t", "10:30:00", "time")).toBe("10:30:00");
    expect(ok("t", "00:00:00", "time")).toBe("00:00:00");
  });

  it("accepts the hour counts beyond a day that make it a duration", () => {
    expect(ok("t", "838:59:59", "time")).toBe("838:59:59");
    expect(ok("t", "-838:59:59", "time")).toBe("-838:59:59");
  });

  it("rejects an hour count past the range", () => {
    expect(bad("t", "839:00:00", "time")).toThrow(/outside time/);
    expect(bad("t", "-839:00:00", "time")).toThrow(/outside time/);
  });

  it("rejects something that is not a time at all", () => {
    expect(bad("t", "half past ten", "time")).toThrow(ParameterError);
    expect(bad("t", "10:70:00", "time")).toThrow(ParameterError);
  });

  it("allows a precision of 0 to 6 and no more", () => {
    expect(ok("t", "10:30:00.123456", "time(6)")).toBe("10:30:00.123456");
    expect(bad("t", "10:30:00", "time(7)")).toThrow(/precision of at most 6/);
  });
});

/* -------------------------------------------------------------------- json */

describe("mariadb — json", () => {
  it("passes objects and arrays through and parses a string", () => {
    expect(ok("doc", { a: 1 }, "json")).toEqual({ a: 1 });
    expect(ok("doc", '{"a":1}', "json")).toEqual({ a: 1 });
  });

  it("treats an array as the value, not as a spread parameter", () => {
    expect(ok("doc", ["a", "b"], "json")).toEqual(["a", "b"]);
  });

  it("rejects text that is not JSON", () => {
    expect(bad("doc", "{nope", "json")).toThrow(/expected valid JSON/);
  });
});

/* ------------------------------------------------- the MariaDB-only types */

describe("mariadb — uuid, a type MySQL does not have", () => {
  // https://mariadb.com/docs/server/reference/data-types/string-data-types/uuid-data-type
  // 128 bits written as 32 hex digits. Hyphens may be omitted or placed after
  // any group of two digits, and braces are rejected outright by the server.
  const CANONICAL = "f8aa1a1b-ed66-11ec-ab4e-f859713e4be4";

  it("accepts the canonical spelling in either case", () => {
    expect(ok("id", CANONICAL, "uuid")).toBe(CANONICAL);
    expect(ok("id", CANONICAL.toUpperCase(), "uuid")).toBe(CANONICAL.toUpperCase());
  });

  it("accepts the hyphenations the reference shows", () => {
    expect(ok("id", "f8aa1a1bed6611ecab4ef859713e4be4", "uuid")).toBeTruthy();
    expect(ok("id", "f8aa-ed66-1a1b-11ec-ab4e-f859-713e-4be4", "uuid")).toBeTruthy();
    expect(ok("id", "49-c9-f9-59-1a-1c-11ec-ab4e-f859713e4be4", "uuid")).toBeTruthy();
  });

  it("requires the real shape, not merely 36 characters", () => {
    // The check that only counted characters waved this one through.
    expect(bad("id", "x".repeat(36), "uuid")).toThrow(ParameterError);
    expect(bad("id", "-".repeat(36), "uuid")).toThrow(ParameterError);
  });

  it("rejects the wrong number of hex digits", () => {
    expect(bad("id", "f8aa1a1bed6611ecab4ef859713e4be", "uuid")).toThrow(ParameterError);
    expect(bad("id", "f8aa1a1bed6611ecab4ef859713e4be44", "uuid")).toThrow(ParameterError);
  });

  it("rejects the braced spelling the server rejects", () => {
    expect(bad("id", `{${CANONICAL}}`, "uuid")).toThrow(ParameterError);
  });

  it("rejects a value of the wrong kind", () => {
    expect(bad("id", 42, "uuid")).toThrow(ParameterError);
  });

  it("is not a type on MySQL", () => {
    expect(() => coerceParam("id", CANONICAL, "uuid", "mysql")).toThrow(/mysql has no type/);
  });
});

describe("mariadb — inet4, a type MySQL does not have", () => {
  // https://mariadb.com/docs/server/reference/data-types/string-data-types/inet4
  // "a data type to store IPv4 addresses, as 4-byte binary strings". node:net
  // already decides what an address is; nothing here needs to parse one by hand.
  it("accepts dotted-quad addresses including both extremes", () => {
    expect(ok("ip", "0.0.0.0", "inet4")).toBe("0.0.0.0");
    expect(ok("ip", "10.0.0.1", "inet4")).toBe("10.0.0.1");
    expect(ok("ip", "255.255.255.255", "inet4")).toBe("255.255.255.255");
  });

  it("rejects an octet past 255", () => {
    expect(bad("ip", "256.0.0.1", "inet4")).toThrow(ParameterError);
    expect(bad("ip", "10.0.0.256", "inet4")).toThrow(ParameterError);
  });

  it("rejects a short form the reference never shows", () => {
    expect(bad("ip", "10.1", "inet4")).toThrow(ParameterError);
    expect(bad("ip", "10.0.0", "inet4")).toThrow(ParameterError);
  });

  it("rejects an IPv6 address and plain junk", () => {
    expect(bad("ip", "::1", "inet4")).toThrow(ParameterError);
    expect(bad("ip", "nope", "inet4")).toThrow(ParameterError);
    expect(bad("ip", 42, "inet4")).toThrow(ParameterError);
  });

  it("is not a type on MySQL", () => {
    expect(() => coerceParam("ip", "10.0.0.1", "inet4", "mysql")).toThrow(/mysql has no type/);
  });
});

describe("mariadb — inet6, a type MySQL does not have", () => {
  // https://mariadb.com/docs/server/reference/data-types/string-data-types/inet6
  // "Both short and long IPv6 notation are permitted, according to RFC-5952",
  // and an IPv4 address is stored through its conventional IPv6 mapping — which
  // is a spelling of the value ('::ffff:192.0.2.128'), not a bare dotted quad.
  it("accepts short and long notation", () => {
    expect(ok("ip", "2001:db8::ff00:42:8329", "inet6")).toBe("2001:db8::ff00:42:8329");
    expect(ok("ip", "2001:0db8:0000:0000:0000:ff00:0042:8329", "inet6")).toBeTruthy();
    expect(ok("ip", "::1", "inet6")).toBe("::1");
  });

  it("accepts the two IPv4 mappings the reference documents", () => {
    expect(ok("ip", "::ffff:192.0.2.128", "inet6")).toBe("::ffff:192.0.2.128");
    expect(ok("ip", "::192.0.2.128", "inet6")).toBe("::192.0.2.128");
  });

  it("rejects a bare IPv4 address, which has to be written mapped", () => {
    expect(bad("ip", "192.0.2.128", "inet6")).toThrow(ParameterError);
  });

  it("rejects a malformed address", () => {
    expect(bad("ip", "2001:db8::ff00::42", "inet6")).toThrow(ParameterError);
    expect(bad("ip", "gggg::1", "inet6")).toThrow(ParameterError);
    expect(bad("ip", "nope", "inet6")).toThrow(ParameterError);
  });

  it("is not a type on MySQL", () => {
    expect(() => coerceParam("ip", "::1", "inet6", "mysql")).toThrow(/mysql has no type/);
  });
});

describe("mariadb — bit", () => {
  // https://mariadb.com/docs/server/reference/data-types/numeric-data-types/bit
  // "M indicates the number of bits per value, from 1 to 64", default 1.
  it("accepts a binary string that fits the declared width", () => {
    expect(ok("flags", "101", "bit(3)")).toBe("101");
    expect(ok("flags", "1".repeat(64), "bit(64)")).toBeTruthy();
  });

  it("accepts an integer that fits in the declared width", () => {
    expect(ok("flags", 5, "bit(3)")).toBe(5);
    expect(ok("flags", 0, "bit(1)")).toBe(0);
    expect(ok("flags", 1, "bit")).toBe(1);
  });

  it("rejects a value wider than the declaration", () => {
    expect(bad("flags", "1011", "bit(3)")).toThrow(ParameterError);
    expect(bad("flags", 8, "bit(3)")).toThrow(ParameterError);
    expect(bad("flags", 2, "bit")).toThrow(ParameterError);
  });

  it("rejects a declaration past 64 bits", () => {
    expect(bad("flags", "1", "bit(65)")).toThrow(/exceeds the maximum of 64/);
  });

  it("rejects digits that are not bits", () => {
    expect(bad("flags", "102", "bit(3)")).toThrow(ParameterError);
    expect(bad("flags", "nope", "bit(3)")).toThrow(ParameterError);
    expect(bad("flags", -1, "bit(3)")).toThrow(ParameterError);
  });
});

describe("mariadb — the spatial types pass through", () => {
  // geometry, point, linestring and polygon take WKT or WKB, and writing a WKT
  // parser to check them would be a second grammar to maintain and get wrong.
  // Pass-through is the deliberate answer; these cases exist so that a later
  // change to it is a decision somebody made rather than one that slipped in.
  it("hands WKT text to the driver untouched", () => {
    for (const type of ["geometry", "point", "linestring", "polygon"]) {
      expect(ok("g", "POINT(1 1)", type)).toBe("POINT(1 1)");
      expect(ok("g", "nonsense", type)).toBe("nonsense");
    }
  });

  it("hands WKB bytes through as they came", () => {
    const wkb = Buffer.from("0101000000000000000000f03f000000000000f03f", "hex");
    expect(ok("g", wkb, "geometry")).toBe(wkb);
  });
});

/* ------------------------------------------------------- the shared plumbing */

describe("mariadb — null, spread parameters and the plain JS types", () => {
  it("lets null and undefined past every column type", () => {
    for (const type of Object.keys(typesFor(MAX))) {
      expect(coerceParam("x", null, type, MAX)).toBeNull();
      expect(coerceParam("x", undefined, type, MAX)).toBeUndefined();
    }
  });

  it("checks every element of a spread parameter and names the offender", () => {
    expect(ok("ids", ["1", "2", 3], "int")).toEqual([1, 2, 3]);
    expect(bad("ids", [1, 99999, 3], "smallint")).toThrow(/Parameter :ids\[1\] — 99999 is outside smallint/);
    expect(ok("ids", [1, null, 3], "int")).toEqual([1, null, 3]);
  });

  it("leaves the generic type names working", () => {
    expect(coerceParam("x", 42, "string", MAX)).toBe("42");
    expect(coerceParam("x", "abc", "auto", MAX)).toBe("abc");
    expect(coerceParam("x", new Uint8Array([1, 2]), "buffer", MAX)).toEqual(Buffer.from([1, 2]));
  });
});

describe("geometry collections — MariaDB", () => {
  it("names every collection type", () => {
    for (const type of ["multipoint", "multilinestring", "multipolygon", "geometrycollection"]) {
      expect(ok("g", "MULTIPOINT(0 0,1 1)", type), type).toBe("MULTIPOINT(0 0,1 1)");
    }
  });

  it("does not take MySQL's GEOMCOLLECTION spelling, which MariaDB refuses", () => {
    expect(bad("g", "MULTIPOINT(0 0,1 1)", "geomcollection")).toThrow(/no type "geomcollection"/);
  });
});

describe("MariaDB's synonyms — measured on the server", () => {
  it("files each one under the type the server stores it as", () => {
    const { resolveType } = require("../../../lib/sql/types.js");
    const cases = {
      int1: "tinyint",
      int3: "mediumint",
      middleint: "mediumint",
      int8: "bigint",
      float4: "float",
      float8: "double",
      "national varchar": "varchar",
      nchar: "char",
      "long varchar": "mediumtext",
      "long varbinary": "mediumblob",
      sql_tsi_year: "year",
    };
    for (const [alias, type] of Object.entries(cases)) expect(resolveType(MAX, alias)?.name, alias).toBe(type);
  });
});

describe("xmltype — MariaDB 12.3+", () => {
  it("takes XML text as it is: no length, no validation yet", () => {
    expect(ok("x", "<a>1</a>", "xmltype")).toBe("<a>1</a>");
  });
});

describe("vector(n) — MariaDB 11.7+", () => {
  it("takes an array of numbers, a typed array or its JSON text", () => {
    expect(ok("v", [1, 2.5, -3], "vector(3)")).toEqual([1, 2.5, -3]);
    expect(ok("v", "[1,2]", "vector")).toEqual([1, 2]);
  });

  it("needs exactly n numbers when n is declared, and at most 16383", () => {
    expect(bad("v", [1, 2], "vector(3)")).toThrow(/exactly 3 numbers, got 2/);
    expect(bad("v", new Array(16384).fill(0), "vector")).toThrow(/at most 16383/);
  });

  it("refuses a value a float32 cannot hold", () => {
    expect(bad("v", [3.5e38], "vector")).toThrow(/larger than a vector element can hold/);
    expect(bad("v", [NaN], "vector")).toThrow(/expected a finite number, got NaN/);
  });
});

describe("DATETIME truncates a fraction it has no room for — unlike MySQL", () => {
  it("keeps 23:59:59.9 inside 9999-12-31", () => {
    expect(ok("d", "9999-12-31T23:59:59.9Z", "datetime")).toBeInstanceOf(Date);
  });
});
