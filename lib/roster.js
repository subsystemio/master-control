const fs = require('bare-fs')
const path = require('bare-path')
const b4a = require('b4a')
const { replaceFile } = require('./files.js')

// Who this MCP trusts. One file, one place — which is the whole point of the singleton: adding or
// removing an operator is an edit here, never a trip round twelve SD cards.
//
// Format is one entry per line so it stays hand-editable on a box with no tooling:
//
//   operator <64-hex>  <name>     an admin identity: commands, and decides who is trusted
//   user <64-hex>  <name>         an identity that runs commands and nothing more
//   subsystem <64-hex>  <name>
//
// `operator` keeps its name so every roster written before `user` existed still means what it did.
//
// A peer not listed here is PENDING: seen, shown, never believed and never obeyed. An admin adopts
// it explicitly. That is what stops anyone who can reach us from inventing a subsystem.
class Roster {
  constructor(file) {
    this.file = file
    this.readable = true
    this.mark = path.join(path.dirname(file), '.had-operator')
    this.entries = new Map() // hexKey -> { kind, key, name }
    this.load()
  }

  load() {
    let text = ''
    this.readable = true
    try {
      text = b4a.toString(fs.readFileSync(this.file), 'utf8')
    } catch (err) {
      this.readable = err.code === 'ENOENT'
      if (!this.readable) return this // there, and unreadable for now: what it said still goes
    }
    this.entries.clear()
    for (const line of text.split('\n')) {
      const s = line.trim()
      if (!s || s[0] === '#') continue
      const [kind, key, ...rest] = s.split(/\s+/)
      if (!/^(operator|user|subsystem)$/.test(kind) || !/^[0-9a-f]{64}$/i.test(key || '')) continue
      this.entries.set(key.toLowerCase(), {
        kind,
        key: key.toLowerCase(),
        name: rest.join(' ') || ''
      })
    }
    if (this._hasOperator()) this._remember()
    return this
  }

  save() {
    const lines = [
      '# Who this MCP trusts. Edit by hand or adopt from the console.',
      '#   operator  <64-hex>  <name>     — admin: runs commands, approves operators, adopts props',
      '#   user      <64-hex>  <name>     — runs commands, nothing more',
      '#   subsystem <64-hex>  <name>     — its reported state is believed',
      ''
    ]
    for (const e of this.entries.values()) {
      lines.push(e.kind + ' ' + e.key + (e.name ? '  ' + e.name : ''))
    }
    replaceFile(this.file, lines.join('\n') + '\n', { flush: true })
    if (this._hasOperator()) this._remember()
    return this
  }

  // Whether whoever asks is the first operator ever, and so may be let in unasked. Once only, and kept
  // apart from the list itself: one that was lost or cut short looks just like one nobody is on yet.
  claim() {
    if (!this.readable || this._hasOperator() || fs.existsSync(this.mark)) return false
    return this._remember()
  }

  _hasOperator() {
    return [...this.entries.values()].some((e) => e.kind !== 'subsystem')
  }

  _remember() {
    try {
      if (!fs.existsSync(this.mark)) replaceFile(this.mark, '', { flush: true })
      return true
    } catch {
      return false
    }
  }

  has(key, kind) {
    const e = this.entries.get(hex(key))
    return !!e && (!kind || e.kind === kind)
  }

  get(key) {
    return this.entries.get(hex(key)) || null
  }

  adopt(key, kind, name) {
    const k = hex(key)
    this.entries.set(k, { kind, key: k, name: name || '' })
    return this.save()
  }

  revoke(key) {
    this.entries.delete(hex(key))
    return this.save()
  }

  list(kind) {
    return [...this.entries.values()].filter((e) => !kind || e.kind === kind)
  }

  get empty() {
    return this.entries.size === 0
  }
}

function hex(key) {
  return (typeof key === 'string' ? key : b4a.toString(key, 'hex')).toLowerCase()
}

module.exports = { Roster }
