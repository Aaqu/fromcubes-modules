"use strict";

const { promisify } = require("node:util");
const { parseAddressList } = require("../lib/address");
const { MbusError } = require("../lib/errors");
const { readList } = require("../lib/read");

const STATE = {
  connecting: { fill: "yellow", shape: "ring", text: "node-red:common.status.connecting" },
  connected: { fill: "green", shape: "dot", text: "node-red:common.status.connected" },
  disconnected: { fill: "red", shape: "ring", text: "node-red:common.status.disconnected" },
};

module.exports = function (RED) {
  const evaluate = promisify(RED.util.evaluateNodeProperty);

  /** Reads the meters on its list once per message. It has no timer: the flow says when. */
  function FromcubesMbusReadNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    const connection = RED.nodes.getNode(config.connection)?.acquire?.();
    if (!connection) {
      node.status({ fill: "red", shape: "ring", text: "node-red:common.status.not-connected" });
      node.error("No M-Bus connection configured");
      return;
    }

    let busy = false;
    let stopped = false;

    const showState = (state) => {
      if (STATE[state]) node.status(STATE[state]);
    };
    connection.on("state", showState);
    showState(connection.state);

    async function read(msg, send) {
      const addresses = parseAddressList(await evaluate(config.addresses, config.addressesType || "str", node, msg));
      const total = addresses.length;
      const each = config.output === "each";
      const parts = { id: RED.util.generateId(), type: "array", count: total };
      const results = [];
      let failed = 0;

      const progress = (fill) => node.status({ fill, shape: "dot", text: `${results.length - failed}/${total}` });
      progress("blue");
      await readList(
        connection,
        addresses,
        (result, index) => {
          results.push(result);
          if (result.error) failed++;
          progress("blue");
          if (!each) return;
          const out = RED.util.cloneMessage(msg);
          out.payload = result;
          out.parts = { ...parts, index };
          send(out);
        },
        () => stopped,
      );
      if (stopped) return;
      progress(failed ? "yellow" : "green");
      if (!each) {
        msg.payload = results;
        send(msg);
      }
    }

    node.on("input", async function (msg, send, done) {
      // Not queued: M-Bus is slow, and a timer faster than the bus would build
      // up a backlog of readings nobody wants any more.
      if (busy) {
        done(new MbusError("BUSY", "The previous reading is still running; this message was not read"));
        return;
      }
      busy = true;
      let failure;
      try {
        await read(msg, send);
      } catch (err) {
        failure = err;
      }
      busy = false;
      if (failure && !stopped) {
        node.status({ fill: "red", shape: "dot", text: failure.code || failure.message });
        done(failure);
      } else {
        done();
      }
    });

    node.on("close", function (done) {
      stopped = true;
      connection.off("state", showState);
      done();
    });
  }

  RED.nodes.registerType("fromcubes-mbus-tcp-read", FromcubesMbusReadNode);
};
