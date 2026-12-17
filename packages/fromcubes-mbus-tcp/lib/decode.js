"use strict";

// The M-Bus application layer (EN 13757-3): what a meter's answer says. Ported
// from libmbus (BSD-3-Clause, see THIRD-PARTY-NOTICES.md); the result has the
// shape node-mbus gives, so flows can move over. Where libmbus hands back a
// wrong value this does not follow it — the README lists those places.

const { MbusError } = require("./errors");
const { mediumName, FIXED_MEDIUM, FIXED_UNIT, unitName, FUNCTION, applicationError, productName } = require("./tables");

const CI_ERROR = 0x70;
const CI_VARIABLE = 0x72;
const CI_FIXED = 0x73;

const DIF_MANUFACTURER = 0x0f;
const DIF_MORE_FOLLOWS = 0x1f;
const DIF_FILLER = 0x2f;
const MAX_EXTENSIONS = 10;

// Data bytes per DIF data field; 0x0D says its length in the data itself.
const DATA_LENGTH = [0, 1, 2, 3, 4, 4, 6, 8, 0, 1, 2, 3, 4, 0, 6, 8];

const decodeError = (message) => new MbusError("DECODE_ERROR", message);

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

const reversedHex = (bytes) => Buffer.from(bytes).reverse().toString("hex").toUpperCase();
const spacedHex = (bytes) =>
  bytes
    .toString("hex")
    .toUpperCase()
    .replace(/..(?=.)/g, "$& ");

// A number, or the same digits as text where a JavaScript number would round them.
const exact = (big) => {
  const n = Number(big);
  return Number.isSafeInteger(n) ? n : big.toString();
};

const integer = (bytes) => exact(BigInt.asIntN(bytes.length * 8, BigInt("0x" + reversedHex(bytes))));

/**
 * Packed decimal digits, least significant byte first. F in the first place is
 * a minus sign. Any other letter is no digit — meters use them to say "no
 * value" or show an error — so the digits come back as text, not as a number
 * that was never measured.
 */
function bcd(bytes) {
  const text = reversedHex(bytes);
  const digits = text.replace(/^F/, "");
  if (digits === "" || !/^\d+$/.test(digits)) return text;
  return exact(BigInt(digits) * (digits.length < text.length ? -1n : 1n));
}

// Digits shown as they stand (meter numbers, values during an error state).
const digitsOrHex = (bytes) => {
  const text = reversedHex(bytes).replace(/^0+(?=.)/, "");
  return /^\d+$/.test(text) ? exact(BigInt(text)) : text;
};

// The shortest decimal that is this 32-bit float: 3.1, not 3.0999999046325684.
function real(bytes) {
  const value = bytes.readFloatLE(0);
  if (!Number.isFinite(value)) return null;
  for (let digits = 1; digits < 9; digits++) {
    const short = Number(value.toPrecision(digits));
    if (Math.fround(short) === value) return short;
  }
  return Number(value.toPrecision(9));
}

const two = (n) => String(n).padStart(2, "0");

// Dates and times are the meter's own wall clock: it sends no time zone, so
// none is added. Null stands for "no date": marked invalid by the meter, all
// zeros or ones, or a pattern such as "every year".
function date(low, high, century = 1) {
  const year = ((low & 0xe0) >> 5) | ((high & 0xf0) >> 1);
  const month = high & 0x0f;
  const day = low & 0x1f;
  if (year > 99 || month < 1 || month > 12 || day < 1) return null;
  // The four-byte form says the century. Old meters leave that at zero.
  const hundreds = century === 0 && year <= 80 ? 1 : century;
  return `${1900 + 100 * hundreds + year}-${two(month)}-${two(day)}`;
}

function dateTime(b) {
  const long = b.length === 6; // with seconds in front
  const [minute, hour, low, high] = long ? b.subarray(1) : b;
  const day = minute & 0x80 ? null : date(low, high, long ? 1 : (hour & 0x60) >> 5);
  return day && `${day}T${two(hour & 0x1f)}:${two(minute & 0x3f)}:${two(long ? b[0] & 0x3f : 0)}`;
}

function value(record) {
  const { dif, vif, vife, data, lvar } = record;
  const isDateTime =
    (vif & 0x7f) === 0x6d || (vif === 0xfd && ((vife[0] & 0x7f) === 0x30 || (vife[0] & 0x7f) === 0x70));
  switch (dif & 0x0f) {
    case 0x00:
    case 0x08:
      return "";
    case 0x02:
      return (vif & 0x7f) === 0x6c ? date(data[0], data[1]) : integer(data);
    case 0x04:
    case 0x06:
      return isDateTime ? dateTime(data) : integer(data);
    case 0x05:
      return real(data);
    case 0x09:
    case 0x0a:
    case 0x0b:
    case 0x0c:
    case 0x0e:
      return (dif & 0x30) === 0x30 ? digitsOrHex(data) : bcd(data);
    case 0x0d:
      if (lvar <= 0xbf) return Buffer.from(data).reverse().toString("latin1");
      if (lvar <= 0xdf) {
        if (data.length === 0) return "";
        const n = bcd(data);
        return lvar >= 0xd0 && typeof n === "number" ? 0 - n : lvar >= 0xd0 ? `-${n}` : n;
      }
      return spacedHex(data);
    case 0x0f:
      return spacedHex(data);
    default:
      return integer(data);
  }
}

// ---------------------------------------------------------------------------
// Variable structure (CI 0x72)
// ---------------------------------------------------------------------------

function manufacturerCode(low, high) {
  const id = (high << 8) | low;
  return String.fromCharCode(((id >> 10) & 0x1f) + 64, ((id >> 5) & 0x1f) + 64, (id & 0x1f) + 64);
}

/** The meter's own address as a secondary address: 16 characters, or 8 from a fixed-structure reply. */
function secondaryAddressOf(frame) {
  if (frame.ci === CI_VARIABLE && frame.data.length >= 12) {
    return reversedHex(frame.data.subarray(0, 4)) + frame.data.toString("hex", 4, 8).toUpperCase();
  }
  if (frame.ci === CI_FIXED && frame.data.length >= 4) return reversedHex(frame.data.subarray(0, 4));
  return null;
}

// A byte count from the LVAR byte of variable-length data.
function variableLength(lvar) {
  if (lvar <= 0xbf) return lvar; // text
  if (lvar <= 0xef) return lvar & 0x0f; // BCD with two digits a byte, or binary
  if (lvar <= 0xf4) return 4 * (lvar - 0xec); // longer binary
  if (lvar === 0xf5) return 48;
  if (lvar === 0xf6) return 64;
  throw decodeError(`Reserved variable length 0x${lvar.toString(16)}`);
}

function parseRecords(data) {
  try {
    return cutRecords(data, false);
  } catch (err) {
    // The standard puts a unit in plain text after the extensions; some meters
    // (Elvaco CMa10) put it before them.
    try {
      return cutRecords(data, true);
    } catch {
      throw err;
    }
  }
}

function cutRecords(data, textFirst) {
  const records = [];
  let more = false;
  let i = 12;

  const next = (what) => {
    if (i >= data.length) throw decodeError(`Premature end of record at ${what}`);
    return data[i++];
  };
  const take = (length, what) => {
    if (i + length > data.length) throw decodeError(`Premature end of record at ${what}`);
    i += length;
    return data.subarray(i - length, i);
  };
  const extensions = (first, what) => {
    const out = [];
    for (let byte = first; byte & 0x80;) {
      if (out.length >= MAX_EXTENSIONS) throw decodeError(`Too many ${what}`);
      byte = next(what);
      out.push(byte);
    }
    return out;
  };

  while (i < data.length) {
    const dif = data[i++];
    if (dif === DIF_FILLER) continue;
    if (dif === DIF_MANUFACTURER || dif === DIF_MORE_FOLLOWS) {
      if (dif === DIF_MORE_FOLLOWS) more = true;
      records.push({ dif, data: take(data.length - i, "data") });
      break;
    }
    const dife = extensions(dif, "DIFE");
    const vif = next("VIF");
    const text = () =>
      Buffer.from(take(next("text VIF"), "text VIF"))
        .reverse()
        .toString("latin1");
    const hasText = (vif & 0x7f) === 0x7c;
    let customVif = hasText && textFirst ? text() : "";
    const vife = extensions(vif, "VIFE");
    if (hasText && !textFirst) customVif = text();
    let length = DATA_LENGTH[dif & 0x0f];
    let lvar = 0;
    if ((dif & 0x0f) === 0x0d) {
      lvar = next("data");
      length = variableLength(lvar);
    }
    records.push({ dif, dife, vif, vife, customVif, lvar, data: take(length, "data") });
  }
  return { records, more };
}

function describeRecord(record) {
  const { dif, dife } = record;
  if (dif === DIF_MANUFACTURER) return { Function: "Manufacturer specific", Value: spacedHex(record.data) };
  if (dif === DIF_MORE_FOLLOWS) return { Function: "More records follow", Value: spacedHex(record.data) };
  const out = {
    Function: FUNCTION[(dif & 0x30) >> 4],
    // Ten extensions give 41 bits: beyond what `|` and `<<` can hold.
    StorageNumber: dife.reduce((n, e, k) => n + (e & 0x0f) * 2 ** (1 + 4 * k), (dif & 0x40) >> 6),
  };
  if (dife.length) {
    out.Tariff = dife.reduce((n, e, k) => n + ((e & 0x30) >> 4) * 4 ** k, 0);
    out.Device = dife.reduce((n, e, k) => n + ((e & 0x40) >> 6) * 2 ** k, 0);
  }
  out.Unit = unitName(record);
  out.Value = value(record);
  return out;
}

function decodeVariable({ data }) {
  if (data.length < 12) throw decodeError("Variable header too short");
  const manufacturer = manufacturerCode(data[4], data[5]);
  const { records, more } = parseRecords(data);
  return {
    more,
    SlaveInformation: {
      Id: digitsOrHex(data.subarray(0, 4)),
      Manufacturer: manufacturer,
      Version: data[6],
      ProductName: productName(manufacturer, data[6], data[7], data[3]),
      Medium: mediumName(data[7]),
      AccessNumber: data[8],
      Status: data[9],
      Signature: data.readUInt16LE(10),
    },
    DataRecord: records.map(describeRecord),
  };
}

// ---------------------------------------------------------------------------
// Fixed structure (CI 0x73)
// ---------------------------------------------------------------------------

function decodeFixed({ data }) {
  if (data.length !== 16) throw decodeError("Invalid length for fixed data");
  const status = data[5];
  const counter = (type, bytes) => ({
    Function: status & 0x40 ? "Stored value" : "Actual value",
    Unit: FIXED_UNIT[type & 0x3f],
    Value: status & 0x80 ? integer(bytes) : digitsOrHex(bytes),
  });
  return {
    more: false,
    SlaveInformation: {
      Id: digitsOrHex(data.subarray(0, 4)),
      Medium: FIXED_MEDIUM[(data[6] >> 6) | ((data[7] >> 6) << 2)],
      AccessNumber: data[4],
      Status: status,
    },
    DataRecord: [counter(data[6], data.subarray(8, 12)), counter(data[7], data.subarray(12, 16))],
  };
}

/**
 * One telegram, `more` saying whether the meter has another one.
 * @throws {MbusError} DEVICE_ERROR when the meter reports one, DECODE_ERROR otherwise
 */
function decodeTelegram(frame) {
  switch (frame.ci) {
    case CI_VARIABLE:
      return decodeVariable(frame);
    case CI_FIXED:
      return decodeFixed(frame);
    case CI_ERROR:
      throw new MbusError("DEVICE_ERROR", `The meter reports: ${applicationError(frame.data[0] ?? 0)}`);
    default:
      throw decodeError(`Unsupported answer, CI field 0x${frame.ci.toString(16).padStart(2, "0")}`);
  }
}

/** A whole reading from its telegrams: the first one's header, every one's records, numbered through. */
function combineTelegrams(telegrams) {
  const several = telegrams.length > 1;
  const records = telegrams.flatMap((t, frame) => t.DataRecord.map((r) => (several ? { frame, ...r } : r)));
  return {
    SlaveInformation: telegrams[0].SlaveInformation,
    DataRecord: records.map((r, id) => ({ id, ...r })),
  };
}

module.exports = { decodeTelegram, combineTelegrams, secondaryAddressOf };
