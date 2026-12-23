const Protomux = require('protomux')
const cenc = require('compact-encoding')

// MCP <-> operator, beside `mcp/fleet`: one message, a JSON object with a `type`. Written down in
// docs/messages.md, and nothing in it depends on this transport or on these libraries.
//
// A channel of its own is also how each side learns what the other speaks: with an older one it never
// opens. Open it straight after `mcp/fleet`, and before the attestation.
//
// `most` is how long a message may be, in characters, and `when` whether to listen at all: anything else is
// ignored unread.
function createMessages(stream, onmessage, { most = Infinity, when = () => true } = {}) {
  const channel = Protomux.from(stream).createChannel({ protocol: 'mcp/messages' })
  const json = channel.addMessage({
    encoding: cenc.string,
    onmessage: (text) => {
      if (text.length > most || !when()) return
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
