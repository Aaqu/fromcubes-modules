import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const helper = require('node-red-node-test-helper');
const connectionNode = require('../../nodes/connection.js');

helper.init(require.resolve('node-red'));

/** Port 1 is reserved and never listening, so any connect attempt fails fast. */
const UNREACHABLE = {
  id: 'c1',
  type: 'fromcubes-db-connection',
  dialect: 'postgres',
  host: '127.0.0.1',
  port: 1,
  database: 'nope',
  connectTimeoutMs: 500,
};

beforeAll(() => helper.startServer());
afterAll(() => helper.stopServer());
afterEach(() => helper.unload());

describe('fromcubes-db-connection', () => {
  it('does not touch the database until a query runs', async () => {
    await helper.load(connectionNode, [UNREACHABLE]);
    const node = helper.getNode('c1');

    expect(node.pool.state).toBe('idle');
  });

  it('reports a connection failure through the normalised error type', async () => {
    await helper.load(connectionNode, [UNREACHABLE]);
    const node = helper.getNode('c1');

    await expect(node.pool.query('SELECT 1', {})).rejects.toMatchObject({
      name: 'ConnectionError',
      dialect: 'postgres',
    });
    expect(node.pool.state).toBe('failed');
  });

  it('unloads cleanly even though it never connected', async () => {
    await helper.load(connectionNode, [UNREACHABLE]);
    const node = helper.getNode('c1');

    await helper.unload();
    expect(node.pool.state).toBe('closed');
  });

  it('rejects an unsupported dialect', async () => {
    await helper.load(connectionNode, [{ ...UNREACHABLE, dialect: 'sqlite' }]);
    const node = helper.getNode('c1');
    expect(node.pool).toBeUndefined();
  });

  it('rejects advanced options that are not JSON', async () => {
    await helper.load(connectionNode, [{ ...UNREACHABLE, options: '{nope' }]);
    const node = helper.getNode('c1');
    expect(node.pool).toBeUndefined();
  });

  it('counts references so one pool serves many nodes', async () => {
    await helper.load(connectionNode, [UNREACHABLE]);
    const node = helper.getNode('c1');

    const a = node.acquire();
    const b = node.acquire();
    expect(a).toBe(b);
    expect(node.pool.refs).toBe(2);
  });
});
