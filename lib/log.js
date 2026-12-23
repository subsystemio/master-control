const fs = require('bare-fs')
const path = require('bare-path')
const FileLog = require('bare-file-logger')

// What an operator reads and what a developer reads are not the same thing. The console owns the
// terminal, so a stack has nowhere on screen to go — and over a live game it must not appear at all.
// Short lines go to the ring the TUI draws; the whole fault goes to the file, next to the identity
// it belongs to.
const MAX_LINES = 5000 // enough for all that is kept of a room, beside what is live
const MAX_LINE = 2000 // characters; a peer decides how long some of these are
const MAX_BYTES = 1024 * 1024

class Log {
  constructor(dir, opts = {}) {
    this.lines = []
    this.onLine = opts.onLine || (() => {})
    fs.mkdirSync(dir, { recursive: true }) // it is the first thing written on a first run
    this.file = new FileLog(path.join(dir, 'mcp.log'), {
      maxSize: MAX_BYTES,
      rotate: (file) => file + '.1'
    })
  }

  line(full) {
    const text = cut(full)
    this._show(text, new Date())
    this._write('%s', text)
    this.onLine(text)
  }

  // Something from before this console was open: on the screen at the time it happened, and not in the
  // file, which would gain it again on every start.
  past(text, at) {
    this._show(text, at)
  }

  // Local wall-clock time, for the screen only: the file stamps its own lines, and so does journald
  // for `serve`. Without it a reconnect loop and a single event read the same.
  _show(text, at) {
    const day =
      at.toDateString() === new Date().toDateString() ? '' : at.toDateString().slice(4, 11)
    this.lines.push(day + at.toTimeString().slice(0, 8) + '  ' + text)
    if (this.lines.length > MAX_LINES) this.lines.shift()
  }

  // One line an operator can act on, and everything a developer needs, in two different places.
  fault(what, err) {
    this.line(what + ' failed — ' + (err.message || err))
    this._write('%s\n%s', what, err.stack || String(err))
  }

  // A full disk costs the file its lines, and nobody the room.
  _write(...data) {
    try {
      this.file.info(...data)
    } catch {}
  }
}

function cut(text) {
  return text.length > MAX_LINE ? text.slice(0, MAX_LINE) + '…' : text
}

module.exports = { Log }
