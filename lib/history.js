const fs = require('bare-fs')
const path = require('bare-path')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')

const MOST = 200 // of each kind per subsystem, so a chatty one cannot push out what another did
const AGE = 7 * 24 * 60 * 60 // seconds, after which it is no longer told
const REWRITE = 1000 // lines appended before the file is written afresh

// Writes are not flushed to the disk one by one, so a power cut can lose the last few. Handing their
// numbers out again would hide what comes next from anyone who saw the lost ones: every start skips
// far past them instead.
const SKIP = 1e6

// What happened lately, numbered, so an operator who was away can ask for what it missed.
//
// One JSON object per line: a header { epoch, last }, then the entries, and { begun, entry }
// as a command starts. The line that ends it has the same number, as `ended`. `epoch` names this numbering.
// If the file is lost another begins, under another epoch, and nobody mistakes one for the other.
class History {
  constructor(file, { most = MOST, now = () => Date.now(), onFault = () => {} } = {}) {
    this.file = file
    this.most = most
    this.now = now
    this.onFault = onFault

    this.epoch = null
    this.last = 0
    this._entries = new Map() // subsystem and kind -> its entries, oldest first
    this._begun = new Map() // number -> what to say if we never hear how it ended
    this._lastBegun = 0
    this._appended = 0
    this._failed = false
  }

  open() {
    const [header, ...entries] = readLines(this.file)
    if (header && typeof header.epoch === 'string' && Number.isSafeInteger(header.last)) {
      this.epoch = header.epoch
      this.last = header.last
      for (const e of entries) {
        if (!e) continue // cut short by a power cut
        const { begun, ended, entry, ...kept } = e
        if (begun) this._begun.set(begun, entry)
        if (ended) this._begun.delete(ended)
        if (!kept.seq) continue
        this.last = Math.max(this.last, kept.seq)
        this._keep(kept)
      }
      this.last += SKIP
      for (const entry of this._begun.values()) this._keep(this._number(entry))
      this._begun.clear()
    } else {
      this.epoch = newEpoch()
    }
    // The skip has to be on the disk before a number past it is used. If it cannot be, the next start
    // would use the same ones, so this run's belong to a numbering of their own.
    if (!this._rewrite({ flush: true })) this.epoch = newEpoch()
    return this
  }

  // Something that has started. Whatever happens to us, it is told: by `add` or `drop` with the number
  // this returns, or else, as it stands, by the next start.
  begin(entry) {
    const begun = ++this._lastBegun
    this._begun.set(begun, entry)
    this._append({ begun, entry })
    return begun
  }

  add(entry, begun = 0) {
    const e = this._number(entry)
    this._keep(e)
    // How it ended and that it did, on one line: cut between two, it would be told twice.
    this._append(this._begun.delete(begun) ? { ...e, ended: begun } : e)
    return e
  }

  drop(begun) {
    if (this._begun.delete(begun)) this._append({ ended: begun })
  }

  // Everything kept that came after `seq`, oldest first.
  after(seq) {
    const since = this._seconds() - AGE
    return this._kept().filter((e) => e.seq > seq && e.ts > since)
  }

  _kept() {
    return [...this._entries.values()].flat().sort((a, b) => a.seq - b.seq)
  }

  _keep(e) {
    const of = e.key + ' ' + e.kind
    if (!this._entries.has(of)) this._entries.set(of, [])
    const kept = this._entries.get(of)
    kept.push(e)
    if (kept.length > this.most) kept.shift()
  }

  _number(entry) {
    return { seq: ++this.last, ts: this._seconds(), ...entry }
  }

  _seconds() {
    return Math.floor(this.now() / 1000)
  }

  // After a failed write the file may end in half a line, which would swallow the next one.
  _append(line) {
    if (this._failed || ++this._appended > REWRITE) this._rewrite()
    else this._write(() => fs.appendFileSync(this.file, JSON.stringify(line) + '\n'))
  }

  // Beside it and then renamed over it, so there is always a whole file. Old entries stay in it: a box
  // without a clock of its own can start days out, and must not throw everything away for that.
  _rewrite({ flush = false } = {}) {
    this._appended = 0
    const begun = [...this._begun].map(([begun, entry]) => ({ begun, entry }))
    const lines = [{ epoch: this.epoch, last: this.last }, ...this._kept(), ...begun]
    const dir = path.dirname(this.file)
    return this._write(() => {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(this.file + '.new', lines.map((l) => JSON.stringify(l) + '\n').join(''))
      if (flush) sync(this.file + '.new')
      fs.renameSync(this.file + '.new', this.file)
      if (flush) sync(dir)
    })
  }

  // A full or read-only disk must not stop anyone running the room: it is all still in memory. Said
  // once, not on every event.
  _write(fn) {
    try {
      fn()
      this._failed = false
      return true
    } catch (err) {
      if (!this._failed) this.onFault(err)
      this._failed = true
      return false
    }
  }
}

// One line an operator can read, or null for a kind from a newer mcp.
function say(e) {
  const tag = e.key.slice(0, 12)
  if (e.kind === 'event') {
    return (
      'event "' + e.name + '" ' + tag + ' ' + (e.cut ? '(too long)' : JSON.stringify(e.payload))
    )
  }
  if (e.kind !== 'run') return null
  const who = e.by.name || (e.by.key ? e.by.key.slice(0, 12) : 'the mcp’s own console')
  const how = { true: '', false: ' — it failed', null: ' — no answer' }[e.payload.ok]
  return who + ' ran ' + e.name + ' on ' + tag + how
}

function newEpoch() {
  return b4a.toString(crypto.randomBytes(16), 'hex')
}

function sync(file) {
  const fd = fs.openSync(file, 'r')
  try {
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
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

module.exports = { History, say }
