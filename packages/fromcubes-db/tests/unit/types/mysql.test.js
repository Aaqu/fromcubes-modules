import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { coerceParam } = require("../../../lib/params.js");
const { ParameterError } = require("../../../lib/errors.js");
const { typesFor } = require("../../../lib/sql/types.js");

/**
 * What "column x is varchar(25)" has to mean, for every column type the mysql
 * product offers.
 *
 * The user declares the column type on the parameter and we answer before the
 * value reaches the server. Every limit below is either in docs/column-types.md
 * or in the MySQL 8.4 reference; where the number is not in our own doc the
 * page it came from is named on the case that uses it.
 *
 * This is written ahead of the implementation. A failure here is a capability
 * we owe, not a regression.
 */

const mysql = (value, type) => coerceParam("x", value, type, "mysql");

/** Every type in the catalogue must have a block below; a new one fails here. */
const COVERED = [
  "tinyint",
  "bool",
  "smallint",
  "mediumint",
  "int",
  "bigint",
  "decimal",
  "float",
  "double",
  "bit",
  "char",
  "varchar",
  "tinytext",
  "text",
  "mediumtext",
  "longtext",
  "binary",
  "varbinary",
  "tinyblob",
  "blob",
  "mediumblob",
  "longblob",
  "enum",
  "set",
  "date",
  "datetime",
  "timestamp",
  "time",
  "year",
  "json",
  "geometry",
  "point",
  "linestring",
  "polygon",
  "multipoint",
  "multilinestring",
  "multipolygon",
  "geometrycollection",
  "vector",
];

describe("mysql column types — coverage", () => {
  it("specifies every type the product offers", () => {
    expect([...COVERED].sort()).toEqual(Object.keys(typesFor("mysql")).sort());
  });

  it("accepts a type by any of its spellings and in any case", () => {
    expect(mysql(1, "INTEGER")).toBe(1);
    expect(mysql(1.5, "NUMERIC(5,2)")).toBe(1.5);
    expect(mysql(1.5, "dec(5,2)")).toBe(1.5);
    expect(mysql(1.5, "fixed(5,2)")).toBe(1.5);
    expect(mysql(1.5, "real")).toBe(1.5);
    expect(mysql(1.5, "double precision")).toBe(1.5);
    expect(mysql(true, "boolean")).toBe(true);
  });

  it("refuses a type mysql does not have", () => {
    expect(() => mysql(1, "varchar2(10)")).toThrow(/mysql has no type "varchar2\(10\)"/);
  });
});

// ---------------------------------------------------------------------------
// Integers. docs/column-types.md, MySQL table: every width has two ranges and
// which one applies is decided by a word in the declaration, not by the value.
// ---------------------------------------------------------------------------

describe("tinyint", () => {
  it("accepts the signed range and its edges", () => {
    expect(mysql(0, "tinyint")).toBe(0);
    expect(mysql(-128, "tinyint")).toBe(-128);
    expect(mysql(127, "tinyint")).toBe(127);
  });

  it("rejects one past either edge", () => {
    expect(() => mysql(128, "tinyint")).toThrow(/outside tinyint \(-128 to 127\)/);
    expect(() => mysql(-129, "tinyint")).toThrow(ParameterError);
  });

  // The case that makes the unsigned modifier worth reading: 200 is a perfectly
  // ordinary byte and a perfectly invalid TINYINT.
  it("accepts 200 only when the column is unsigned", () => {
    expect(() => mysql(200, "tinyint")).toThrow(ParameterError);
    expect(mysql(200, "tinyint unsigned")).toBe(200);
    expect(mysql(255, "tinyint unsigned")).toBe(255);
    expect(() => mysql(256, "tinyint unsigned")).toThrow(/outside tinyint \(0 to 255\)/);
  });

  it("rejects a negative value for an unsigned column", () => {
    expect(() => mysql(-1, "tinyint unsigned")).toThrow(ParameterError);
  });

  it("rejects a fraction and a non-number", () => {
    expect(() => mysql(1.5, "tinyint")).toThrow(/expected an integer/);
    expect(() => mysql("abc", "tinyint")).toThrow(ParameterError);
  });

  // TINYINT(1) is what MySQL stores a BOOL in; the digits are display width and
  // have never bounded the value.
  it("ignores the display width in tinyint(1)", () => {
    expect(mysql(127, "tinyint(1)")).toBe(127);
  });
});

describe("smallint", () => {
  it("accepts both ranges to their edges", () => {
    expect(mysql(-32768, "smallint")).toBe(-32768);
    expect(mysql(32767, "smallint")).toBe(32767);
    expect(mysql(65535, "smallint unsigned")).toBe(65535);
  });

  it("rejects one past either edge and any negative unsigned value", () => {
    expect(() => mysql(32768, "smallint")).toThrow(/outside smallint \(-32768 to 32767\)/);
    expect(() => mysql(65536, "smallint unsigned")).toThrow(ParameterError);
    expect(() => mysql(-1, "smallint unsigned")).toThrow(ParameterError);
  });

  it("rejects a string that is not a number", () => {
    expect(() => mysql("one", "smallint")).toThrow(ParameterError);
  });
});

describe("mediumint", () => {
  it("accepts both ranges to their edges", () => {
    expect(mysql(-8388608, "mediumint")).toBe(-8388608);
    expect(mysql(8388607, "mediumint")).toBe(8388607);
    expect(mysql(16777215, "mediumint unsigned")).toBe(16777215);
  });

  it("rejects one past either edge and any negative unsigned value", () => {
    expect(() => mysql(8388608, "mediumint")).toThrow(/outside mediumint/);
    expect(() => mysql(16777216, "mediumint unsigned")).toThrow(ParameterError);
    expect(() => mysql(-1, "mediumint unsigned")).toThrow(ParameterError);
  });

  it("rejects a Date, which has no business in an integer column", () => {
    expect(() => mysql(new Date(), "mediumint")).toThrow(ParameterError);
  });
});

describe("int", () => {
  it("accepts both ranges to their edges", () => {
    expect(mysql(-2147483648, "int")).toBe(-2147483648);
    expect(mysql(2147483647, "int")).toBe(2147483647);
    expect(mysql(4294967295, "int unsigned")).toBe(4294967295);
    expect(mysql("42", "int")).toBe(42);
  });

  it("rejects one past either edge and any negative unsigned value", () => {
    expect(() => mysql(2147483648, "int")).toThrow(/outside int \(-2147483648 to 2147483647\)/);
    expect(() => mysql(4294967296, "int unsigned")).toThrow(ParameterError);
    expect(() => mysql(-1, "int unsigned")).toThrow(ParameterError);
  });

  it("rejects a boolean, which is a different column type here", () => {
    expect(() => mysql(true, "int")).toThrow(ParameterError);
  });
});

// The one place where JS itself is the hazard: 2^63-1 and 2^64-1 are both
// beyond Number.MAX_SAFE_INTEGER, so a double cannot even hold the boundary,
// let alone tell it from the boundary plus one.
describe("bigint — the 64-bit boundary JS cannot represent", () => {
  const SIGNED_MAX = 9223372036854775807n;
  const SIGNED_MIN = -9223372036854775808n;
  const UNSIGNED_MAX = 18446744073709551615n;

  it("accepts a BigInt at the signed edges and gives it back unchanged", () => {
    expect(mysql(SIGNED_MAX, "bigint")).toBe(SIGNED_MAX);
    expect(mysql(SIGNED_MIN, "bigint")).toBe(SIGNED_MIN);
  });

  it("accepts a numeric string at the signed edge without rounding it", () => {
    const got = mysql("9223372036854775807", "bigint");
    // Number('9223372036854775807') is 9223372036854775808: an id one off from
    // the one the flow sent, which the server would store without complaint.
    expect(String(got)).toBe("9223372036854775807");
    expect(typeof got).not.toBe("number");
    expect(got).not.toBe(9223372036854776000);
  });

  it("rejects signed max + 1 as a BigInt and as a string", () => {
    expect(() => mysql(9223372036854775808n, "bigint")).toThrow(/outside bigint/);
    expect(() => mysql("9223372036854775808", "bigint")).toThrow(ParameterError);
    expect(() => mysql(-9223372036854775809n, "bigint")).toThrow(ParameterError);
  });

  it("accepts the unsigned edge losslessly", () => {
    expect(mysql(UNSIGNED_MAX, "bigint unsigned")).toBe(UNSIGNED_MAX);
    expect(String(mysql("18446744073709551615", "bigint unsigned"))).toBe("18446744073709551615");
  });

  it("rejects unsigned max + 1 as a BigInt and as a string", () => {
    expect(() => mysql(18446744073709551616n, "bigint unsigned")).toThrow(ParameterError);
    expect(() => mysql("18446744073709551616", "bigint unsigned")).toThrow(ParameterError);
  });

  it("rejects the signed maximum for an unsigned column only when negative", () => {
    expect(mysql(SIGNED_MAX, "bigint unsigned")).toBe(SIGNED_MAX);
    expect(() => mysql(-1n, "bigint unsigned")).toThrow(/outside bigint \(0 to/);
  });

  // Everything a flow does arithmetic with stays a number; only the values a
  // double would corrupt come back as BigInt.
  it("leaves a small value as the number it was", () => {
    expect(mysql(42, "bigint")).toBe(42);
    expect(mysql("42", "bigint")).toBe(42);
  });

  it("rejects a fraction and junk", () => {
    expect(() => mysql(1.5, "bigint")).toThrow(ParameterError);
    expect(() => mysql("9223372036854775807abc", "bigint")).toThrow(ParameterError);
  });
});

describe("year", () => {
  it("accepts the documented range and its edges", () => {
    expect(mysql(1901, "year")).toBe(1901);
    expect(mysql(2155, "year")).toBe(2155);
    expect(mysql("1999", "year")).toBe(1999);
  });

  it("rejects one past either edge", () => {
    expect(() => mysql(1900, "year")).toThrow(/outside year \(1901 to 2155\)/);
    expect(() => mysql(2156, "year")).toThrow(ParameterError);
  });

  // "YEAR ... in the range 1901 to 2155, and 0000" —
  // https://dev.mysql.com/doc/refman/8.4/en/year.html
  it("accepts the zero year, which is a legal YEAR value", () => {
    expect(mysql(0, "year")).toBe(0);
  });

  it("rejects a wrong-kind value", () => {
    expect(() => mysql("nineteen", "year")).toThrow(ParameterError);
  });
});

// ---------------------------------------------------------------------------
// Exact and approximate numerics.
// ---------------------------------------------------------------------------

describe("decimal", () => {
  it("accepts a value that fits the declared precision", () => {
    expect(mysql(123.45, "decimal(5,2)")).toBe(123.45);
    expect(mysql(-999.99, "decimal(5,2)")).toBe(-999.99);
    expect(mysql("123.45", "decimal(5,2)")).toBe("123.45");
  });

  it("rejects more digits before the point than the precision leaves", () => {
    expect(() => mysql(12345.6, "decimal(5,2)")).toThrow(/needs 5 digits before the point, decimal\(5,2\) allows 3/);
  });

  // Too many digits after the point is a rounding on MySQL, not an overflow,
  // so it is the server's business and deliberately not ours.
  it("leaves extra digits after the point to the server", () => {
    expect(mysql(1.23456, "decimal(5,2)")).toBe(1.23456);
  });

  it("rejects a declaration past M=65 or D=30", () => {
    expect(() => mysql(1, "decimal(66,2)")).toThrow(/precision of at most 65/);
    expect(() => mysql(1, "decimal(10,31)")).toThrow(/scale of at most 30/);
    expect(() => mysql(1, "decimal(10,-1)")).toThrow(/scale of at least 0/);
  });

  // "D ≤ M" — docs/column-types.md, MySQL row for DECIMAL(M,D). The
  // declaration is wrong on its own, so it has to fail whatever the value is;
  // today it only fails by accident, through a digit count against a negative
  // number of places.
  it("rejects a scale larger than the precision", () => {
    expect(() => mysql("1", "decimal(5,6)")).toThrow(/scale/);
    expect(() => mysql(1, "decimal(5,6)")).toThrow(ParameterError);
  });

  // A DECIMAL(65,30) holds 35 digits before the point and 30 after. No double
  // can carry that, so the digits have to be counted on the string the flow
  // sent, and the string has to survive the check unrounded.
  it("counts digits on a string too long for a double", () => {
    const wide = `${"1".repeat(35)}.${"2".repeat(30)}`;
    expect(mysql(wide, "decimal(65,30)")).toBe(wide);
    expect(() => mysql(`${"1".repeat(36)}.5`, "decimal(65,30)")).toThrow(/needs 36 digits before the point/);
  });

  it("does not turn a 40-digit string into a rounded double", () => {
    const wide = "1234567890123456789012345678901234567890";
    const got = mysql(wide, "decimal(65,0)");
    expect(String(got)).toBe(wide);
    expect(typeof got).not.toBe("number");
  });

  it("rejects a wrong-kind value", () => {
    expect(() => mysql("abc", "decimal(5,2)")).toThrow(ParameterError);
    expect(() => mysql({ amount: 1 }, "decimal(5,2)")).toThrow(ParameterError);
  });
});

describe("float", () => {
  // -3.402823466E+38 … 3.402823466E+38 —
  // https://dev.mysql.com/doc/refman/8.4/en/numeric-type-syntax.html
  it("accepts values inside the single-precision range", () => {
    expect(mysql(3.14, "float")).toBe(3.14);
    expect(mysql("3.14", "float")).toBe(3.14);
    expect(mysql(3.402823466e38, "float")).toBe(3.402823466e38);
    expect(mysql(-3.402823466e38, "float")).toBe(-3.402823466e38);
  });

  it("rejects a value past the single-precision range", () => {
    expect(() => mysql(1e39, "float")).toThrow(ParameterError);
    expect(() => mysql(-1e39, "float")).toThrow(ParameterError);
  });

  it("rejects junk and the non-finite doubles", () => {
    expect(() => mysql("abc", "float")).toThrow(ParameterError);
    expect(() => mysql(NaN, "float")).toThrow(ParameterError);
    expect(() => mysql(Infinity, "float")).toThrow(ParameterError);
  });
});

describe("double", () => {
  // ±1.7976931348623157E+308 — same page as FLOAT. Anything larger is already
  // Infinity in JS, so the edge is the largest finite double there is.
  it("accepts the widest double there is", () => {
    expect(mysql(1.7976931348623157e308, "double")).toBe(1.7976931348623157e308);
    expect(mysql(-1.7976931348623157e308, "double")).toBe(-1.7976931348623157e308);
    expect(mysql("2.5", "double")).toBe(2.5);
  });

  it("rejects what is no longer a number", () => {
    expect(() => mysql(Infinity, "double")).toThrow(ParameterError);
    expect(() => mysql("", "double")).toThrow(ParameterError);
    expect(() => mysql(true, "double")).toThrow(ParameterError);
  });
});

describe("bool", () => {
  it("accepts booleans and the words a flow arrives with", () => {
    expect(mysql(true, "bool")).toBe(true);
    expect(mysql("yes", "bool")).toBe(true);
    expect(mysql(0, "bool")).toBe(false);
  });

  it("rejects anything that is not one of the two answers", () => {
    expect(() => mysql(2, "bool")).toThrow(ParameterError);
    expect(() => mysql("maybe", "bool")).toThrow(ParameterError);
  });
});

// ---------------------------------------------------------------------------
// Strings. MySQL counts CHARACTERS for CHAR/VARCHAR/TEXT and BYTES for the
// binary family — see docs/column-types.md. Getting that backwards is the
// classic length-check bug, so the multi-byte cases pin it in both directions.
// ---------------------------------------------------------------------------

describe("varchar", () => {
  // The user's own sentence: "column x is varchar(25)".
  it("accepts up to the declared length and rejects one more", () => {
    expect(mysql("a".repeat(25), "varchar(25)")).toBe("a".repeat(25));
    expect(() => mysql("a".repeat(26), "varchar(25)")).toThrow(
      /expected at most 25 characters for varchar\(25\), got 26/,
    );
  });

  it("converts the scalars a flow carries", () => {
    expect(mysql(42, "varchar(25)")).toBe("42");
    expect(mysql("", "varchar(25)")).toBe("");
  });

  // 'ółć' is three characters and six UTF-8 bytes. MySQL's M counts characters,
  // so varchar(3) has to hold it.
  it("counts characters, not bytes", () => {
    expect(mysql("ółć", "varchar(3)")).toBe("ółć");
    expect(() => mysql("ółć", "varchar(2)")).toThrow(ParameterError);
  });

  // '🙈' is one code point, two UTF-16 units and four bytes. Only the first of
  // those three numbers is the right answer here.
  it("counts an astral character once", () => {
    expect(mysql("🙈", "varchar(1)")).toBe("🙈");
    expect(() => mysql("🙈🙈", "varchar(1)")).toThrow(ParameterError);
  });

  it("rejects a declaration past 65535", () => {
    expect(mysql("a", "varchar(65535)")).toBe("a");
    expect(() => mysql("a", "varchar(65536)")).toThrow(/varchar\(65536\) exceeds the maximum of 65535/);
  });

  it("rejects an object rather than storing [object Object]", () => {
    expect(() => mysql({ a: 1 }, "varchar(25)")).toThrow(ParameterError);
  });
});

describe("char", () => {
  it("accepts up to 255 characters and rejects one more", () => {
    expect(mysql("a".repeat(255), "char(255)")).toBe("a".repeat(255));
    expect(() => mysql("a".repeat(11), "char(10)")).toThrow(/at most 10 characters/);
  });

  it("rejects a declaration past 255", () => {
    expect(() => mysql("a", "char(256)")).toThrow(/char\(256\) exceeds the maximum of 255/);
  });

  it("counts characters here too", () => {
    expect(mysql("ółć", "char(3)")).toBe("ółć");
    expect(() => mysql("ółć", "char(2)")).toThrow(ParameterError);
  });

  it("rejects an array of objects element by element", () => {
    expect(() => mysql([{ a: 1 }], "char(10)")).toThrow(/Parameter :x\[0\]/);
  });
});

// TINYTEXT/TEXT/MEDIUMTEXT/LONGTEXT hold 255 / 65 535 / 16 777 215 /
// 4 294 967 295 characters (docs/column-types.md). The two big ones are never
// allocated here: what is checked is that a few hundred KB passes where it must
// and is refused where it must be.
describe("tinytext", () => {
  it("accepts 255 characters and rejects 256", () => {
    expect(mysql("a".repeat(255), "tinytext")).toBe("a".repeat(255));
    expect(() => mysql("a".repeat(256), "tinytext")).toThrow(/at most 255 characters/);
  });

  // TEXT types take an optional M, and MySQL then picks the smallest type that
  // fits it — so tinytext(300) is a contradiction, not a narrowing.
  // The manual's TEXT[(M)] syntax covers TEXT and BLOB only: the server answers
  // `tinytext(100)` with a syntax error, which the integration probe caught.
  it("takes no declared length at all", () => {
    expect(() => mysql("a", "tinytext(100)")).toThrow(/takes no argument/);
  });

  it("rejects a wrong-kind value", () => {
    expect(() => mysql({ a: 1 }, "tinytext")).toThrow(ParameterError);
  });
});

describe("text", () => {
  it("accepts 65535 characters and rejects 65536", () => {
    expect(mysql("a".repeat(65535), "text")).toHaveLength(65535);
    expect(() => mysql("a".repeat(65536), "text")).toThrow(/at most 65535 characters/);
  });

  it("honours an optional declared length", () => {
    expect(() => mysql("a".repeat(11), "text(10)")).toThrow(/at most 10 characters/);
  });
});

describe("mediumtext", () => {
  it("accepts what text would refuse", () => {
    const big = "a".repeat(200_000);
    expect(mysql(big, "mediumtext")).toHaveLength(200_000);
    expect(() => mysql(big, "text")).toThrow(ParameterError);
  });

  it("takes no declared length — only TEXT and BLOB do", () => {
    expect(() => mysql("a", "mediumtext(10)")).toThrow(/takes no argument/);
  });
});

describe("longtext", () => {
  it("accepts a few hundred KB", () => {
    expect(mysql("a".repeat(300_000), "longtext")).toHaveLength(300_000);
  });

  // The 4 GB ceiling is real but untestable by allocation; the declaration is
  // where it can be checked cheaply.
  it("takes no declared length — only TEXT and BLOB do", () => {
    expect(() => mysql("a", "longtext(10)")).toThrow(/takes no argument/);
  });
});

// ---------------------------------------------------------------------------
// Binary. Here M counts BYTES, and the same 'ółć' that fits varchar(3) needs
// six of them.
// ---------------------------------------------------------------------------

describe("binary", () => {
  it("counts bytes, not characters", () => {
    expect(mysql(Buffer.from("ółć"), "binary(6)")).toEqual(Buffer.from("ółć"));
    expect(() => mysql(Buffer.from("ółć"), "binary(5)")).toThrow(/expected at most 5 bytes for binary\(5\), got 6/);
  });

  it("spends four bytes on one astral character", () => {
    expect(mysql(Buffer.from("🙈"), "binary(4)")).toEqual(Buffer.from("🙈"));
    expect(() => mysql(Buffer.from("🙈"), "binary(3)")).toThrow(ParameterError);
  });

  it("accepts a Uint8Array and rejects a number", () => {
    expect(mysql(new Uint8Array([1, 2]), "binary(2)")).toEqual(Buffer.from([1, 2]));
    expect(() => mysql(5, "binary(2)")).toThrow(ParameterError);
  });

  it("rejects a declaration past 255", () => {
    expect(() => mysql(Buffer.from("a"), "binary(256)")).toThrow(/exceeds the maximum of 255/);
  });
});

describe("varbinary", () => {
  it("accepts up to the declared length in bytes", () => {
    expect(mysql(Buffer.alloc(10), "varbinary(10)")).toHaveLength(10);
    expect(() => mysql(Buffer.alloc(11), "varbinary(10)")).toThrow(/at most 10 bytes/);
  });

  it("rejects a declaration past 65535", () => {
    expect(mysql(Buffer.from("a"), "varbinary(65535)")).toEqual(Buffer.from("a"));
    expect(() => mysql(Buffer.from("a"), "varbinary(65536)")).toThrow(/exceeds the maximum of 65535/);
  });
});

describe("tinyblob", () => {
  it("accepts 255 bytes and rejects 256", () => {
    expect(mysql(Buffer.alloc(255), "tinyblob")).toHaveLength(255);
    expect(() => mysql(Buffer.alloc(256), "tinyblob")).toThrow(/at most 255 bytes/);
  });

  // Six bytes of text, not three characters: the blob family never counts
  // characters.
  it("measures a buffer in bytes against the type ceiling", () => {
    expect(mysql(Buffer.from("ółć"), "tinyblob")).toEqual(Buffer.from("ółć"));
    expect(() => mysql(Buffer.alloc(256), "tinyblob")).toThrow(/at most 255 bytes/);
    expect(() => mysql(Buffer.from("x"), "tinyblob(5)")).toThrow(/takes no argument/);
  });
});

describe("blob", () => {
  it("accepts 65535 bytes and rejects 65536", () => {
    expect(mysql(Buffer.alloc(65535), "blob")).toHaveLength(65535);
    expect(() => mysql(Buffer.alloc(65536), "blob")).toThrow(/at most 65535 bytes/);
  });

  it("rejects a number", () => {
    expect(() => mysql(7, "blob")).toThrow(ParameterError);
  });
});

describe("mediumblob", () => {
  it("accepts what blob would refuse", () => {
    expect(mysql(Buffer.alloc(200_000), "mediumblob")).toHaveLength(200_000);
    expect(() => mysql(Buffer.alloc(200_000), "blob")).toThrow(ParameterError);
  });

  it("takes no declared length — only TEXT and BLOB do", () => {
    expect(() => mysql("a", "mediumblob(10)")).toThrow(/takes no argument/);
  });
});

describe("longblob", () => {
  it("accepts a few hundred KB", () => {
    expect(mysql(Buffer.alloc(300_000), "longblob")).toHaveLength(300_000);
  });

  it("takes no declared length — only TEXT and BLOB do", () => {
    expect(() => mysql("a", "longblob(10)")).toThrow(/takes no argument/);
  });
});

// ---------------------------------------------------------------------------
// ENUM and SET. The permitted members live in the table definition, which we
// never see, so what is checkable is the SHAPE of the value: one string for an
// ENUM, a comma-separated list for a SET.
// ---------------------------------------------------------------------------

describe("enum", () => {
  it("accepts a single string", () => {
    expect(mysql("medium", "enum")).toBe("medium");
    expect(mysql("", "enum")).toBe("");
  });

  // Unlike SET members, an ENUM member may contain a comma — nothing is
  // delimited, so nothing may be split.
  it("leaves a comma inside the value alone", () => {
    expect(mysql("one, two", "enum")).toBe("one, two");
  });

  // M <= 255 for an individual ENUM element —
  // https://dev.mysql.com/doc/refman/8.4/en/string-type-syntax.html
  it("rejects a value longer than a member may be", () => {
    expect(mysql("a".repeat(255), "enum")).toHaveLength(255);
    expect(() => mysql("a".repeat(256), "enum")).toThrow(/at most 255 characters/);
  });

  it("rejects an object", () => {
    expect(() => mysql({ size: "medium" }, "enum")).toThrow(ParameterError);
  });

  // An ENUM is a scalar, so a list of them is a spread parameter and each
  // element is checked on its own — the opposite of SET below.
  it("treats an array as a spread list of separate values", () => {
    expect(mysql(["small", "large"], "enum")).toEqual(["small", "large"]);
  });
});

describe("set", () => {
  it("accepts a comma-separated string", () => {
    expect(mysql("read,write", "set")).toBe("read,write");
    expect(mysql("read", "set")).toBe("read");
    expect(mysql("", "set")).toBe("");
  });

  // A SET value is a list, so an array is the value itself rather than a spread
  // parameter — the same exception json already makes.
  it("joins a list of strings into the value MySQL expects", () => {
    expect(mysql(["read", "write"], "set")).toBe("read,write");
    expect(mysql([], "set")).toBe("");
  });

  // "SET member values should not themselves contain commas" —
  // https://dev.mysql.com/doc/refman/8.4/en/set.html
  it("rejects a member containing a comma", () => {
    expect(() => mysql(["read,write", "admin"], "set")).toThrow(ParameterError);
  });

  // A SET column has at most 64 distinct members, so a value naming 65 of them
  // cannot be right whatever the column holds.
  it("rejects more members than a SET column can have", () => {
    const members = Array.from({ length: 64 }, (_, i) => `m${i}`);
    expect(mysql(members, "set")).toBe(members.join(","));
    expect(() => mysql([...members, "m64"], "set")).toThrow(ParameterError);
  });

  it("rejects a member that is not a string", () => {
    expect(() => mysql([{ a: 1 }], "set")).toThrow(ParameterError);
  });

  it("rejects a member longer than 255 characters", () => {
    expect(() => mysql(["a".repeat(256)], "set")).toThrow(/255/);
  });
});

// ---------------------------------------------------------------------------
// Dates. Three types, three different ranges, and TIMESTAMP's is the trap: a
// flow storing a renewal date two decades out is inside DATETIME and outside
// TIMESTAMP. Boundaries are given in UTC because that is how MySQL defines
// TIMESTAMP's, and the rejected cases sit far enough past the edge to be wrong
// in any zone.
// ---------------------------------------------------------------------------

describe("date", () => {
  it("accepts the range 1000-01-01 to 9999-12-31", () => {
    expect(mysql("1000-01-01T00:00:00Z", "date")).toEqual(new Date("1000-01-01T00:00:00Z"));
    expect(mysql("9999-12-31T23:59:59Z", "date")).toEqual(new Date("9999-12-31T23:59:59Z"));
    const now = new Date();
    expect(mysql(now, "date")).toBe(now);
  });

  it("rejects a year before 1000 or after 9999", () => {
    expect(() => mysql("0999-12-31T00:00:00Z", "date")).toThrow(ParameterError);
    expect(() => mysql("10000-01-01T00:00:00Z", "date")).toThrow(ParameterError);
  });

  it("rejects an Invalid Date rather than passing NaN on", () => {
    expect(() => mysql(new Date("nope"), "date")).toThrow(/expected a valid date/);
    expect(() => mysql("not a date", "date")).toThrow(ParameterError);
  });

  // A JS Date runs to ±8.64e15 ms, which is the year 275760 — five orders of
  // magnitude past what MySQL will take.
  it("rejects the far end of the JS Date range", () => {
    expect(() => mysql(new Date(8.64e15), "date")).toThrow(ParameterError);
    expect(() => mysql(8.64e15 + 1, "date")).toThrow(ParameterError);
  });

  it("rejects an object", () => {
    expect(() => mysql({ year: 2026 }, "date")).toThrow(ParameterError);
  });
});

describe("datetime", () => {
  it("accepts the range 1000-01-01 to 9999-12-31", () => {
    expect(mysql("1000-01-01T00:00:00Z", "datetime")).toEqual(new Date("1000-01-01T00:00:00Z"));
    expect(mysql("9999-12-31T23:59:59Z", "datetime")).toEqual(new Date("9999-12-31T23:59:59Z"));
  });

  it("rejects a year outside it", () => {
    expect(() => mysql("0999-12-31T00:00:00Z", "datetime")).toThrow(ParameterError);
    expect(() => mysql("10000-01-01T00:00:00Z", "datetime")).toThrow(ParameterError);
  });

  it("accepts a fractional seconds precision of 0 to 6 and no more", () => {
    expect(mysql("2026-08-07T10:00:00Z", "datetime(0)")).toEqual(new Date("2026-08-07T10:00:00Z"));
    expect(mysql("2026-08-07T10:00:00Z", "datetime(6)")).toEqual(new Date("2026-08-07T10:00:00Z"));
    expect(() => mysql("2026-08-07T10:00:00Z", "datetime(7)")).toThrow(/precision of at most 6/);
  });

  it("rejects an Invalid Date", () => {
    expect(() => mysql(new Date("nope"), "datetime")).toThrow(ParameterError);
  });
});

describe("timestamp", () => {
  it("accepts the 32-bit epoch window and its exact edges", () => {
    expect(mysql("1970-01-01T00:00:01Z", "timestamp")).toEqual(new Date("1970-01-01T00:00:01Z"));
    expect(mysql("2038-01-19T03:14:07Z", "timestamp")).toEqual(new Date("2038-01-19T03:14:07Z"));
  });

  it("rejects one second past either edge", () => {
    expect(() => mysql("2038-01-19T03:14:08Z", "timestamp")).toThrow(ParameterError);
    expect(() => mysql("1970-01-01T00:00:00Z", "timestamp")).toThrow(ParameterError);
  });

  // The reason this type gets its own range instead of DATETIME's: a flow
  // storing a date a few decades out looks fine everywhere until the insert.
  it("rejects a future date DATETIME would have taken", () => {
    expect(() => mysql("2039-01-01T00:00:00Z", "timestamp")).toThrow(ParameterError);
    expect(mysql("2039-01-01T00:00:00Z", "datetime")).toEqual(new Date("2039-01-01T00:00:00Z"));
  });

  it("holds the same 0 to 6 precision", () => {
    expect(mysql("2026-08-07T10:00:00Z", "timestamp(6)")).toEqual(new Date("2026-08-07T10:00:00Z"));
    expect(() => mysql("2026-08-07T10:00:00Z", "timestamp(7)")).toThrow(/precision of at most 6/);
  });

  it("rejects junk", () => {
    expect(() => mysql("whenever", "timestamp")).toThrow(ParameterError);
  });
});

// TIME is a duration, not an instant: '838:59:59' is a legal value and not a
// clock reading, so a Date can never be the right shape for it.
// https://dev.mysql.com/doc/refman/8.4/en/time.html
describe("time", () => {
  it("accepts a clock string and gives it back unchanged", () => {
    expect(mysql("12:30:00", "time")).toBe("12:30:00");
    expect(mysql("00:00:00", "time")).toBe("00:00:00");
    expect(mysql("12:30:00.123456", "time")).toBe("12:30:00.123456");
  });

  it("accepts the documented -838:59:59 to 838:59:59 range", () => {
    expect(mysql("838:59:59", "time")).toBe("838:59:59");
    expect(mysql("-838:59:59", "time")).toBe("-838:59:59");
  });

  it("rejects one second past the range", () => {
    expect(() => mysql("839:00:00", "time")).toThrow(ParameterError);
    expect(() => mysql("-839:00:00", "time")).toThrow(ParameterError);
  });

  it("rejects an impossible clock and a wrong-kind value", () => {
    expect(() => mysql("12:60:00", "time")).toThrow(ParameterError);
    expect(() => mysql("noon", "time")).toThrow(ParameterError);
    expect(() => mysql({ h: 12 }, "time")).toThrow(ParameterError);
  });

  it("holds the same 0 to 6 precision", () => {
    expect(mysql("12:30:00", "time(6)")).toBe("12:30:00");
    expect(() => mysql("12:30:00", "time(7)")).toThrow(/precision of at most 6/);
  });
});

// ---------------------------------------------------------------------------
// JSON.
// ---------------------------------------------------------------------------

describe("json", () => {
  it("passes objects and arrays through and parses a string", () => {
    expect(mysql({ a: 1 }, "json")).toEqual({ a: 1 });
    expect(mysql(["a", "b"], "json")).toEqual(["a", "b"]);
    expect(mysql('{"a":1}', "json")).toEqual({ a: 1 });
  });

  it("rejects text that is not JSON", () => {
    expect(() => mysql("{nope", "json")).toThrow(/expected valid JSON/);
  });
});

// ---------------------------------------------------------------------------
// The 'other' category.
// ---------------------------------------------------------------------------

// BIT is the one 'other' type with a syntax simple enough to check: zeros and
// ones, at most M of them, M itself 1 to 64.
// https://dev.mysql.com/doc/refman/8.4/en/bit-type.html
describe("bit", () => {
  it("accepts a bit string up to the declared width", () => {
    expect(mysql("0101", "bit(4)")).toBe("0101");
    expect(mysql("1111", "bit(4)")).toBe("1111");
    expect(mysql("1", "bit(1)")).toBe("1");
    expect(mysql("1".repeat(64), "bit(64)")).toHaveLength(64);
  });

  // Shorter is fine — MySQL pads on the left with zeros.
  it("accepts fewer bits than the width", () => {
    expect(mysql("101", "bit(6)")).toBe("101");
  });

  it("rejects one bit too many", () => {
    expect(() => mysql("11111", "bit(4)")).toThrow(ParameterError);
    expect(() => mysql("1".repeat(65), "bit(64)")).toThrow(ParameterError);
  });

  it("rejects a digit that is not 0 or 1", () => {
    expect(() => mysql("1102", "bit(4)")).toThrow(ParameterError);
    expect(() => mysql("abc", "bit(4)")).toThrow(ParameterError);
  });

  it("rejects a declaration past M=64", () => {
    expect(() => mysql("1", "bit(65)")).toThrow(/exceeds the maximum of 64/);
  });

  it("rejects an object", () => {
    expect(() => mysql({ bits: 1 }, "bit(4)")).toThrow(ParameterError);
  });
});

// The spatial types pass through untouched, deliberately: checking them would
// mean a WKT/WKB parser, and a half-right one would reject geometry the server
// accepts. The driver sends the value and the server has the last word.
describe("geometry, point, linestring and polygon — pass-through", () => {
  const shapes = {
    geometry: "GEOMETRYCOLLECTION(POINT(1 1))",
    point: "POINT(15 20)",
    linestring: "LINESTRING(0 0,10 10,20 25)",
    polygon: "POLYGON((0 0,10 0,10 10,0 10,0 0))",
  };

  for (const [type, wkt] of Object.entries(shapes)) {
    it(`leaves a ${type} value exactly as it arrived`, () => {
      expect(mysql(wkt, type)).toBe(wkt);
      // Not even the obviously wrong shape is rejected — that is the deal.
      expect(mysql("nonsense", type)).toBe("nonsense");
      const buffer = Buffer.from([1, 2, 3]);
      expect(mysql(buffer, type)).toBe(buffer);
    });
  }
});

describe("geometry collections — the server parses them", () => {
  it("names every collection type, GEOMCOLLECTION included", () => {
    for (const type of ["multipoint", "multilinestring", "multipolygon", "geometrycollection", "geomcollection"]) {
      expect(mysql("MULTIPOINT(0 0,1 1)", type), type).toBe("MULTIPOINT(0 0,1 1)");
    }
  });
});

describe("vector(n) — MySQL 9", () => {
  it("takes an array of numbers, a typed array or its JSON text", () => {
    expect(mysql([1, 2.5, -3], "vector(3)")).toEqual([1, 2.5, -3]);
    expect(mysql("[1,2]", "vector")).toEqual([1, 2]);
  });

  it("needs exactly n numbers when n is declared, and at most 16383", () => {
    expect(() => mysql([1, 2], "vector(3)")).toThrow(/exactly 3 numbers, got 2/);
    expect(() => mysql(new Array(16384).fill(0), "vector")).toThrow(/at most 16383/);
  });

  it("refuses a value a float32 cannot hold", () => {
    expect(() => mysql([3.5e38], "vector")).toThrow(/larger than a vector element can hold/);
    expect(() => mysql([NaN], "vector")).toThrow(/expected a finite number, got NaN/);
  });
});

describe("TIMESTAMP and DATETIME round a fraction they have no room for", () => {
  // dev.mysql.com/doc/refman/9.7/en/fractional-seconds.html — rounded, not
  // truncated, so 03:14:07.6 into TIMESTAMP(0) is 03:14:08: past the end.
  it("checks the value the column will store", () => {
    expect(() => mysql("2038-01-19T03:14:07.6Z", "timestamp")).toThrow(/stored rounded as 2038-01-19T03:14:08.000Z/);
    expect(mysql("2038-01-19T03:14:07.6Z", "timestamp(1)")).toBeInstanceOf(Date);
    expect(() => mysql("9999-12-31T23:59:59.9Z", "datetime")).toThrow(ParameterError);
    expect(mysql("9999-12-31T23:59:59.9Z", "datetime(1)")).toBeInstanceOf(Date);
  });
});
