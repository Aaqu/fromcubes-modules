"use strict";

const { MbusError } = require("./errors");
const { isSecondary, hasWildcard, matchesSecondary } = require("./address");
const { NETWORK_LAYER, isResponse, resetFrame, requestFrame, selectFrame } = require("./frame");
const { decodeTelegram, combineTelegrams, secondaryAddressOf } = require("./decode");

const MAX_TELEGRAMS = 16;
// Meters answer within 330 bit times + 50 ms: 190 ms at 2400 baud.
const COLLISION_MS = 300;
const RETRY = new Set(["NO_RESPONSE", "INVALID_FRAME"]);

const isAck = (frame) => frame.type === "ack";

/** Send until it is answered, `retries` more times at most. */
async function ask(connection, frame, accept, { onRetry, ...options } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await connection.exchange(frame, accept, options);
    } catch (err) {
      if (!RETRY.has(err.code) || attempt >= connection.retries) throw err;
      onRetry?.();
    }
  }
}

// Not every meter acknowledges a reset, and at 253 nobody does unless one is
// selected — so no answer is a fact to report, not a failure.
async function reset(connection, address) {
  try {
    await connection.exchange(resetFrame(address), isAck);
    return true;
  } catch (err) {
    if (RETRY.has(err.code)) return false;
    throw err;
  }
}

/** Every telegram of the meter that answers at `busAddress`. */
async function readTelegrams(connection, busAddress, belongs) {
  const telegrams = [];
  let fcb = true; // after a reset the first request has it set
  let first = null;
  let previous = null;
  let repeated = false;
  for (;;) {
    const duplicateOf = repeated ? previous : null;
    repeated = false;
    const frame = await ask(
      connection,
      requestFrame(busAddress, fcb),
      // A telegram asked for twice may come twice; the second copy is not the next one.
      (f) => isResponse(f) && belongs(f) && !duplicateOf?.data.equals(f.data),
      { onRetry: () => (repeated = true) },
    );
    const telegram = decodeTelegram(frame);
    telegrams.push(telegram);
    first ??= frame;
    previous = frame;
    if (!telegram.more || telegrams.length === MAX_TELEGRAMS) break;
    fcb = !fcb;
  }
  const own = secondaryAddressOf(first);
  return {
    primaryAddress: first.address,
    secondaryAddress: own?.length === 16 ? own : null,
    ...combineTelegrams(telegrams),
    ...(telegrams.at(-1).more ? { truncated: true } : {}),
  };
}

async function readPrimary(connection, address) {
  // Without it a meter whose last request had the same frame count bit would
  // repeat its last telegram: the previous reading, passed off as a new one.
  await reset(connection, address);
  return readTelegrams(connection, address, (frame) => address === 254 || frame.address === address);
}

async function select(connection, address) {
  const settle = hasWildcard(address) ? COLLISION_MS : 0;
  try {
    await ask(connection, selectFrame(address), isAck, { settle });
  } catch (err) {
    if (err.code === "COLLISION" || (settle && err.code === "INVALID_FRAME")) {
      throw new MbusError("COLLISION", `More than one meter matches ${address}`);
    }
    if (err.code === "NO_RESPONSE") throw new MbusError("NO_RESPONSE", `No meter answers to ${address}`);
    throw err;
  }
}

async function readSecondary(connection, address) {
  if (connection.selectionUnknown) await reset(connection, NETWORK_LAYER);
  connection.selectionUnknown = true;
  try {
    await select(connection, address);
  } catch (err) {
    // Nobody answered, so nobody is selected.
    if (err.code === "NO_RESPONSE") connection.selectionUnknown = false;
    throw err;
  }
  try {
    return await readTelegrams(connection, NETWORK_LAYER, (frame) => {
      const own = secondaryAddressOf(frame);
      return own === null || matchesSecondary(address, own);
    });
  } finally {
    // Deselecting now is answered at once; asking later, with nobody selected,
    // would wait for a whole timeout. It must not cost a reading that is done.
    const deselected = await reset(connection, NETWORK_LAYER).catch(() => false);
    connection.selectionUnknown = !deselected;
  }
}

/** Read one meter. A connection lost half-way is waited for, and the meter read again, once. */
function readDevice(connection, address) {
  return connection.withBus(async () => {
    connection.refreshIfSilent();
    for (let attempt = 0; ; attempt++) {
      await connection.whenConnected();
      try {
        return await (isSecondary(address) ? readSecondary : readPrimary)(connection, address);
      } catch (err) {
        if (err.code !== "CONNECTION_LOST" || attempt > 0) throw err;
      }
    }
  });
}

/**
 * Read a list of meters, one after the other, each once. One that fails gets an
 * `error` in its result and the list goes on. Without a connection the rest of
 * the list is not tried; if there was none to begin with, the whole call rejects.
 *
 * @param {(result: object, index: number) => void} onResult
 * @param {() => boolean} [stopped] checked between meters
 */
async function readList(connection, addresses, onResult, stopped = () => false) {
  let offline = null;
  for (const [index, address] of addresses.entries()) {
    if (stopped()) return;
    let reading = null;
    let failure = offline;
    if (!offline) {
      try {
        reading = await readDevice(connection, address);
      } catch (err) {
        if (err.code === "CLOSED" || (err.code === "NOT_CONNECTED" && index === 0)) throw err;
        if (err.code === "NOT_CONNECTED") offline = err;
        failure = err;
      }
    }
    if (stopped()) return;
    onResult(
      {
        address,
        timestamp: new Date().toISOString(),
        error: failure ? { code: failure.code ?? "ERROR", message: failure.message } : null,
        ...reading,
      },
      index,
    );
  }
}

module.exports = { readDevice, readList };
