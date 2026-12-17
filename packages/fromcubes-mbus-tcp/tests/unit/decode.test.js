const { FrameReader } = require("../../lib/frame");
const { decodeTelegram, combineTelegrams, secondaryAddressOf } = require("../../lib/decode");
const { FIXED_UNIT, unitName } = require("../../lib/tables");
const { frames } = require("../fixtures/libmbus-frames.json");

const HEADER = [0x78, 0x56, 0x34, 0x12, 0x24, 0x40, 0x01, 0x07, 0x55, 0, 0, 0];
const variable = (...records) => ({ ci: 0x72, data: Buffer.from([...HEADER, ...records]) });
const record = (...bytes) => decodeTelegram(variable(...bytes)).DataRecord[0];
const valueOf = (...bytes) => record(...bytes).Value;

/**
 * Telegrams recorded from real meters, with what libmbus's own test suite says
 * they mean. Every difference has to be one of those listed here.
 */
describe("libmbus's reference telegrams", () => {
  const reversed = (hex) => hex.split(" ").reverse().join(" ");
  const sameValue = (ours, reference, kind) => {
    if (String(ours) === reference) return true;
    // "No date" instead of a date that is none. 2027 is libmbus's reading of year 127, "every year".
    if (ours === null) return ["", "2000-00-00", "1900-01-00T00:00:00", "2027-01-01T00:00:00"].includes(reference);
    // Bytes in the order sent, as node-mbus gives them; newer libmbus turns them round.
    if (typeof ours === "string" && /^[0-9A-F]{2}( [0-9A-F]{2})*$/.test(ours)) return reversed(ours) === reference;
    if (typeof ours !== "number" || reference === "") return false;
    // Variable-length BCD: libmbus shows the bytes, the number is in them.
    if (kind === "lvar") return String(ours) === reference.replaceAll(" ", "");
    // 32-bit floats: libmbus prints six decimals of the nearest double.
    return Math.abs(ours - Number(reference)) <= Math.max(1e-6, Math.abs(ours) * 1e-7);
  };

  test("there are enough of them", () => {
    expect(frames.filter((f) => f.name.startsWith("test-frames/")).length).toBeGreaterThan(70);
  });

  const telegramOf = ({ hex }) => new FrameReader().push(Buffer.from(hex, "hex")).find((f) => f.type === "long");

  test.each(frames.filter((f) => f.DataRecord && !f.SlaveInformation.Error).map((f) => [f.name, f]))(
    "%s",
    (name, reference) => {
      const got = decodeTelegram(telegramOf(reference));
      const info = { ...reference.SlaveInformation };
      // Text in libmbus's XML; here the numbers they are.
      expect(got.SlaveInformation.Status).toBe(parseInt(info.Status, 16));
      if (info.Signature !== undefined) expect(got.SlaveInformation.Signature).toBe(parseInt(info.Signature, 16));
      for (const key of Object.keys(info)) {
        if (key !== "Status" && key !== "Signature") expect(String(got.SlaveInformation[key]), key).toBe(info[key]);
      }
      expect(Object.keys(got.SlaveInformation).sort()).toEqual(Object.keys(info).sort());

      expect(got.DataRecord).toHaveLength(reference.DataRecord.length);
      got.DataRecord.forEach((ours, i) => {
        const theirs = reference.DataRecord[i];
        expect(Object.keys(ours).sort(), `#${i}`).toEqual(Object.keys(theirs).sort());
        for (const key of Object.keys(theirs)) {
          if (key !== "Value") expect(String(ours[key]), `#${i} ${key}`).toBe(theirs[key]);
        }
        const kind = name.endsWith("example_bcd_lvar") ? "lvar" : "";
        expect(sameValue(ours.Value, theirs.Value, kind), `#${i}: ${ours.Value} for ${theirs.Value}`).toBe(true);
      });
    },
  );

  test.each(frames.filter((f) => f.SlaveInformation?.Error).map((f) => [f.name, f]))("%s", (_name, reference) => {
    expect(() => decodeTelegram(telegramOf(reference))).toThrow(
      expect.objectContaining({
        code: "DEVICE_ERROR",
        message: expect.stringContaining(reference.SlaveInformation.Error),
      }),
    );
  });

  test.each(frames.filter((f) => f.name.startsWith("error-frames/") && !f.SlaveInformation).map((f) => [f.name, f]))(
    "%s is refused",
    (_name, reference) => {
      expect(() => decodeTelegram(telegramOf(reference))).toThrow(expect.objectContaining({ code: "DECODE_ERROR" }));
    },
  );
});

describe("values", () => {
  test.each([
    ["8-bit", [0x01, 0x13, 0xff], -1],
    ["16-bit", [0x02, 0x13, 0x00, 0x80], -32768],
    ["24-bit", [0x03, 0x13, 0xff, 0xff, 0x7f], 8388607],
    ["32-bit", [0x04, 0x13, 0xfe, 0xff, 0xff, 0xff], -2],
    ["48-bit", [0x06, 0x13, 0, 0, 0, 0, 0, 0x80], -(2 ** 47)],
    ["64-bit", [0x07, 0x13, 1, 0, 0, 0, 0, 0, 0, 0], 1],
    ["64-bit beyond what a number holds, as text", [0x07, 0x13, 1, 0, 0, 0, 0, 0, 0x20, 0], "9007199254740993"],
    ["float", [0x05, 0x13, 0x66, 0x66, 0x46, 0x40], 3.1],
    ["float that is no number", [0x05, 0x13, 0, 0, 0xc0, 0x7f], null],
    ["BCD", [0x0c, 0x13, 0x78, 0x56, 0x34, 0x12], 12345678],
    ["negative BCD", [0x0a, 0x13, 0x23, 0xf1], -123],
    ["12-digit BCD", [0x0e, 0x13, 0x12, 0x90, 0x78, 0x56, 0x34, 0x12], 123456789012],
    ["BCD with no digits in it, as text", [0x0a, 0x13, 0xff, 0xff], "FFFF"],
    ["BCD with an error code in it, as text", [0x0a, 0x13, 0x3a, 0x12], "123A"],
    ["BCD during an error state", [0x3a, 0x13, 0x34, 0x12], 1234],
    ["text", [0x0d, 0x13, 3, 0x43, 0x42, 0x41], "ABC"],
    ["text that looks like a number stays text", [0x0d, 0x13, 3, 0x33, 0x32, 0x30], "023"],
    ["variable-length BCD", [0x0d, 0x13, 0xc2, 0x34, 0x12], 1234],
    ["negative variable-length BCD", [0x0d, 0x13, 0xd2, 0x34, 0x12], -1234],
    ["binary", [0x0d, 0x13, 0xe2, 0xab, 0x01], "AB 01"],
    ["no data", [0x00, 0x13], ""],
  ])("%s", (_name, bytes, expected) => expect(valueOf(...bytes)).toBe(expected));

  test.each([
    ["date", [0x02, 0x6c, 0xcd, 0x13], "2014-03-13"],
    ["date that is none", [0x02, 0x6c, 0x00, 0x00], null],
    ["date of all ones", [0x02, 0x6c, 0xff, 0xff], null],
    ["date and time", [0x04, 0x6d, 0x0b, 0x0b, 0xcd, 0x13], "2014-03-13T11:11:00"],
    ["date and time, century given", [0x04, 0x6d, 0x0b, 0x2b, 0xcd, 0x13], "2014-03-13T11:11:00"],
    ["date and time, old meter before 2000", [0x04, 0x6d, 0x10, 0x09, 0x05, 0xc5], "1996-05-05T09:16:00"],
    ["date and time marked invalid", [0x04, 0x6d, 0x8b, 0x0b, 0xcd, 0x13], null],
    ["date and time with seconds", [0x06, 0x6d, 0x1e, 0x0b, 0x0b, 0xcd, 0x13, 0x00], "2014-03-13T11:11:30"],
    ["tariff start", [0x04, 0xfd, 0x30, 0x0b, 0x0b, 0xcd, 0x13], "2014-03-13T11:11:00"],
  ])("%s", (_name, bytes, expected) => expect(valueOf(...bytes)).toBe(expected));
});

describe("records", () => {
  test("storage number, tariff and subunit come from every extension", () => {
    expect(record(0xc1, 0xb2, 0x51, 0x13, 5)).toEqual({
      Function: "Instantaneous value",
      StorageNumber: 1 + 2 * 2 + 1 * 32,
      Tariff: 3 + 1 * 4,
      Device: 0 + 1 * 2,
      Unit: "Volume (m m^3)",
      Value: 5,
    });
  });

  test("the largest storage number is not cut to 32 bits", () => {
    const { StorageNumber } = record(0xc1, ...Array(9).fill(0x8f), 0x0f, 0x13, 5);
    expect(StorageNumber).toBe(2 ** 41 - 1);
  });

  test("filler bytes are skipped", () => {
    expect(decodeTelegram(variable(0x2f, 0x2f, 0x01, 0x13, 5, 0x2f)).DataRecord).toHaveLength(1);
  });

  test("0x1F says that another telegram follows, 0x0F does not", () => {
    expect(decodeTelegram(variable(0x1f)).more).toBe(true);
    expect(decodeTelegram(variable(0x0f, 0x1f))).toMatchObject({
      more: false,
      DataRecord: [{ Function: "Manufacturer specific", Value: "1F" }],
    });
  });

  test("a unit in plain text, after the extensions or (some meters) before them", () => {
    expect(record(0x01, 0x7c, 3, 0x43, 0x42, 0x41, 5)).toMatchObject({ Unit: "ABC", Value: 5 });
    expect(record(0x01, 0xfc, 0x74, 3, 0x43, 0x42, 0x41, 5)).toMatchObject({ Unit: "1e-2  ABC", Value: 5 });
    expect(record(0x01, 0xfc, 3, 0x48, 0x52, 0x25, 0x74, 5)).toMatchObject({ Unit: "1e-2  %RH", Value: 5 });
  });

  test("no cut or damaged telegram gets past the decoder as anything but an MbusError", () => {
    for (const { hex } of frames) {
      const frame = new FrameReader().push(Buffer.from(hex, "hex")).find((f) => f.type === "long");
      if (!frame) continue;
      for (let length = 0; length < frame.data.length; length++) {
        try {
          decodeTelegram({ ci: frame.ci, data: frame.data.subarray(0, length) });
        } catch (err) {
          expect(err.name, `${hex} cut to ${length}: ${err.stack}`).toBe("MbusError");
        }
      }
    }
  });
});

describe("units", () => {
  test("every VIF and extension has a name", () => {
    for (let code = 0; code < 256; code++) {
      for (const vif of [code, 0xfb, 0xfd, 0xfc]) {
        const name = unitName({ vif, vife: [code & 0x7f], customVif: "x" });
        expect(name, `${vif} ${code}`).toMatch(/\S/);
        expect(name).not.toMatch(/undefined|NaN/);
      }
    }
  });

  // libmbus has these two the other way round: a value 10 times too small or too large.
  test("fixed structure: 0x0D is 100 kJ, 0x0E is MJ", () => {
    expect(FIXED_UNIT).toHaveLength(64);
    expect([FIXED_UNIT[0x05], FIXED_UNIT[0x0d], FIXED_UNIT[0x0e], FIXED_UNIT[0x2c], FIXED_UNIT[0x3f]]).toEqual([
      "kWh",
      "100 kJ",
      "MJ",
      "m^3",
      "without units",
    ]);
  });
});

describe("a fixed-structure answer", () => {
  const data = (status) => Buffer.from([0x78, 0x56, 0x34, 0x12, 10, status, 0xe9, 0x7e, 1, 0, 0, 0, 0x35, 1, 0, 0]);

  test("BCD counters", () => {
    expect(decodeTelegram({ ci: 0x73, data: data(0) })).toEqual({
      more: false,
      SlaveInformation: { Id: 12345678, Medium: "Water", AccessNumber: 10, Status: 0 },
      DataRecord: [
        { Function: "Actual value", Unit: "l", Value: 1 },
        { Function: "Actual value", Unit: "reserved but historic", Value: 135 },
      ],
    });
  });

  test("binary, stored counters", () => {
    expect(decodeTelegram({ ci: 0x73, data: data(0xc0) }).DataRecord[1]).toMatchObject({
      Function: "Stored value",
      Value: 0x135,
    });
  });

  test("carries the meter number, not a whole secondary address", () => {
    expect(secondaryAddressOf({ ci: 0x73, data: data(0) })).toBe("12345678");
    expect(secondaryAddressOf(variable())).toBe("1234567824400107");
    expect(secondaryAddressOf({ ci: 0x70, data: Buffer.from([1]) })).toBe(null);
  });
});

test("several telegrams become one reading with the records numbered through", () => {
  const telegrams = [variable(0x01, 0x13, 1, 0x1f), variable(0x01, 0x13, 2)].map(decodeTelegram);
  expect(combineTelegrams(telegrams).DataRecord.map((r) => [r.id, r.frame, r.Value])).toEqual([
    [0, 0, 1],
    [1, 0, ""],
    [2, 1, 2],
  ]);
  expect(combineTelegrams(telegrams.slice(1)).DataRecord[0]).not.toHaveProperty("frame");
});
