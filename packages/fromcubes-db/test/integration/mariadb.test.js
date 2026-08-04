import { createRequire } from 'node:module';
import { runContract } from './contract.js';

const require = createRequire(import.meta.url);
const { GenericContainer, Wait } = require('testcontainers');

// MariaDB speaks the MySQL protocol, so it runs on the mysql dialect unchanged.
// This suite is what proves that rather than assuming it.
let container = null;
let config = null;

runContract({
  dialect: 'mysql',
  name: 'mariadb',
  async start() {
    if (config) return config;
    container = await new GenericContainer('mariadb:11')
      .withEnvironment({
        MARIADB_ROOT_PASSWORD: 'root',
        MARIADB_DATABASE: 'test',
        MARIADB_USER: 'test',
        MARIADB_PASSWORD: 'test',
      })
      .withExposedPorts(3306)
      // MariaDB splits "ready for connections." and the port across two lines,
      // where MySQL keeps them on one. The init server reports port: 0, so the
      // Version line naming 3306 is the real one.
      .withWaitStrategy(Wait.forLogMessage(/Version:.*port: 3306/))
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
