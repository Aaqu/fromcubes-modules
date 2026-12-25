# @aaqu/fromcubes-auth-dashboard2

[![npm version](https://img.shields.io/npm/v/%40aaqu%2Ffromcubes-auth-dashboard2.svg)](https://www.npmjs.com/package/@aaqu/fromcubes-auth-dashboard2)
[![npm downloads](https://img.shields.io/npm/dm/%40aaqu%2Ffromcubes-auth-dashboard2.svg)](https://www.npmjs.com/package/@aaqu/fromcubes-auth-dashboard2)
[![license](https://img.shields.io/npm/l/%40aaqu%2Ffromcubes-auth-dashboard2.svg)](./LICENSE)
[![Discord](https://img.shields.io/badge/Discord-join%20chat-5865F2?logo=discord&logoColor=white)](https://discord.gg/KYzsfKkYxX)
[![Sponsor](https://img.shields.io/badge/Sponsor-GitHub-ea4aaa?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/Aaqu)

A Node-RED plugin for [FlowFuse Dashboard 2](https://dashboard.flowfuse.com): your flow knows who is logged in and
which groups they are in, and can send a message to one person or one group. The user comes from headers set by a
reverse proxy.

It works on its own — no `@aaqu/fromcubes-react` needed. (For fromcubes React portals the same job is done by
[`@aaqu/fromcubes-auth-headers`](https://www.npmjs.com/package/@aaqu/fromcubes-auth-headers).)

**Guide with an OAuth example:** <https://aaqu.github.io/fromcubes-modules/auth/>

## Install

```bash
cd ~/.node-red
npm install @aaqu/fromcubes-auth-dashboard2
# restart Node-RED
```

Needs Node-RED 4 or newer and `@flowfuse/node-red-dashboard`; tested with Dashboard 1.41.0. There is nothing to
configure. **Dashboard 2.0 sidebar → Client Data** lists the plugin as a provider.

Install only one plugin that fills in `msg._client.user`. Together with `@aaqu/node-red-dashboard-2-portal-auth`
(other header names, groups as JSON) or `@flowfuse/node-red-dashboard-2-user-addon`, the plugins overwrite each
other's user and messages stop reaching the right people.

## Headers

| Header | Field | Example |
|---|---|---|
| `x-portal-user-id` | `userId` — required; without it the connection is anonymous | `user:jan` |
| `x-portal-user-login` | `login`, also as `username` | `jan` |
| `x-portal-user-display-name` | `displayName`, also as `name` | `Jan%20Kowalski` |
| `x-portal-user-email` | `email` | `jan%40example.com` |
| `x-portal-user-role` | `role` | `admin` |
| `x-portal-user-groups` | `groups` — comma-separated, always an array | `operator,zesp%C3%B3%C5%82` |

Every value is percent-encoded UTF-8; a comma inside a group name is `%2C`. A malformed value is skipped, in `groups`
only that element. A `groups` header over 8 KB is dropped whole.

> **The proxy must strip all six headers from the browser's request** before setting its own, and Node-RED must be
> reachable only through the proxy. The headers are trusted as they arrive — one let through is enough to impersonate
> any user.

## Who sent it

Messages from the dashboard carry the user in `msg._client.user`:

```js
{
  userId: "user:jan",
  login: "jan", username: "jan",
  displayName: "Jan Kowalski", name: "Jan Kowalski",
  email: "jan@example.com",
  role: "user",
  groups: ["operator", "zespół"]
}
```

An anonymous connection has no `user`. The user is read only from the headers, never from what the browser sends.

## Who gets it

| `msg._client` | Receivers |
|---|---|
| no `user` | everybody (or the one window in `socketId`, as always in Dashboard) |
| `{ user: { userId: "user:jan" } }` | that person, in every window they have open; `groups` next to it are ignored |
| `{ user: { groups: ["operator", "office"] } }` | everybody in at least one of these groups |
| `user` with neither a valid `userId` nor valid `groups` | nobody |

A `userId` that is present but empty or not a string also means nobody, even with `groups` beside it: a flow variable
that came out empty must not turn a private message into a wider one.

```js
// To the person who sent the message, in all their windows:
msg._client = { user: { userId: msg._client.user.userId } };

// To a group:
msg._client = { user: { groups: ["operator"] } };
```

A message for a person or group is not stored by Dashboard, so it is not shown to whoever opens the page next — and
not to the receiver either after a refresh. To show it again, send it again, for example on the page view reported by
a `ui-event` node.

## Read this before you rely on it

- **Tick the node types in Client Data.** Dashboard keeps to the receiver *only* for the types ticked in
  **Dashboard 2.0 sidebar → Client Data** — by default `ui-control` and `ui-notification`. For any other type, such as
  `ui-text` or `ui-template`, everybody gets the message, whatever `_client.user` says, and it is stored.
- **Tick the input types too.** When somebody uses an input that is not ticked (`ui-text-input`, `ui-dropdown`,
  `ui-slider`, …), Dashboard passes the message on to all other browsers and stores it, together with
  `_client.user`: name, e-mail and groups. It is not shown on the page, but it is there in the browser.
- **"Include Client Data" must be on** in the same place (it is by default). Without it there is no `msg._client`.
- **An answer goes to one window.** Dashboard leaves `socketId` in `msg._client`, so sending the same message back
  reaches only the window it came from. For all windows of that person, replace `_client` as shown above.
- **The user is the one from the moment the connection was opened.** A change of groups takes effect after the page
  is refreshed.
- **This directs messages, it does not protect pages.** Whoever can open the dashboard can open each of its pages. To
  separate access, make separate dashboards — one Node-RED serves one, so each needs its own — and let the proxy
  decide who gets to which.

## Example

**Import → Examples → @aaqu/fromcubes-auth-dashboard2 → Users and Groups**: greets each person by name, and a button
notifies only the group `operator`.

## Support

fromcubes is built and maintained by one person. If it saves you time,
consider sponsoring its development:

[![Sponsor on GitHub](https://img.shields.io/badge/Sponsor_on-GitHub-ea4aaa?style=for-the-badge&logo=githubsponsors&logoColor=white)](https://github.com/sponsors/Aaqu)

## License

Apache-2.0
