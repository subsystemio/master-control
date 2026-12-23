const Protomux = require('protomux')
const { protocol } = require('@subsystemio/runtime')

const AFTER_PROOF = ['subsystem/events', 'subsystem/control']

// The MCP's end of the runtime's channels, one at a time: the one a proof comes over, and the others only at
// `openRest()`, once it has checked out. What the subsystem sent on those meanwhile waits, unread.
//
// Messages are numbered by the order they are added, so it has to be the runtime's order.
function createSubsystemChannels(stream, handlers) {
  const mux = Protomux.from(stream)

  let letGo
  const proven = new Promise((resolve) => (letGo = resolve))
  for (const name of AFTER_PROOF) {
    let waiting = false
    mux.pair({ protocol: name }, () => {
      if (waiting) throw new Error('opened ' + name + ' twice') // each one that waits is held in memory
      waiting = true
      return proven
    })
  }

  const auth = mux.createChannel({ protocol: 'subsystem/auth' })
  const capability = auth.addMessage({
    encoding: protocol.capability,
    onmessage: handlers.onCapability
  })
  const attestation = auth.addMessage({ encoding: protocol.attestation })
  auth.open()

  let command = null

  return {
    sendCapability: (m) => capability.send(m),
    sendAttestation: (m) => attestation.send(m),
    sendCommand: (m) => command.send(m),
    openRest() {
      for (const name of AFTER_PROOF) mux.unpair({ protocol: name })

      const control = mux.createChannel({ protocol: 'subsystem/control' })
      command = control.addMessage({ encoding: protocol.command })
      control.open()

      const events = mux.createChannel({ protocol: 'subsystem/events' })
      events.addMessage({ encoding: protocol.describe, onmessage: handlers.onDescribe })
      events.addMessage({ encoding: protocol.event, onmessage: handlers.onEvent })
      events.addMessage({ encoding: protocol.stateReport, onmessage: handlers.onStateReport })
      events.addMessage({ encoding: protocol.commandResult, onmessage: handlers.onCommandResult })
      events.open()

      letGo()
    }
  }
}

module.exports = { createSubsystemChannels }
