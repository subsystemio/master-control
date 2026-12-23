const Protomux = require('protomux')

const MAX_OPENS = 32 // channels, tried or opened, by a peer with a limit; there are five in all

// Protomux for a daemon anyone can dial. Whatever goes wrong while reading what a peer sent costs that
// peer its connection and nobody else theirs, and is written down.
class PeerMux extends Protomux {
  constructor(stream, opts = {}) {
    super(stream, opts)
    this.onFault = opts.onFault
    this.most = () => Infinity
    this._arriving = 0
    this._checking = false
    this._opens = 0
  }

  // `most` is how many bytes this peer may send at once, asked each time, as it grows with what the peer has
  // proved. Once connected, as only then is there anything to count.
  limit(most) {
    this.most = most
    this.stream.rawStream.on('data', (chunk) => this._onchunk(chunk))
  }

  // Counted as it arrives, some 64 KB at a time: a message is held whole before anyone sees it, and it may be
  // as long as its sender says.
  _onchunk(chunk) {
    this._arriving += chunk.byteLength
    if (this._checking || this._arriving <= this.most()) return
    // What has just arrived may be several, or what proves them good for it: those are read first.
    this._checking = true
    setTimeout(() => {
      this._checking = false
      if (this._arriving > this.most()) this._tooMuch()
    }, 0)
  }

  // Judged by length alone, before any of it is read.
  _ondata(buffer) {
    this._arriving = 0
    if (buffer.byteLength > this.most()) return this._tooMuch()
    super._ondata(buffer)
  }

  // One frame can hold many messages: none are read after the one that cost it the connection.
  _decode(...args) {
    return this.stream.destroying ? null : super._decode(...args)
  }

  // Each one costs an answer, whatever it is for.
  _onopensession(state) {
    if (this.most() !== Infinity && ++this._opens > MAX_OPENS)
      throw new Error('opened too many channels')
    return super._onopensession(state)
  }

  _tooMuch() {
    if (!this.stream.destroying) this._safeDestroy(new Error('sent too much at once'))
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

  // What fails here fails in the background, where nothing catches it: it has to be the stream's own error.
  const createRawStream = dht.createRawStream
  dht.createRawStream = (...args) => {
    const stream = createRawStream.apply(dht, args)
    const { connect, changeRemote } = stream
    stream.connect = (...args) => {
      try {
        connect.apply(stream, args)
      } catch (err) {
        stream.destroy(err)
      }
    }
    stream.changeRemote = async (...args) => changeRemote.apply(stream, args)
    return stream
  }
}

// What a peer sent is not a bug of ours, whatever kind of error it made.
function plain(err) {
  return new Error(err.message)
}

module.exports = { PeerMux, guard }
