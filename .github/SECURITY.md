# Security policy

## Reporting a vulnerability

**Please do not open a public issue, discussion or pull request for a security problem.**

Report it privately instead: on GitHub, open the repository's **Security** tab →
**Report a vulnerability** (or go straight to
<https://github.com/Aaqu/fromcubes-modules/security/advisories/new>). Only the maintainer sees the report.

Helpful to include: the package and version, what an attacker can do, and the smallest flow, request or
configuration that shows it.

What happens next:

- You get an answer within 7 days.
- The fix is prepared in private and released to npm first.
- The advisory is published after the release — with a CVE if one applies, and with credit to you unless you
  prefer otherwise.

## Supported versions

Only the latest published version of each package gets security fixes:

| Package                         | Supported      |
| ------------------------------- | -------------- |
| `@aaqu/fromcubes-react`         | latest release |
| `@aaqu/fromcubes-db`            | latest release |
| `@aaqu/fromcubes-mbus-tcp`      | latest release |
| `@aaqu/fromcubes-auth-dashboard2` | latest release |
| `@aaqu/fromcubes-tailwind`      | latest release |
| `@aaqu/fromcubes-auth-headers`  | latest release |
| `@aaqu/fromcubes-assets`        | latest release |

## Vulnerabilities in dependencies

A known CVE in a third-party package (a database driver, React, Tailwind, …) is already public — report it as an
ordinary issue, or not at all: the repository's Dependabot alerts list it. Dependencies with a `^` range reach
users' installs as soon as the upstream fix is published, without a release here.

The deployment-side security model (trust boundaries, auth proxy headers, rate limits) is described in
[docs/SECURITY.md](../docs/SECURITY.md).
