"use strict";

// The M-Bus data link layer (EN 13757-2): building the frames a master sends
// and finding the ones a slave sends in a TCP byte stream.

const ACK = 0xe5;
const SHORT_START = 0x10;
const LONG_START = 0x68;
const STOP = 0x16;

const C_SND_NKE = 0x40;
const C_SND_UD = 0x73; // FCB + FCV set, as libmbus sends it
const C_REQ_UD2 = 0x5b; // FCV set
const C_FCB = 0x20;
const CI_SELECT = 0x52;
const NETWORK_LAYER = 253;

const sum = (bytes) => bytes.reduce((a, b) => (a + b) & 0xff, 0);

const shortFrame = (control, address) => Buffer.from([SHORT_START, control, address, (control + address) & 0xff, STOP]);

function longFrame(control, address, ci, data = []) {
  const body = [control, address, ci, ...data];
  return Buffer.from([LONG_START, body.length, body.length, LONG_START, ...body, sum(body), STOP]);
}

/** Reset a slave's link layer; at 253 it also deselects whoever was selected. */
const resetFrame = (address) => shortFrame(C_SND_NKE, address);

/** Ask for a slave's data. Toggling `fcb` asks for the next telegram, keeping it repeats the last one. */
const requestFrame = (address, fcb) => shortFrame(C_REQ_UD2 | (fcb ? C_FCB : 0), address);

/** Select a slave by its secondary address; it then answers at 253. */
function selectFrame(secondary) {
  const bytes = Buffer.from(secondary, "hex");
  const id = [...bytes.subarray(0, 4)].reverse();
  return longFrame(C_SND_UD, NETWORK_LAYER, CI_SELECT, [...id, ...bytes.subarray(4)]);
}

/**
 * Cuts a byte stream into frames. TCP keeps no message borders: a frame may
 * come in pieces, several may come at once, and a gateway passes on line noise.
 * After anything that is not a frame it moves one byte on and looks again.
 */
class FrameReader {
  constructor() {
    this.reset();
  }

  reset() {
    this.buffer = Buffer.alloc(0);
  }

  /** @returns {Array<{type: "ack"|"short"|"long"|"junk"}>} what is complete so far */
  push(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const out = [];
    while (this.buffer.length) {
      const size = this._frameSize();
      if (size > this.buffer.length) break; // the rest is still on its way
      if (size > 0) {
        out.push(this._frame(this.buffer.subarray(0, size)));
        this.buffer = this.buffer.subarray(size);
      } else {
        if (out.at(-1)?.type !== "junk") out.push({ type: "junk" });
        this.buffer = this.buffer.subarray(1);
      }
    }
    return out;
  }

  // Bytes the frame at the front takes; 0 when no frame starts there.
  _frameSize() {
    const b = this.buffer;
    if (b[0] === ACK) return 1;
    if (b[0] === SHORT_START) {
      if (b.length < 5) return 5;
      return b[4] === STOP && b[3] === ((b[1] + b[2]) & 0xff) ? 5 : 0;
    }
    if (b[0] !== LONG_START) return 0;
    if (b.length > 1 && b[1] < 3) return 0;
    if (b.length > 2 && b[1] !== b[2]) return 0;
    if (b.length > 3 && b[3] !== LONG_START) return 0;
    if (b.length < 4) return 4;
    const size = b[1] + 6;
    if (b.length < size) return size;
    return b[size - 1] === STOP && b[size - 2] === sum(b.subarray(4, size - 2)) ? size : 0;
  }

  _frame(bytes) {
    if (bytes[0] === ACK) return { type: "ack" };
    if (bytes[0] === SHORT_START) return { type: "short", control: bytes[1], address: bytes[2] };
    return {
      type: "long",
      control: bytes[4],
      address: bytes[5],
      ci: bytes[6],
      data: Buffer.from(bytes.subarray(7, bytes.length - 2)),
    };
  }
}

/** RSP_UD: user data from a slave, whatever its access-demand and flow-control bits say. */
const isResponse = (frame) => frame.type === "long" && (frame.control & 0xcf) === 0x08;

module.exports = { FrameReader, NETWORK_LAYER, isResponse, longFrame, resetFrame, requestFrame, selectFrame };
