/**
 * The three Dashboard hooks, called the way Dashboard 1.41 calls them. The
 * header contract itself is tested in packages/fromcubes-auth-headers; that
 * both copies of headers.js stay the same is in tests/headers-copies.test.js.
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const plugin = require("../auth-dashboard2");

const { onAddConnectionCredentials, onIsValidConnection, onCanSaveInStore } = plugin.hooks;

const conn = (headers, auth) => ({ id: "s1", request: { headers }, handshake: { auth: auth || {} } });
const person = (id, groups) => conn({ "x-portal-user-id": id, "x-portal-user-groups": groups });

const jan = person("user%3Ajan", "operator,zesp%C3%B3%C5%82");
const ewa = person("user%3Aewa", "biuro");
const anonymous = conn({});

const userFor = (c, msg = { payload: 1, _client: {} }) => onAddConnectionCredentials(c, msg)._client.user;

describe("onAddConnectionCredentials", () => {
  it("adds every field, and username / name as FlowFuse's add-on calls them", () => {
    const c = conn({
      "x-portal-user-id": "user:jan",
      "x-portal-user-login": "jan",
      "x-portal-user-display-name": "Jan%20%C5%BB%C3%B3%C5%82%C4%87",
      "x-portal-user-email": "jan%40example.com",
      "x-portal-user-role": "user",
      "x-portal-user-groups": "operator,zesp%C3%B3%C5%82,hala%201%2C2",
    });
    expect(userFor(c)).toEqual({
      userId: "user:jan",
      login: "jan",
      username: "jan",
      displayName: "Jan Żółć",
      name: "Jan Żółć",
      email: "jan@example.com",
      role: "user",
      groups: ["operator", "zespół", "hala 1,2"],
    });
  });

  it("skips a malformed value together with its alias", () => {
    const c = conn({ "x-portal-user-id": "u1", "x-portal-user-login": "%E0%A4%A", "x-portal-user-groups": "a,%zz,b" });
    expect(userFor(c)).toEqual({ userId: "u1", groups: ["a", "b"] });
  });

  it("no id, or a malformed one: anonymous, no `user` key at all", () => {
    for (const headers of [{}, { "x-portal-user-login": "jan" }, { "x-portal-user-id": "%zz" }]) {
      const msg = onAddConnectionCredentials(conn(headers), { payload: 1, _client: {} });
      expect(msg).toEqual({ payload: 1, _client: {} });
      expect("user" in msg._client).toBe(false);
    }
  });

  it("ignores handshake.auth.user: the browser writes it", () => {
    const forged = { user: { userId: "user:admin", groups: ["admin"] } };
    expect(userFor(conn({}, forged))).toBeUndefined();
    expect(userFor(conn({ "x-portal-user-id": "user:ewa" }, forged))).toEqual({ userId: "user:ewa", groups: [] });
  });

  it("replaces a user that came in the message, keeps the rest of _client", () => {
    const msg = () => ({ _client: { socketId: "s1", user: { userId: "user:admin", role: "admin" } } });
    expect(onAddConnectionCredentials(anonymous, msg())._client).toEqual({ socketId: "s1" });
    expect(onAddConnectionCredentials(ewa, msg())._client).toEqual({
      socketId: "s1",
      user: { userId: "user:ewa", groups: ["biuro"] },
    });
  });

  it("never throws on odd input", () => {
    for (const msg of [null, undefined, "text", 5]) expect(onAddConnectionCredentials(jan, msg)).toBe(msg);
    for (const c of [undefined, {}, { request: {} }]) expect(userFor(c)).toBeUndefined();
    for (const _client of [undefined, null, "text", ["x"]]) {
      expect(onAddConnectionCredentials(anonymous, { _client })._client).toEqual({});
    }
  });
});

describe("onIsValidConnection", () => {
  // Which of the three get a message with this `_client`.
  const reached = (_client) =>
    Object.entries({ jan, ewa, anonymous })
      .filter(([, c]) => onIsValidConnection(c, { payload: 1, _client }))
      .map(([name]) => name);
  const everyone = ["jan", "ewa", "anonymous"];

  it("no user: everybody, Dashboard decides the rest", () => {
    expect(reached(undefined)).toEqual(everyone);
    expect(reached({})).toEqual(everyone);
    expect(reached({ socketId: "s1" })).toEqual(everyone);
    expect(reached({ user: undefined })).toEqual(everyone);
    expect(onIsValidConnection(jan, undefined)).toBe(true);
  });

  it("userId: that person only, in every window", () => {
    expect(reached({ user: { userId: "user:jan" } })).toEqual(["jan"]);
    expect(onIsValidConnection(person("user%3Ajan", ""), { _client: { user: { userId: "user:jan" } } })).toBe(true);
    expect(reached({ user: { userId: "user:nobody" } })).toEqual([]);
  });

  it("userId with groups: the groups do not widen it", () => {
    expect(reached({ user: { userId: "user:jan", groups: ["biuro"] } })).toEqual(["jan"]);
  });

  it("groups only: whoever is in at least one", () => {
    expect(reached({ user: { groups: ["operator"] } })).toEqual(["jan"]);
    expect(reached({ user: { groups: ["zespół", "none"] } })).toEqual(["jan"]);
    expect(reached({ user: { groups: ["operator", "biuro"] } })).toEqual(["jan", "ewa"]);
    expect(reached({ user: { groups: ["Operator"] } })).toEqual([]);
  });

  it("a user without a usable userId or groups: nobody", () => {
    const bad = [null, "user:jan", 5, true, false, [], ["operator"], {}, { login: "jan" }];
    const badGroups = [[], "operator", { 0: "operator" }, null, [null], [undefined]].map((groups) => ({ groups }));
    const badIds = [undefined, null, "", 5, ["user:jan"]].map((userId) => ({ userId }));
    for (const user of [...bad, ...badGroups, ...badIds]) expect(reached({ user }), JSON.stringify(user)).toEqual([]);
  });

  it("an unusable userId does not fall back to groups", () => {
    for (const userId of [undefined, null, "", 5]) {
      expect(reached({ user: { userId, groups: ["operator"] } })).toEqual([]);
    }
  });

  it("takes the receiver from the headers, not from handshake.auth", () => {
    const forged = conn({}, { user: { userId: "user:jan", groups: ["operator"] } });
    expect(onIsValidConnection(forged, { _client: { user: { userId: "user:jan" } } })).toBe(false);
    expect(onIsValidConnection(forged, { _client: { user: { groups: ["operator"] } } })).toBe(false);
  });
});

describe("onCanSaveInStore", () => {
  it("refuses a message for a person or group, also a malformed one", () => {
    for (const user of [{ userId: "user:jan" }, { groups: ["operator"] }, {}, null]) {
      expect(onCanSaveInStore({ _client: { user } })).toBe(false);
    }
  });

  it("allows the rest", () => {
    for (const msg of [undefined, null, {}, { _client: {} }, { _client: { socketId: "s1" } }]) {
      expect(onCanSaveInStore(msg)).toBe(true);
    }
  });
});

describe("registration", () => {
  it("the runtime and the editor register the same id and type", () => {
    const registered = [];
    const RED = { plugins: { registerPlugin: (id, def) => registered.push({ id, def }) } };
    plugin(RED);
    const html = fs.readFileSync(path.join(__dirname, "..", "auth-dashboard2.html"), "utf8");
    vm.runInNewContext(html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1], { RED });

    const [runtime, editor] = registered;
    expect(runtime).toEqual({
      id: "fromcubes-auth-dashboard2",
      def: { type: "node-red-dashboard-2", hooks: plugin.hooks },
    });
    expect(editor.id).toBe(runtime.id);
    // `auth` puts it on Dashboard's list of client data providers.
    expect(editor.def).toEqual({ type: "node-red-dashboard-2", auth: true, description: expect.any(String) });
  });
});
