# @aaqu/fromcubes-mbus-tcp

[![npm version](https://img.shields.io/npm/v/%40aaqu%2Ffromcubes-mbus-tcp.svg)](https://www.npmjs.com/package/@aaqu/fromcubes-mbus-tcp)
[![npm downloads](https://img.shields.io/npm/dm/%40aaqu%2Ffromcubes-mbus-tcp.svg)](https://www.npmjs.com/package/@aaqu/fromcubes-mbus-tcp)
[![license](https://img.shields.io/npm/l/%40aaqu%2Ffromcubes-mbus-tcp.svg)](./LICENSE)
[![Discord](https://img.shields.io/badge/Discord-join%20chat-5865F2?logo=discord&logoColor=white)](https://discord.gg/KYzsfKkYxX)
[![Sponsor](https://img.shields.io/badge/Sponsor-GitHub-ea4aaa?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/Aaqu)

Node-RED nodes that read M-Bus meters (heat, water, gas, electricity) through a
TCP gateway. Give it a list of meters, send a message, get the readings.

- **The flow decides when.** No scanning and no polling in the background: one
  message in, every meter on the list read once.
- **One connection that stays.** It opens at deploy and is shared by all read
  nodes. A meter that does not answer never closes it; a connection the gateway
  or the network drops is opened again by itself.
- **Pure JavaScript.** Nothing to compile at install, no dependencies, and
  Node-RED never stops while a gateway is unreachable.
- **TCP only.** For a meter bus on a serial port use
  [node-red-contrib-m-bus](https://www.npmjs.com/package/node-red-contrib-m-bus),
  which this package is [based on](#credits).

The editor speaks English and Polish.

## Install

```bash
cd ~/.node-red
npm install @aaqu/fromcubes-mbus-tcp
# restart Node-RED
```

Needs Node-RED 4 or newer. The gateway's port must pass M-Bus frames through
unchanged (a "transparent" or "raw TCP" mode); M-Bus over Modbus TCP is
something else.

## Use

Import **Examples → @aaqu/fromcubes-mbus-tcp → Read Meters**, set the host and
port, deploy. Or: put an **mbus read** node after an inject node and type the
meters into it.

| Address | Example | |
|---|---|---|
| Primary | `5` | `0` to `250`. `254` is answered by every meter: only with a single one on the bus |
| Secondary | `114903787704160E` | 16 characters: meter number, manufacturer, version, medium. `F` matches anything |
| Meter number | `11490378` | 8 characters, any manufacturer. In a message it must be text: a number has lost its leading zeros |

Separate them with commas, spaces or new lines. The list can also come from
`msg`, `flow`, `global` or JSON, as an array: `[1, 2, "114903787704160E"]`.

## Output

One message with an array (the default), or one message per meter with
`msg.parts`, so a join node can put them back together. Each result:

```json
{
  "address": 5,
  "timestamp": "2026-12-17T10:15:00.000Z",
  "error": null,
  "primaryAddress": 5,
  "secondaryAddress": "114903787704160E",
  "SlaveInformation": {
    "Id": 11490378,
    "Manufacturer": "ACW",
    "Version": 22,
    "ProductName": "",
    "Medium": "Bus/System",
    "AccessNumber": 41,
    "Status": 0,
    "Signature": 0
  },
  "DataRecord": [
    {
      "id": 0,
      "Function": "Instantaneous value",
      "StorageNumber": 0,
      "Unit": "Volume (m m^3)",
      "Value": 54321
    }
  ]
}
```

`Unit` says what `Value` has to be multiplied by: `m m^3` is a thousandth of a
cubic metre, so this is 54.321 m³. `Tariff` and `Device` are there when the meter
sends them, `frame` when the reading took several telegrams. At most 16 telegrams
are read; a meter with more gets `"truncated": true`.

## Errors

A meter that fails does not stop the list. Its result has `address`, `timestamp`
and an `error` with a `message` and one of these codes:

| Code | |
|---|---|
| `NO_RESPONSE` | No answer within the response timeout, retries included |
| `INVALID_FRAME` | Something answered, but damaged: noise, or two meters with one address |
| `COLLISION` | A wildcard address matches more than one meter |
| `DEVICE_ERROR` | The meter itself reports an error |
| `DECODE_ERROR` | A valid frame with content this package cannot read |
| `CONNECTION_LOST` | The connection broke during this meter, twice |
| `NOT_CONNECTED` | The connection broke and did not come back in time |

A **catch** node gets the message, with `msg.error.code`, when nothing could be
read: `NOT_CONNECTED`, `INVALID_ADDRESS`, or `BUSY` — a message that came while
the node was still reading the previous list. Such messages are refused, not
queued: M-Bus is slow, and a timer faster than the bus would only build up a
backlog.

Several read nodes can share a connection. They take turns, meter by meter.

## Connection settings

| Setting | Default | |
|---|---|---|
| Response timeout | 4000 ms | How long a meter may take to start answering |
| Retries | 1 | How many more times an unanswered or damaged request is sent |
| Connect timeout | 5000 ms | How long opening the connection may take |
| Reconnect delay | 5000 ms | The pause before a lost connection is opened again |
| Reconnect after silence | 120000 ms | See below. 0 turns it off |

A gateway that loses power says no goodbye, and TCP can take many minutes to
notice. So if the gateway has been asked for this long and has not sent one
byte, the connection is replaced before the next meter. Any byte from any meter
starts the count again. If the only meter on your list is out of order, this
will open a new connection now and then; that is harmless, or set it to 0.

## Coming from node-red-contrib-m-bus

Readings have the same shape and the same unit texts, with these differences:

- There is no scan, no device list kept in a file, no automatic reading and no
  setting of primary addresses. Use an inject node for the interval.
- `Status` and `Signature` are numbers. There they were hexadecimal text, of
  which `10` came out as ten instead of sixteen.
- `timestamp` is on the result, not on every record.
- A date the meter marks as invalid, or that is none (`2000-00-00`), is `null`.
- Text stays text (`"023"`, not `23`), and whole numbers too large for JavaScript
  arrive as text instead of rounded.
- BCD values with letters in them, which meters use for "no value", arrive as
  that text (`"FFFF"`) instead of a made-up number.
- Fixed-structure meters: the units `100 kJ` and `MJ`, which libmbus confuses,
  are the right way round.

## Credits

Written and maintained by [Aaqu](https://github.com/Aaqu), based on
[node-red-contrib-m-bus](https://github.com/robertsLando/node-red-contrib-m-bus)
by Daniel Lando (MIT). The decoder is a JavaScript port of
[libmbus](https://github.com/rscada/libmbus) by Raditex Control AB and
contributors (BSD-3-Clause), and is tested against libmbus's own collection of
telegrams from real meters. The shape of a reading comes from
[node-mbus](https://github.com/Apollon77/node-mbus) by Apollon77 (MIT).

Please report problems with this package
[here](https://github.com/Aaqu/fromcubes-modules/issues), not to them. The
licences are in [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md).

## License

Apache-2.0
