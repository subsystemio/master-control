# Messages between an MCP and an operator

What a client has to say and understand to watch and drive a fleet. `Client` in this package is one;
anything else that keeps to this is as good.

An operator connects to the MCP's own public key over [HyperDHT](https://github.com/holepunchto/hyperdht)
and speaks two [Protomux](https://github.com/holepunchto/protomux) channels on that connection.

| Channel        | Carries                                                            | Written as                             |
| -------------- | ------------------------------------------------------------------ | -------------------------------------- |
| `mcp/fleet`    | who you are, what is there, how it stands, commands, who is let in | binary, see [below](#on-mcpfleet)      |
| `mcp/messages` | what happened, and who did it                                      | one message: a string holding one JSON |

Open both, `mcp/fleet` first, before sending the attestation. An MCP from before `mcp/messages` refuses
that channel and works as it always did.

Anything the MCP can't read costs you the connection.

## On `mcp/fleet`

A Protomux message is known by its place in the channel, so add all of these, in this order. Fields are
written one after the other with [compact-encoding](https://github.com/holepunchto/compact-encoding);
`key` is `fixed32`, and `ts` is in seconds by the subsystem's own clock. Those marked JSON are strings holding JSON.

| #   | Message          | From     | Fields                                                                                                     |
| --- | ---------------- | -------- | ---------------------------------------------------------------------------------------------------------- |
| 0   | `attestation`    | operator | `proof` buffer                                                                                             |
| 1   | `operator-hello` | MCP      | `role` string                                                                                              |
| 2   | `subsystem`      | MCP      | `key`, `adopted` bool, `online` bool, `appId` string, `appVersion` string, `caps` JSON: what it describes  |
| 3   | `state`          | MCP      | `key`, `state` JSON, `ts` uint                                                                             |
| 4   | `event`          | MCP      | `key`, `name` string, `payload` JSON, `ts` uint                                                            |
| 5   | `invoke`         | operator | `id` uint, yours to choose, `key`, `name` string, `args` JSON object                                       |
| 6   | `result`         | MCP      | `id` uint, the one you sent, `ok` bool, `result` JSON                                                      |
| 7   | `adopt`          | operator | `key`, `adopt` bool. Admins only                                                                           |
| 8   | `operator`       | MCP      | `key` of an identity, `role` string, `online` bool. To admins: everyone known on arrival, then each change |
| 9   | `role`           | operator | `key` of an identity, `role` string. Admins only                                                           |

`proof` is an attestation made with [keet-identity-key](https://github.com/holepunchto/keet-identity-key):
`(await IdentityKey.from({ mnemonic })).bootstrap(publicKey)`, where `publicKey` is the one this
connection is made with. The mnemonic is the operator: keep it, and use the same one next time.

## Being let in

1. The operator sends `attestation`: its identity vouching for the key of this connection. One that
   hasn't within 10 seconds is dropped.
2. The MCP answers `operator-hello` with a role: `admin`, `user` or `pending`.
3. To an `admin` or `user` it sends every subsystem and its last state, then each change.

Someone `pending` gets the hello and nothing else, except a `result` saying `"not authorised"` for a
command they try. `operator-hello` comes again whenever an admin changes
the role: let in, the whole room follows; put out, forget what you had.

One identity may have any number of connections. Each gets everything.

## What happened

All of these go over `mcp/messages`. Ignore a `type`, a `kind` or a field you don't know.

**`follow`**, operator to MCP, after every hello that says `admin` or `user`:

```json
{ "type": "follow", "epoch": "", "since": 0 }
```

`since` is the last `seq` you took, and `epoch` the numbering it was in. The first time, `""` and `0`.
A message of yours over 1024 characters is ignored. On any channel, you may send
4096 bytes at once until your attestation is accepted, and a megabyte until you are let in. More than that
costs you the connection, unread, and so does attesting nothing for ten seconds. Until you are let in,
anything past 50 messages a second is ignored.

**`followed`**, the answer:

```json
{ "type": "followed", "epoch": "5e1f…", "last": 1000012 }
```

If `epoch` is not yours, or `last` is below your `since`, it is another numbering: start over from 0.
Everything kept after `since` comes next, or everything kept if you started over, and then each new one
as it happens. `last` is the newest number so far, which tells what you missed from what is live. Don't
take it as your next `since`: the ones before it are still on their way. What was dropped for being old,
or for the limits below, is simply not among them.

Kept are the last 200 events and the last 200 runs of each subsystem, and only those of the last week are
told.

**`happened`**, MCP to operator:

```json
{
  "type": "happened",
  "seq": 1000011,
  "ts": 1767225600,
  "key": "9be0b0f9…",
  "kind": "event",
  "name": "reset",
  "payload": { "round": 15 },
  "by": null,
  "during": { "name": "reset", "by": { "key": "3f10ba22…", "name": "bob" } }
}
```

| Field     | What it is                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------ |
| `seq`     | its number. It only goes up, and may skip. Ignore one at or below the last you took                    |
| `ts`      | when the MCP heard of it, in seconds, by the MCP's clock                                               |
| `key`     | the subsystem, hex                                                                                     |
| `kind`    | `event`, something a subsystem reported, or `run`, a command that ended                                |
| `name`    | the event's or the command's, cut to 200 characters |
| `payload` | an event's own. For a run `{ "ok": true }`, `false` if it failed, `null` if no answer came: it may have run |
| `cut` | `true` if the payload is over 4096 characters of JSON and this is told later: it was not kept, so `null`. Told live, it is whole |
| `began` | for a run, when it was sent to the subsystem, in seconds |
| `by`      | for a run, who: their identity in hex and their name in the roster, either of them `null`. No `key` means it was run at the MCP itself. For an event, `null` |
| `during`  | for an event, the one command that was running on that subsystem as it came, or `null` if none was, or more than one. For a run, `null` |

`during` is only what was going on, not a cause: a player may solve something while a slow command runs.

A run is told once it has ended, so what it did comes first. One that hasn't answered within two minutes,
or whose subsystem went away, is told with `null`, and not again if an answer comes after all. A command
the MCP itself refused never ran, so it is only answered with a `result`.

If the MCP itself stopped meanwhile, it says so, with `null`, when it starts again: `began` is then when
it was run, and `ts` only when the MCP was back. After a power cut that can come for a run already told
with its outcome. The first one is right.

Only adopted subsystems are heard here. What a command was given and what it answered are for the one who
ran it, in `result`, and are not kept.

With `mcp/messages` open, the MCP no longer sends an adopted subsystem's `event` on `mcp/fleet`: it would
come twice. One from a subsystem nobody has adopted yet still comes there, and isn't kept.

## Running a command twice, or late

There is nothing here to prevent either, as neither can happen on a live connection: a command is sent
once, is never stored, and is gone if the connection is. A client that lost the connection meanwhile
finds the `run` when it follows again, by its `name` and `by`. That can't be told from the same command
run by the same person on another device, so ask before sending it again. No `run` may mean that it
never arrived, that it is still running, that it is no longer kept, or that a power cut took the record of
it. Anything that
carries commands by a way that stores them, such as a relay or a push service, has to do both: sign them,
refuse old ones, and never pass one on twice.
