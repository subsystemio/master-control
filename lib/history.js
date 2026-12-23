const fs = require('bare-fs')
const path = require('bare-path')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')

const MOST = 200 // per subsystem, so a chatty one cannot push out what another did
const AGE = 7 * 24 * 60 * 60 // seconds
const REWRITE = 1000 // lines appended before the file is written afresh

// Writes are not flushed to the disk one by one, so a power cut can lose the last few. Handing their
// numbers out again would hide what comes next from anyone who saw the lost ones: every start skips
// far past them instead.
const SKIP = 1e6

// What happened lately, numbered, so an operator who was away can ask for what it missed.
//
// One JSON object per line: a header { epoch, last }, then the entries. `epoch` names this numbering.
// If the file is lost another begins, under another epoch, and nobody mistakes one for the other.
class History {
  constructor(file, { most = MOST, now = () => Date.now(), onFault = () => {} } = {}) {
    this.file = file
    this.most = most
    this.now = now
    this.onFault = onFault

    this.epoch = null
    this.last = 0
    this._entries = new Map() // subsystem hexKey -> its entries, oldest first
    this._appended = 0
    this._failed = false
  }

  open() {
    const [header, ...entries] = readLines(this.file)
    if (header && typeof header.epoch === 'string' && Number.isSafeInteger(header.last)) {
      this.epoch = header.epoch
      this.last = header.last
      for (const e of entries) {
        if (!e || !Number.isSafeInteger(e.seq)) continue // cut short by a power cut
        this.last = Math.max(this.last, e.seq)
        this._keep(e)
      }
      this.last += SKIP
    } else {
      this.epoch = b4a.toString(crypto.randomBytes(16), 'hex')
    }
    this._rewrite()
    return this
  }

  add(entry) {
    const e = { seq: ++this.last, ts: this._seconds(), ...entry }
    this._keep(e)
    if (++this._appended > REWRITE) this._rewrite()
    else this._write(() => fs.appendFileSync(this.file, JSON.stringify(e) + '\n'))
    return e
  }

  // Everything kept that came after `seq`, oldest first.
  after(seq) {
    const since = this._seconds() - AGE
    return [...this._entries.values()]
      .flat()
      .filter((e) => e.seq > seq && e.ts > since)
      .sort((a, b) => a.seq - b.seq)
  }

  _keep(e) {
    if (!this._entries.has(e.key)) this._entries.set(e.key, [])
    const kept = this._entries.get(e.key)
    kept.push(e)
    if (kept.length > this.most) kept.shift()
  }

  _seconds() {
    return Math.floor(this.now() / 1000)
  }

  // Beside it and then renamed over it, so there is always a whole file.
  _rewrite() {
    this._appended = 0
    const lines = [{ epoch: this.epoch, last: this.last }, ...this.after(0)]
    this._write(() => {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(this.file + '.new', lines.map((l) => JSON.stringify(l) + '\n').join(''))
      fs.renameSync(this.file + '.new', this.file)
    })
  }

  // A full or read-only disk must not stop anyone running the room: it is all still in memory. Said
  // once, not on every event.
  _write(fn) {
    try {
      fn()
      this._failed = false
    } catch (err) {
      if (!this._failed) this.onFault(err)
      this._failed = true
    }
  }
}

function readLines(file) {
  let text
  try {
    text = b4a.toString(fs.readFileSync(file), 'utf8')
  } catch {
    return []
  }
  return text.split('\n').filter(Boolean).map(parse)
}

function parse(json) {
  try {
    return JSON.parse(json)
  } catch {
    return null
  }
}

module.exports = { History }
