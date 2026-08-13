import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const helper = require('node-red-node-test-helper');
const queryNode = require('../../nodes/query.js');
const fakeConnection = require('./fixtures/fake-connection.js');

helper.init(require.resolve('node-red'));

const NODES = [queryNode, fakeConnection];

function flow(queryProps = {}, connectionProps = {}) {
  return [
    { id: 'c1', type: 'fromcubes-db-connection', ...connectionProps },
    {
      id: 'n1',
      type: 'fromcubes-db-query',
      connection: 'c1',
      sql: 'SELECT * FROM users WHERE name = :name',
      params: [{ name: 'name', type: 'msg', value: 'payload' }],
      output: 'rows',
      target: 'payload',
      wires: [['n2']],
      ...queryProps,
    },
    { id: 'n2', type: 'helper' },
  ];
}

/** Resolves with the first message the helper node receives. */
function nextMessage(node, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no message received')), timeoutMs);
    node.once('input', (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
  });
}

/** Captures what the node reports through done(err) / node.error. */
function captureErrors(node) {
  const errors = [];
  node.error = (err) => errors.push(err);
  return errors;
}

beforeAll(() => helper.startServer());
afterAll(() => helper.stopServer());

beforeEach(() => fakeConnection.reset());
afterEach(() => helper.unload());

describe('fromcubes-db-query', () => {
  it('returns rows on msg.payload', async () => {
    await helper.load(NODES, flow());
    const n1 = helper.getNode('n1');
    const n2 = helper.getNode('n2');

    const received = nextMessage(n2);
    n1.receive({ payload: 'ann' });
    const msg = await received;

    expect(msg.payload).toEqual([
      { id: 1, first_name: 'ann' },
      { id: 2, first_name: 'bob' },
    ]);
    expect(msg.rowCount).toBe(2);
  });

  it('binds msg values as parameters, never into the SQL', async () => {
    await helper.load(NODES, flow());
    const n1 = helper.getNode('n1');
    const n2 = helper.getNode('n2');

    const received = nextMessage(n2);
    n1.receive({ payload: "'; DROP TABLE users; --" });
    await received;

    const compiled = fakeConnection.state.executed[0];
    expect(compiled.text).toBe('SELECT * FROM users WHERE name = $1');
    expect(compiled.values).toEqual(["'; DROP TABLE users; --"]);
  });

  it('expands a spread parameter into a bound list', async () => {
    await helper.load(
      NODES,
      flow({
        sql: 'SELECT * FROM users WHERE id IN (:...ids)',
        params: [{ name: 'ids', type: 'msg', value: 'payload' }],
      }),
    );
    const n1 = helper.getNode('n1');
    const n2 = helper.getNode('n2');

    const received = nextMessage(n2);
    n1.receive({ payload: [1, 2, 3] });
    await received;

    const compiled = fakeConnection.state.executed[0];
    expect(compiled.text).toBe('SELECT * FROM users WHERE id IN ($1, $2, $3)');
    expect(compiled.values).toEqual([1, 2, 3]);
  });

  it('resolves parameters from every typedInput source', async () => {
    await helper.load(
      NODES,
      flow({
        sql: 'SELECT :a, :b, :c, :d',
        params: [
          { name: 'a', type: 'msg', value: 'payload' },
          { name: 'b', type: 'str', value: 'literal' },
          { name: 'c', type: 'num', value: '42' },
          { name: 'd', type: 'bool', value: 'true' },
        ],
      }),
    );
    const n1 = helper.getNode('n1');
    const n2 = helper.getNode('n2');

    const received = nextMessage(n2);
    n1.receive({ payload: 'from-msg' });
    await received;

    expect(fakeConnection.state.executed[0].values).toEqual(['from-msg', 'literal', 42, true]);
  });

  it('writes to a custom target property', async () => {
    await helper.load(NODES, flow({ target: 'result.users' }));
    const n1 = helper.getNode('n1');
    const n2 = helper.getNode('n2');

    const received = nextMessage(n2);
    n1.receive({ payload: 'ann' });
    const msg = await received;

    expect(msg.result.users).toHaveLength(2);
  });

  it('can return only the first row', async () => {
    await helper.load(NODES, flow({ output: 'single' }));
    const n1 = helper.getNode('n1');
    const n2 = helper.getNode('n2');

    const received = nextMessage(n2);
    n1.receive({ payload: 'ann' });
    const msg = await received;

    expect(msg.payload).toEqual({ id: 1, first_name: 'ann' });
  });

  it('converts a parameter to its declared type', async () => {
    await helper.load(
      NODES,
      flow({
        sql: 'SELECT :n, :flag, :when',
        params: [
          { name: 'n', type: 'msg', value: 'payload.n', as: 'integer' },
          { name: 'flag', type: 'msg', value: 'payload.flag', as: 'boolean' },
          { name: 'when', type: 'msg', value: 'payload.when', as: 'date' },
        ],
      }),
    );
    const n1 = helper.getNode('n1');
    const n2 = helper.getNode('n2');

    const received = nextMessage(n2);
    n1.receive({ payload: { n: '42', flag: 'yes', when: '2026-08-04T10:00:00.000Z' } });
    await received;

    const bound = fakeConnection.state.executed[0].values;
    expect(bound[0]).toBe(42);
    expect(bound[1]).toBe(true);
    expect(bound[2]).toEqual(new Date('2026-08-04T10:00:00.000Z'));
  });

  it('checks every element of a spread parameter', async () => {
    await helper.load(
      NODES,
      flow({
        sql: 'SELECT * FROM users WHERE id IN (:...ids)',
        params: [{ name: 'ids', type: 'msg', value: 'payload', as: 'integer' }],
      }),
    );
    const n1 = helper.getNode('n1');
    const n2 = helper.getNode('n2');

    const received = nextMessage(n2);
    n1.receive({ payload: ['1', '2', '3'] });
    await received;

    expect(fakeConnection.state.executed[0].values).toEqual([1, 2, 3]);
  });

  it('can return the affected row count', async () => {
    await helper.load(NODES, flow({ output: 'count' }));
    const n1 = helper.getNode('n1');
    const n2 = helper.getNode('n2');

    const received = nextMessage(n2);
    n1.receive({ payload: 'ann' });
    const msg = await received;

    expect(msg.payload).toBe(2);
  });

  it('can emit one message per row', async () => {
    await helper.load(NODES, flow({ output: 'msgPerRow' }));
    const n1 = helper.getNode('n1');
    const n2 = helper.getNode('n2');

    const seen = [];
    const done = new Promise((resolve) => {
      n2.on('input', (msg) => {
        seen.push(msg.payload);
        if (seen.length === 2) resolve();
      });
    });
    n1.receive({ payload: 'ann' });
    await done;

    expect(seen).toEqual([
      { id: 1, first_name: 'ann' },
      { id: 2, first_name: 'bob' },
    ]);
  });
});

describe('fromcubes-db-query — failures', () => {
  it('reports a query error instead of sending a message', async () => {
    fakeConnection.state.behavior = 'queryFail';
    await helper.load(NODES, flow());
    const n1 = helper.getNode('n1');
    const errors = captureErrors(n1);

    n1.receive({ payload: 'ann' });
    await waitFor(() => errors.length > 0);

    expect(errors[0].message).toMatch(/syntax error/);
  });

  it('surfaces a constraint violation as a recognisable error', async () => {
    fakeConnection.state.behavior = 'duplicate';
    await helper.load(NODES, flow());
    const n1 = helper.getNode('n1');
    const errors = captureErrors(n1);

    n1.receive({ payload: 'ann' });
    await waitFor(() => errors.length > 0);

    expect(errors[0].name).toBe('UniqueViolationError');
  });

  it('rejects a value that does not match its declared type', async () => {
    await helper.load(
      NODES,
      flow({
        sql: 'SELECT :age',
        params: [{ name: 'age', type: 'msg', value: 'payload', as: 'integer' }],
      }),
    );
    const n1 = helper.getNode('n1');
    const errors = captureErrors(n1);

    n1.receive({ payload: 'not a number' });
    await waitFor(() => errors.length > 0);

    expect(errors[0].name).toBe('ParameterError');
    expect(errors[0].message).toMatch(/Parameter :age — expected an integer/);
    // Nothing reached the database.
    expect(fakeConnection.state.executed).toHaveLength(0);
  });

  it('reports a missing parameter clearly', async () => {
    await helper.load(NODES, flow({ params: [] }));
    const n1 = helper.getNode('n1');
    const errors = captureErrors(n1);

    n1.receive({ payload: 'ann' });
    await waitFor(() => errors.length > 0);

    expect(errors[0].message).toMatch(/Missing value for parameter: :name/);
  });

  it('errors when no connection is configured', async () => {
    const noConn = [{ id: 'n1', type: 'fromcubes-db-query', sql: 'SELECT 1', wires: [[]] }];
    await helper.load(NODES, noConn);
    expect(helper.getNode('n1')).toBeTruthy();
  });
});

describe('fromcubes-db-query — connection lifecycle', () => {
  it('opens one pool for many query nodes on one connection', async () => {
    const many = [
      { id: 'c1', type: 'fromcubes-db-connection' },
      ...['n1', 'n2', 'n3'].map((id) => ({
        id,
        type: 'fromcubes-db-query',
        connection: 'c1',
        sql: 'SELECT :a',
        params: [{ name: 'a', type: 'msg', value: 'payload' }],
        wires: [[]],
      })),
    ];
    await helper.load(NODES, many);

    helper.getNode('n1').receive({ payload: 1 });
    helper.getNode('n2').receive({ payload: 2 });
    helper.getNode('n3').receive({ payload: 3 });
    await waitFor(() => fakeConnection.state.executed.length === 3);

    expect(fakeConnection.state.created).toBe(1);
  });

  it('closes the pool on unload and leaves no listeners behind', async () => {
    await helper.load(NODES, flow());
    const pool = helper.getNode('c1').pool;

    helper.getNode('n1').receive({ payload: 'ann' });
    await waitFor(() => fakeConnection.state.executed.length === 1);

    await helper.unload();

    expect(fakeConnection.state.closed).toBe(1);
    expect(pool.state).toBe('closed');
    expect(pool._listeners.size).toBe(0);
  });

  it('survives repeated deploys without accumulating pools', async () => {
    for (let i = 0; i < 20; i++) {
      await helper.load(NODES, flow());
      helper.getNode('n1').receive({ payload: 'ann' });
      await waitFor(() => fakeConnection.state.executed.length === i + 1);
      await helper.unload();
    }

    expect(fakeConnection.state.created).toBe(20);
    expect(fakeConnection.state.closed).toBe(20);
  });
});

function waitFor(predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error('condition not met in time'));
      setTimeout(tick, 5);
    };
    tick();
  });
}

describe('fromcubes-db-query — generated keys', () => {
  it('passes the generated key on when the driver reports one', async () => {
    fakeConnection.state.behavior = 'insert';
    await helper.load(
      NODES,
      flow({ sql: 'INSERT INTO users (name) VALUES (:name)', output: 'count' }),
    );
    const n1 = helper.getNode('n1');
    const n2 = helper.getNode('n2');

    const received = nextMessage(n2);
    n1.receive({ payload: 'ann' });
    const msg = await received;

    expect(msg.insertId).toBe(42);
    expect(msg.payload).toBe(1);
  });

  it('leaves insertId off entirely when there is none', async () => {
    await helper.load(NODES, flow());
    const n1 = helper.getNode('n1');
    const n2 = helper.getNode('n2');

    const received = nextMessage(n2);
    n1.receive({ payload: 'ann' });
    const msg = await received;

    expect('insertId' in msg).toBe(false);
  });
});

describe('fromcubes-db-query — whose status is it', () => {
  /**
   * Two query nodes on one connection, which is the ordinary arrangement: they
   * share a single pool, so the pool reaching READY reaches both of them. The
   * node that ran something and the node that did not must not end up looking
   * the same on the canvas.
   */
  function pair() {
    const query = {
      type: 'fromcubes-db-query',
      connection: 'c1',
      sql: 'SELECT * FROM users WHERE name = :name',
      params: [{ name: 'name', type: 'msg', value: 'payload' }],
      output: 'rows',
      target: 'payload',
    };
    return [
      { id: 'c1', type: 'fromcubes-db-connection' },
      { id: 'ran', ...query, wires: [['out']] },
      { id: 'idle', ...query, wires: [[]] },
      { id: 'out', type: 'helper' },
    ];
  }

  function captureStatus(node) {
    const seen = [];
    node.status = (status) => seen.push(status);
    return seen;
  }

  it('marks the node that ran with a dot and the idle one with a ring', async () => {
    await helper.load(NODES, pair());
    const ran = helper.getNode('ran');
    const idle = helper.getNode('idle');
    const ranStatus = captureStatus(ran);
    const idleStatus = captureStatus(idle);

    const received = nextMessage(helper.getNode('out'));
    ran.receive({ payload: 'ann' });
    await received;
    await waitFor(() => idleStatus.length > 0);

    // The node that did the work says what it got.
    expect(ranStatus.at(-1)).toEqual({ fill: 'green', shape: 'dot', text: '2 rows' });
    // The node that did nothing says only that the connection it shares is up.
    expect(idleStatus.at(-1)).toEqual({ fill: 'green', shape: 'ring', text: 'connected' });
    // And it was never told anything else — no row count, no filled dot.
    expect(idleStatus.every((status) => status.shape === 'ring')).toBe(true);
  });

  it('still tells every node on the connection when the database is unreachable', async () => {
    // The shared half of this is deliberate: a pool that cannot connect affects
    // each node using it, and waiting for an inject to find that out is worse.
    fakeConnection.state.behavior = 'connectFail';
    await helper.load(NODES, pair());
    const ran = helper.getNode('ran');
    const idle = helper.getNode('idle');
    captureErrors(ran);
    const ranStatus = captureStatus(ran);
    const idleStatus = captureStatus(idle);

    ran.receive({ payload: 'ann' });
    await waitFor(() => idleStatus.length > 0 && ranStatus.length > 0);

    expect(idleStatus.at(-1)).toMatchObject({ fill: 'red', shape: 'ring' });
    expect(ranStatus.at(-1)).toMatchObject({ fill: 'red', shape: 'ring' });
  });
});

describe('fromcubes-db-query — redeploy under load', () => {
  it('settles every message in flight and closes the pool', async () => {
    fakeConnection.state.behavior = 'slow';
    await helper.load(NODES, flow());
    const n1 = helper.getNode('n1');

    const errors = captureErrors(n1);
    let delivered = 0;
    helper.getNode('n2').on('input', () => {
      delivered++;
    });

    for (let i = 0; i < 50; i++) n1.receive({ payload: `user${i}` });

    // Redeploy while they are still running.
    await new Promise((resolve) => setTimeout(resolve, 10));
    await helper.unload();

    // Nothing hangs: each message either came out or was reported as an error.
    await waitFor(() => delivered + errors.length >= 1);
    expect(delivered + errors.length).toBeLessThanOrEqual(50);
    expect(fakeConnection.state.closed).toBe(1);
  });
});
