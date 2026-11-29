import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { coerceParam } = require("../../../lib/params.js");
const { ParameterError } = require("../../../lib/errors.js");
const { typesFor } = require("../../../lib/sql/types.js");

/**
 * Value validation for every column type the product `oracle` offers.
 *
 * The user's sentence is "column x is varchar2(25)" — from that one declaration
 * we owe them an answer before the value leaves Node-RED, for every type the
 * picker lists. Each limit below is traceable to docs/column-types.md or to
 * Oracle's Table 2-1 and the sections around it:
 * https://docs.oracle.com/en/database/oracle/oracle-database/23/sqlrf/Data-Types.html
 *
 * Oracle is the awkward one on purpose. Three of its types cannot survive a
 * round trip through a JS double (NUMBER(38), INTEGER, TIMESTAMP(9)), and its
 * length semantics are the only ones in the catalogue that change with the
 * declaration rather than with the type.
 */

const ok = (value, type) => coerceParam("x", value, type, "oracle");
const bad = (value, type) => () => coerceParam("x", value, type, "oracle");

// 3 characters, 6 UTF-8 bytes. Which number a check uses is the whole
// difference between a correct VARCHAR2(4) and a wrong one.
const POLISH = "ółć";
// 1 code point, 4 UTF-8 bytes, 2 UTF-16 units — the value that tells the three
// counting units apart, which POLISH cannot.
const MONKEY = "🙈";

describe("oracle varchar2 — bytes by default, characters when the declaration says so", () => {
  it("accepts what fits and rejects the byte over", () => {
    expect(ok("abc", "varchar2(25)")).toBe("abc");
    expect(ok("a".repeat(25), "varchar2(25)")).toBe("a".repeat(25));
    expect(bad("a".repeat(26), "varchar2(25)")).toThrow(ParameterError);
  });

  it("counts BYTES with no keyword, so three characters can overflow VARCHAR2(4)", () => {
    expect(ok(POLISH, "varchar2(6)")).toBe(POLISH);
    expect(bad(POLISH, "varchar2(5)")).toThrow(/at most 5 bytes/);
    expect(ok(MONKEY, "varchar2(4)")).toBe(MONKEY);
    expect(bad(MONKEY, "varchar2(3)")).toThrow(/at most 3 bytes/);
  });

  it("counts CHARACTERS when the declaration says CHAR", () => {
    expect(ok(POLISH, "varchar2(3 char)")).toBe(POLISH);
    expect(bad(POLISH, "varchar2(2 char)")).toThrow(/at most 2 characters/);
    // One code point, not the two UTF-16 units JS would report from .length.
    expect(ok(MONKEY, "varchar2(1 char)")).toBe(MONKEY);
  });

  it("counts bytes when the declaration says BYTE, whatever the default were", () => {
    expect(ok(MONKEY, "varchar2(4 byte)")).toBe(MONKEY);
    expect(bad(MONKEY, "varchar2(3 byte)")).toThrow(/at most 3 bytes/);
  });

  it("rejects a declared length no Oracle database could have", () => {
    // 32767 is the EXTENDED ceiling; 4000 is what a STANDARD database gives.
    // We hold the looser one — rejecting a legal EXTENDED column would be worse
    // than letting the server answer for its own MAX_STRING_SIZE.
    expect(ok("a", "varchar2(32767)")).toBe("a");
    expect(bad("a", "varchar2(32768)")).toThrow(/exceeds the maximum of 32767/);
    expect(bad("a", "varchar2(40000)")).toThrow(/exceeds the maximum of 32767/);
  });

  it("keeps the empty string as an empty string", () => {
    // Oracle stores '' as NULL — the contract suite pins that at the database.
    // Here it stays '': turning it into null in our layer would mean a flow
    // that sent '' and a flow that sent null become indistinguishable before
    // anything Oracle-specific has happened, and the coercion would be ours
    // rather than the database's. Let Oracle do its own conversion.
    expect(ok("", "varchar2(25)")).toBe("");
  });

  it("rejects an object rather than binding [object Object]", () => {
    expect(bad({ a: 1 }, "varchar2(25)")).toThrow(ParameterError);
  });

  it("treats the alias `varchar` as VARCHAR2, byte semantics and all", () => {
    // Everywhere else in the catalogue `varchar` counts characters. On Oracle
    // it is a spelling of VARCHAR2 and counts bytes.
    expect(bad(POLISH, "varchar(5)")).toThrow(/at most 5 bytes/);
  });
});

describe("oracle nvarchar2 and nchar — characters, never bytes", () => {
  it("counts characters for nvarchar2", () => {
    expect(ok(POLISH, "nvarchar2(3)")).toBe(POLISH);
    expect(bad(POLISH, "nvarchar2(2)")).toThrow(/at most 2 characters/);
    expect(ok(MONKEY, "nvarchar2(1)")).toBe(MONKEY);
  });

  it("counts characters for nchar", () => {
    expect(ok(POLISH, "nchar(3)")).toBe(POLISH);
    expect(bad(POLISH, "nchar(2)")).toThrow(/at most 2 characters/);
  });

  it("lets nvarchar2 be declared as wide as an EXTENDED UTF8 database allows", () => {
    // Table 2-1 gives four ceilings for NVARCHAR2 depending on MAX_STRING_SIZE
    // and the national character set: 2000, 4000, 16383, 32767. The same
    // argument as VARCHAR2 applies — hold the loosest, let the server refuse
    // the rest.
    expect(ok("a", "nvarchar2(32767)")).toBe("a");
    expect(bad("a", "nvarchar2(32768)")).toThrow(/exceeds the maximum/);
  });

  it("caps nchar at 2000, which no MAX_STRING_SIZE raises", () => {
    expect(ok("a", "nchar(2000)")).toBe("a");
    expect(bad("a", "nchar(2001)")).toThrow(/exceeds the maximum of 2000/);
  });

  it("rejects an object", () => {
    expect(bad({}, "nvarchar2(10)")).toThrow(ParameterError);
  });
});

describe("oracle char — bytes, and a 2000 ceiling extended data types do not lift", () => {
  it("accepts what fits and rejects the byte over", () => {
    expect(ok("abc", "char(3)")).toBe("abc");
    expect(bad("abcd", "char(3)")).toThrow(/at most 3 bytes/);
  });

  it("counts bytes by default and characters with the CHAR keyword", () => {
    expect(ok(POLISH, "char(6)")).toBe(POLISH);
    expect(bad(POLISH, "char(5)")).toThrow(/at most 5 bytes/);
    expect(ok(POLISH, "char(3 char)")).toBe(POLISH);
  });

  it("rejects a declared length above 2000", () => {
    expect(ok("a", "char(2000)")).toBe("a");
    expect(bad("a", "char(2001)")).toThrow(/exceeds the maximum of 2000/);
    expect(bad("a", "char(3000)")).toThrow(/exceeds the maximum of 2000/);
  });

  it("rejects an array", () => {
    // An array is a spread parameter's value, so each element is checked; an
    // element that is itself an object still has to fail.
    expect(bad([{ a: 1 }], "char(10)")).toThrow(ParameterError);
  });
});

describe("oracle number — 38 digits is more than a JS double can hold", () => {
  const D38 = "12345678901234567890123456789012345678";

  it("accepts a value inside the declared precision", () => {
    expect(ok(1234, "number(10,2)")).toBe(1234);
    expect(ok(12345678, "number(10,2)")).toBe(12345678);
    expect(ok(-12345678, "number(10,2)")).toBe(-12345678);
  });

  it("rejects more digits than the precision leaves room for", () => {
    expect(bad(123456789, "number(10,2)")).toThrow(/needs 9 digits before the point/);
  });

  it("carries a 38-digit value through as a string without rounding it", () => {
    // 10^38 needs 127 bits. Routing it through a double loses the last 21
    // digits silently, which is the one outcome a type check must not produce:
    // the flow would insert a plausible wrong number.
    const got = ok(D38, "number(38)");
    expect(String(got)).toBe(D38);
    expect(typeof got).not.toBe("number");
  });

  it("counts the digits of a string value rather than giving up on it", () => {
    // The digit count has to happen on the text. Number(D38) is already lossy
    // by the time any comparison could run.
    expect(bad(`9${D38}`, "number(38)")).toThrow(/digits before the point/);
    expect(bad(D38, "number(37)")).toThrow(/digits before the point/);
  });

  it("accepts precision 38 and rejects 39", () => {
    expect(ok(1, "number(38)")).toBe(1);
    expect(bad(1, "number(39)")).toThrow(/precision of at most 38/);
  });

  it("accepts a negative scale down to -84 and rejects -85", () => {
    // A negative scale rounds left of the point: NUMBER(5,-2) holds 7 digits.
    expect(ok(1234567, "number(5,-2)")).toBe(1234567);
    expect(bad(12345678, "number(5,-2)")).toThrow(/digits before the point/);
    expect(ok(1, "number(38,-84)")).toBe(1);
    expect(bad(1, "number(38,-85)")).toThrow(/scale of at least -84/);
  });

  it("accepts scale 127 and rejects 128", () => {
    // With s greater than p the column holds fractions only — NUMBER(38,127)
    // reaches 10^-89 at its largest, so 1 is genuinely out of range and it is
    // the declaration, not the value, that this case is about.
    expect(ok(1e-100, "number(38,127)")).toBe(1e-100);
    expect(bad(1, "number(38,127)")).toThrow(ParameterError);
    expect(bad(1, "number(38,128)")).toThrow(/scale of at most 127/);
  });

  it("does not let exponent notation walk past the precision", () => {
    // 1e25 is 26 digits before the point however JS chose to print it. The
    // digit count cannot give up the moment toString() reaches for an 'e'.
    expect(bad(1e25, "number(5)")).toThrow(ParameterError);
  });

  it("holds an undeclared NUMBER to its documented magnitude", () => {
    // "absolute values from 1.0 x 10^-130 to but not including 1.0 x 10^126".
    expect(ok(1e125, "number")).toBe(1e125);
    expect(bad(1e126, "number")).toThrow(ParameterError);
  });

  it("rejects a value that is not a number at all", () => {
    expect(bad("abc", "number(10,2)")).toThrow(/expected a number/);
    expect(bad(NaN, "number")).toThrow(ParameterError);
    expect(bad(Infinity, "number")).toThrow(ParameterError);
  });

  it("answers to dec, decimal and numeric as well", () => {
    for (const alias of ["dec(38)", "decimal(38)", "numeric(38)"]) {
      expect(bad("abc", alias), alias).toThrow(/expected a number/);
    }
  });
});

describe("oracle float — p is BINARY digits, which is not a decimal digit count", () => {
  it("accepts a declared precision up to 126 and rejects 127", () => {
    expect(ok(1.5, "float(126)")).toBe(1.5);
    expect(ok(1.5, "float(1)")).toBe(1.5);
    expect(bad(1.5, "float(127)")).toThrow(/precision of at most 126/);
  });

  it("does not read the binary precision as a number of decimal digits", () => {
    // FLOAT(1) is one *bit* of mantissa, not one decimal digit — 126 binary is
    // roughly 38 decimal. Counting decimal digits against p would reject
    // values Oracle stores happily, so p only bounds the declaration.
    expect(ok(12345, "float(1)")).toBe(12345);
    expect(ok(123456789012, "float(10)")).toBe(123456789012);
  });

  it("rejects a value that is not a number", () => {
    expect(bad("abc", "float(63)")).toThrow(/expected a number/);
  });
});

describe("oracle binary_float and binary_double — real IEEE ranges", () => {
  it("accepts a binary_float inside the single-precision range", () => {
    // Table 2-3: max positive finite 3.40282E+38F, min positive finite
    // 1.17549E-38F.
    expect(ok(3.40282e38, "binary_float")).toBe(3.40282e38);
    expect(ok(-3.40282e38, "binary_float")).toBe(-3.40282e38);
    expect(ok(1.17549e-38, "binary_float")).toBe(1.17549e-38);
    expect(ok(0, "binary_float")).toBe(0);
  });

  it("rejects a binary_float a double would carry but a float cannot", () => {
    // This is the case only a range check can catch: 1e39 is an ordinary JS
    // number, so nothing else in the stack has a reason to complain.
    expect(bad(1e39, "binary_float")).toThrow(ParameterError);
    expect(bad(-1e39, "binary_float")).toThrow(ParameterError);
  });

  it("accepts a binary_double up to the double-precision maximum", () => {
    expect(ok(1.79769313486231e308, "binary_double")).toBe(1.79769313486231e308);
    expect(ok(2.2250748585072e-308, "binary_double")).toBe(2.2250748585072e-308);
  });

  it("rejects an overflowed binary_double rather than binding Infinity", () => {
    expect(bad("1e309", "binary_double")).toThrow(ParameterError);
    expect(bad(Infinity, "binary_double")).toThrow(ParameterError);
  });

  it("rejects a value that is not a number", () => {
    expect(bad("abc", "binary_float")).toThrow(/expected a number/);
    expect(bad({}, "binary_double")).toThrow(ParameterError);
  });
});

describe("oracle integer — NUMBER(38) underneath, far wider than a JS safe integer", () => {
  // ANSI INTEGER, INT and SMALLINT all become NUMBER(38) on Oracle:
  // Table 2-6, ANSI Data Types Converted to Oracle Data Types.
  const I38 = "99999999999999999999999999999999999999";

  it("accepts the ordinary cases", () => {
    expect(ok(42, "integer")).toBe(42);
    expect(ok("7", "integer")).toBe(7);
    expect(ok(-2147483648, "integer")).toBe(-2147483648);
  });

  it("accepts a BigInt beyond 2^53 without turning it into a double", () => {
    const big = 12345678901234567890n;
    const got = ok(big, "integer");
    expect(String(got)).toBe("12345678901234567890");
    // Number(12345678901234567890n) is 12345678901234567000 — the assertion
    // above is the one that catches it, this one says why.
    expect(got).not.toBe(12345678901234567000);
  });

  it("accepts a 38-digit numeric string losslessly", () => {
    const got = ok(I38, "integer");
    expect(String(got)).toBe(I38);
    expect(typeof got).not.toBe("number");
  });

  it("rejects the 39th digit, because NUMBER(38) is the real ceiling", () => {
    expect(bad(`9${I38}`, "integer")).toThrow(ParameterError);
  });

  it("rejects a fraction and a non-number", () => {
    expect(bad(4.5, "integer")).toThrow(/expected an integer/);
    expect(bad("abc", "integer")).toThrow(ParameterError);
  });

  it("gives int and smallint the same width, because Oracle does", () => {
    // SMALLINT is not 16 bits here. A flow moved over from PostgreSQL would be
    // wrong in the other direction, so this is worth pinning.
    expect(ok(100000, "smallint")).toBe(100000);
    expect(ok(100000, "int")).toBe(100000);
  });
});

describe("oracle date — 4712 BC to 9999 AD, and JS Date is narrower in one direction", () => {
  it("accepts a Date, an ISO string and an epoch number", () => {
    const when = new Date("2026-08-07T10:00:00.000Z");
    expect(ok(when, "date")).toBe(when);
    expect(ok("2026-08-07T10:00:00.000Z", "date")).toEqual(when);
    expect(ok(when.getTime(), "date")).toEqual(when);
  });

  it("accepts the documented boundaries", () => {
    expect(ok(new Date("9999-12-31T23:59:59.999Z"), "date")).toBeInstanceOf(Date);
    // 1 January 4712 BC. There is no year zero, so in ISO's astronomical
    // numbering — the one a Date uses — that is year -4711.
    expect(ok(new Date("-004711-01-01T00:00:00.000Z"), "date")).toBeInstanceOf(Date);
    expect(bad(new Date("-004712-12-31T00:00:00.000Z"), "date")).toThrow(ParameterError);
  });

  it("rejects the year past each end", () => {
    // A JS Date reaches year 275760; Oracle stops at 9999. Nothing but our own
    // check stands between the two.
    expect(bad(new Date("+010000-01-01T00:00:00.000Z"), "date")).toThrow(ParameterError);
    expect(bad(new Date("-009999-01-01T00:00:00.000Z"), "date")).toThrow(ParameterError);
  });

  it("rejects the extremes of the JS time line", () => {
    // ±8.64e15 ms is where a Date stops being a Date. The upper one is a valid
    // Date in year 275760 and must fail on Oracle's range; one millisecond
    // further it is an Invalid Date and must fail as that.
    expect(bad(new Date(8.64e15), "date")).toThrow(ParameterError);
    expect(bad(new Date(8.64e15 + 1), "date")).toThrow(/expected a valid date/);
  });

  it("rejects an Invalid Date instead of passing NaN to the driver", () => {
    expect(bad(new Date("nope"), "date")).toThrow(/expected a valid date/);
    expect(bad("not a date", "date")).toThrow(ParameterError);
    expect(bad({}, "date")).toThrow(ParameterError);
  });
});

describe("oracle timestamp — fractional precision 0 to 9, and JS stops at 3", () => {
  for (const type of ["timestamp", "timestamp with time zone", "timestamp with local time zone"]) {
    it(`accepts a declared precision 0 to 9 and rejects 10 for ${type}`, () => {
      expect(ok(new Date("2026-08-07T10:00:00.000Z"), `${type}(0)`)).toBeInstanceOf(Date);
      expect(ok(new Date("2026-08-07T10:00:00.000Z"), `${type}(9)`)).toBeInstanceOf(Date);
      expect(bad(new Date("2026-08-07T10:00:00.000Z"), `${type}(10)`)).toThrow(/precision of at most 9/);
    });
  }

  it("does not silently round nanoseconds away", () => {
    // A JS Date carries milliseconds. `new Date('…10:00:00.123456789Z')` is
    // .123 with the last six digits gone and no warning anywhere. TIMESTAMP(9)
    // asked for those digits, so the string has to reach the driver intact
    // rather than come back as a Date that quietly means something else.
    const nanos = "2026-08-07T10:00:00.123456789Z";
    const got = ok(nanos, "timestamp(9)");
    expect(got).not.toBeInstanceOf(Date);
    expect(String(got)).toContain("123456789");
  });

  it("still converts a millisecond string into a Date at precision 3", () => {
    expect(ok("2026-08-07T10:00:00.123Z", "timestamp(3)")).toEqual(new Date("2026-08-07T10:00:00.123Z"));
  });

  it("applies the same 9999 AD ceiling as DATE", () => {
    expect(bad(new Date("+010000-01-01T00:00:00.000Z"), "timestamp(6)")).toThrow(ParameterError);
  });

  it("rejects an unparseable value", () => {
    expect(bad("yesterday-ish", "timestamp")).toThrow(ParameterError);
  });
});

describe("oracle intervals — the documented literal form is a check worth having", () => {
  // Both types have a written grammar, so "any string" is leaving a free check
  // on the table. The rule kept here is the literal *string* Oracle accepts
  // between the quotes of INTERVAL '…' YEAR TO MONTH — not the full SQL
  // literal, which is not what a bound value is.
  it("accepts a year-to-month literal, signed or not", () => {
    expect(ok("4-2", "interval year to month")).toBe("4-2");
    expect(ok("-4-2", "interval year to month")).toBe("-4-2");
    expect(ok("123-11", "interval year to month")).toBe("123-11");
    expect(ok("4", "interval year to month")).toBe("4");
  });

  it("rejects a day-to-second literal handed to a year-to-month column", () => {
    expect(bad("4 5:12:10.222", "interval year to month")).toThrow(ParameterError);
    expect(bad("banana", "interval year to month")).toThrow(ParameterError);
    expect(bad({}, "interval year to month")).toThrow(ParameterError);
  });

  it("accepts a day-to-second literal at each documented level of detail", () => {
    expect(ok("4 5:12:10.222", "interval day to second")).toBe("4 5:12:10.222");
    expect(ok("4 5:12", "interval day to second")).toBe("4 5:12");
    expect(ok("4 5", "interval day to second")).toBe("4 5");
    expect(ok("-4 5:12:10.222", "interval day to second")).toBe("-4 5:12:10.222");
  });

  it("rejects a year-to-month literal handed to a day-to-second column", () => {
    expect(bad("4-2", "interval day to second")).toThrow(ParameterError);
    expect(bad("5:12:10", "interval day to second")).toThrow(ParameterError);
  });
});

describe("oracle raw and the binary types", () => {
  it("accepts a Buffer and measures it in bytes", () => {
    expect(ok(Buffer.from("abc"), "raw(3)")).toEqual(Buffer.from("abc"));
    expect(bad(Buffer.from("abcd"), "raw(3)")).toThrow(/at most 3 bytes/);
  });

  it("rejects a declared length above the EXTENDED ceiling", () => {
    // 2000 bytes on a STANDARD database, 32767 with MAX_STRING_SIZE=EXTENDED;
    // same policy as VARCHAR2, hold the looser bound.
    expect(ok(Buffer.from("a"), "raw(32767)")).toEqual(Buffer.from("a"));
    expect(bad(Buffer.from("a"), "raw(32768)")).toThrow(/exceeds the maximum of 32767/);
  });

  it("decodes a base64 string, which is how binary arrives through a flow", () => {
    expect(ok(Buffer.from("hi").toString("base64"), "raw(2)")).toEqual(Buffer.from("hi"));
  });

  it("rejects a number for raw", () => {
    expect(bad(5, "raw(10)")).toThrow(ParameterError);
  });

  it("takes any length for blob and long raw, which declare none", () => {
    expect(ok(Buffer.alloc(100_000), "blob")).toHaveLength(100_000);
    expect(ok(Buffer.from("abc"), "long raw")).toEqual(Buffer.from("abc"));
    expect(bad(5, "blob")).toThrow(ParameterError);
    expect(bad(5, "long raw")).toThrow(ParameterError);
  });
});

describe("oracle unbounded character types", () => {
  for (const type of ["clob", "nclob", "long", "xmltype"]) {
    it(`takes a long string for ${type} and still rejects an object`, () => {
      const long = "a".repeat(200_000);
      expect(ok(long, type)).toHaveLength(200_000);
      expect(ok("abc", type)).toBe("abc");
      expect(bad({ a: 1 }, type)).toThrow(ParameterError);
    });
  }
});

describe('oracle rowid and urowid — a shape, not just "a string"', () => {
  it("accepts an extended rowid and rejects anything that is not one", () => {
    // An extended rowid is exactly 18 characters, base 64 over
    // A-Z a-z 0-9 + / in the form OOOOOOFFFBBBBBBRRR.
    // https://docs.oracle.com/en/database/oracle/oracle-database/21/arpls/DBMS_ROWID.html
    expect(ok("AAAA8mAALAAAAQkAAA", "rowid")).toBe("AAAA8mAALAAAAQkAAA");
    expect(ok("AAAR3sAAEAAAACXAA+", "rowid")).toBe("AAAR3sAAEAAAACXAA+");
    expect(bad("AAAA8mAALAAAAQkAA", "rowid")).toThrow(ParameterError); // 17
    expect(bad("AAAA8mAALAAAAQkAAAA", "rowid")).toThrow(ParameterError); // 19
    expect(bad("AAAA8mAALAAAAQkA A", "rowid")).toThrow(ParameterError); // not base 64
    expect(bad("not a rowid!", "rowid")).toThrow(ParameterError);
    expect(bad(42, "rowid")).toThrow(ParameterError);
  });

  it("accepts a urowid of any base-64 length up to 4000 bytes", () => {
    // UROWID is a logical address built from the primary key, so its length
    // varies with that key; Table 2-1 gives 4000 bytes as the maximum and the
    // default. A logical rowid carries a leading asterisk — Oracle's own
    // example is `*BAFAJqoCwR/+`:
    // https://docs.oracle.com/en/database/oracle/oracle-database/19/cncpt/indexes-and-index-organized-tables.html
    expect(ok("*BAFAJqoCwR/+", "urowid")).toBe("*BAFAJqoCwR/+");
    expect(ok("AAAA8mAALAAAAQkAAA", "urowid")).toBe("AAAA8mAALAAAAQkAAA");
    expect(ok("A".repeat(4000), "urowid")).toHaveLength(4000);
    expect(bad("A".repeat(4001), "urowid")).toThrow(ParameterError);
    expect(bad("not a urowid!", "urowid")).toThrow(ParameterError);
  });
});

describe("oracle json and boolean", () => {
  it("passes an object or an array through and parses a JSON string", () => {
    expect(ok({ a: 1 }, "json")).toEqual({ a: 1 });
    expect(ok([1, 2], "json")).toEqual([1, 2]);
    expect(ok('{"a":1}', "json")).toEqual({ a: 1 });
  });

  it("rejects text that is not JSON", () => {
    expect(bad("{nope", "json")).toThrow(/expected valid JSON/);
    expect(bad(5, "json")).toThrow(ParameterError);
  });

  it("accepts the usual boolean spellings and rejects the rest", () => {
    expect(ok(true, "boolean")).toBe(true);
    expect(ok("yes", "boolean")).toBe(true);
    expect(ok(0, "boolean")).toBe(false);
    expect(bad("maybe", "boolean")).toThrow(ParameterError);
    expect(bad(2, "boolean")).toThrow(ParameterError);
  });
});

describe("oracle bfile", () => {
  it("passes the value through untouched", () => {
    // A BFILE is a locator to a file outside the database, produced by
    // BFILENAME() in SQL and handed back by the driver as an oracledb Lob. It
    // is not a value a flow constructs, so there is nothing here we could
    // check that would not be a guess. Pass-through is the honest answer, and
    // the driver's own error is the better one when it is wrong.
    const locator = { directory: "MEDIA_DIR", filename: "clip.mp4" };
    expect(ok(locator, "bfile")).toBe(locator);
    expect(ok("anything", "bfile")).toBe("anything");
  });
});

describe("oracle — the seam around the catalogue", () => {
  it("names oracle when the type is not one of its own", () => {
    expect(bad("a", "nvarchar(10)")).toThrow(/oracle has no type "nvarchar\(10\)"/);
    expect(bad("a", "text")).toThrow(/oracle has no type "text"/);
  });

  it("leaves null and undefined alone for every type", () => {
    for (const type of Object.keys(typesFor("oracle"))) {
      expect(coerceParam("x", null, type, "oracle"), type).toBeNull();
      expect(coerceParam("x", undefined, type, "oracle"), type).toBeUndefined();
    }
  });

  it("checks every element of a spread parameter and names the one that failed", () => {
    expect(bad(["ab", "cdef"], "varchar2(3)")).toThrow(/Parameter :x\[1\]/);
    expect(ok(["1", 2], "integer")).toEqual([1, 2]);
  });

  it("covers every type the picker offers", () => {
    // A type added to the catalogue without a case above is a type the user
    // can pick and we silently wave through.
    const covered = new Set([
      "varchar2",
      "nvarchar2",
      "char",
      "nchar",
      "number",
      "float",
      "binary_float",
      "binary_double",
      "integer",
      "date",
      "timestamp",
      "timestamp with time zone",
      "timestamp with local time zone",
      "interval year to month",
      "interval day to second",
      "raw",
      "long raw",
      "long",
      "blob",
      "clob",
      "nclob",
      "bfile",
      "rowid",
      "urowid",
      "json",
      "boolean",
      "xmltype",
      "vector",
    ]);
    expect([...Object.keys(typesFor("oracle"))].sort()).toEqual([...covered].sort());
  });
});

describe("VECTOR(n, format) — Oracle 23ai and later", () => {
  // docs.oracle.com/en/database/oracle/oracle-database/26/vecse/create-tables-using-vector-data-type.html
  it("takes n numbers, or any number with *", () => {
    expect(ok([1, 2, 3], "vector(3, float32)")).toEqual([1, 2, 3]);
    expect(ok([1, 2, 3, 4], "vector(*, float64)")).toEqual([1, 2, 3, 4]);
    expect(ok("[1,2]", "vector")).toEqual([1, 2]);
    expect(bad([1, 2], "vector(3)")).toThrow(/exactly 3 numbers/);
  });

  it("knows Oracle's storage formats and refuses SQL Server's", () => {
    for (const format of ["int8", "float32", "float64", "binary"]) {
      expect(ok([1, 2], `vector(2, ${format})`), format).toEqual([1, 2]);
    }
    expect(bad([1, 2], "vector(2, float16)")).toThrow(/not float16/);
  });

  it("holds at most 65535 dimensions", () => {
    expect(bad(new Array(65536).fill(0), "vector")).toThrow(/at most 65535/);
  });
});
