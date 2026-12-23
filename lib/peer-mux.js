const Protomux = require('protomux')

// Protomux for a daemon anyone can dial. Whatever goes wrong while reading what a peer sent costs that
// peer its connection and nobody else theirs, and is written down.
class PeerMux extends Protomux {
  constructor(stream, opts = {}) {
    super(stream, opts)
    this.onFault = opts.onFault
    this.most = opts.most || (() => Infinity)
  }

  // `most` is how many bytes this peer may send at once, asked each time, as it grows with what the peer has
  // proved. Judged by length alone, before any of it is read.
  _ondata(buffer) {
    if (buffer.byteLength > this.most())
      return this._safeDestroy(new Error('sent too much at once'))
    super._ondata(buffer)
  }

  _safeDestroy(err) {
    this.onFault(err)
    this._destroying = true
    this.stream.destroy(plain(err))
  }

  _warn(err) {
    this._safeDestroy(err)
  }
}

// The same for what happens before a connection is ours: while one is being made, and on those the swarm
// makes for itself along the way.
function guard(swarm, onFault) {
  const { server, dht } = swarm

  const createHandshake = server.createHandshake
  server.createHandshake = (...args) => {
    const handshake = createHandshake(...args)
    const recv = handshake.recv
    handshake.recv = (buffer) => {
      try {
        return recv.call(handshake, buffer)
      } catch (err) {
        throw plain(err)
      }
    }
    return handshake
  }

  const connect = dht.connect
  dht.connect = (...args) => {
    const socket = connect.apply(dht, args)
    PeerMux.from(socket, { onFault: (err) => onFault(socket, err) })
    return socket
  }
}

// What a peer sent is not a bug of ours, whatever kind of error it made.
function plain(err) {
  return new Error(err.message)
}

module.exports = { PeerMux, guard }
