const Protomux = require('protomux')
const cenc = require('compact-encoding')

// MCP <-> operator, beside `mcp/fleet`: one message, a JSON object with a `type`. Written down in
// docs/messages.md, and nothing in it depends on this transport or on these libraries.
//
// A channel of its own is also how each side learns what the other speaks: with an older one it never
// opens. Open it straight after `mcp/fleet`, and before the attestation.
function createMessages(stream, onmessage) {
  const channel = Protomux.from(stream).createChannel({ protocol: 'mcp/messages' })
  const json = channel.addMessage({
    encoding: cenc.string,
    onmessage: (text) => {
      const m = parse(text)
      if (m && typeof m === 'object') onmessage(m)
    }
  })
  channel.open()

  return {
    get opened() {
      return channel.opened && !channel.closed
    },
    send: (m) => json.send(JSON.stringify(m))
  }
}

function parse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

module.exports = { createMessages }
