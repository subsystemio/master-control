// So many messages a second and so many characters, and no more: they may be copied to everyone watching.
// What comes past that is skipped, except the newest of a kind that stands until the next one, such as a
// state: that is taken when the second is over. By then nobody is above us to catch what goes wrong with it,
// so that goes to `onFault`.
class Throttle {
  constructor({ messages, size, onFault }) {
    this.messages = messages
    this.size = size
    this.onFault = onFault
    this._count = 0
    this._sum = 0
    this._timer = null
    this._later = new Map() // kind -> { size, take }
  }

  take(kind, size, take) {
    if (this._timer === null) this._timer = setTimeout(() => this._next(), 1000)
    if (this._count >= this.messages || this._sum + size > this.size) {
      if (kind) this._later.set(kind, { size, take })
      return
    }
    this._count++
    this._sum += size
    this.drop(kind)
    take()
  }

  // It has been overtaken.
  drop(kind) {
    this._later.delete(kind)
  }

  _next() {
    this._timer = null
    this._count = 0
    this._sum = 0
    const later = [...this._later]
    this._later.clear()
    try {
      for (const [kind, { size, take }] of later) this.take(kind, size, take)
    } catch (err) {
      this.onFault(err)
    }
  }

  destroy() {
    clearTimeout(this._timer)
    this._later.clear()
  }
}

module.exports = { Throttle }
