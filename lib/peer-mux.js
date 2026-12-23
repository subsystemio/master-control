const Protomux = require('protomux')

// Protomux for a daemon anyone can dial. Whatever goes wrong while reading what a peer sent costs that
// peer its connection and nobody else theirs, and is written down.
class PeerMux extends Protomux {
  constructor(stream, opts = {}) {
    super(stream, opts)
    this.onFault = opts.onFault
  }

  _safeDestroy(err) {
    this.onFault(err)
    this._destroying = true
    this.stream.destroy(err)
  }

  _warn(err) {
    this._safeDestroy(err)
  }
}

module.exports = { PeerMux }
