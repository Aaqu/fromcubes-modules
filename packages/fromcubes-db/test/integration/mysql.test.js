import { createRequire } from 'node:module';
import { runContract } from './contract.js';

const require = createRequire(import.meta.url);
const { GenericContainer, Wait } = require('testcontainers');

let container = null;
let config = null;

runContract({
  dialect: 'mysql',
  async start() {
    if (config) return config;
    container = await new GenericContainer('mysql:8')
      .withEnvironment({
        MYSQL_ROOT_PASSWORD: 'root',
        MYSQL_DATABASE: 'test',
        MYSQL_USER: 'test',
        MYSQL_PASSWORD: 'test',
      })
      .withExposedPorts(3306)
      // The image logs "ready for connections" once for the bootstrap server and
      // again for the real one; only the second means it is usable.
      .withWaitStrategy(Wait.forLogMessage(/ready for connections/, 2))
      .withStartupTimeout(180_000)
      .start();

    config = {
      host: container.getHost(),
      port: container.getMappedPort(3306),
      database: 'test',
      user: 'test',
      password: 'test',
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
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(190) NOT NULL UNIQUE,
      full_name VARCHAR(200),
      age INT
    ) CHARACTER SET utf8mb4`,
  dropTable: 'DROP TABLE IF EXISTS users',
});
