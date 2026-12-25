# fromcubes-modules

<p align="center">
  <a href="https://aaqu.github.io/fromcubes-modules/"><img alt="Documentation" src="https://img.shields.io/badge/docs-aaqu.github.io-f59e0b?logo=readthedocs&logoColor=white"></a>
  <a href="https://github.com/Aaqu/fromcubes-modules/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Aaqu/fromcubes-modules/actions/workflows/ci.yml/badge.svg?branch=develop"></a>
  <a href="https://nodered.org"><img alt="Node-RED" src="https://img.shields.io/badge/Node--RED-%E2%89%A5%204.0-8f0000"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
  <a href="https://discord.gg/KYzsfKkYxX"><img alt="Discord" src="https://img.shields.io/badge/Discord-join%20chat-5865F2?logo=discord&logoColor=white"></a>
  <a href="https://github.com/sponsors/Aaqu"><img alt="Sponsor" src="https://img.shields.io/badge/Sponsor-GitHub-ea4aaa?logo=githubsponsors&logoColor=white"></a>
</p>

Node-RED modules: React portals — write JSX in the editor, deploy, open the URL; the page talks to your flow over
WebSocket, no build step, no browser compiler — SQL nodes for seventeen databases that never put a value into a statement,
and M-Bus meters over TCP.

## Packages

| Package | Version | Downloads | |
|---|---|---|---|
| [`@aaqu/fromcubes-react`](packages/fromcubes-react) | [![npm](https://img.shields.io/npm/v/%40aaqu%2Ffromcubes-react?label=)](https://www.npmjs.com/package/@aaqu/fromcubes-react) | [![downloads](https://img.shields.io/npm/dm/%40aaqu%2Ffromcubes-react?label=)](https://www.npmjs.com/package/@aaqu/fromcubes-react) | The core: `portal-react` nodes, deploy-time bundling, WebSocket bridge, React Editor. **Start here** — [guide](https://aaqu.github.io/fromcubes-modules/react/) |
| [`@aaqu/fromcubes-tailwind`](packages/fromcubes-tailwind) | [![npm](https://img.shields.io/npm/v/%40aaqu%2Ffromcubes-tailwind?label=)](https://www.npmjs.com/package/@aaqu/fromcubes-tailwind) | [![downloads](https://img.shields.io/npm/dm/%40aaqu%2Ffromcubes-tailwind?label=)](https://www.npmjs.com/package/@aaqu/fromcubes-tailwind) | Tailwind CSS 4 for portals, with editor class completion |
| [`@aaqu/fromcubes-auth-headers`](packages/fromcubes-auth-headers) | [![npm](https://img.shields.io/npm/v/%40aaqu%2Ffromcubes-auth-headers?label=)](https://www.npmjs.com/package/@aaqu/fromcubes-auth-headers) | [![downloads](https://img.shields.io/npm/dm/%40aaqu%2Ffromcubes-auth-headers?label=)](https://www.npmjs.com/package/@aaqu/fromcubes-auth-headers) | Portal users from `x-portal-user-*` headers set by a reverse proxy |
| [`@aaqu/fromcubes-assets`](packages/fromcubes-assets) | [![npm](https://img.shields.io/npm/v/%40aaqu%2Ffromcubes-assets?label=)](https://www.npmjs.com/package/@aaqu/fromcubes-assets) | [![downloads](https://img.shields.io/npm/dm/%40aaqu%2Ffromcubes-assets?label=)](https://www.npmjs.com/package/@aaqu/fromcubes-assets) | Static files for portals, managed from a sidebar tab |
| [`@aaqu/fromcubes-db`](packages/fromcubes-db) | [![npm](https://img.shields.io/npm/v/%40aaqu%2Ffromcubes-db?label=)](https://www.npmjs.com/package/@aaqu/fromcubes-db) | [![downloads](https://img.shields.io/npm/dm/%40aaqu%2Ffromcubes-db?label=)](https://www.npmjs.com/package/@aaqu/fromcubes-db) | Standalone SQL nodes — PostgreSQL, CockroachDB, YugabyteDB, TimescaleDB, CrateDB, MySQL, MariaDB, TiDB, Vitess, OceanBase, SQL Server, Oracle, SQLite, Firebird, ClickHouse, DuckDB, Spanner — with injection-safe `:name` parameters. [Guide](https://aaqu.github.io/fromcubes-modules/db/) |
| [`@aaqu/fromcubes-mbus-tcp`](packages/fromcubes-mbus-tcp) | [![npm](https://img.shields.io/npm/v/%40aaqu%2Ffromcubes-mbus-tcp?label=)](https://www.npmjs.com/package/@aaqu/fromcubes-mbus-tcp) | [![downloads](https://img.shields.io/npm/dm/%40aaqu%2Ffromcubes-mbus-tcp?label=)](https://www.npmjs.com/package/@aaqu/fromcubes-mbus-tcp) | Standalone M-Bus nodes — read a list of meters through a TCP gateway over one lasting connection |
| [`@aaqu/fromcubes-auth-dashboard2`](packages/fromcubes-auth-dashboard2) | [![npm](https://img.shields.io/npm/v/%40aaqu%2Ffromcubes-auth-dashboard2?label=)](https://www.npmjs.com/package/@aaqu/fromcubes-auth-dashboard2) | [![downloads](https://img.shields.io/npm/dm/%40aaqu%2Ffromcubes-auth-dashboard2?label=)](https://www.npmjs.com/package/@aaqu/fromcubes-auth-dashboard2) | Standalone plugin for FlowFuse Dashboard 2 — the logged-in user and groups from `x-portal-user-*` headers set by a reverse proxy, messages to one person or group |

```bash
cd ~/.node-red
npm install @aaqu/fromcubes-react          # the core, on its own
npm install @aaqu/fromcubes-tailwind       # add-ons: only the ones you need
# restart Node-RED
```

The add-ons are Node-RED plugins built on the core's public plugin API; your
own identity provider or CSS engine can be one too — see
[Plugins](packages/fromcubes-react/README.md#plugins-identity-providers-and-css-engines).

## Development

```bash
npm install                # workspaces: links the packages to each other
npm test                   # every package, plus the cross-package tests in tests/
npm run test:integration   # fromcubes-db against real databases in Docker
npm run lint               # ESLint covers fromcubes-db, fromcubes-mbus-tcp and fromcubes-auth-dashboard2
```

Internals and the plugin API: [README-DEV.md](packages/fromcubes-react/README-DEV.md).

## Support

fromcubes is built and maintained by one person. If it saves you time,
consider sponsoring its development:

[![Sponsor on GitHub](https://img.shields.io/badge/Sponsor_on-GitHub-ea4aaa?style=for-the-badge&logo=githubsponsors&logoColor=white)](https://github.com/sponsors/Aaqu)

## License

Apache-2.0
