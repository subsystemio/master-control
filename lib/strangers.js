const MOST = 48 // at once; under what the swarm holds in all, so they never keep it from looking for anyone
const PROVE_MS = 15000 // longer than either kind of peer is given once it has said which it is

// Everyone connected who has not been let in. Anyone can dial us, so what they can hold is bounded: how many
// they are, how long they may prove nothing, and how much they send at once.
//
// `most` is how many bytes a peer may send at once, asked each time, as it grows with what it has proved:
// Infinity is someone let in.
class Strangers {
  constructor({ onDrop }) {
    this.onDrop = onDrop
    this._all = new Map() // socket -> most, oldest first
  }

  add(socket, { most, proven }) {
    this._all.set(socket, most)
    const timer = setTimeout(() => {
      if (!proven()) this._drop(socket, 'proved nothing')
    }, PROVE_MS)
    socket.on('close', () => {
      clearTimeout(timer)
      this._all.delete(socket)
    })
    this._makeRoom()
  }

  // The one who has been here longest goes: whoever belongs here proves it in a moment, or comes back.
  _makeRoom() {
    for (const [socket, most] of this._all) if (most() === Infinity) this._all.delete(socket)
    if (this._all.size > MOST) this._drop(this._all.keys().next().value, 'too many at once')
  }

  _drop(socket, why) {
    this._all.delete(socket)
    this.onDrop(socket, why)
    socket.destroy()
  }
}

module.exports = { Strangers }
