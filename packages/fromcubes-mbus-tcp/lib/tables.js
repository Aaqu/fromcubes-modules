"use strict";

// Names for the codes in an M-Bus telegram. The texts are libmbus's, so a flow
// written for node-red-contrib-m-bus finds the units it already compares with.
// Ported from libmbus (BSD-3-Clause, see THIRD-PARTY-NOTICES.md).

const hex2 = (n) => n.toString(16).padStart(2, "0");

// ---------------------------------------------------------------------------
// Medium
// ---------------------------------------------------------------------------

const MEDIUM = {
  0x00: "Other",
  0x01: "Oil",
  0x02: "Electricity",
  0x03: "Gas",
  0x04: "Heat: Outlet",
  0x05: "Steam",
  0x06: "Warm water (30-90°C)",
  0x07: "Water",
  0x08: "Heat Cost Allocator",
  0x09: "Compressed Air",
  0x0a: "Cooling load meter: Outlet",
  0x0b: "Cooling load meter: Inlet",
  0x0c: "Heat: Inlet",
  0x0d: "Heat / Cooling load meter",
  0x0e: "Bus/System",
  0x0f: "Unknown Medium",
  0x10: "Irrigation Water",
  0x11: "Water Logger",
  0x12: "Gas Logger",
  0x13: "Gas Converter",
  0x14: "Calorific value",
  0x15: "Hot water (>90°C)",
  0x16: "Cold water",
  0x17: "Dual water",
  0x18: "Pressure",
  0x19: "A/D Converter",
  0x1a: "Smoke Detector",
  0x1b: "Ambient Sensor",
  0x1c: "Gas Detector",
  0x20: "Breaker: Electricity",
  0x21: "Valve: Gas or Water",
  0x25: "Customer Unit: Display Device",
  0x28: "Waste Water",
  0x29: "Garbage",
  0x30: "Service Unit",
  0x36: "Radio Converter: System",
  0x37: "Radio Converter: Meter",
};

const RESERVED_MEDIUM = new Set([
  0x22, 0x23, 0x24, 0x26, 0x27, 0x2a, 0x2b, 0x2c, 0x2d, 0x2e, 0x2f, 0x31, 0x32, 0x33, 0x34, 0x38, 0x39, 0x3a, 0x3b,
  0x3c, 0x3d, 0x3e, 0x3f,
]);

const mediumName = (code) =>
  MEDIUM[code] ?? (RESERVED_MEDIUM.has(code) ? "Reserved" : `Unknown medium (0x${hex2(code)})`);

const FIXED_MEDIUM = [
  "Other",
  "Oil",
  "Electricity",
  "Gas",
  "Heat",
  "Steam",
  "Hot Water",
  "Water",
  "H.C.A.",
  "Reserved",
  "Gas Mode 2",
  "Heat Mode 2",
  "Hot Water Mode 2",
  "Water Mode 2",
  "H.C.A. Mode 2",
  "Reserved",
];

// The unit byte of a fixed-structure reply. libmbus has 0x0D and 0x0E the wrong
// way round (its own comment table and the standard agree with this order).
const FIXED_UNIT = [
  "h,m,s",
  "D,M,Y",
  ...["Wh", "kWh", "MWh", "kJ", "MJ", "GJ", "W", "kW", "MW", "kJ/h", "MJ/h", "GJ/h"].flatMap(decades),
  ...["ml", "l", "m^3", "ml/h", "l/h", "m^3/h"].flatMap(decades),
  "1e-3 °C",
  "units for HCA",
  "reserved",
  "reserved",
  "reserved",
  "reserved",
  "reserved but historic",
  "without units",
];

function decades(unit) {
  return [unit, `10 ${unit}`, `100 ${unit}`];
}

// ---------------------------------------------------------------------------
// Value information (VIF / VIFE)
// ---------------------------------------------------------------------------

const PREFIX = { 0: "", "-3": "m", "-6": "my", 1: "10 ", 2: "100 ", 3: "k", 4: "10 k", 5: "100 k", 6: "M", 9: "G" };
const prefix = (exp) => PREFIX[exp] ?? `1e${exp} `;

const DURATION = ["seconds", "minutes", "hours", "days"];
const DURATION_NN = ["second(s)", "minute(s)", "hour(s)", "day(s)"];
const DURATION_PP = ["hour(s)", "day(s)", "month(s)", "year(s)"];

function vifUnit(vif) {
  const code = vif & 0x7f;
  const nnn = code & 0x07;
  const nn = code & 0x03;
  switch (code & 0x78) {
    case 0x00:
      return `Energy (${prefix(nnn - 3)}Wh)`;
    case 0x08:
      return `Energy (${prefix(nnn)}J)`;
    case 0x10:
      return `Volume (${prefix(nnn - 6)} m^3)`;
    case 0x18:
      return `Mass (${prefix(nnn - 3)}kg)`;
    case 0x20:
      return `${code & 0x04 ? "Operating time" : "On time"} (${DURATION[nn]})`;
    case 0x28:
      return `Power (${prefix(nnn - 3)}W)`;
    case 0x30:
      return `Power (${prefix(nnn)}J/h)`;
    case 0x38:
      return `Volume flow (${prefix(nnn - 6)} m^3/h)`;
    case 0x40:
      return `Volume flow (${prefix(nnn - 7)} m^3/min)`;
    case 0x48:
      return `Volume flow (${prefix(nnn - 9)} m^3/s)`;
    case 0x50:
      return `Mass flow (${prefix(nnn - 3)} kg/h)`;
    case 0x58:
      return `${code & 0x04 ? "Return" : "Flow"} temperature (${prefix(nn - 3)}deg C)`;
    case 0x60:
      return `${code & 0x04 ? "External temperature" : "Temperature Difference"} (${prefix(nn - 3)} deg C)`;
    case 0x70:
      return `${code & 0x04 ? "Actuality" : "Averaging"} Duration (${DURATION[nn]})`;
  }
  if ((code & 0x7c) === 0x68) return `Pressure (${prefix(nn - 3)} bar)`;
  switch (code) {
    case 0x6c:
      return "Time Point (date)";
    case 0x6d:
      return "Time Point (time & date)";
    case 0x6e:
      return "Units for H.C.A.";
    case 0x6f:
      return "Reserved";
    case 0x78:
      return "Fabrication number";
    case 0x7a:
      return "Bus Address";
    case 0x7f:
      return "Manufacturer specific";
  }
  return `Unknown (VIF=0x${hex2(vif).toUpperCase()})`;
}

// First extension table: VIF 0xFB.
function vifeUnitFb(vife) {
  const code = vife & 0x7f;
  const n = code & 0x01;
  const nn = code & 0x03;
  const tenth = n === 0 ? "0.1 " : "";
  switch (code & 0x7e) {
    case 0x00:
      return `Energy (${tenth}MWh)`;
    case 0x08:
      return `Energy (${tenth}GJ)`;
    case 0x10:
      return `Volume (${prefix(n + 2)}m3)`;
    case 0x18:
      return `Mass (${prefix(n + 2)}t)`;
    case 0x22:
      return `Volume (${tenth}american gallon)`;
    case 0x28:
      return `Power (${tenth}MW)`;
    case 0x30:
      return `Power (${tenth}GJ/h)`;
  }
  switch (code) {
    case 0x21:
      return "Volume (0.1 feet^3)";
    case 0x24:
      return "Volume flow (0.001 american gallon/min)";
    case 0x25:
      return "Volume flow (american gallon/min)";
    case 0x26:
      return "Volume flow (american gallon/h)";
  }
  switch (code & 0x7c) {
    case 0x58:
      return `Flow Temperature (${prefix(nn - 3)} degree F)`;
    case 0x5c:
      return `Return Temperature (${prefix(nn - 3)} degree F)`;
    case 0x60:
      return `Temperature Difference (${prefix(nn - 3)} degree F)`;
    case 0x64:
      return `External Temperature (${prefix(nn - 3)} degree F)`;
    case 0x70:
      return `Cold / Warm Temperature Limit (${prefix(nn - 3)} degree F)`;
    case 0x74:
      return `Cold / Warm Temperature Limit (${prefix(nn - 3)} degree C)`;
  }
  if (code >= 0x78) return `cumul. count max power (${prefix((code & 0x07) - 3)} W)`;
  if (code === 0x50 || code === 0x51) return `Unrecognized VIF 0xFB extension: 0x${hex2(vife)}`;
  return `Reserved (0x${hex2(vife)})`;
}

const FD = {
  0x08: "Access Number (transmission count)",
  0x09: "Medium (as in fixed header)",
  0x0a: "Manufacturer (as in fixed header)",
  0x0b: "Parameter set identification",
  0x0c: "Model / Version",
  0x0d: "Hardware version",
  0x0e: "Firmware version",
  0x0f: "Software version",
  0x10: "Customer location",
  0x11: "Customer",
  0x12: "Access Code User",
  0x13: "Access Code Operator",
  0x14: "Access Code System Operator",
  0x15: "Access Code Developer",
  0x16: "Password",
  0x17: "Error flags",
  0x18: "Error mask",
  0x1a: "Digital output (binary)",
  0x1b: "Digital input (binary)",
  0x1c: "Baudrate",
  0x1d: "response delay time",
  0x1e: "Retry",
  0x20: "First storage # for cyclic storage",
  0x21: "Last storage # for cyclic storage",
  0x22: "Size of storage block",
  0x28: "Storage interval month(s)",
  0x29: "Storage interval year(s)",
  0x30: "Start (date/time) of tariff",
  0x38: "Period of tariff months(s)",
  0x39: "Period of tariff year(s)",
  0x3a: "dimensionless / no VIF",
  0x60: "Reset counter",
  0x61: "Cumulation counter",
  0x62: "Control signal",
  0x63: "Day of week",
  0x64: "Week number",
  0x65: "Time point of day change",
  0x66: "State of parameter activation",
  0x67: "Special supplier information",
  0x70: "Date and time of battery change",
};

// Second extension table: VIF 0xFD.
function vifeUnitFd(vife) {
  const code = vife & 0x7f;
  const nn = code & 0x03;
  if (FD[code]) return FD[code];
  if ((code & 0x70) === 0x40) return `${prefix((code & 0x0f) - 9)} V`;
  if ((code & 0x70) === 0x50) return `${prefix((code & 0x0f) - 12)} A`;
  if (code > 0x70) return "Reserved VIF extension";
  switch (code & 0x7c) {
    case 0x00:
      return `Credit of ${prefix(nn - 3)} of the nominal local legal currency units`;
    case 0x04:
      return `Debit of ${prefix(nn - 3)} of the nominal local legal currency units`;
    case 0x24:
      return `Storage interval ${DURATION_NN[nn]}`;
    case 0x2c:
      return `Duration since last readout ${DURATION_NN[nn]}`;
    case 0x30:
      return `Duration of tariff ${DURATION_NN[nn]}`;
    case 0x34:
      return `Period of tariff ${DURATION_NN[nn]}`;
    case 0x68:
      return `Duration since last cumulation ${DURATION_PP[nn]}`;
    case 0x6c:
      return `Operating time battery ${DURATION_PP[nn]}`;
  }
  return "Reserved";
}

/** @param {{vif: number, vife: number[], customVif: string}} vib */
function unitName({ vif, vife, customVif }) {
  if (vif === 0xfb) return vifeUnitFb(vife[0]);
  if (vif === 0xfd) return vifeUnitFd(vife[0]);
  if (vif === 0xfc && (vife[0] & 0x78) === 0x70) return `${prefix((vife[0] & 0x07) - 6)} ${customVif}`;
  if (vif === 0xfc) return `${customVif} (with unsupported extensions)`;
  if (vif === 0x7c) return customVif;
  return vifUnit(vif);
}

// ---------------------------------------------------------------------------
// Function, application errors
// ---------------------------------------------------------------------------

const FUNCTION = ["Instantaneous value", "Maximum value", "Minimum value", "Value during error state"];

const APPLICATION_ERROR = [
  "Unspecified error",
  "Unimplemented CI-Field",
  "Buffer too long, truncated",
  "Too many records",
  "Premature end of record",
  "More than 10 DIFE´s",
  "More than 10 VIFE´s",
  "Reserved",
  "Application busy",
  "Too many readouts",
];

const applicationError = (code) => APPLICATION_ERROR[code] ?? `Unknown error (0x${hex2(code).toUpperCase()})`;

// ---------------------------------------------------------------------------
// Product names: manufacturer → version → name
// ---------------------------------------------------------------------------

const range = (from, to, name) => Object.fromEntries(Array.from({ length: to - from + 1 }, (_, i) => [from + i, name]));

const SENSOCO = {
  0x30: "Sensoco PT100",
  0x41: "Sensoco 2-NTC",
  0x45: "Sensoco Laser Light",
  0x48: "Sensoco ADIO",
  0x51: "Sensoco THU",
  0x61: "Sensoco THU",
  0x80: "Sensoco PulseCounter for E-Meter",
};

const PRODUCT = {
  ABB: { 0x02: "ABB Delta-Meter", 0x20: "ABB B21 113-100" },
  ACW: {
    0x09: "Itron CF Echo 2",
    0x0a: "Itron CF 51",
    0x0b: "Itron CF 55",
    0x0e: "Itron BM +m",
    0x0f: "Itron CF 800",
    0x14: "Itron CYBLE M-Bus 1.4",
  },
  AMT: {
    ...range(0x00, 0x3f, "Aquametro AMTRON"),
    ...range(0x40, 0x7f, "Aquametro SAPHIR"),
    ...range(0x80, 0xbf, "Aquametro CALEC MB"),
    ...range(0xc0, 0xff, "Aquametro CALEC ST"),
  },
  EFE: { 0x00: "Engelmann / Elster SensoStar 2", 0x01: "Engelmann SensoStar 2C" },
  ELS: { 0x02: "Elster TMP-A", 0x0a: "Elster Falcon", 0x2f: "Elster F96 Plus" },
  ELV: { ...range(0x14, 0x1d, "Elvaco CMa10"), ...range(0x32, 0x3b, "Elvaco CMa11") },
  EMH: { 0x00: "EMH DIZ" },
  GMC: { 0xe6: "GMC-I A230 EMMOD 206" },
  HYD: { 0x28: "ABB F95 Typ US770", 0x2f: "Hydrometer Sharky 775" },
  KAM: { 0x01: "Kamstrup 382 (6850-005)", 0x08: "Kamstrup Multical 601" },
  LSE: { 0x99: "Siemens WFH21" },
  LUG: {
    0x02: "Landis & Gyr Ultraheat 2WR5",
    0x03: "Landis & Gyr Ultraheat 2WR6",
    0x04: "Landis & Gyr Ultraheat UH50",
    0x07: "Landis & Gyr Ultraheat T230",
  },
  NZR: { 0x01: "NZR DHZ 5/63", 0x50: "NZR IC-M2" },
  RAM: { 0x03: "Rossweiner ETK/ETW Modularis" },
  REL: {
    0x08: "Relay PadPuls M1",
    0x12: "Relay PadPuls M4",
    0x20: "Relay Padin 4",
    0x30: "Relay AnDi 4",
    0x40: "Relay PadPuls M2",
  },
  RKE: { 0x69: "Ista sensonic II mbus" },
  SEN: { 0x08: "Sensus PolluCom E", 0x0b: "Sensus PolluTherm", 0x0e: "Sensus PolluStat E", 0x19: "Sensus PolluCom E" },
  SLB: { 0x02: "Allmess Megacontrol CF-50", 0x06: "CF Compact / Integral MK MaXX" },
  SON: { 0x0d: "Sontex Supercal 531" },
  SPX: { 0x31: "Sensus PolluTherm", 0x34: "Sensus PolluTherm" },
  SVM: { 0x08: "Elster F2 / Deltamess F2", 0x09: "Elster F4 / Kamstrup SVM F22" },
  TCH: { 0x26: "Techem m-bus S", 0x40: "Techem ultra S3" },
  WZG: { 0x03: "Modularis ETW-EAX" },
  ZRM: { 0x81: "Minol Minocal C2", 0x82: "Minol Minocal WR3" },
};

// Names that hold for one medium only.
const PRODUCT_BY_MEDIUM = {
  BEC: { 0x02: { 0x00: "Berg DCMi", 0x07: "Berg BLMi" }, 0x0f: { 0x71: "Berg BMB-10S0" } },
  EFE: { 0x06: { 0x00: "Engelmann WaterStar" } },
  EMU: { 0x02: { 0x10: "EMU Professional 3/75 M-Bus" } },
  GAV: {
    0x02: {
      ...range(0x2d, 0x30, "Carlo Gavazzi EM24"),
      ...range(0x39, 0x3a, "Carlo Gavazzi EM21"),
      0x40: "Carlo Gavazzi EM33",
    },
  },
  JAN: { 0x02: { 0x09: "Janitza UMG 96S" } },
};

// Makers who put the type into the first two digits of the meter number.
const PRODUCT_BY_NUMBER = {
  GTE: SENSOCO,
  SBC: { 0x10: "Saia-Burgess ALE3", 0x11: "Saia-Burgess AWD3", 0x19: "Saia-Burgess ALE3" },
  SEO: SENSOCO,
};

/** The product's name, or "" when the meter is not in the table. */
const productName = (manufacturer, version, medium, number) =>
  PRODUCT_BY_MEDIUM[manufacturer]?.[medium]?.[version] ??
  PRODUCT_BY_NUMBER[manufacturer]?.[number] ??
  PRODUCT[manufacturer]?.[version] ??
  "";

module.exports = { mediumName, FIXED_MEDIUM, FIXED_UNIT, unitName, FUNCTION, applicationError, productName };
