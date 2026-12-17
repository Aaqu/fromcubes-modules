"use strict";

const net = require("node:net");
const { EventEmitter } = require("node:events");
const { MbusError } = require("./errors");
const { FrameReader } = require("./frame");

const DEFAULTS = {
  port: 10001,
  connectTimeout: 5000,
  responseTimeout: 4000,
  reconnectDelay: 5000,
  retries: 1,
  silenceTimeout: 120000,
};

// After noise: how long the line has to be quiet before the answer is given up.
const QUIET_MS = 250;
// A full frame takes 9.6 s at 300 baud. No single answer may take longer than
// this past its timeout, however much a faulty gateway keeps sending.
const LONGEST_ANSWER_MS = 15000;
const KEEP_ALIVE_MS = 10000;
const CLOSE_MS = 500;

/**
 * One TCP connection to an M-Bus gateway, opened once and kept.
 *
 * It is closed only when its Node-RED node closes, when the other side or the
 * network drops it (then it is opened again after `reconnectDelay`), or when the
 * gateway has been asked for `silenceTimeout` without sending a single byte — a
 * dead connection TCP has not noticed. A meter that does not answer is that
 * meter's problem and never costs the others their connection.
 *
 * Emits "state" with "connecting", "connected", "disconnected" or "closed", and
 * the reason for the last two.
 */
class MbusConnection extends EventEmitter {
  constructor(options) {
    super();
    this.setMaxListeners(0); // one listener per read node
    Object.assign(this, DEFAULTS, options);
    this.state = "idle";
    this.reason = "";
    /** Whether a meter may still be selected at 253 from before: unknown on a new connection. */
    this.selectionUnknown = true;
    this._reader = new FrameReader();
    this._socket = null;
    this._pending = null;
    this._waiters = new Set();
    this._silentSince = null;
    this._reconnectTimer = null;
    this._bus = Promise.resolve();
  }

  get target() {
    return `${this.host}:${this.port}`;
  }

  /** Open the connection and keep it open. Calling it again does nothing. */
  start() {
    if (this.state === "idle") this._connect();
  }

  /** Resolves once connected; rejects when that takes longer than one full reconnect. */
  whenConnected() {
    if (this.state === "connected") return Promise.resolve();
    if (this.state === "closed") return Promise.reject(this._closedError());
    return new Promise((resolve, reject) => {
      const waiter = {
        settle: (err) => {
          clearTimeout(timer);
          this._waiters.delete(waiter);
          if (err) reject(err);
          else resolve();
        },
      };
      const timer = setTimeout(
        () =>
          waiter.settle(
            new MbusError("NOT_CONNECTED", `Not connected to ${this.target}${this.reason ? `: ${this.reason}` : ""}`),
          ),
        this.connectTimeout + this.reconnectDelay,
      );
      this._waiters.add(waiter);
    });
  }

  /**
   * Run `work` while nobody else uses the bus. M-Bus has one master and one
   * conversation at a time, so whoever comes second waits for the first.
   */
  withBus(work) {
    const turn = this._bus.then(work);
    this._bus = turn.catch(() => {});
    return turn;
  }

  /** Open a new connection if the gateway has not sent anything for too long. */
  refreshIfSilent() {
    if (this.state !== "connected" || !this.silenceTimeout || this._silentSince === null) return;
    const silent = Date.now() - this._silentSince;
    if (silent < this.silenceTimeout) return;
    this._drop(`nothing received for ${Math.round(silent / 1000)} s`);
    clearTimeout(this._reconnectTimer);
    this._connect();
  }

  /**
   * Send one frame and wait for the answer `accept` recognises. Other frames
   * are passed over: a late answer from another meter must not be taken for
   * this one's.
   *
   * @param {number} [options.settle] wait this long after the answer, and reject
   *   with COLLISION if anything else arrives
   */
  exchange(bytes, accept, { settle = 0 } = {}) {
    if (this.state === "closed") return Promise.reject(this._closedError());
    if (this.state !== "connected") return Promise.reject(this._lostError());
    return new Promise((resolve, reject) => {
      const sentAt = Date.now();
      this._reader.reset(); // whatever is left belongs to an earlier question
      this._pending = {
        accept,
        settle,
        sentAt,
        latest: sentAt + this.responseTimeout + LONGEST_ANSWER_MS,
        answer: null,
        heard: false,
        junk: false,
        timer: null,
        finish: (err, answer) => {
          clearTimeout(this._pending.timer);
          this._pending = null;
          if (err) reject(err);
          else resolve(answer);
        },
      };
      this._wait(this.responseTimeout);
      this._socket.write(bytes);
    });
  }

  /** Close for good. Resolves when the gateway's port is free for the next connection. */
  close() {
    if (this.state === "closed") return Promise.resolve();
    const socket = this._socket;
    const wasConnected = this.state === "connected";
    this._socket = null;
    clearTimeout(this._reconnectTimer);
    clearTimeout(this._connectTimer);
    this._setState("closed", "");
    this._pending?.finish(this._closedError());
    for (const waiter of [...this._waiters]) waiter.settle(this._closedError());
    if (!socket || socket.destroyed) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => socket.destroy(), CLOSE_MS);
      socket.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      if (wasConnected) socket.end();
      else socket.destroy();
    });
  }

  // -------------------------------------------------------------------------

  _closedError() {
    return new MbusError("CLOSED", `The connection to ${this.target} was closed`);
  }

  _lostError() {
    return new MbusError(
      "CONNECTION_LOST",
      `The connection to ${this.target} was lost${this.reason ? `: ${this.reason}` : ""}`,
    );
  }

  _setState(state, reason) {
    this.state = state;
    if (reason !== undefined) this.reason = reason;
    this.emit("state", state, this.reason);
  }

  _connect() {
    this._setState("connecting");
    const socket = net.connect({
      host: this.host,
      port: this.port,
      noDelay: true,
      keepAlive: true,
      keepAliveInitialDelay: KEEP_ALIVE_MS,
    });
    this._socket = socket;
    let failure = "";
    this._connectTimer = setTimeout(() => {
      failure = `no connection within ${this.connectTimeout} ms`;
      socket.destroy();
    }, this.connectTimeout);

    socket.on("connect", () => {
      if (this._socket !== socket) return;
      clearTimeout(this._connectTimer);
      this.selectionUnknown = true;
      this._silentSince = null;
      this._setState("connected", "");
      for (const waiter of [...this._waiters]) waiter.settle();
    });
    socket.on("data", (chunk) => {
      if (this._socket === socket) this._receive(chunk);
    });
    socket.on("error", (err) => {
      failure = err.message || err.code; // an AggregateError has no message
    });
    socket.on("close", () => {
      if (this._socket === socket) this._drop(failure || "closed by the gateway");
    });
  }

  // The connection is gone: fail what waits for an answer, try again later.
  _drop(reason) {
    const socket = this._socket;
    this._socket = null;
    clearTimeout(this._connectTimer);
    socket.destroy();
    this._reconnectTimer = setTimeout(() => this._connect(), this.reconnectDelay);
    this._setState("disconnected", reason);
    this._pending?.finish(this._lostError());
  }

  _receive(chunk) {
    this._silentSince = null;
    const frames = this._reader.push(chunk);
    const pending = this._pending;
    if (!pending) return; // late: nobody asks any more
    pending.heard = true;
    for (const frame of frames) {
      if (pending.answer) {
        pending.finish(new MbusError("COLLISION", "More than one meter answered"));
        return;
      }
      if (frame.type === "junk") pending.junk = true;
      else if (pending.accept(frame)) {
        pending.answer = frame;
        if (!pending.settle) {
          pending.finish(null, frame);
          return;
        }
      }
    }
    if (pending.answer) this._wait(pending.settle);
    else if (pending.junk) this._wait(QUIET_MS);
    else if (this._reader.buffer.length) this._wait(this.responseTimeout); // a frame is under way
  }

  _wait(ms) {
    const pending = this._pending;
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => this._expire(), Math.max(0, Math.min(ms, pending.latest - Date.now())));
  }

  _expire() {
    const pending = this._pending;
    if (pending.answer) {
      if (this._reader.buffer.length) pending.finish(new MbusError("COLLISION", "More than one meter answered"));
      else pending.finish(null, pending.answer);
    } else if (pending.junk || this._reader.buffer.length) {
      pending.finish(new MbusError("INVALID_FRAME", "The answer was damaged"));
    } else {
      if (!pending.heard) this._silentSince ??= pending.sentAt;
      pending.finish(new MbusError("NO_RESPONSE", `No answer within ${this.responseTimeout} ms`));
    }
  }
}

module.exports = { MbusConnection, DEFAULTS };
