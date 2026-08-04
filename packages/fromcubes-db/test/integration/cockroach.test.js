import { createRequire } from 'node:module';
import { runContract } from './contract.js';

const require = createRequire(import.meta.url);
const { GenericContainer, Wait } = require('testcontainers');

// CockroachDB speaks the Postgres wire protocol and runs on the postgres
// dialect unchanged. Proven here rather than assumed.
let container = null;
let config = null;

runContract({
  dialect: 'postgres',
  name: 'cockroachdb',
  async start() {
    if (config) return config;
    container = await new GenericContainer('cockroachdb/cockroach:latest-v24.1')
      .withCommand(['start-single-node', '--insecure', '--accept-sql-without-tls'])
      .withExposedPorts(26257)
      // The banner pads with spaces ("nodeID:      1"); this line is logged once
      // the entrypoint has finished, which is what readiness actually means.
      .withWaitStrategy(Wait.forLogMessage(/end running init files/))
      .withStartupTimeout(180_000)
      .start();

    config = {
      host: container.getHost(),
      port: container.getMappedPort(26257),
      database: 'defaultdb',
      user: 'root',
      poolMax: 5,
    };
    return config;
  },
  async stop() {
    if (container) await container.stop();
    container = null;
    config = null;
  },
  createTable: `CREATE TABLE users (
      id SERIAL PRIMARY KEY,
      name VARCHAR(200) NOT NULL UNIQUE,
      full_name VARCHAR(200),
      age INT
    )`,
  dropTable: 'DROP TABLE IF EXISTS users',
});
