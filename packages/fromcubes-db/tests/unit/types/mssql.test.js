import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { coerceParam } = require("../../../lib/params.js");
const { ParameterError } = require("../../../lib/errors.js");
const { typesFor } = require("../../../lib/sql/types.js");

/**
 * "Column x is varchar(25)" — checked here, before the value reaches SQL Server.
 *
 * One describe per type the mssql product offers, so the file can be read as
 * the answer to "what happens if I declare this". Every limit below comes from
 * docs/column-types.md or from the Microsoft Learn page named in the comment
 * above the case; nothing here is inferred from how a driver happens to behave.
 *
 * Written before the implementation. Where a case fails today it is naming a
 * check that does not exist yet, not a regression.
 */

const check = (value, type) => coerceParam("x", value, type, "mssql");
const rejects = (value, type) => expect(() => check(value, type)).toThrow(ParameterError);

// 3 characters, 6 UTF-8 bytes, 3 UTF-16 units — the string that tells the three
// length units apart.
const OLC = "ółć";
// 1 code point, 4 UTF-8 bytes, 2 UTF-16 units. Against nvarchar(1) this is the
// case that proves n counts byte-pairs and not characters.
const MONKEY = "🙈";

describe("the type list this file has to cover", () => {
  it("has a case for every type mssql offers", () => {
    // A type added to the catalogue with no validation case here is a type the
    // user can pick and get no checking for. Fail loudly rather than quietly.
    const covered = new Set([
      "bit",
      "tinyint",
      "smallint",
      "int",
      "bigint",
      "decimal",
      "money",
      "smallmoney",
      "float",
      "real",
      "date",
      "time",
      "datetime2",
      "datetimeoffset",
      "datetime",
      "smalldatetime",
      "char",
      "varchar",
      "text",
      "nchar",
      "nvarchar",
      "ntext",
      "numeric",
      "sysname",
      "binary",
      "varbinary",
      "image",
      "uniqueidentifier",
      "xml",
      "json",
      "sql_variant",
      "rowversion",
      "hierarchyid",
      "geography",
      "geometry",
      "vector",
    ]);
    expect(Object.keys(typesFor("mssql")).sort()).toEqual([...covered].sort());
  });
});

describe("bit", () => {
  it("accepts the two values it has, however they are spelled", () => {
    expect(check(true, "bit")).toBe(true);
    expect(check(false, "bit")).toBe(false);
    expect(check(1, "bit")).toBe(true);
    expect(check("false", "bit")).toBe(false);
  });

  it("rejects a word that is not one of them", () => {
    rejects("maybe", "bit");
    rejects({}, "bit");
  });

  it("takes no argument", () => {
    rejects(true, "bit(1)");
  });
});

describe("tinyint", () => {
  // 0 … 255, unsigned — unlike MySQL's TINYINT, which is -128 … 127.
  // learn.microsoft.com/.../int-bigint-smallint-and-tinyint-transact-sql
  it("accepts the whole unsigned range", () => {
    expect(check(0, "tinyint")).toBe(0);
    expect(check(200, "tinyint")).toBe(200);
    expect(check(255, "tinyint")).toBe(255);
  });

  it("rejects a negative, which the MySQL type of the same name would take", () => {
    expect(() => check(-1, "tinyint")).toThrow(/outside tinyint \(0 to 255\)/);
  });

  it("rejects the value past the top", () => {
    rejects(256, "tinyint");
  });

  it("rejects a wrong kind of value", () => {
    rejects("abc", "tinyint");
    rejects(1.5, "tinyint");
  });
});

describe("smallint", () => {
  it("accepts both ends", () => {
    expect(check(-32768, "smallint")).toBe(-32768);
    expect(check(32767, "smallint")).toBe(32767);
  });

  it("rejects one past either end", () => {
    rejects(-32769, "smallint");
    rejects(32768, "smallint");
  });

  it("rejects a wrong kind of value", () => {
    rejects("lots", "smallint");
  });
});

describe("int", () => {
  it("accepts both ends and keeps them as numbers", () => {
    expect(check(-2147483648, "int")).toBe(-2147483648);
    expect(check(2147483647, "int")).toBe(2147483647);
    expect(check("2147483647", "integer")).toBe(2147483647);
  });

  it("rejects one past either end", () => {
    rejects(2147483648, "int");
    rejects(-2147483649, "int");
  });

  it("rejects a wrong kind of value", () => {
    rejects(new Date(), "int");
  });

  // n in int(n) is a MySQL display width; SQL Server has no such syntax.
  it("takes no argument", () => {
    rejects(1, "int(11)");
  });
});

describe("bigint — the range JS cannot hold", () => {
  // 9223372036854775807 is not a double: Number() rounds it up to 2^63, which is
  // both the wrong value and one the server would refuse. The check has to work
  // on a BigInt or on the digits of a string, never on a double.
  it("takes the maximum as a BigInt without rounding it", () => {
    const back = check(9223372036854775807n, "bigint");
    expect(String(back)).toBe("9223372036854775807");
    expect(back).not.toBe(9223372036854775808);
  });

  it("takes the maximum as a numeric string without rounding it", () => {
    expect(String(check("9223372036854775807", "bigint"))).toBe("9223372036854775807");
  });

  it("takes the minimum the same way", () => {
    expect(String(check(-9223372036854775808n, "bigint"))).toBe("-9223372036854775808");
    expect(String(check("-9223372036854775808", "bigint"))).toBe("-9223372036854775808");
  });

  it("never hands back a rounded double", () => {
    const back = check("9223372036854775807", "bigint");
    // Number(9223372036854775807) is 9223372036854775808. Returning that would
    // store a value the flow never asked for.
    expect(typeof back === "number" && back === 9223372036854775808).toBe(false);
  });

  it("rejects one past the maximum, in either spelling", () => {
    rejects(9223372036854775808n, "bigint");
    rejects("9223372036854775808", "bigint");
  });

  it("rejects one past the minimum", () => {
    rejects(-9223372036854775809n, "bigint");
  });

  it("still accepts an ordinary safe integer", () => {
    expect(check(42, "bigint")).toBe(42);
  });

  it("rejects a wrong kind of value", () => {
    rejects("nine thousand", "bigint");
    rejects(1.5, "bigint");
  });
});

describe("decimal and numeric — p up to 38", () => {
  // p 1 … 38 (default 18), s 0 … p (default 0).
  // learn.microsoft.com/.../decimal-and-numeric-transact-sql
  it("accepts the declared maximum precision", () => {
    expect(check(1.5, "decimal(38,2)")).toBe(1.5);
    expect(check(1.5, "numeric(38,2)")).toBe(1.5);
    // s may go all the way up to p, which leaves no room left of the point.
    expect(check(0.5, "decimal(38,38)")).toBe(0.5);
  });

  it("rejects a precision the type does not have", () => {
    expect(() => check(1, "decimal(39,2)")).toThrow(/precision of at most 38/);
  });

  it("rejects a scale larger than the precision", () => {
    // s is "a value from 0 through p" — decimal(10,12) is not a type.
    rejects(1, "decimal(10,12)");
  });

  it("rejects a negative scale", () => {
    rejects(1, "decimal(10,-1)");
  });

  // A 38-digit value does not survive Number(), so the digit count has to be
  // taken from the string the user sent.
  it("counts the digits of a 38-digit string without going through a double", () => {
    const thirtyEight = "12345678901234567890123456789012345678";
    expect(String(check(thirtyEight, "decimal(38,0)"))).toBe(thirtyEight);
  });

  it("rejects a 39-digit value for decimal(38,0)", () => {
    rejects("123456789012345678901234567890123456789", "decimal(38,0)");
  });

  it("rejects more digits than the precision leaves room for", () => {
    expect(check(123.45, "decimal(5,2)")).toBe(123.45);
    expect(() => check(12345.6, "decimal(5,2)")).toThrow(/digits before the point/);
  });

  it("applies the default precision of 18 when none is declared", () => {
    expect(String(check("123456789012345678", "decimal"))).toBe("123456789012345678");
    rejects("1234567890123456789", "decimal");
  });

  it("rejects a wrong kind of value", () => {
    rejects("abc", "decimal(10,2)");
    rejects({}, "dec(10,2)");
  });
});

describe("money", () => {
  // -922,337,203,685,477.5808 to 922,337,203,685,477.5807, four decimal places.
  // learn.microsoft.com/en-us/sql/t-sql/data-types/money-and-smallmoney-transact-sql
  it("accepts a plain amount", () => {
    expect(check(2.15, "money")).toBe(2.15);
    expect(check(-2.15, "money")).toBe(-2.15);
  });

  // The boundary has 19 significant digits; as a double it is already a
  // different number, so it can only arrive intact as a string.
  it("accepts the boundary as a string, losslessly", () => {
    expect(String(check("922337203685477.5807", "money"))).toBe("922337203685477.5807");
    expect(String(check("-922337203685477.5808", "money"))).toBe("-922337203685477.5808");
  });

  it("rejects one ten-thousandth past either end", () => {
    rejects("922337203685477.5808", "money");
    rejects("-922337203685477.5809", "money");
  });

  it("rejects a wrong kind of value", () => {
    rejects("a lot", "money");
  });

  it("takes no argument", () => {
    rejects(1, "money(10,2)");
  });
});

describe("smallmoney", () => {
  // -214,748.3648 to 214,748.3647.
  // learn.microsoft.com/en-us/sql/t-sql/data-types/money-and-smallmoney-transact-sql
  it("accepts both ends", () => {
    expect(check(214748.3647, "smallmoney")).toBe(214748.3647);
    expect(check(-214748.3648, "smallmoney")).toBe(-214748.3648);
  });

  it("rejects one ten-thousandth past either end", () => {
    rejects(214748.3648, "smallmoney");
    rejects(-214748.3649, "smallmoney");
  });

  it("rejects a wrong kind of value", () => {
    rejects(new Date(), "smallmoney");
  });
});

describe("float(n)", () => {
  // n is the mantissa width in bits and must be 1 … 53; 1-24 is stored as real,
  // 25-53 as double precision.
  // learn.microsoft.com/en-us/sql/t-sql/data-types/float-and-real-transact-sql
  it("accepts every legal declaration width", () => {
    expect(check(1.5, "float")).toBe(1.5);
    expect(check(1.5, "float(1)")).toBe(1.5);
    expect(check(1.5, "float(24)")).toBe(1.5);
    expect(check(1.5, "float(53)")).toBe(1.5);
  });

  it("rejects a width past 53", () => {
    expect(() => check(1.5, "float(54)")).toThrow(/precision of at most 53/);
  });

  it("rejects a width below 1", () => {
    rejects(1.5, "float(0)");
  });

  it("accepts the extremes of the value range", () => {
    expect(check(1.79e308, "float")).toBe(1.79e308);
    expect(check(-1.79e308, "float")).toBe(-1.79e308);
  });

  it("rejects a value that is not a finite number", () => {
    rejects(Infinity, "float");
    rejects(NaN, "float");
    rejects("big", "float");
  });
});

describe("real", () => {
  // -3.40E+38 … 3.40E+38 — narrower than float, and the same page's other row.
  // learn.microsoft.com/en-us/sql/t-sql/data-types/float-and-real-transact-sql
  it("accepts the ends of its own range", () => {
    expect(check(3.4e38, "real")).toBe(3.4e38);
    expect(check(-3.4e38, "real")).toBe(-3.4e38);
    expect(check(1.5, "real")).toBe(1.5);
  });

  it("rejects a value only float could hold", () => {
    rejects(3.5e38, "real");
    rejects(-3.5e38, "real");
  });

  it("rejects a wrong kind of value", () => {
    rejects("abc", "real");
  });

  it("takes no argument", () => {
    rejects(1.5, "real(24)");
  });
});

describe("date", () => {
  // 0001-01-01 through 9999-12-31.
  // learn.microsoft.com/en-us/sql/t-sql/data-types/date-transact-sql
  it("accepts both ends of the range", () => {
    expect(check(new Date("0001-01-01T00:00:00Z"), "date")).toBeInstanceOf(Date);
    expect(check(new Date("9999-12-31T00:00:00Z"), "date")).toBeInstanceOf(Date);
    expect(check("2026-08-07", "date")).toBeInstanceOf(Date);
  });

  it("rejects a year before 1 CE", () => {
    rejects(new Date("+000000-06-01T00:00:00Z"), "date");
  });

  it("rejects a year past 9999", () => {
    rejects(new Date("+010000-01-01T00:00:00Z"), "date");
  });

  it("rejects a wrong kind of value", () => {
    rejects("not a date", "date");
    rejects({}, "date");
  });

  it("takes no argument", () => {
    rejects("2026-08-07", "date(3)");
  });
});

describe("time(n)", () => {
  // n is the fractional seconds precision, 0 … 7.
  // learn.microsoft.com/en-us/sql/t-sql/data-types/time-transact-sql
  // A time of day, sent as text: a Date is a whole instant, and the server
  // took 1900-01-01 off it or refused it, depending on the driver's mood.
  it("accepts every legal precision", () => {
    expect(check("12:00", "time")).toBe("12:00");
    expect(check("12:00:00", "time(0)")).toBe("12:00:00");
    expect(check("23:59:59.9999999", "time(7)")).toBe("23:59:59.9999999");
  });

  it("refuses a whole timestamp and an hour past 23", () => {
    rejects("2026-08-07T12:00:00Z", "time");
    rejects("24:00", "time");
    rejects("12:00:00.12345678", "time");
  });

  it("rejects a precision past 7", () => {
    expect(() => check("12:00", "time(8)")).toThrow(/precision of at most 7/);
  });

  it("rejects a negative precision", () => {
    rejects("12:00", "time(-1)");
  });

  it("rejects a wrong kind of value", () => {
    rejects("half past", "time(3)");
  });
});

describe("datetime2(n)", () => {
  // n 0 … 7; 0001-01-01 … 9999-12-31 — the widest date range SQL Server has.
  // learn.microsoft.com/en-us/sql/t-sql/data-types/datetime2-transact-sql
  it("accepts every legal precision", () => {
    expect(check("2026-08-07T12:00:00Z", "datetime2")).toBeInstanceOf(Date);
    expect(check("2026-08-07T12:00:00Z", "datetime2(0)")).toBeInstanceOf(Date);
    expect(check("2026-08-07T12:00:00Z", "datetime2(3)")).toBeInstanceOf(Date);
    expect(check("2026-08-07T12:00:00Z", "datetime2(7)")).toBeInstanceOf(Date);
  });

  it("rejects a precision past 7", () => {
    expect(() => check("2026-08-07T12:00:00Z", "datetime2(8)")).toThrow(/precision of at most 7/);
  });

  it("accepts both ends of the date range", () => {
    expect(check(new Date("0001-01-01T00:00:00Z"), "datetime2")).toBeInstanceOf(Date);
    expect(check(new Date("9999-12-31T23:59:59Z"), "datetime2")).toBeInstanceOf(Date);
  });

  it("rejects a date outside 1 CE … 9999 CE", () => {
    rejects(new Date("+000000-06-01T00:00:00Z"), "datetime2");
    rejects(new Date("+010000-01-01T00:00:00Z"), "datetime2");
  });

  it("rejects a wrong kind of value", () => {
    rejects("sometime", "datetime2");
  });
});

describe("datetimeoffset(n)", () => {
  // n 0 … 7; 0001-01-01 … 9999-12-31.
  // learn.microsoft.com/en-us/sql/t-sql/data-types/datetimeoffset-transact-sql
  it("accepts every legal precision and an offset-bearing literal", () => {
    expect(check("2026-08-07T12:00:00Z", "datetimeoffset")).toBeInstanceOf(Date);
    expect(check(new Date("2026-08-07T12:00:00Z"), "datetimeoffset(0)")).toBeInstanceOf(Date);
    expect(check("2026-08-07T12:00:00.1234567Z", "datetimeoffset(7)")).toBe("2026-08-07T12:00:00.1234567Z");
  });

  it("keeps the offset it was given — a Date would turn +02:00 into Z", () => {
    expect(check("2026-08-07T12:00:00+02:00", "datetimeoffset")).toBe("2026-08-07T12:00:00+02:00");
    // Kept as text, still range-checked: 10000-01-01 01:00 UTC is past 9999.
    rejects("+010000-01-01T03:00:00+02:00", "datetimeoffset");
  });

  it("rejects a precision past 7", () => {
    expect(() => check("2026-08-07T12:00:00Z", "datetimeoffset(8)")).toThrow(/precision of at most 7/);
  });

  it("rejects a date outside 1 CE … 9999 CE", () => {
    rejects(new Date("+010000-01-01T00:00:00Z"), "datetimeoffset");
  });

  it("rejects a wrong kind of value", () => {
    rejects(true, "datetimeoffset");
  });
});

describe("datetime — the range that starts in 1753", () => {
  // 1753-01-01 through 9999-12-31. A date a flow considers ordinary — a
  // birthdate, a historical record — can be legal for datetime2 and illegal
  // here, which is the trap this type is worth checking for.
  // learn.microsoft.com/en-us/sql/t-sql/data-types/datetime-transact-sql
  it("accepts the first day it has", () => {
    expect(check(new Date("1753-01-01T00:00:00Z"), "datetime")).toBeInstanceOf(Date);
    expect(check("2026-08-07T12:00:00Z", "datetime")).toBeInstanceOf(Date);
    expect(check(new Date("9999-12-31T00:00:00Z"), "datetime")).toBeInstanceOf(Date);
  });

  it("rejects the day before it", () => {
    rejects(new Date("1752-12-31T00:00:00Z"), "datetime");
  });

  it("rejects a 1700 date that datetime2 would take", () => {
    rejects(new Date("1700-06-01T00:00:00Z"), "datetime");
    expect(check(new Date("1700-06-01T00:00:00Z"), "datetime2")).toBeInstanceOf(Date);
  });

  it("rejects a wrong kind of value", () => {
    rejects("yesterday-ish", "datetime");
  });

  it("takes no argument — the fractional precision is fixed at three digits", () => {
    rejects("2026-08-07T12:00:00Z", "datetime(3)");
  });
});

describe("smalldatetime — 1900 to 2079", () => {
  // 1900-01-01 through 2079-06-06.
  // learn.microsoft.com/en-us/sql/t-sql/data-types/smalldatetime-transact-sql
  it("accepts both ends", () => {
    expect(check(new Date("1900-01-01T00:00:00Z"), "smalldatetime")).toBeInstanceOf(Date);
    expect(check(new Date("2079-06-06T00:00:00Z"), "smalldatetime")).toBeInstanceOf(Date);
  });

  it("rejects a 1850 date that datetime2 takes happily", () => {
    rejects(new Date("1850-01-01T00:00:00Z"), "smalldatetime");
    expect(check(new Date("1850-01-01T00:00:00Z"), "datetime2")).toBeInstanceOf(Date);
  });

  it("rejects the day after 2079-06-06", () => {
    rejects(new Date("2079-06-07T00:00:00Z"), "smalldatetime");
  });

  it("rejects a wrong kind of value", () => {
    // An array is a spread parameter, not a wrong value, so it is an object
    // that has to be the one refused here.
    rejects({ year: 1990 }, "smalldatetime");
  });
});

describe("dates — what JS itself cannot represent", () => {
  // A Date holds ±8.64e15 ms and nothing beyond; past that every operation
  // yields Invalid Date, whose getTime() is NaN.
  it("rejects an Invalid Date rather than passing it to the driver", () => {
    for (const type of ["date", "datetime", "datetime2", "smalldatetime", "datetimeoffset", "time"]) {
      expect(() => check(new Date("nope"), type), type).toThrow(ParameterError);
      expect(() => check(new Date(NaN), type), type).toThrow(ParameterError);
    }
  });

  it("rejects an epoch number past the largest a Date can hold", () => {
    rejects(8.64e15 + 1, "datetime2");
    rejects(-8.64e15 - 1, "datetime2");
  });

  it("rejects the largest epoch a Date can hold, which no SQL Server type reaches", () => {
    // 8.64e15 ms is the year 275760 — a valid Date, and past 9999-12-31.
    rejects(8.64e15, "datetime2");
  });
});

describe("char(n) — n counts bytes", () => {
  // "n never defines numbers of characters that can be stored".
  // learn.microsoft.com/en-us/sql/t-sql/data-types/char-and-varchar-transact-sql
  it("accepts a value that fits in the declared bytes", () => {
    expect(check("abc", "char(3)")).toBe("abc");
    expect(check("a".repeat(8000), "char(8000)")).toHaveLength(8000);
  });

  it("counts ółć as six bytes, not three characters", () => {
    expect(check(OLC, "char(6)")).toBe(OLC);
    expect(() => check(OLC, "char(5)")).toThrow(/at most 5 bytes for char\(5\), got 6/);
  });

  it("counts the emoji as four bytes", () => {
    expect(check(MONKEY, "char(4)")).toBe(MONKEY);
    rejects(MONKEY, "char(3)");
  });

  it("rejects one byte past the declared length", () => {
    rejects("abcd", "char(3)");
  });

  it("rejects a declaration past 8000", () => {
    expect(() => check("a", "char(8001)")).toThrow(/exceeds the maximum of 8000/);
  });

  it("has no (max) form", () => {
    expect(() => check("a", "char(max)")).toThrow(/no \(max\) form/);
  });

  it("rejects a wrong kind of value", () => {
    rejects({ a: 1 }, "char(10)");
  });
});

describe("varchar(n) — n counts bytes", () => {
  it("accepts the boundary that just fits", () => {
    expect(check("a".repeat(25), "varchar(25)")).toHaveLength(25);
    expect(check("abc", "character varying(3)")).toBe("abc");
    expect(check("a".repeat(8000), "varchar(8000)")).toHaveLength(8000);
  });

  it("rejects one byte past it", () => {
    expect(() => check("a".repeat(26), "varchar(25)")).toThrow(/at most 25 bytes/);
  });

  it("counts bytes for accented text, so ółć needs six", () => {
    expect(check(OLC, "varchar(6)")).toBe(OLC);
    rejects(OLC, "varchar(5)");
  });

  it("rejects a declaration past 8000", () => {
    expect(() => check("a", "varchar(9000)")).toThrow(/varchar\(9000\) exceeds the maximum of 8000/);
  });

  it("accepts (max)", () => {
    expect(check("a".repeat(100000), "varchar(max)")).toHaveLength(100000);
  });

  it("rejects a non-positive declared length", () => {
    rejects("a", "varchar(0)");
  });

  it("rejects a wrong kind of value", () => {
    rejects({ a: 1 }, "varchar(25)");
  });
});

describe("nchar(n) and nvarchar(n) — n counts byte-pairs", () => {
  // n is UTF-16 units, so a supplementary character costs two of them.
  // learn.microsoft.com/en-us/sql/t-sql/data-types/nchar-and-nvarchar-transact-sql
  it("counts ółć as three byte-pairs where varchar counted six bytes", () => {
    expect(check(OLC, "nvarchar(3)")).toBe(OLC);
    expect(check(OLC, "nchar(3)")).toBe(OLC);
    expect(() => check(OLC, "nvarchar(2)")).toThrow(/at most 2 byte-pairs/);
  });

  // The case that separates byte-pairs from characters: one character, two units.
  it("needs two byte-pairs for a single emoji", () => {
    expect(check(MONKEY, "nvarchar(2)")).toBe(MONKEY);
    expect(check(MONKEY, "nchar(2)")).toBe(MONKEY);
    expect(() => check(MONKEY, "nvarchar(1)")).toThrow(/at most 1 byte-pairs?/);
  });

  it("accepts the declared maximum of 4000", () => {
    expect(check("a".repeat(4000), "nvarchar(4000)")).toHaveLength(4000);
    expect(check("a".repeat(4000), "nchar(4000)")).toHaveLength(4000);
  });

  it("rejects a declaration past 4000, which varchar would still allow", () => {
    expect(() => check("a", "nvarchar(5000)")).toThrow(/nvarchar\(5000\) exceeds the maximum of 4000/);
    expect(() => check("a", "nchar(4001)")).toThrow(/exceeds the maximum of 4000/);
    expect(check("a", "varchar(5000)")).toBe("a");
  });

  it("accepts nvarchar(max) but has no nchar(max)", () => {
    expect(check("a".repeat(100000), "nvarchar(max)")).toHaveLength(100000);
    expect(() => check("a", "nchar(max)")).toThrow(/no \(max\) form/);
  });

  it("answers to its long spellings", () => {
    expect(check("abc", "national character varying(3)")).toBe("abc");
    expect(check("abc", "national char(3)")).toBe("abc");
  });

  it("rejects a wrong kind of value", () => {
    rejects({ a: 1 }, "nvarchar(10)");
  });
});

describe("text and ntext", () => {
  it("accept a long value, having no declared length", () => {
    expect(check("a".repeat(200000), "text")).toHaveLength(200000);
    expect(check(OLC, "ntext")).toBe(OLC);
  });

  it("take no length argument of their own", () => {
    rejects("a", "text(100)");
    rejects("a", "ntext(100)");
  });

  it("reject a wrong kind of value", () => {
    rejects({ a: 1 }, "text");
    rejects({ a: 1 }, "ntext");
  });
});

describe("sysname", () => {
  // sysname is nvarchar(128) — the length is part of the type, so it is checked
  // even though nobody declared one. docs/column-types.md, SQL Server section.
  it("accepts a name of exactly 128 byte-pairs", () => {
    expect(check("a".repeat(128), "sysname")).toHaveLength(128);
    expect(check(MONKEY.repeat(64), "sysname")).toHaveLength(128);
  });

  it("rejects one byte-pair past 128", () => {
    expect(() => check("a".repeat(129), "sysname")).toThrow(/at most 128 byte-pairs/);
    rejects(MONKEY.repeat(65), "sysname");
  });

  it("takes no argument — the length is not the user’s to pick", () => {
    rejects("a", "sysname(10)");
    rejects("a", "sysname(200)");
  });

  it("rejects a wrong kind of value", () => {
    rejects({ a: 1 }, "sysname");
  });
});

describe("binary(n) and varbinary(n)", () => {
  it("accept a buffer that fits the declared bytes", () => {
    expect(check(Buffer.from("abcde"), "binary(5)")).toHaveLength(5);
    expect(check(Buffer.alloc(8000), "varbinary(8000)")).toHaveLength(8000);
    expect(check(new Uint8Array([1, 2]), "varbinary(2)")).toEqual(Buffer.from([1, 2]));
  });

  it("reject one byte past the declared length", () => {
    expect(() => check(Buffer.from("abcdef"), "varbinary(5)")).toThrow(/at most 5 bytes/);
    rejects(Buffer.from("abcdef"), "binary(5)");
  });

  it("reject a declaration past 8000", () => {
    expect(() => check(Buffer.from("a"), "varbinary(8001)")).toThrow(/exceeds the maximum of 8000/);
    expect(() => check(Buffer.from("a"), "binary(8001)")).toThrow(/exceeds the maximum of 8000/);
  });

  it("accept varbinary(max) but there is no binary(max)", () => {
    expect(check(Buffer.alloc(100000), "varbinary(max)")).toHaveLength(100000);
    expect(() => check(Buffer.from("a"), "binary(max)")).toThrow(/no \(max\) form/);
  });

  it("decode a base64 string, which is how binary reaches a flow", () => {
    expect(check(Buffer.from("hi").toString("base64"), "varbinary(2)").toString()).toBe("hi");
  });

  it("reject a wrong kind of value", () => {
    rejects(5, "varbinary(10)");
    rejects({ a: 1 }, "binary(10)");
  });
});

describe("image", () => {
  it("accepts any buffer, having no declared length", () => {
    expect(check(Buffer.alloc(100000), "image")).toHaveLength(100000);
  });

  it("takes no argument", () => {
    rejects(Buffer.from("a"), "image(100)");
  });

  it("rejects a wrong kind of value", () => {
    rejects(5, "image");
  });
});

describe("uniqueidentifier", () => {
  // "a string constant in the form xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx, in
  // which each x is a hexadecimal digit in the range 0-9 or a-f".
  // learn.microsoft.com/en-us/sql/t-sql/data-types/uniqueidentifier-transact-sql
  it("accepts a GUID in either case", () => {
    expect(check("6F9619FF-8B86-D011-B42D-00C04FC964FF", "uniqueidentifier")).toBe(
      "6F9619FF-8B86-D011-B42D-00C04FC964FF",
    );
    expect(check("0e984725-c51c-4bf4-9960-e1c80e27aba0", "uniqueidentifier")).toBe(
      "0e984725-c51c-4bf4-9960-e1c80e27aba0",
    );
  });

  it("rejects a string of the right length that is not a GUID", () => {
    // 36 characters, and nothing else about it is right. A length check alone
    // waves this through.
    rejects("not-a-guid-but-still-thirty-six-char", "uniqueidentifier");
  });

  it("rejects a non-hex digit in an otherwise perfect shape", () => {
    rejects("0e984725-c51c-4bf4-9960-e1c80e27abZZ", "uniqueidentifier");
  });

  it("rejects the hyphens in the wrong places", () => {
    rejects("0e9847-25c51c-4bf4-9960-e1c80e27aba0", "uniqueidentifier");
  });

  it("rejects a value that is merely too short", () => {
    rejects("0e984725", "uniqueidentifier");
    rejects("", "uniqueidentifier");
  });

  it("rejects a value one character too long", () => {
    rejects("0e984725-c51c-4bf4-9960-e1c80e27aba0f", "uniqueidentifier");
  });

  it("rejects a wrong kind of value", () => {
    rejects({ a: 1 }, "uniqueidentifier");
  });
});

describe("xml", () => {
  it("accepts a document as a string", () => {
    expect(check("<a>1</a>", "xml")).toBe("<a>1</a>");
  });

  it("rejects an object rather than storing [object Object]", () => {
    rejects({ a: 1 }, "xml");
  });

  it("takes no argument", () => {
    rejects("<a/>", "xml(100)");
  });
});

describe("json", () => {
  it("accepts an object, an array and a JSON string", () => {
    expect(check({ a: 1 }, "json")).toEqual({ a: 1 });
    expect(check([1, 2], "json")).toEqual([1, 2]);
    expect(check('{"a":1}', "json")).toEqual({ a: 1 });
  });

  it("rejects text that is not JSON", () => {
    expect(() => check("{nope", "json")).toThrow(/valid JSON/);
  });

  it("takes no argument", () => {
    rejects({ a: 1 }, "json(100)");
  });
});

describe("vector(n[, format]) — SQL Server 2025", () => {
  // learn.microsoft.com/en-us/sql/t-sql/data-types/vector-data-type
  it("takes an array of n numbers, or its JSON text", () => {
    expect(check([1, 2.5, -3], "vector(3)")).toEqual([1, 2.5, -3]);
    expect(check("[1,2,3]", "vector(3)")).toEqual([1, 2, 3]);
    expect(check(new Float32Array([1, 2]), "vector(2)")).toEqual([1, 2]);
  });

  it("needs exactly the declared number of dimensions", () => {
    expect(() => check([1, 2], "vector(3)")).toThrow(/exactly 3 numbers, got 2/);
  });

  it("holds at most 1998 dimensions", () => {
    expect(check(new Array(1998).fill(0), "vector")).toHaveLength(1998);
    expect(() => check(new Array(1999).fill(0), "vector")).toThrow(/at most 1998/);
  });

  it("knows the storage formats SQL Server has, and only those", () => {
    expect(check([1, 2, 3], "vector(3, float16)")).toEqual([1, 2, 3]);
    expect(check([1, 2, 3], "vector(3, float32)")).toEqual([1, 2, 3]);
    expect(() => check([1, 2, 3], "vector(3, int8)")).toThrow(/float32, float16, not int8/);
  });

  it("refuses what is not a finite float32", () => {
    expect(() => check([1, NaN], "vector")).toThrow(/:x\[1\] — expected a finite number, got NaN/);
    expect(() => check([1e39], "vector")).toThrow(/larger than a vector element can hold/);
    expect(() => check([], "vector")).toThrow(/at least one number/);
    rejects("not json", "vector");
  });

  it("does not change the array it was handed", () => {
    const sent = ["1", "2"];
    check(sent, "vector(2)");
    expect(sent).toEqual(["1", "2"]);
  });
});

describe("smalldatetime — rounded to the minute", () => {
  it("stops at the last value that does not round into 7 June 2079", () => {
    expect(check(new Date("2079-06-06T23:59:29.998Z"), "smalldatetime")).toBeInstanceOf(Date);
    rejects(new Date("2079-06-06T23:59:30.000Z"), "smalldatetime");
  });
});

describe("the other category — pass-through on purpose", () => {
  // sql_variant, rowversion, hierarchyid, geography, geometry and vector have
  // no JS shape we could check without inventing a parser for a wire format the
  // driver already owns. They are declared so the name resolves and the value is
  // handed on untouched; the server gives the error if there is one.
  const others = ["sql_variant", "rowversion", "hierarchyid", "geography", "geometry"];

  it("hands every value straight back", () => {
    const marker = { shape: "anything" };
    for (const type of others) {
      expect(check(marker, type), type).toBe(marker);
      expect(check("POINT(1 2)", type), type).toBe("POINT(1 2)");
      expect(check(42, type), type).toBe(42);
    }
  });

  it("passes a Buffer through for rowversion, whose alias is timestamp", () => {
    const buf = Buffer.from([0, 0, 0, 0, 0, 0, 7, 209]);
    expect(check(buf, "rowversion")).toBe(buf);
    expect(check(buf, "timestamp")).toBe(buf);
  });

  it("still passes null and undefined through", () => {
    for (const type of others) {
      expect(check(null, type), type).toBeNull();
      expect(check(undefined, type), type).toBeUndefined();
    }
  });
});

describe("the declaration itself", () => {
  it("names mssql when the type is one of another product", () => {
    expect(() => check(1, "varchar2(10)")).toThrow(/mssql has no type "varchar2\(10\)"/);
    expect(() => check(1, "jsonb")).toThrow(/mssql has no type "jsonb"/);
  });

  it("resolves every alias the catalogue claims", () => {
    expect(check(1, "integer")).toBe(1);
    expect(check(1.5, "numeric(10,2)")).toBe(1.5);
    expect(check(1.5, "dec(10,2)")).toBe(1.5);
    expect(check("ab", "character(2)")).toBe("ab");
    expect(check("ab", "char varying(2)")).toBe("ab");
    expect(check("ab", "character varying(2)")).toBe("ab");
    expect(check("ab", "national char varying(2)")).toBe("ab");
    expect(check("ab", "national character(2)")).toBe("ab");
  });

  it("allows (max) on exactly three types", () => {
    expect(check("a", "varchar(max)")).toBe("a");
    expect(check("a", "nvarchar(max)")).toBe("a");
    expect(check(Buffer.from("a"), "varbinary(max)")).toHaveLength(1);
    for (const type of ["char(max)", "nchar(max)", "binary(max)", "int(max)", "decimal(max)", "datetime2(max)"]) {
      expect(() => check(1, type), type).toThrow(ParameterError);
    }
  });

  it("passes null and undefined through whatever the column type", () => {
    for (const type of Object.keys(typesFor("mssql"))) {
      expect(check(null, type), type).toBeNull();
      expect(check(undefined, type), type).toBeUndefined();
    }
  });

  it("checks every element of a spread parameter", () => {
    expect(coerceParam("ids", [1, 2, 3], "int", "mssql")).toEqual([1, 2, 3]);
    expect(() => coerceParam("ids", [1, -1, 3], "tinyint", "mssql")).toThrow(
      /Parameter :ids\[1\] — -1 is outside tinyint/,
    );
  });
});
