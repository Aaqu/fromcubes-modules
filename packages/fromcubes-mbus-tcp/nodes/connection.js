"use strict";

const { MbusConnection, DEFAULTS } = require("../lib/connection");

// A whole number of at least `min`, or the default: an empty field, or an
// environment variable that is not set, must not become a timeout of zero.
function number(value, min, fallback) {
  const n = value === "" || value === null ? NaN : Number(value);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

module.exports = function (RED) {
  /** Owns the one TCP connection that every read node pointing here shares. */
  function FromcubesMbusConnectionNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    const host = String(config.host || "").trim();
    if (!host) {
      node.error("No host configured");
      return;
    }

    const connection = new MbusConnection({
      host,
      port: number(config.port, 1, DEFAULTS.port),
      connectTimeout: number(config.connectTimeout, 1, DEFAULTS.connectTimeout),
      responseTimeout: number(config.responseTimeout, 1, DEFAULTS.responseTimeout),
      reconnectDelay: number(config.reconnectDelay, 1, DEFAULTS.reconnectDelay),
      retries: number(config.retries, 0, DEFAULTS.retries),
      silenceTimeout: number(config.silenceTimeout, 0, DEFAULTS.silenceTimeout),
    });

    // One line when it goes and one when it is back, not one per attempt.
    let reported = false;
    connection.on("state", (state, reason) => {
      if (state === "connected") {
        node.log(`Connected to ${connection.target}`);
        reported = false;
      } else if (state === "disconnected" && !reported) {
        node.warn(`Not connected to ${connection.target}: ${reason}`);
        reported = true;
      }
    });

    /** Read nodes call this. An unused connection node opens nothing; a used one stays open until it closes. */
    node.acquire = function acquire() {
      connection.start();
      return connection;
    };

    node.on("close", function (done) {
      connection.close().then(() => done());
    });
  }

  RED.nodes.registerType("fromcubes-mbus-tcp-connection", FromcubesMbusConnectionNode);
};
