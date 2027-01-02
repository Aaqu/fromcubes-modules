/**
 * The browser side of per-message delivery: the `window.__NR` bridge that
 * buildPage inlines, and the useNodeRedMessages hook from NR_HOOKS_SRC. Both
 * run in a vm against a fake WebSocket/document and a tiny React stand-in —
 * there is no DOM in this test suite, and the point is the wiring, not React.
 */

const vm = require("vm");
const { buildPage, NR_HOOKS_SRC } = require("../nodes/lib/page-builder");

// The first inline <script> of the page holds the bridge.
function bridgeSource() {
  const html = buildPage("t", "", "/fromcubes/t/_ws", "", "", null, false, "");
  const m = html.match(/<script>([\s\S]*?window\.__NR\.connect\(\);)/);
  if (!m) throw new Error("bridge script not found");
  return m[1];
}

function makeEnv({ connecting = false, page = { status: 200 } } = {}) {
  const sockets = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = connecting ? 0 : 1;
      this.sent = [];
      sockets.push(this);
    }
    send(s) {
      this.sent.push(s);
    }
    close() {}
  }
  const errors = [];
  const warnings = [];
  const timers = [];
  const window = {};
  const probes = [];
  const reloads = [];
  const ctx = {
    window,
    WebSocket: FakeWebSocket,
    location: { protocol: "http:", host: "x", href: "http://x/fromcubes/t?a=1", reload: () => reloads.push(1) },
    fetch: async (url, opts) => {
      probes.push({ url, ...opts });
      return page;
    },
    document: {
      getElementById: () => null,
      createElement: () => ({ style: {} }),
      body: { appendChild() {} },
    },
    console: { error: (...a) => errors.push(a), warn: (...a) => warnings.push(a), log() {} },
    setTimeout: (fn) => timers.push(fn),
    Date,
    JSON,
  };
  vm.createContext(ctx);
  vm.runInContext(bridgeSource(), ctx);
  const ws = sockets[0];
  const frame = (obj) => ws.onmessage({ data: JSON.stringify(obj) });
  const open = (s) => {
    s.readyState = 1;
    s.onopen();
  };
  const drop = (s) => {
    s.readyState = 3;
    s.onclose();
  };
  return {
    ctx,
    NR: window.__NR || ctx.window.__NR,
    frame,
    errors,
    warnings,
    timers,
    sockets,
    open,
    drop,
    probes,
    reloads,
  };
}

describe("a login that ends while the page is open", () => {
  const settle = () => new Promise((r) => setTimeout(r, 0));
  // connected, dropped, and the next connection refused before it opened
  async function refused(page, { connectedBefore = true } = {}) {
    const env = makeEnv({ connecting: true, page });
    env.NR._loadT = 0; // past the 2 s reload guard
    if (connectedBefore) {
      env.open(env.sockets[0]);
      env.drop(env.sockets[0]);
      expect(env.probes).toEqual([]); // a plain drop asks nothing
      env.timers.pop()();
    }
    env.drop(env.sockets.at(-1));
    await settle();
    return env;
  }

  it.each([
    ["a redirect to a login page", { type: "opaqueredirect", status: 0 }],
    ["401", { status: 401 }],
    ["403", { status: 403 }],
  ])("reloads on %s", async (_name, page) => {
    const { probes, reloads } = await refused(page);
    expect(probes).toEqual([
      { url: "http://x/fromcubes/t?a=1", method: "HEAD", cache: "no-store", redirect: "manual" },
    ]);
    expect(reloads.length).toBe(1);
  });

  it.each([200, 404, 500, 502, 503])("keeps reconnecting on %i", async (status) => {
    const { reloads, timers } = await refused({ status });
    expect(reloads.length).toBe(0);
    expect(timers.length).toBeGreaterThan(0);
  });

  it("never reloads when no connection worked before (no reload loop)", async () => {
    const { probes, reloads } = await refused({ status: 403 }, { connectedBefore: false });
    expect(probes).toEqual([]);
    expect(reloads.length).toBe(0);
  });
});

describe("window.__NR.send", () => {
  const sent = (s) => s.sent.map((f) => JSON.parse(f));

  it("holds messages sent before the first connection and flushes them in order, once", () => {
    const { NR, sockets, open } = makeEnv({ connecting: true });
    NR.send({ n: 1 }, "init");
    NR.send({ n: 2 });
    expect(sockets[0].sent).toEqual([]);
    open(sockets[0]);
    NR.send({ n: 3 }, "later");
    expect(sent(sockets[0])).toEqual([
      { type: "output", payload: { n: 1 }, topic: "init" },
      { type: "output", payload: { n: 2 }, topic: "" },
      { type: "output", payload: { n: 3 }, topic: "later" },
    ]);
  });

  it("queues the payload as it was at the time of the call", () => {
    const { NR, sockets, open } = makeEnv({ connecting: true });
    const payload = { n: 1 };
    NR.send(payload);
    payload.n = 2;
    open(sockets[0]);
    expect(sent(sockets[0])[0].payload).toEqual({ n: 1 });
  });

  it("keeps the queue when the first attempt fails, until one connects", () => {
    const { NR, sockets, timers, open, drop } = makeEnv({ connecting: true });
    NR.send("a", "init");
    drop(sockets[0]);
    NR.send("b");
    timers.shift()();
    open(sockets[1]);
    expect(sockets[0].sent).toEqual([]);
    expect(sent(sockets[1]).map((f) => f.payload)).toEqual(["a", "b"]);
  });

  it("drops messages sent while disconnected after a connection, as before", () => {
    const { NR, sockets, timers, open, drop } = makeEnv({ connecting: true });
    open(sockets[0]);
    drop(sockets[0]);
    NR.send("stale save");
    timers.shift()();
    NR.send("still connecting");
    open(sockets[1]);
    expect(sockets[1].sent).toEqual([]);
  });

  it("caps the queue, keeps the oldest and warns about the rest", () => {
    const { NR, sockets, open, warnings } = makeEnv({ connecting: true });
    for (let i = 0; i < 52; i++) NR.send(i);
    open(sockets[0]);
    const got = sent(sockets[0]).map((f) => f.payload);
    expect(got).toHaveLength(50);
    expect([got[0], got[49]]).toEqual([0, 49]);
    expect(warnings).toHaveLength(2);
  });
});

describe("window.__NR.subscribeMessages", () => {
  it("calls the listener once per data frame, with topic", () => {
    const { NR, frame } = makeEnv();
    const got = [];
    NR.subscribeMessages((p, meta) => got.push([p, meta.topic]));
    frame({ type: "data", payload: { a: 1 }, topic: "adresacja-ip" });
    frame({ type: "data", payload: { b: 2 }, topic: "photos" });
    frame({ type: "data", payload: 3 });
    expect(got).toEqual([
      [{ a: 1 }, "adresacja-ip"],
      [{ b: 2 }, "photos"],
      [3, ""],
    ]);
  });

  it("does not replay the last frame on subscribe (subscribe still does)", () => {
    const { NR, frame } = makeEnv();
    frame({ type: "data", payload: "old" });
    const perMsg = [];
    const state = [];
    NR.subscribeMessages((p) => perMsg.push(p));
    NR.subscribe((p) => state.push(p));
    expect(perMsg).toEqual([]);
    expect(state).toEqual(["old"]);
  });

  it("isolates a throwing listener from the others and from useNodeRed", () => {
    const { NR, frame, errors } = makeEnv();
    const got = [];
    const state = [];
    NR.subscribeMessages(() => {
      throw new Error("boom");
    });
    NR.subscribeMessages((p) => got.push(p));
    NR.subscribe((p) => state.push(p));
    frame({ type: "data", payload: 1 });
    expect(got).toEqual([1]);
    expect(state).toEqual([1]);
    expect(errors).toHaveLength(1);
  });

  it("stops after unsubscribe", () => {
    const { NR, frame } = makeEnv();
    const got = [];
    const off = NR.subscribeMessages((p) => got.push(p));
    frame({ type: "data", payload: 1 });
    off();
    frame({ type: "data", payload: 2 });
    expect(got).toEqual([1]);
  });

  it("ignores non-data frames", () => {
    const { NR, frame } = makeEnv();
    const got = [];
    NR.subscribeMessages((p) => got.push(p));
    frame({ type: "hello", portalClient: "c1" });
    frame({ type: "auth_required" });
    expect(got).toEqual([]);
  });
});

describe("useNodeRedMessages (NR_HOOKS_SRC)", () => {
  // A React stand-in for one component instance: refs persist across
  // renders, layout effects run every render, mount effects run once.
  function fakeReact() {
    const refs = [];
    const cleanups = [];
    let i = 0;
    let mounted = false;
    const React = {
      useRef(v) {
        const k = i++;
        if (!(k in refs)) refs[k] = { current: v };
        return refs[k];
      },
      useLayoutEffect(fn) {
        fn();
      },
      useEffect(fn, deps) {
        if (deps && deps.length === 0 && mounted) return;
        const c = fn();
        if (typeof c === "function") cleanups.push(c);
      },
      useState(v) {
        const k = i++;
        if (!(k in refs)) refs[k] = { current: typeof v === "function" ? v() : v };
        const box = refs[k];
        return [
          box.current,
          (nv) => {
            box.current = nv;
          },
        ];
      },
      useCallback: (f) => f,
    };
    return {
      React,
      render(component) {
        i = 0;
        component();
        mounted = true;
      },
      unmount() {
        cleanups.forEach((c) => c());
      },
    };
  }

  function setup() {
    const env = makeEnv();
    const r = fakeReact();
    env.ctx.React = r.React;
    vm.runInContext(NR_HOOKS_SRC, env.ctx);
    return { ...env, r, hook: env.ctx.window.useNodeRedMessages };
  }

  it("delivers two back-to-back frames to the handler, both of them", () => {
    const { r, hook, frame } = setup();
    const got = [];
    r.render(() => hook((p, { topic }) => got.push(topic)));
    frame({ type: "data", payload: {}, topic: "adresacja-ip" });
    frame({ type: "data", payload: {}, topic: "photos" });
    expect(got).toEqual(["adresacja-ip", "photos"]);
  });

  it("subscribes once and always calls the latest handler", () => {
    const { r, hook, frame, NR } = setup();
    const got = [];
    r.render(() => hook((p) => got.push("first:" + p)));
    r.render(() => hook((p) => got.push("second:" + p)));
    expect(NR._msgListeners.size).toBe(1);
    frame({ type: "data", payload: 1 });
    expect(got).toEqual(["second:1"]);
  });

  it("unsubscribes on unmount", () => {
    const { r, hook, NR } = setup();
    r.render(() => hook(() => {}));
    r.unmount();
    expect(NR._msgListeners.size).toBe(0);
  });

  it("is a window property, so a portal's own declaration shadows it", () => {
    expect(NR_HOOKS_SRC).toMatch(/window\.useNodeRedMessages\s*=/);
    expect(NR_HOOKS_SRC).not.toMatch(/^function useNodeRedMessages/m);
  });

  it("useNodeRed exposes data and topic of the same, last frame", () => {
    const { r, ctx, frame } = setup();
    let out;
    const comp = () => {
      out = ctx.useNodeRed();
    };
    r.render(comp);
    expect(out.data).toBe(null);
    expect(out.topic).toBe("");
    frame({ type: "data", payload: 1, topic: "a" });
    frame({ type: "data", payload: 2 });
    r.render(comp);
    expect(out.data).toBe(2);
    expect(out.topic).toBe("");
    frame({ type: "data", payload: 3, topic: "b" });
    r.render(comp);
    expect([out.data, out.topic]).toEqual([3, "b"]);
  });

  it("useNodeRed seeds a late mount with the last frame and its topic", () => {
    const { r, ctx, frame } = setup();
    frame({ type: "data", payload: "x", topic: "t" });
    let out;
    r.render(() => {
      out = ctx.useNodeRed();
    });
    expect([out.data, out.topic]).toEqual(["x", "t"]);
  });
});
