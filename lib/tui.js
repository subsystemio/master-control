const { quit, every, key, style, textinput } = require('bare-tui')
const { C, paint, panel, pad, clip, etch, fill } = require('./theme.js')

// Operator console, styled as a Tron grid. Everything it can do to a subsystem comes from that subsystem's
// own `describe` manifest — there is no hardcoded command list, so a new app type shows up here
// with its controls already working. Commands that declare args open a prompt.
const MIN_W = 56
const MIN_H = 20

class ConsoleModel {
  constructor(controller) {
    this.c = controller
    this.sel = 0
    this.w = 100
    this.h = 32
    this.prompt = null // { key, name, args, values, at, input }
    this.logBack = 0 // lines scrolled back from the newest; 0 follows the tail
    this.logSeen = 0
    this.logRows = 1
    this.mouse = true // the wheel scrolls the log; off, the terminal gets the mouse back to select text
    this.onMouse = () => {} // set by whoever owns the terminal
  }

  init() {
    return tick()
  }

  // Props, then the operators an admin can approve or revoke — one list, one selection, one A.
  keys() {
    return [...this.c.subsystems.keys(), ...this._operators().keys()]
  }

  _operators() {
    return (this.admin && this.c.operators) || new Map()
  }

  // Our own identity, so its row says so and A cannot lock this console out of its own room.
  _self(key) {
    const id = this.c.identityKey
    return !!id && require('b4a').toString(id, 'hex') === key
  }

  // Only an admin may act. Say so in the UI rather than letting an operator press keys that come
  // back refused.
  get admin() {
    return this.c.admin
  }

  // Commands are for admins and users alike; trust — adopting, approving — is for admins alone.
  get canCommand() {
    return this.c.canCommand ?? this.c.admin
  }
  selected() {
    return this.keys()[this.sel]
  }

  update(msg) {
    if (msg.type === 'resize') {
      this.w = msg.width
      this.h = msg.height
      return [this, null]
    }
    if (msg.type === 'refresh') return [this, tick()]
    if (msg.type === 'mouse') {
      if (msg.action !== 'wheel') return [this, null]
      this.logBack = Math.max(0, this.logBack + (msg.button === 'wheelup' ? 3 : -3))
      return [this, null]
    }
    if (msg.type !== 'key') return [this, null]
    if (this.prompt) return this._updatePrompt(msg)

    if (key.matches(msg, 'q', 'ctrl+c')) return [this, quit]

    if (key.matches(msg, 's')) {
      this.mouse = !this.mouse
      this.onMouse(this.mouse)
      return [this, null]
    }

    // The wheel scrolls the log too (above). On a Mac these keys are fn+arrows.
    const page = Math.max(1, this.logRows - 1)
    if (key.matches(msg, 'pageup')) {
      this.logBack += page
      return [this, null]
    }
    if (key.matches(msg, 'pagedown')) {
      this.logBack = Math.max(0, this.logBack - page)
      return [this, null]
    }
    if (key.matches(msg, 'home')) {
      this.logBack = Infinity // clamped to the oldest line when drawn
      return [this, null]
    }
    if (key.matches(msg, 'end')) {
      this.logBack = 0
      return [this, null]
    }

    const keys = this.keys()
    if (key.matches(msg, 'up', 'k')) {
      this.sel = Math.max(0, this.sel - 1)
      return [this, null]
    }
    if (key.matches(msg, 'down', 'j')) {
      this.sel = Math.min(Math.max(0, keys.length - 1), this.sel + 1)
      return [this, null]
    }

    const sel = this.selected()
    if (!sel) return [this, null]

    // A lets an operator in as a user, the least it needs, or takes it back out. M makes a user an
    // admin, or an admin a user. Never your own row: that is how a console locks itself out.
    const op = this._operators().get(sel)
    if (op) {
      if (this._self(sel)) return [this, null]
      if (key.matches(msg, 'a')) this.c.setRole(sel, op.role === 'pending' ? 'user' : 'pending')
      if (key.matches(msg, 'm') && op.role !== 'pending') {
        this.c.setRole(sel, op.role === 'admin' ? 'user' : 'admin')
      }
      return [this, null]
    }

    const rec = this.c.subsystems.get(sel)
    if (key.matches(msg, 'a') && this.admin && rec) {
      this.c.adopt(sel, !rec.adopted)
      return [this, null]
    }
    if (!this.canCommand || !rec || !rec.adopted) return [this, null]

    const cmds = this.c.commands(sel)
    for (let i = 0; i < cmds.length && i < 9; i++) {
      if (key.matches(msg, String(i + 1))) return [this._invoke(sel, cmds[i]), null]
    }
    return [this, null]
  }

  // A command that throws must not take the console with it. An operator would lose the room's only
  // view of the fleet, mid-game, over one keypress — and to a raw stack dumped across the terminal.
  // The short line goes to the log pane an operator is already reading; the fault goes to the file.
  _send(propKey, name, args) {
    try {
      this.c.command(propKey, name, args)
    } catch (err) {
      this.c.fault('command ' + name, err)
    }
  }

  _invoke(propKey, cmd) {
    const args = Object.keys(cmd.args || {})
    if (args.length === 0) {
      this._send(propKey, cmd.name, {})
      return this
    }
    this.prompt = {
      key: propKey,
      name: cmd.name,
      args,
      values: {},
      at: 0,
      input: textinput.create({ placeholder: args[0] }).focus()
    }
    return this
  }

  _updatePrompt(msg) {
    const p = this.prompt
    if (key.matches(msg, 'esc', 'ctrl+c')) {
      this.prompt = null
      return [this, null]
    }

    if (key.matches(msg, 'enter')) {
      p.values[p.args[p.at]] = p.input.value
      if (++p.at >= p.args.length) {
        this._send(p.key, p.name, p.values)
        this.prompt = null
        return [this, null]
      }
      p.input = textinput.create({ placeholder: p.args[p.at] }).focus()
      return [this, null]
    }

    const [next] = p.input.update(msg)
    p.input = next
    return [this, null]
  }

  // Fills the terminal exactly. Header, commands and footer take what they need; the programs list
  // and the log split every remaining row between them, so the frame always reaches the bottom.
  view() {
    const w = Math.max(MIN_W, this.w)
    const h = Math.max(MIN_H, this.h)

    const header = this._header(w)
    const commands = this._commands(w)
    const footer = this._footer()
    const fixed = rows(header) + rows(commands) + rows(footer)

    const avail = Math.max(6, h - fixed - 4) // body rows shared by the two flexible panels
    const gridBody = Math.max(3, Math.min(this.keys().length + 2, avail - 3))
    const logBody = avail - gridBody

    return [header, this._grid(w, gridBody), commands, this._log(w, logBody), footer].join('\n')
  }

  _header(w) {
    const c = this.c
    const online = [...c.subsystems.values()].filter((r) => r.online).length
    const total = c.subsystems.size
    const title = style()
      .bold()
      .foreground(C.glow)
      .render('◤ ' + etch('master control program') + ' ◢')
    const role =
      c.role === 'admin'
        ? paint.good('ADMIN')
        : c.connected
          ? paint.amber(String(c.role || 'observer').toUpperCase())
          : paint.dead('OFFLINE')
    const idKey =
      paint.mute('MCP ') +
      paint.line(shortKey(c.mcpKey)) +
      paint.mute('   YOU ') +
      paint.line(c.pubkey ? c.pubkey.slice(0, 12) + '…' : '—') +
      paint.mute('  ') +
      role
    const nodes =
      paint.mute('NODES ') +
      (online ? paint.good(online + '/' + total) : paint.dead(online + '/' + total)) +
      paint.mute(' ONLINE')
    const gap = Math.max(1, w - 4 - style.width(idKey) - style.width(nodes))
    return panel(null, [title, '', idKey + ' '.repeat(gap) + nodes], w, { colour: C.glow })
  }

  _grid(w, bodyRows) {
    const c = this.c
    const keys = this.keys()
    const lines = [
      // 6 = row prefix (marker + link dot) + the terminal-role column, so headings sit over values
      paint.mute(pad('', 6) + pad('ID', 14) + pad('SUBSYSTEM', 16) + pad('VER', 8) + 'STATE'),
      paint.dim('─'.repeat(w - 4))
    ]

    if (keys.length === 0) {
      lines.push('')
      lines.push(
        c.role === 'pending'
          ? paint.amber('  waiting for an admin to let you in')
          : paint.dim('  no subsystems yet — waiting for them to announce')
      )
    }

    // Scroll the list rather than overflow the panel, keeping the selection in view.
    const capacity = Math.max(1, bodyRows - 2)
    const start = Math.max(0, Math.min(this.sel - (capacity >> 1), keys.length - capacity))

    keys.slice(start, start + capacity).forEach((k, n) => {
      const i = start + n
      const op = !c.subsystems.has(k) && this._operators().get(k)
      if (op) return lines.push(this._operatorRow(op, i === this.sel))
      const r = c.subsystems.get(k)
      const dot = !r.adopted ? paint.amber('?') : r.online ? paint.good('◆') : paint.dead('◇')
      // Which field means "finished" is the app's to declare — we only look for the role.
      const spec = (r.caps && r.caps.state) || []
      const term = spec.find((f) => f.role === 'terminal')
      const done = term && r.state && r.state[term.name] ? paint.good('✓') : ' '
      const sel = i === this.sel
      const body =
        pad(r.tag, 14) +
        pad(r.appId || '-', 16) +
        pad(r.appVersion || '-', 8) +
        (r.adopted
          ? clip(renderState(spec, r.state), Math.max(10, w - 46))
          : paint.amber('pending — press A to adopt'))
      lines.push(
        (sel ? paint.glow('▸ ') : '  ') +
          dot +
          ' ' +
          done +
          ' ' +
          (sel ? paint.sel(body) : paint.text(body))
      )
    })

    if (keys.length > capacity) {
      lines[1] =
        paint.dim('─'.repeat(w - 4 - 12)) +
        paint.mute(
          ' ' +
            (start + 1) +
            '-' +
            Math.min(start + capacity, keys.length) +
            '/' +
            keys.length +
            ' '
        )
    }

    return panel('subsystems', fill(lines, bodyRows), w)
  }

  // An operator identity — a laptop, or a phone that minted its own and is waiting to be let in.
  _operatorRow(op, sel) {
    const pending = op.role === 'pending'
    const dot = pending ? paint.amber('?') : op.online ? paint.good('◆') : paint.dead('◇')
    const status = pending
      ? paint.amber('pending — press A to approve')
      : paint.text(op.role) +
        paint.mute(op.online ? ' · online' : ' · offline') +
        (this._self(op.key) ? paint.mute(' · you') : '')
    const body = pad(op.tag, 14) + pad('operator', 16) + pad('-', 8)
    return (
      (sel ? paint.glow('▸ ') : '  ') +
      dot +
      '   ' +
      (sel ? paint.sel(body) : paint.text(body)) +
      status
    )
  }

  _commands(w) {
    const sel = this.selected()
    const op = sel && this._operators().get(sel)
    if (op) {
      const key = (k, what) => paint.text(k) + paint.mute(' ' + what)
      const line = this._self(sel)
        ? paint.mute('  this is you')
        : op.role === 'pending'
          ? paint.amber('  wants in — ') + key('A', 'to approve: commands, not trust')
          : '  ' +
            key('A', 'to revoke') +
            paint.dim('   ·   ') +
            key('M', op.role === 'admin' ? 'to make a user' : 'to make an admin: trust too')
      return panel('commands', [line], w, { colour: C.amber, titleColour: C.amber })
    }
    if (!sel)
      return panel('commands', [paint.dim('  select a subsystem')], w, {
        colour: C.dim,
        titleColour: C.dim
      })

    const rec = this.c.subsystems.get(sel)
    if (rec && !rec.adopted)
      return panel(
        'commands',
        [
          paint.amber('  not adopted — ') +
            (this.admin
              ? paint.text('A') + paint.mute(' to trust this subsystem')
              : paint.mute('an admin has to trust it first'))
        ],
        w,
        { colour: C.amber, titleColour: C.amber }
      )
    if (!this.canCommand)
      return panel('commands', [paint.dim('  watching only — ask an admin to approve you')], w, {
        colour: C.dim,
        titleColour: C.dim
      })

    const screen = screenHint(rec)
    const cmds = this.c.commands(sel)
    if (cmds.length === 0) {
      const lines = [paint.dim('  this subsystem declared no commands')]
      if (screen) lines.push(screen)
      return panel('commands', lines, w, { colour: C.dim })
    }

    // Straight from the manifest — the controller has no idea what these mean.
    const list = cmds
      .slice(0, 9)
      .map((cmd, i) => {
        const args = Object.keys(cmd.args || {})
        return (
          paint.amber('❰' + (i + 1) + '❱ ') +
          paint.text(cmd.name) +
          (args.length ? paint.mute('·' + args.join(',')) : '')
        )
      })
      .join('   ')

    const lines = [list]
    if (screen) lines.push(screen)
    if (this.prompt) {
      const p = this.prompt
      lines.push('')
      lines.push(
        paint.amber('▶ ' + p.name + ' · ' + p.args[p.at] + ' ') +
          p.input.view() +
          paint.mute('   ⏎ send   esc cancel')
      )
    }
    return panel('commands', lines, w, { colour: C.amber, titleColour: C.amber })
  }

  _log(w, bodyRows) {
    const all = this.c.logLines
    // Scrolled back, hold the view still as lines arrive rather than letting each one push it along.
    if (this.logBack > 0) this.logBack += Math.max(0, all.length - this.logSeen)
    this.logSeen = all.length
    this.logRows = bodyRows

    let rows = this.logBack > 0 ? bodyRows - 1 : bodyRows // one row for the "newer" marker
    this.logBack = Math.min(this.logBack, Math.max(0, all.length - rows))
    if (this.logBack === 0) rows = bodyRows

    const end = all.length - this.logBack
    const lines = all
      .slice(Math.max(0, end - rows), end)
      .map((l) => paint.mute('› ' + clip(l, w - 8)))
    if (this.logBack > 0) {
      lines.push(paint.amber('  ▼ ' + this.logBack + ' newer') + paint.mute('   end to follow'))
    }
    return panel('system log', fill(lines, bodyRows), w, { colour: C.dim, titleColour: C.line })
  }

  _footer() {
    const k = (a, b) => paint.glow(a) + paint.mute(' ' + b)
    const keys = [k('↑↓', 'SELECT')]
    if (this.canCommand) keys.push(k('1-9', 'EXECUTE'))
    if (this.admin) keys.push(k('A', 'ADOPT'))
    // Say which mode the mouse is in: dragging that silently does nothing reads as a broken console.
    if (this.mouse) keys.push(k('WHEEL', 'LOG'), k('S', 'SELECT TEXT'))
    else keys.push(paint.amber('SELECTING TEXT'), k('PGUP', 'LOG'), k('S', 'WHEEL'))
    keys.push(k('Q', 'DISCONNECT'))
    return '  ' + keys.join(paint.dim('   ·   '))
  }
}

// Rendered entirely from the app's own manifest. Anything the app reports but never declared still
// shows, as name=value — a console should never silently hide state it was told about.
function renderState(spec, state) {
  if (!state) return paint.dim('-')

  const drawn = new Set()
  const out = []

  for (const f of spec) {
    drawn.add(f.name)
    if (f.display === 'hidden' || f.role === 'terminal') continue // terminal has its own column
    if (!(f.name in state)) continue
    out.push(chip(f, state[f.name]))
  }
  for (const k of Object.keys(state)) {
    if (!drawn.has(k)) out.push(paint.mute(k + '=') + paint.text(JSON.stringify(state[k])))
  }

  return out.length ? out.join(paint.dim(' · ')) : paint.dim('-')
}

// A prop's UI host binds loopback, so there is no address to hand an operator — only a tunnel.
// Nothing to leak: the port is unreachable from the network whether we print it or not.
function screenHint(rec) {
  const port = rec && rec.caps && rec.caps.uiPort
  if (!port) return null
  return (
    paint.mute('  screen · ') +
    paint.text('ssh -N -L ' + port + ':127.0.0.1:' + port + ' root@<prop>') +
    paint.mute('  →  http://127.0.0.1:' + port)
  )
}

const BAR = 12
const mb = (n) => (n / 1048576).toFixed(1)

function chip(f, v) {
  switch (f.display) {
    // { what, received, total }: a bar when the size is known, a running count when it is not.
    case 'progress': {
      const p = v && typeof v === 'object' ? v : {}
      const got = Number(p.received) || 0
      const total = Number(p.total) || 0
      const head = paint.amber('↓ ' + (p.what || f.name) + ' ')
      if (!total) return head + paint.text(mb(got) + ' MB')
      const filled = Math.round((Math.min(got, total) / total) * BAR)
      return (
        head +
        paint.good('█'.repeat(filled)) +
        paint.dim('░'.repeat(BAR - filled)) +
        paint.text(' ' + Math.floor((got / total) * 100) + '%') +
        paint.mute(' ' + mb(got) + '/' + mb(total) + ' MB')
      )
    }
    case 'tick':
      return v ? paint.good('✓ ' + f.name) : paint.dim('· ' + f.name)
    case 'badge':
      return paint.amber(String(v).toUpperCase())
    case 'count':
      return paint.mute(f.label || f.name + ' ') + paint.text(String(v))
    case 'text':
      return paint.text(String(v))
    default:
      return paint.mute(f.name + '=') + paint.text(JSON.stringify(v))
  }
}

function shortKey(k) {
  if (!k) return 'unknown'
  return (typeof k === 'string' ? k : require('b4a').toString(k, 'hex')).slice(0, 16) + '…'
}

function rows(block) {
  return block.split('\n').length
}
function tick() {
  return every(500, () => ({ type: 'refresh' }))
}

module.exports = { ConsoleModel }
