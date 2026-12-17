"use strict";

const net = require("node:net");
const { FrameReader, longFrame } = require("../../lib/frame");
const { matchesSecondary } = require("../../lib/address");

/**
 * An M-Bus meter as the standard describes one: it answers to its primary
 * address, to 254, and to 253 while selected. It keeps a frame count bit per
 * link address — the same bit twice repeats the last telegram, a reset (or a
 * new selection) forgets it.
 *
 * Faults are counters or switches a test sets on the fly.
 */
class Meter {
  constructor({ primary = 0, secondary = "1234567824400107", read = null, records = [[0x01, 0x13, 0x05]], ci = 0x72 }) {
    Object.assign(this, { primary, secondary, ci });
    /** Called for each new reading; returns its telegrams, each a list of record bytes. */
    this.read = read ?? (() => [records.flat()]);
    this.selected = false;
    this.link = new Map();
    this.access = 0;
    this.readings = 0;

    this.mute = false; // never answers
    this.ignoreRequests = 0; // how many requests for data to leave unanswered
    this.damage = 0; // how many answers to send with a wrong checksum
    this.delay = 0; // ms before an answer
    this.silentReset = false; // does not acknowledge SND_NKE
  }

  header() {
    const id = [...Buffer.from(this.secondary.slice(0, 8), "hex")].reverse();
    return [...id, ...Buffer.from(this.secondary.slice(8), "hex"), this.access++ & 0xff, 0, 0, 0];
  }

  /** @returns {Buffer|null} the answer to one frame from the master */
  handle(frame) {
    if (this.mute) return null;
    if (frame.type === "long" && frame.address === 253 && frame.ci === 0x52) {
      const id = Buffer.from(frame.data.subarray(0, 4)).reverse().toString("hex");
      const wanted = (id + frame.data.toString("hex", 4)).toUpperCase();
      this.selected = matchesSecondary(wanted, this.secondary);
      this.link.delete(253);
      return this.selected ? Buffer.from([0xe5]) : null;
    }
    if (frame.type !== "short") return null;
    const { address, control } = frame;
    const mine = address === this.primary || address === 254 || (address === 253 && this.selected);
    if (!mine) return null;
    if (control === 0x40) {
      this.link.delete(address);
      if (address === 253) this.selected = false;
      return this.silentReset ? null : Buffer.from([0xe5]);
    }
    if ((control & 0x4f) !== 0x4b) return null;
    if (this.ignoreRequests > 0) {
      this.ignoreRequests--;
      return null;
    }
    const fcb = Boolean(control & 0x20);
    let link = this.link.get(address);
    if (!link || link.fcb !== fcb) {
      if (!link || link.next >= link.telegrams.length) {
        this.readings++;
        link = { telegrams: this.read(this), next: 0 };
      }
      const data = link.telegrams[link.next++];
      link.fcb = fcb;
      // `raw` data stands for the whole user data, header included.
      link.answer = longFrame(0x08, this.primary, this.ci, data.raw ?? [...this.header(), ...data]);
      this.link.set(address, link);
    }
    const answer = Buffer.from(link.answer);
    if (this.damage > 0) {
      this.damage--;
      answer[answer.length - 2] ^= 0xff;
    }
    return answer;
  }
}

/** A transparent TCP gateway with meters behind it. */
class Gateway {
  constructor(...meters) {
    this.meters = meters;
    /** Connections accepted since the start: the number these tests are about. */
    this.connections = 0;
    this.sockets = new Set();
    this.requests = [];
    this.chunk = 0; // send answers in pieces of this many bytes
    this.echo = false; // send the master's own frames back first
    this.onFrame = null; // called with each frame and its socket, before the meters
    this.server = net.createServer((socket) => this._accept(socket));
  }

  async listen(port = 0) {
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, "127.0.0.1", resolve);
    });
    this.port = this.server.address().port;
    return this;
  }

  _accept(socket) {
    this.connections++;
    this.sockets.add(socket);
    socket.setNoDelay(true);
    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => {});
    const reader = new FrameReader();
    socket.on("data", (chunk) => {
      for (const frame of reader.push(chunk)) {
        this.requests.push({ ...frame, at: Date.now() });
        if (this.echo) socket.write(chunk);
        if (this.onFrame?.(frame, socket) === false) continue;
        // Every meter sees every frame; answers to the same one overlap.
        for (const meter of this.meters) {
          const answer = meter.handle(frame);
          if (answer) this._send(socket, answer, meter.delay);
        }
      }
    });
  }

  async _send(socket, answer, delay) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const size = this.chunk || answer.length;
    for (let i = 0; i < answer.length && !socket.destroyed; i += size) {
      socket.write(answer.subarray(i, i + size));
      if (this.chunk) await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }

  /** Cut every connection, as a rebooting gateway does. */
  drop() {
    for (const socket of this.sockets) socket.destroy();
  }

  async close() {
    this.drop();
    if (this.server.listening) await new Promise((resolve) => this.server.close(resolve));
  }
}

module.exports = { Gateway, Meter };
