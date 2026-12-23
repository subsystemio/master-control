# Messages between an MCP and an operator

What a client has to say and understand to watch and drive a fleet. `Client` in this package is one;
anything else that keeps to this is as good.

An operator connects to the MCP's own public key over [HyperDHT](https://github.com/holepunchto/hyperdht)
and speaks two [Protomux](https://github.com/holepunchto/protomux) channels on that connection.

| Channel        | Carries                                                            | Written as                             |
| -------------- | ------------------------------------------------------------------ | -------------------------------------- |
| `mcp/fleet`    | who you are, what is there, how it stands, commands, who is let in | `lib/protocol.js` in the runtime       |
| `mcp/messages` | what happened, and who did it                                      | one message: a string holding one JSON |

Open both, `mcp/fleet` first, before sending the attestation. An MCP from before `mcp/messages` refuses
that channel and works as it always did.

## Being let in

1. The operator sends `attestation`: its identity vouching for the key of this connection.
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

**`followed`**, the answer:

```json
{ "type": "followed", "epoch": "5e1f…", "last": 1000012 }
```

If `epoch` is not yours, or `last` is below your `since`, it is another numbering: start over from 0.
Everything kept after `since` comes next, or everything kept if you started over, and then each new one
as it happens. `last` is the newest number so far, which tells what you missed from what is live. Don't
take it as your next `since`: the ones before it are still on their way.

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
| `cut`     | `true` if the payload was over 4096 characters of JSON, and so left out                                |
| `by`      | for a run, who: their identity in hex and their name in the roster, either of them `null`. No `key` means it was run at the MCP itself. For an event, `null` |
| `during`  | for an event, the one command that was running on that subsystem as it came, or `null` if none was, or more than one. For a run, `null` |

`during` is only what was going on, not a cause: a player may solve something while a slow command runs.

A run is told once it has ended, so what it did comes first. One that hasn't answered within two minutes,
or whose subsystem went away, is told with `null`, and not again if an answer comes after all. A command
the MCP itself refused never ran, so it is only answered with a `result`.

If the MCP itself stopped meanwhile, it says so, with `null`, when it starts again.

Only adopted subsystems are heard here. What a command was given and what it answered are for the one who
ran it, in `result`, and are not kept.

With `mcp/messages` open, the MCP no longer sends an adopted subsystem's `event` on `mcp/fleet`: it would
come twice. One from a subsystem nobody has adopted yet still comes there, and isn't kept.

## Running a command twice, or late

There is nothing here to prevent either, as neither can happen on a live connection: a command is sent
once, is never stored, and is gone if the connection is. A client that lost the connection meanwhile
finds the `run` when it follows again, by its `name` and `by`. That can't be told from the same command
run by the same person on another device, so ask before sending it again. No `run` may mean that it
never arrived, that it is still running, or that a power cut took the record of it. Anything that
carries commands by a way that stores them, such as a relay or a push service, has to do both: sign them,
refuse old ones, and never pass one on twice.
