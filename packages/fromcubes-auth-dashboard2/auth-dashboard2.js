/**
 * Node-RED plugin for FlowFuse Dashboard 2: who is behind each browser
 * connection, from the `x-portal-user-*` headers a reverse proxy sets (see
 * headers.js for the contract), and delivery to one person or group.
 *
 * Dashboard calls these hooks outside any try/catch: they must never throw.
 */

const { extractPortalUser } = require("./headers");

/**
 * The user of a socket.io connection, or null (anonymous). Read only from the
 * request that opened the connection: `conn.handshake.auth` and the messages
 * are written by the browser.
 */
function userOf(conn) {
  return extractPortalUser(conn?.request?.headers || {});
}

/** The person or group a message is meant for; undefined = no such limit. */
const targetOf = (msg) => msg?._client?.user;

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

const hooks = {
  onAddConnectionCredentials(conn, msg) {
    if (!isObject(msg)) return msg;
    // A `user` already there did not come from the headers: drop it, also for
    // an anonymous connection.
    const client = isObject(msg._client) ? { ...msg._client } : {};
    delete client.user;
    const user = userOf(conn);
    if (user) {
      client.user = user;
      // The names FlowFuse's own user add-on gives these two fields.
      if (user.login !== undefined) user.username = user.login;
      if (user.displayName !== undefined) user.name = user.displayName;
    }
    msg._client = client;
    return msg;
  },

  onIsValidConnection(conn, msg) {
    const target = targetOf(msg);
    if (target === undefined) return true;
    // From here on the message is private: whatever is not understood reaches
    // nobody, never everybody.
    if (!isObject(target)) return false;
    const user = userOf(conn);
    if (!user) return false;
    // A `userId` that is there but unusable (a flow variable that came out
    // empty) must not fall back to the wider `groups`.
    if ("userId" in target) return target.userId === user.userId;
    return Array.isArray(target.groups) && target.groups.some((group) => user.groups.includes(group));
  },

  // A stored message is replayed to whoever opens the page next.
  onCanSaveInStore(msg) {
    return targetOf(msg) === undefined;
  },
};

module.exports = function (RED) {
  RED.plugins.registerPlugin("fromcubes-auth-dashboard2", { type: "node-red-dashboard-2", hooks });
};

// For tests: the hooks exactly as registered.
module.exports.hooks = hooks;
