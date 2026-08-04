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
      // The entrypoint runs a temporary server for initialisation which also
      // logs "ready for connections", then shuts it down. Only the real server
      // listens on 3306, so that is what we wait for.
      .withWaitStrategy(Wait.forLogMessage(/ready for connections.*port: 3306/))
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
