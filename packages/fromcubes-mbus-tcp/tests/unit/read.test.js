const net = require("node:net");
const { MbusConnection } = require("../../lib/connection");
const { readDevice, readList } = require("../../lib/read");
const { longFrame } = require("../../lib/frame");
const { Gateway, Meter } = require("../helpers/gateway");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SECONDARY_A = "114903787704160E";
const SECONDARY_B = "114911117704160E";

let gateway;
let connection;

async function setup(meters, options = {}) {
  gateway = await new Gateway(...meters).listen();
  connection = new MbusConnection({
    host: "127.0.0.1",
    port: gateway.port,
    responseTimeout: 80,
    connectTimeout: 500,
    reconnectDelay: 50,
    ...options,
  });
  connection.start();
  return connection;
}

afterEach(async () => {
  await connection?.close();
  await gateway?.close();
  connection = gateway = undefined;
});

const firstValue = (reading) => reading.DataRecord[0].Value;
const rejectsWith = (promise, code) => expect(promise).rejects.toMatchObject({ name: "MbusError", code });
// The client is connected a moment before the server has accepted.
async function dropConnection() {
  await vi.waitFor(() => expect(gateway.sockets.size).toBe(1));
  gateway.drop();
}
async function readAll(addresses, stopped) {
  const results = [];
  await readList(connection, addresses, (r) => results.push(r), stopped);
  return results;
}
const codes = (results) => results.map((r) => r.error?.code ?? null);

// A meter whose value changes between readings.
const counting = (options) => {
  let n = 0;
  return new Meter({ ...options, read: () => [[0x01, 0x13, ++n]] });
};
const telegrams = (count) => () =>
  Array.from({ length: count }, (_, i) => [0x01, 0x13, i, ...(i < count - 1 ? [0x1f] : [])]);

describe("one meter", () => {
  test("by primary address", async () => {
    await setup([new Meter({ primary: 5, secondary: SECONDARY_A }), new Meter({ primary: 6 })]);
    expect(await readDevice(connection, 5)).toMatchObject({
      primaryAddress: 5,
      secondaryAddress: SECONDARY_A,
      SlaveInformation: { Id: 11490378, Manufacturer: "ACW", Version: 0x16 },
      DataRecord: [{ id: 0, Unit: "Volume (m m^3)", Value: 5 }],
    });
  });

  test("by secondary address, with and without wildcards", async () => {
    await setup([new Meter({ primary: 1, secondary: SECONDARY_A }), new Meter({ primary: 2, secondary: SECONDARY_B })]);
    expect((await readDevice(connection, SECONDARY_B)).primaryAddress).toBe(2);
    expect((await readDevice(connection, "11490378FFFFFFFF")).primaryAddress).toBe(1);
  });

  test("at 254, whatever its address", async () => {
    await setup([new Meter({ primary: 17 })]);
    expect((await readDevice(connection, 254)).primaryAddress).toBe(17);
  });

  test("with a fixed-structure answer", async () => {
    const raw = [0x78, 0x56, 0x34, 0x12, 10, 0, 0xe9, 0x7e, 1, 0, 0, 0, 0x35, 1, 0, 0];
    await setup([new Meter({ primary: 5, ci: 0x73, read: () => [{ raw }] })]);
    expect(await readDevice(connection, 5)).toMatchObject({
      secondaryAddress: null,
      SlaveInformation: { Id: 12345678 },
    });
  });

  test("an error the meter reports", async () => {
    await setup([new Meter({ primary: 5, ci: 0x70, read: () => [{ raw: [8] }] })]);
    await rejectsWith(readDevice(connection, 5), "DEVICE_ERROR");
  });

  // Without the reset before each reading the same frame count bit comes twice
  // and the meter repeats its last telegram.
  test.each([
    ["primary", 5],
    ["secondary", SECONDARY_A],
  ])("every reading is a new one (%s)", async (_kind, address) => {
    await setup([counting({ primary: 5, secondary: SECONDARY_A })]);
    const values = [];
    for (let i = 0; i < 4; i++) values.push(firstValue(await readDevice(connection, address)));
    expect(values).toEqual([1, 2, 3, 4]);
  });

  test("a meter that does not acknowledge a reset is read all the same", async () => {
    const meter = new Meter({ primary: 5 });
    meter.silentReset = true;
    await setup([meter]);
    expect(firstValue(await readDevice(connection, 5))).toBe(5);
  });

  test("answers in small pieces, and a gateway that echoes", async () => {
    await setup([new Meter({ primary: 5, secondary: SECONDARY_A, read: telegrams(3) })]);
    gateway.chunk = 3;
    gateway.echo = true;
    expect((await readDevice(connection, 5)).DataRecord).toHaveLength(5);
    expect((await readDevice(connection, SECONDARY_A)).DataRecord).toHaveLength(5);
  });

  test("a slow line: each piece within the timeout, the whole frame not", async () => {
    await setup([new Meter({ primary: 5 })]);
    gateway.onFrame = (frame, socket) => {
      if (frame.control === 0x40) return true;
      const answer = longFrame(0x08, 5, 0x72, [...gateway.meters[0].header(), 1, 0x13, 9]);
      (async () => {
        for (let i = 0; i < answer.length; i += 5) {
          await sleep(40);
          socket.write(answer.subarray(i, i + 5));
        }
      })();
      return false;
    };
    expect(firstValue(await readDevice(connection, 5))).toBe(9);
  });
});

describe("several telegrams", () => {
  test.each([
    ["primary", 5],
    ["secondary", SECONDARY_A],
  ])("are read to the last one (%s)", async (_kind, address) => {
    await setup([new Meter({ primary: 5, secondary: SECONDARY_A, read: telegrams(4) })]);
    const reading = await readDevice(connection, address);
    expect(reading.DataRecord.filter((r) => r.Unit).map((r) => [r.frame, r.Value])).toEqual([
      [0, 0],
      [1, 1],
      [2, 2],
      [3, 3],
    ]);
    expect(reading).not.toHaveProperty("truncated");
  });

  test("a damaged one in the middle is asked for again, none is lost or doubled", async () => {
    const meter = new Meter({ primary: 5, read: telegrams(3) });
    await setup([meter]);
    let requests = 0;
    gateway.onFrame = (frame) => {
      if (frame.control !== 0x40 && ++requests === 2) meter.damage = 1;
    };
    const reading = await readDevice(connection, 5);
    expect(reading.DataRecord.filter((r) => r.Unit).map((r) => r.Value)).toEqual([0, 1, 2]);
    expect(requests).toBe(4);
  });

  test("an answer that comes late, after it was asked for again, is not taken for the next one", async () => {
    const meter = new Meter({ primary: 5, read: telegrams(2) });
    await setup([meter]);
    let requests = 0;
    // The first answer takes longer than the timeout, so it arrives twice.
    gateway.onFrame = (frame) => {
      if (frame.control !== 0x40) meter.delay = ++requests <= 2 ? 110 : 60;
    };
    const reading = await readDevice(connection, 5);
    expect(reading.DataRecord.filter((r) => r.Unit).map((r) => r.Value)).toEqual([0, 1]);
  });

  test("a meter that never ends is cut off and says so", async () => {
    await setup([new Meter({ primary: 5, read: telegrams(40) })]);
    const reading = await readDevice(connection, 5);
    expect(reading.truncated).toBe(true);
    expect(reading.DataRecord.at(-1).frame).toBe(15);
  });
});

describe("failures", () => {
  test("no answer: asked `retries` more times", async () => {
    await setup([], { retries: 2 });
    await rejectsWith(readDevice(connection, 5), "NO_RESPONSE");
    expect(gateway.requests.filter((r) => r.control !== 0x40)).toHaveLength(3);
  });

  test("a lost request or a damaged answer is repaired by a retry", async () => {
    const meter = new Meter({ primary: 5 });
    await setup([meter]);
    meter.ignoreRequests = 1;
    expect(firstValue(await readDevice(connection, 5))).toBe(5);
    meter.damage = 1;
    expect(firstValue(await readDevice(connection, 5))).toBe(5);
  });

  test("an answer damaged every time", async () => {
    const meter = new Meter({ primary: 5 });
    meter.damage = 99;
    await setup([meter]);
    await rejectsWith(readDevice(connection, 5), "INVALID_FRAME");
  });

  test("nobody has that secondary address", async () => {
    await setup([new Meter({ secondary: SECONDARY_A })]);
    await rejectsWith(readDevice(connection, SECONDARY_B), "NO_RESPONSE");
  });

  test("a wildcard that fits two meters", async () => {
    const late = new Meter({ primary: 2, secondary: SECONDARY_B });
    late.delay = 30;
    await setup([new Meter({ primary: 1, secondary: SECONDARY_A }), late]);
    await rejectsWith(readDevice(connection, "1149FFFFFFFFFFFF"), "COLLISION");
    // And the bus is usable afterwards.
    expect((await readDevice(connection, SECONDARY_A)).primaryAddress).toBe(1);
  });

  test("a late answer from one meter is never reported as another's", async () => {
    const slow = new Meter({ primary: 1, secondary: SECONDARY_A, records: [[1, 0x13, 111]] });
    const other = new Meter({ primary: 2, secondary: SECONDARY_B, records: [[1, 0x13, 22]] });
    await setup([slow, other], { retries: 0 });
    slow.delay = 170; // arrives while the next meter is being asked
    other.delay = 20;
    const results = await readAll([1, 2, 1, 2]);
    for (const r of results) if (!r.error) expect([r.address, firstValue(r)]).toEqual([2, 22]);
    expect(codes(results)).toEqual(["NO_RESPONSE", null, "NO_RESPONSE", null]);
  });

  test("a gateway that never stops sending noise does not hold the list for ever", async () => {
    const meter = new Meter({ primary: 5 });
    await setup([meter], { retries: 0 });
    let noise;
    gateway.onFrame = (_frame, socket) => {
      noise ??= setInterval(() => socket.destroyed || socket.write(Buffer.from([0])), 10);
      return false;
    };
    await connection.whenConnected();
    const pending = connection.exchange(Buffer.from([0x10, 0x5b, 5, 0x60, 0x16]), () => false);
    await sleep(60);
    connection._pending.latest = Date.now() + 100; // 15 s in real life
    await rejectsWith(pending, "INVALID_FRAME");
    clearInterval(noise);
  });
});

describe("a list", () => {
  test("keeps the order, and a meter that fails does not stop it", async () => {
    await setup([new Meter({ primary: 1 }), new Meter({ primary: 3, secondary: SECONDARY_A })]);
    const results = await readAll([1, 2, SECONDARY_A, 1]);
    expect(results.map((r) => r.address)).toEqual([1, 2, SECONDARY_A, 1]);
    expect(codes(results)).toEqual([null, "NO_RESPONSE", null, null]);
    expect(results[1]).toEqual({
      address: 2,
      timestamp: expect.stringMatching(/^\d{4}-.*Z$/),
      error: { code: "NO_RESPONSE", message: expect.any(String) },
    });
  });

  test("two lists at once take turns on the bus and never mix", async () => {
    await setup([1, 2, 3].map((primary) => new Meter({ primary, records: [[1, 0x13, primary]] })));
    for (const meter of gateway.meters) meter.delay = 5;
    let open = 0;
    const { exchange } = connection;
    connection.exchange = async (...args) => {
      expect(++open).toBe(1);
      try {
        return await exchange.apply(connection, args);
      } finally {
        open--;
      }
    };
    const [a, b] = await Promise.all([readAll([1, 2, 3]), readAll([3, 1, 2])]);
    expect(a.map(firstValue)).toEqual([1, 2, 3]);
    expect(b.map(firstValue)).toEqual([3, 1, 2]);
  });

  test("stops between meters when told to", async () => {
    await setup([new Meter({ primary: 1 })]);
    let n = 0;
    expect(await readAll([1, 1, 1], () => n++ >= 2)).toHaveLength(1);
  });
});

describe("the connection", () => {
  test("is opened once, however many readings there are", async () => {
    await setup([new Meter({ primary: 1 }), new Meter({ primary: 2, secondary: SECONDARY_A })]);
    for (let i = 0; i < 25; i++) expect(codes(await readAll([1, SECONDARY_A]))).toEqual([null, null]);
    expect(gateway.connections).toBe(1);
  });

  test("survives meters that fail, even when every one does", async () => {
    const broken = new Meter({ primary: 1 });
    broken.damage = 99;
    await setup([broken], { retries: 0 });
    for (let i = 0; i < 3; i++) await readAll([1, 2, SECONDARY_A]);
    expect(gateway.connections).toBe(1);
    expect(connection.state).toBe("connected");
  });

  test("survives a long pause", async () => {
    await setup([new Meter({ primary: 1 })]);
    await readDevice(connection, 1);
    await sleep(400);
    await readDevice(connection, 1);
    expect(gateway.connections).toBe(1);
  });

  test("a reading before it is open waits for it", async () => {
    await setup([new Meter({ primary: 1 })]);
    expect(connection.state).toBe("connecting");
    expect(firstValue(await readDevice(connection, 1))).toBe(5);
  });

  test("comes back after a drop, without anyone asking", async () => {
    await setup([new Meter({ primary: 1 })]);
    await connection.whenConnected();
    const states = [];
    connection.on("state", (state) => states.push(state));
    await dropConnection();
    await vi.waitFor(() => expect(states).toEqual(["disconnected", "connecting", "connected"]));
    expect(firstValue(await readDevice(connection, 1))).toBe(5);
    expect(gateway.connections).toBe(2);
  });

  test("a drop in the middle of a list costs no meter", async () => {
    await setup([1, 2, 3].map((primary) => new Meter({ primary, records: [[1, 0x13, primary]] })));
    let dropped = false;
    gateway.onFrame = (frame) => {
      if (frame.address !== 2 || dropped) return true;
      dropped = true;
      gateway.drop();
      return false;
    };
    const results = await readAll([1, 2, 3]);
    expect(codes(results)).toEqual([null, null, null]);
    expect(results.map(firstValue)).toEqual([1, 2, 3]);
    expect(gateway.connections).toBe(2);
  });

  test("dropped each time one meter is asked: that meter fails, the list goes on", async () => {
    await setup([new Meter({ primary: 1 }), new Meter({ primary: 3 })]);
    gateway.onFrame = (frame) => {
      if (frame.address !== 2) return true;
      gateway.drop();
      return false;
    };
    expect(codes(await readAll([1, 2, 3]))).toEqual([null, "CONNECTION_LOST", null]);
  });

  test("the gateway goes away for good: the rest of the list fails at once", async () => {
    await setup([new Meter({ primary: 1 })], { connectTimeout: 100 });
    gateway.onFrame = (frame) => {
      if (frame.address !== 2) return true;
      gateway.server.close();
      gateway.drop();
      return false;
    };
    const started = Date.now();
    expect(codes(await readAll([1, 2, 3, 4, 5, 6]))).toEqual([null, ...Array(5).fill("NOT_CONNECTED")]);
    expect(Date.now() - started).toBeLessThan(600);
  });

  test("no gateway at all: the call fails, and works once there is one", async () => {
    const spare = await new Gateway(new Meter({ primary: 1 })).listen();
    const { port } = spare;
    await spare.close();
    connection = new MbusConnection({
      host: "127.0.0.1",
      port,
      responseTimeout: 80,
      connectTimeout: 100,
      reconnectDelay: 50,
    });
    connection.start();
    await expect(readAll([1])).rejects.toMatchObject({
      code: "NOT_CONNECTED",
      message: expect.stringContaining("ECONNREFUSED"),
    });
    gateway = await new Gateway(new Meter({ primary: 1 })).listen(port);
    expect(codes(await readAll([1]))).toEqual([null]);
  });

  test("a host that accepts nothing is given up after the connect timeout", async () => {
    const { connect } = net;
    const dead = new net.Socket();
    const spy = vi.spyOn(net, "connect").mockImplementationOnce(() => dead);
    try {
      await setup([new Meter({ primary: 1 })], { connectTimeout: 60, reconnectDelay: 20 });
      const reasons = [];
      connection.on("state", (state, reason) => state === "disconnected" && reasons.push(reason));
      await vi.waitFor(() => expect(connection.state).toBe("connected"));
      expect(reasons).toEqual(["no connection within 60 ms"]);
      expect(dead.destroyed).toBe(true);
    } finally {
      spy.mockRestore();
      expect(net.connect).toBe(connect);
    }
  });

  describe("gone silent", () => {
    test("is replaced, but only after the silence timeout", async () => {
      const meter = new Meter({ primary: 1 });
      await setup([meter], { retries: 0, silenceTimeout: 400 });
      await readDevice(connection, 1);
      meter.mute = true; // a half-open connection looks just like this
      expect(codes(await readAll([1]))).toEqual(["NO_RESPONSE"]);
      expect(gateway.connections).toBe(1);
      await sleep(400);
      meter.mute = false;
      expect(codes(await readAll([1]))).toEqual([null]);
      expect(gateway.connections).toBe(2);
    });

    test("one byte from anyone is enough to keep it", async () => {
      await setup([new Meter({ primary: 1 })], { retries: 0, silenceTimeout: 400 });
      for (let i = 0; i < 4; i++) expect(codes(await readAll([9, 1]))).toEqual(["NO_RESPONSE", null]);
      expect(gateway.connections).toBe(1);
    });

    test("0 turns it off", async () => {
      await setup([], { retries: 0, silenceTimeout: 0 });
      await readAll([1]);
      await sleep(100);
      await readAll([1]);
      expect(gateway.connections).toBe(1);
    });
  });

  test("asking for a secondary address leaves no meter selected, so none costs an extra timeout", async () => {
    const meter = new Meter({ primary: 1, secondary: SECONDARY_A });
    await setup([meter], { responseTimeout: 300 });
    await readDevice(connection, SECONDARY_A); // the first one finds out
    const started = Date.now();
    for (let i = 0; i < 5; i++) await readDevice(connection, SECONDARY_A);
    expect(Date.now() - started).toBeLessThan(250);
    expect(meter.selected).toBe(false);
  });

  describe("close", () => {
    test("frees the gateway's port and fails what is under way", async () => {
      await setup([], { responseTimeout: 5000 });
      await connection.whenConnected();
      const reading = readDevice(connection, 1);
      const waiting = readDevice(connection, 2);
      await vi.waitFor(() => expect(gateway.requests).toHaveLength(1));
      const outcomes = Promise.all([rejectsWith(reading, "CLOSED"), rejectsWith(waiting, "CLOSED")]);
      await connection.close();
      await outcomes;
      await vi.waitFor(() => expect(gateway.sockets.size).toBe(0));
      await sleep(120);
      expect(gateway.connections).toBe(1);
      await connection.close(); // a second time does nothing
    });

    test("while it is waiting to reconnect", async () => {
      await setup([], { reconnectDelay: 60 });
      await connection.whenConnected();
      await dropConnection();
      await vi.waitFor(() => expect(connection.state).toBe("disconnected"));
      const waiting = rejectsWith(readDevice(connection, 1), "CLOSED");
      await sleep(5);
      await connection.close();
      await waiting;
      await sleep(120);
      expect(gateway.connections).toBe(1);
    });
  });
});
