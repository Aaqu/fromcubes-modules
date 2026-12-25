const fs = require("node:fs");
const path = require("node:path");
const helper = require("node-red-node-test-helper");
const connectionNode = require("../../nodes/connection.js");
const readNode = require("../../nodes/read.js");
const { Gateway, Meter } = require("../helpers/gateway");

helper.init(require.resolve("node-red"));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Waiting ends as soon as the check passes; the limit only has to outlast a busy machine.
const until = (check) => vi.waitFor(check, { timeout: 15000 });
const EXAMPLE = path.join(__dirname, "../../examples/Read Meters.json");

let gateway;

beforeAll(() => helper.startServer());
afterAll(() => helper.stopServer());

beforeEach(async () => {
  gateway = await new Gateway(
    ...[1, 2, 3].map((primary) => new Meter({ primary, secondary: `0000000${primary}7704160E` })),
  ).listen();
});
afterEach(async () => {
  await helper.unload();
  await gateway.close();
});

const CONNECTION = { id: "c", type: "fromcubes-mbus-tcp-connection", host: "127.0.0.1" };
const flowOf = (read = {}, connection = {}) => [
  { id: "f", type: "tab" },
  {
    ...CONNECTION,
    port: String(gateway.port),
    // Long enough for a busy machine: with no retries, one pause of this
    // length turns a meter that answers into NO_RESPONSE.
    responseTimeout: "750",
    retries: "0",
    reconnectDelay: "50",
    ...connection,
  },
  {
    id: "r",
    z: "f",
    type: "fromcubes-mbus-tcp-read",
    connection: "c",
    addresses: "1, 2",
    addressesType: "str",
    output: "all",
    wires: [["out"]],
    ...read,
  },
  { id: "out", z: "f", type: "helper" },
  // Without x and y Node-RED takes it for a config node.
  { id: "catch", z: "f", x: 1, y: 1, type: "catch", scope: null, wires: [["caught"]] },
  { id: "caught", z: "f", type: "helper" },
];

const load = (flow) =>
  helper.load([connectionNode, readNode, require("@node-red/nodes/core/common/25-catch.js")], flow);

// Collects what arrives at a helper node.
function inbox(id) {
  const messages = [];
  helper.getNode(id).on("input", (msg) => messages.push(msg));
  return messages;
}
const send = (msg) => helper.getNode("r").receive(msg);
const statuses = () =>
  helper
    .getNode("r")
    .status.getCalls()
    .map((call) => call.args[0]);

describe("mbus read", () => {
  test("one message with every meter; the rest of the message passes through", async () => {
    await load(flowOf());
    const out = inbox("out");
    send({ payload: "go", topic: "t", own: 1 });
    await until(() => expect(out).toHaveLength(1));
    expect(out[0]).toMatchObject({ topic: "t", own: 1 });
    expect(out[0].payload.map((r) => [r.address, r.error, r.DataRecord[0].Value])).toEqual([
      [1, null, 5],
      [2, null, 5],
    ]);
    expect(statuses().at(-1)).toMatchObject({ fill: "green", text: "2/2" });
  });

  test("one message per meter, with parts for a join node", async () => {
    await load(flowOf({ output: "each", addresses: "1 9 2" }));
    const out = inbox("out");
    send({ payload: "go", topic: "t" });
    await until(() => expect(out).toHaveLength(3));
    expect(out.map((m) => [m.topic, m.payload.address, m.payload.error?.code, m.parts.index, m.parts.count])).toEqual([
      ["t", 1, undefined, 0, 3],
      ["t", 9, "NO_RESPONSE", 1, 3],
      ["t", 2, undefined, 2, 3],
    ]);
    expect(new Set(out.map((m) => m.parts.id)).size).toBe(1);
    expect(statuses().at(-1)).toMatchObject({ fill: "yellow", text: "2/3" });
  });

  test.each([
    ["msg", "payload", { payload: [3, "000000017704160E"] }],
    ["json", '[3, "000000017704160E"]', {}],
    ["flow", "meters", {}],
  ])("the list from %s", async (addressesType, addresses, msg) => {
    await load(flowOf({ addressesType, addresses }));
    helper.getNode("r").context().flow.set("meters", [3, "000000017704160E"]);
    const out = inbox("out");
    send(msg);
    await until(() => expect(out).toHaveLength(1));
    expect(out[0].payload.map((r) => r.primaryAddress)).toEqual([3, 1]);
  });

  test("a list that is not valid goes to the catch node and nothing to the bus", async () => {
    await load(flowOf({ addressesType: "msg", addresses: "payload" }));
    const [out, caught] = [inbox("out"), inbox("caught")];
    send({ payload: [1, 999] });
    await until(() => expect(caught).toHaveLength(1));
    expect(caught[0].error).toMatchObject({ code: "INVALID_ADDRESS", message: expect.stringContaining("999") });
    expect(caught[0].payload).toEqual([1, 999]);
    expect(out).toHaveLength(0);
    expect(gateway.requests).toHaveLength(0);
  });

  test("a message during a reading is refused, not queued", async () => {
    await load(flowOf());
    for (const meter of gateway.meters) meter.delay = 20;
    const [out, caught] = [inbox("out"), inbox("caught")];
    send({ payload: 1 });
    send({ payload: 2 });
    send({ payload: 3 });
    await until(() => expect(out).toHaveLength(1));
    expect(caught.map((m) => [m.payload, m.error.code])).toEqual([
      [2, "BUSY"],
      [3, "BUSY"],
    ]);
    await sleep(150);
    expect(out).toHaveLength(1);
    send({ payload: 4 });
    await until(() => expect(out).toHaveLength(2));
  });

  test("does nothing until a message comes: no scan, no timer", async () => {
    await load(flowOf());
    await until(() => expect(gateway.connections).toBe(1));
    await sleep(300);
    expect(gateway.requests).toHaveLength(0);
  });

  test("no gateway: the catch node gets it, the status says so", async () => {
    const { port } = gateway;
    await gateway.close();
    await load(flowOf({}, { port: String(port), connectTimeout: "50" }));
    const caught = inbox("caught");
    send({ payload: 1 });
    await until(() => expect(caught).toHaveLength(1));
    expect(caught[0].error.code).toBe("NOT_CONNECTED");
    const { warn } = helper.getNode("c");
    expect(warn.callCount, "one warning per outage, not one per attempt").toBe(1);
  });

  test("without a connection node it says so and does not crash", async () => {
    await load(flowOf({ connection: "" }));
    expect(helper.getNode("r").error.called).toBe(true);
  });
});

describe("the shared connection", () => {
  const two = () => [...flowOf(), { ...flowOf()[2], id: "r2", addresses: "3", wires: [["out"]] }];

  test("two read nodes use one", async () => {
    await load(two());
    const out = inbox("out");
    send({});
    helper.getNode("r2").receive({});
    await until(() => expect(out).toHaveLength(2));
    expect(gateway.connections).toBe(1);
  });

  test("a connection node nobody uses opens nothing", async () => {
    await load(flowOf().filter((n) => n.id !== "r"));
    await sleep(100);
    expect(gateway.connections).toBe(0);
  });

  test("redeploying only the read nodes keeps it open", async () => {
    const flow = flowOf();
    await load(flow);
    await until(() => expect(gateway.connections).toBe(1));
    const changed = flow.map((n) => (n.id === "r" ? { ...n, addresses: "3" } : n));
    await helper.setFlows(changed, "nodes");
    const out = inbox("out");
    send({});
    await until(() => expect(out).toHaveLength(1));
    expect(out[0].payload[0].address).toBe(3);
    expect(gateway.connections).toBe(1);
  });

  test("a full deploy closes the old one before it opens the new one", async () => {
    const flow = flowOf();
    await load(flow);
    await until(() => expect(gateway.sockets.size).toBe(1));
    let most = 0;
    gateway.server.on("connection", () => (most = Math.max(most, gateway.sockets.size)));
    await helper.setFlows(flow, "full");
    await until(() => expect(gateway.connections).toBe(2));
    await until(() => expect(gateway.sockets.size).toBe(1));
    expect(most).toBe(1);
  });

  test("a deploy during a reading ends it without a message or an error", async () => {
    await load(flowOf());
    for (const meter of gateway.meters) meter.delay = 60;
    const [out, caught] = [inbox("out"), inbox("caught")];
    send({});
    await until(() => expect(gateway.requests.length).toBeGreaterThan(0));
    const started = Date.now();
    await helper.unload();
    expect(Date.now() - started).toBeLessThan(1000);
    expect([out, caught]).toEqual([[], []]);
    await until(() => expect(gateway.sockets.size).toBe(0));
  });
});

test("empty settings fall back to the defaults, zero stays zero where it means something", async () => {
  await load(
    flowOf({}, { responseTimeout: "", connectTimeout: "x", reconnectDelay: "0", retries: "0", silenceTimeout: "0" }),
  );
  expect(helper.getNode("c").acquire()).toMatchObject({
    responseTimeout: 4000,
    connectTimeout: 5000,
    reconnectDelay: 5000,
    retries: 0,
    silenceTimeout: 0,
  });
});

describe("the example flow", () => {
  const flow = JSON.parse(fs.readFileSync(EXAMPLE, "utf8"));

  test("has every field the nodes have, and no other", () => {
    const { defaults } = editorDefinitions();
    for (const node of flow.filter((n) => defaults[n.type])) {
      const own = Object.keys(node).filter((k) => !["id", "type", "z", "x", "y", "wires"].includes(k));
      expect(own.sort(), node.type).toEqual([...defaults[node.type]].sort());
    }
  });

  test("its function node turns a reading into values and failures", () => {
    const { func } = flow.find((n) => n.type === "function");
    const payload = [
      { address: 1, error: null, SlaveInformation: { Id: 7 }, DataRecord: [{ Unit: "Energy (kWh)", Value: 5 }] },
      { address: 2, error: { code: "NO_RESPONSE", message: "m" } },
    ];
    expect(new Function("msg", func)({ payload }).payload).toEqual({
      values: [{ address: 1, meter: 7, unit: "Energy (kWh)", value: 5 }],
      failed: [{ address: 2, code: "NO_RESPONSE", message: "m" }],
    });
  });
});

// Runs the two dialogs' scripts with a stand-in for the editor.
function editorDefinitions() {
  const definitions = {};
  const RED = { nodes: { registerType: (type, def) => (definitions[type] = def) } };
  for (const file of ["connection.html", "read.html"]) {
    const html = fs.readFileSync(path.join(__dirname, "../../nodes", file), "utf8");
    const script = html.match(/<script type="text\/javascript">([\s\S]*?)<\/script>/)[1];
    new Function("RED", "$", script)(RED, () => ({ length: 0 }));
  }
  const defaults = Object.fromEntries(Object.entries(definitions).map(([t, d]) => [t, Object.keys(d.defaults)]));
  return { definitions, defaults };
}

describe("the dialogs", () => {
  const { definitions } = editorDefinitions();
  const read = (file) => fs.readFileSync(path.join(__dirname, "../../nodes", file), "utf8");

  test.each([
    ["1, 2 250;254", true],
    ["114903787704160E\n11490378", true],
    ["", false],
    ["1, 251", false],
    ["12345", false],
  ])("the list %j is valid: %s — as the runtime sees it", (value, expected) => {
    const { validate } = definitions["fromcubes-mbus-tcp-read"].defaults.addresses;
    expect(validate.call({ addressesType: "str" }, value)).toBe(expected);
    const { parseAddressList } = require("../../lib/address");
    const runtime = () => parseAddressList(value);
    if (expected) expect(runtime).not.toThrow();
    else expect(runtime).toThrow();
  });

  test("numbers: limits, and environment variables", () => {
    const { port, retries, responseTimeout } = definitions["fromcubes-mbus-tcp-connection"].defaults;
    expect(["10001", 1, "${PORT}"].map((v) => port.validate(v))).toEqual([true, true, true]);
    expect(["0", "65536", "", "x"].map((v) => port.validate(v))).toEqual([false, false, false, false]);
    expect(retries.validate("0")).toBe(true);
    expect(responseTimeout.validate("0")).toBe(false);
  });

  test("its defaults are the runtime's", () => {
    const { DEFAULTS } = require("../../lib/connection");
    const { defaults } = definitions["fromcubes-mbus-tcp-connection"];
    for (const [key, value] of Object.entries(DEFAULTS)) expect(defaults[key].value, key).toBe(value);
  });

  test.each([
    ["connection", "node-config-input-", "fromcubes-mbus-tcp-connection"],
    ["read", "node-input-", "fromcubes-mbus-tcp-read"],
  ])("%s: every field has an input, every text a translation", (name, prefix, type) => {
    const html = read(`${name}.html`);
    for (const field of Object.keys(definitions[type].defaults)) expect(html).toContain(`id="${prefix}${field}"`);
    const catalogue = JSON.parse(read(`locales/en-US/${name}.json`));
    const keys = Object.entries(catalogue).flatMap(([group, texts]) => Object.keys(texts).map((k) => `${group}.${k}`));
    const used = new Set([
      ...[...html.matchAll(/data-i18n="(?:\[\w+\])?([\w.]+)"/g)].map((m) => m[1]),
      ...[...html.matchAll(/this\._\("([\w.]+)"\)/g)].map((m) => m[1]),
    ]);
    expect([...used].sort()).toEqual(keys.sort());
  });

  test("the icon is there", () => {
    const { icon } = definitions["fromcubes-mbus-tcp-read"];
    expect(read(`icons/${icon}`)).toContain("<svg");
  });
});
