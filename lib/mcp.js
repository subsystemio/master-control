const fs = require('bare-fs')
const path = require('bare-path')
const b4a = require('b4a')
const Hyperswarm = require('hyperswarm')
const { identity, room, channels, attest } = require('@subsystemio/runtime')
const { Roster } = require('./roster.js')
const { keepPrivate } = require('./files.js')
const { Log } = require('./log.js')
const { History, say } = require('./history.js')
const { PeerMux, guard: guardSwarm } = require('./peer-mux.js')
const { Strangers } = require('./strangers.js')
const { Throttle } = require('./throttle.js')
const { createSubsystemChannels } = require('./subsystem-channels.js')
const { createMessages } = require('./messages.js')

// An operator identity's role, by its roster line — and back. `operator` is admin because it was
// the only kind of operator before `user` existed, and every roster in the field says so.
const ROLE_OF = { operator: 'admin', user: 'user' }
const KIND_OF = { admin: 'operator', user: 'user' }

const OPERATOR_HANDSHAKE_MS = 10000
const REDISCOVER_MS = 15000
const RUN_MS = 120000 // how long a command has to answer before it is written down as unanswered
const MAX_NAME = 200
const MAX_MESSAGE = 1024 // characters an operator may send at once, which is only ever a follow
const MAX_PAYLOAD = 4096 // characters of JSON; anything longer is told, but not kept
const MAX_UNPROVEN = 4096 // bytes at once from a peer that has proved nothing: room for its proof
const MAX_PENDING = 1024 * 1024 // and from one that has, or has nothing to prove, and waits to be let in
const MAX_A_SECOND = 50 // messages from anyone not let in; the rest are ignored
const MAX_UNTRUSTED = 65536 // characters, at once and a second, for what a subsystem nobody has adopted says of itself
const LOCK_PORT = 9599 // loopback mutex: one MCP per machine

const { loadOrCreateKeyPair } = identity
const { roomKey, loadOrCreateRoomKey, topic, guard } = room
const { createFleetChannels } = channels

// Where a peer reached us from: its router's public address, or its LAN address on the same
// network. A key says who; this says where, which is what finds a machine nobody recognises.
function from(socket) {
  const raw = socket.rawStream
  return raw && raw.remoteHost ? ' from ' + raw.remoteHost + ':' + raw.remotePort : ''
}

// The Master Control Program. One per installation.
//
// Downward it dials every subsystem announcing on its topic and holds the live registry. Upward it
// serves operators on its own public key. Those are the only two hops: an operator never talks to a
// subsystem, which is precisely what lets a card carry nothing but this MCP's public key and never
// be touched again.
//
// Trust is a roster, not a secret. A peer that is not on it is PENDING — visible, never believed,
// never obeyed — until an admin adopts it.
class MCP {
  constructor({
    dir,
    onLog,
    privateRoom = false,
    bootstrap,
    lockPort = LOCK_PORT,
    runTimeout = RUN_MS
  } = {}) {
    this.dir = dir
    this.onLog = onLog || (() => {})
    this.privateRoom = privateRoom
    this.bootstrap = bootstrap
    this.lockPort = lockPort // 0 = ephemeral, for tests that run several in one process
    this.runTimeout = runTimeout

    this.closed = false
    this.proof = null // attestation binding this box's key to the root identity
    this.identityKey = null // the root identity, derived from the proof
    this.subsystems = new Map() // hexKey -> record
    this.operators = new Set() // one per connection: { key, deviceKey, tag, role, channels, … }
    this._log = new Log(dir, { onLine: this.onLog })

    this.swarm = null
    this.keyPair = null
    this.pubkey = null
    this.roomKey = null
    this.roster = null
    this.strangers = new Strangers({
      onDrop: (socket, why) => this.log('dropped ' + tagOf(socket) + ' — ' + why)
    })
    this.history = null
    this._nextId = 1
    this._pending = new Map() // invoke id -> { operator, replyId, subsystemKey, channels, name, by, begun, timer, noted }
  }

  get logLines() {
    return this._log.lines
  }

  log(line) {
    this._log.line(line)
  }

  fault(what, err) {
    this._log.fault(what, err)
  }

  // A second daemon on the same identity is a split brain: both announce the same key, so consoles
  // and subsystems attach to whichever they happen to reach and neither sees the whole fleet. An
  // OS-held loopback port is the one mutex that cannot go stale the way a pid file does.
  async _claimSingleton() {
    const http = require('bare-http1')
    this._lock = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end(this.pubkey || '')
    })
    await new Promise((resolve, reject) => {
      this._lock.on('error', (err) => {
        if (err.code !== 'EADDRINUSE') return reject(err)
        // Not fatal to every caller: `mcp` with no subcommand takes this as "a daemon already
        // exists here" and attaches to it as a console instead.
        const taken = new Error('another mcp is already serving this installation')
        taken.code = 'ELOCKED'
        reject(taken)
      })
      this._lock.listen(this.lockPort, '127.0.0.1', resolve)
    })
  }

  async start() {
    await this._claimSingleton()
    // Losing .identity means a new MCP key, which orphans every card. Refuse rather than do it by
    // accident: an operator who really means it can delete .mcp-key too.
    const idFile = path.join(this.dir, '.identity', 'seed')
    const keyMirror = path.join(this.dir, '.mcp-key')
    if (!fs.existsSync(idFile) && fs.existsSync(keyMirror)) {
      throw new Error(
        '.identity is missing but .mcp-key still names ' +
          readTrimmed(keyMirror).slice(0, 12) +
          '…\n' +
          '  Restore .identity from backup, or delete .mcp-key to accept a NEW key\n' +
          '  (every card would then need reflashing).'
      )
    }

    this.keyPair = loadOrCreateKeyPair(path.join(this.dir, '.identity'))
    this.pubkey = b4a.toString(this.keyPair.publicKey, 'hex')
    this.roster = new Roster(path.join(this.dir, 'roster.txt'))
    this.history = new History(path.join(this.dir, 'happened.jsonl'), {
      onFault: (err) => this.fault('keeping what happened', err)
    }).open()
    // For a console on this box, which has no connection to be told over.
    for (const e of this.history.after(0))
      this._log.past(say(e), new Date((e.began || e.ts) * 1000))

    // Optional: hides the fleet from anyone who learns our public key. Never decides authority.
    //
    // Minting a NEW secret when `.room` is merely missing would orphan every card already carrying
    // the old one — silently, and only discovered in a venue. If the mirror is still there, that is
    // a lost file, not a new room.
    const roomFile = path.join(this.dir, '.room')
    const roomMirror = path.join(this.dir, '.room-key')
    if (!fs.existsSync(roomFile) && fs.existsSync(roomMirror)) {
      fs.writeFileSync(roomFile, readTrimmed(roomMirror))
      this.log('restored .room from .room-key — the fleet keeps its topic')
    }
    this.roomKey = this.privateRoom ? loadOrCreateRoomKey(roomFile) : roomKey(readTrimmed(roomFile))

    // Cards need this, so keep it somewhere a card builder can find it.
    fs.writeFileSync(keyMirror, this.pubkey)
    if (this.roomKey) fs.writeFileSync(roomMirror, b4a.toString(this.roomKey, 'hex'))
    for (const secret of [roomFile, roomMirror, path.join(this.dir, '.identity', 'seed')]) {
      keepPrivate(secret)
    }

    // The attestation minted offline by the root identity, binding THIS box's device key into the
    // fleet. It is what every prop checks; without it we can still run, but no prop will accept us.
    // Deliberately not fatal: you need a running MCP to read its device key before you can attest
    // it, so a first boot is legitimately unattested.
    const proofFile = path.join(this.dir, '.proof')
    this.proof = fs.existsSync(proofFile) ? fs.readFileSync(proofFile) : null
    this.identityKey = this.proof ? attest.identityOf(this.proof) : null

    if (this.proof) {
      // An attestation for a different box is worse than none: it would look configured and be
      // silently rejected by every prop. Say so here rather than in a venue.
      const attested = attest.deviceOf(this.proof)
      if (!attested || !b4a.equals(attested, this.keyPair.publicKey)) {
        throw new Error(
          '.proof attests ' +
            (attested ? b4a.toString(attested, 'hex').slice(0, 12) : '<unreadable>') +
            '… but this box is ' +
            this.pubkey.slice(0, 12) +
            '…\n' +
            '  Attest this box: mcp device, then `mcp attest <that key>` on your offline machine.'
        )
      }
      fs.writeFileSync(path.join(this.dir, '.identity-key'), b4a.toString(this.identityKey, 'hex'))
    }

    this.swarm = new Hyperswarm({ keyPair: this.keyPair, bootstrap: this.bootstrap })
    guardSwarm(this.swarm, (socket, err) => this._faulty(socket, err))
    this.swarm.on('connection', (socket) => this._onConnection(socket))

    // Dial subsystems on the fleet topic; serve operators on our own key.
    //
    // The topic follows the ROOT IDENTITY, not this box's key — that is what lets the MCP machine be
    // replaced without reflashing cards. Unattested, we fall back to our own key so a first boot
    // still forms a topic and can be found once attested.
    this.topic = topic(this.identityKey || this.keyPair.publicKey, this.roomKey)
    this._fleet = this.swarm.join(this.topic, { server: true, client: true })
    this.swarm.join(this.keyPair.publicKey, { server: true, client: false })

    // Announcing is the important half: a subsystem that powers on an hour from now looks the topic
    // up and finds us at once, instead of waiting on our next lookup. The refresh below just covers
    // any subsystem that announced before we did.
    this._rediscover = setInterval(() => this._fleet.refresh().catch(() => {}), REDISCOVER_MS)
    await this.swarm.flush()

    this.log('mcp ' + this.pubkey.slice(0, 12) + '… serving operators')
    if (this.identityKey) {
      this.log('identity ' + b4a.toString(this.identityKey, 'hex').slice(0, 12) + '… — attested')
    } else {
      this.log('NOT ATTESTED — no prop will accept commands from this box')
      this.log('  attest it: mcp device, then `mcp attest <key>` offline, then `mcp proof <hex>`')
    }
    this.log(
      'fleet ' +
        b4a.toString(this.topic, 'hex').slice(0, 12) +
        '…' +
        (this.roomKey ? ' (private room)' : '') +
        ' — ' +
        this.roster.list('subsystem').length +
        ' adopted, ' +
        this.roster.list('operator').length +
        ' admins, ' +
        this.roster.list('user').length +
        ' users'
    )
    return this.pubkey
  }

  _faulty(socket, err) {
    this.fault('reading from ' + tagOf(socket) + from(socket), err)
  }

  // Connection direction is NOT a reliable discriminator here — hyperswarm may end up server-side
  // for a peer we went looking for. Dispatch on the protocol the peer actually opens instead, which
  // is exactly what protomux pairing is for. A peer that opens neither never becomes anything.
  _onConnection(socket) {
    socket.on('error', () => {})
    let most = () => MAX_UNPROVEN
    const mux = PeerMux.from(socket, { onFault: (err) => this._faulty(socket, err) })
    mux.limit(() => most()) // not an option: one we dialled has its mux already
    this.strangers.add(socket, { most: mux.most, proven: () => most() > MAX_UNPROVEN })
    // Pair on the FIRST protocol each kind opens. Pairing on a later one means the earlier channel
    // is already unmatched by the time we build ours, and the capability sent on it is dropped.
    //
    // Once each: a peer that opens its channel a second time would have us build ours again on a
    // stream that already has one, which throws, and an uncaught throw in here takes the daemon down.
    const once = (protocol, fn) =>
      mux.pair({ protocol }, () => {
        mux.unpair({ protocol })
        fn()
      })
    once('subsystem/auth', () => (most = this._onSubsystem(socket)))
    once('mcp/fleet', () => (most = this._onOperator(socket)))
  }

  // ── downward: subsystems ────────────────────────────────────────────────
  _onSubsystem(socket) {
    const key = b4a.toString(socket.remotePublicKey, 'hex')
    const tag = key.slice(0, 12)
    this.roster.load()
    const known = this.roster.get(key)

    const rec = this.subsystems.get(key) || { key, tag }
    Object.assign(rec, {
      adopted: !!known && known.kind === 'subsystem',
      name: (known && known.name) || '',
      online: false,
      channels: null
    })

    // The peer may already have sent its capability before we opened our side of the auth channel:
    // protomux may deliver it before `gate` exists. Buffer it rather than throwing into protomux's
    // dispatch — that destroys the stream, and the peer reconnects into the same trap forever.
    let gate = null
    let earlyCapability = null
    const throttle = new Throttle({
      messages: MAX_A_SECOND,
      size: MAX_UNTRUSTED,
      onFault: (err) => {
        this._faulty(socket, err)
        socket.destroy()
      }
    })
    // `kind` is for what stands until the next one: the last of those is never skipped.
    const hear = (kind, said, take) => {
      if (rec.adopted) {
        throttle.drop(kind)
        take()
      } else {
        const size = said.reduce((sum, s) => sum + s.length, 0)
        if (size <= MAX_UNTRUSTED) throttle.take(kind, size, take)
      }
    }
    // Everything but the capability comes over channels that open once it has checked out.
    const ch = createSubsystemChannels(socket, {
      onCapability: (m) => (gate ? gate.onCapability(m) : (earlyCapability = m)),
      onDescribe: (d) =>
        hear('describe', [d.appId, d.appVersion, d.caps], () => {
          rec.appId = d.appId
          rec.appVersion = d.appVersion
          rec.caps = validateCaps(parse(d.caps))
          rec.lastSeen = Date.now()
          this.log(
            tag +
              ' is "' +
              d.appId +
              '" v' +
              d.appVersion +
              (rec.adopted ? '' : '  [PENDING — adopt to trust]')
          )
          this._pushSubsystem(rec)
        }),
      onEvent: (e) =>
        hear(null, [e.name, e.payload], () => {
          rec.lastSeen = Date.now()
          this.log('event "' + e.name + '" ' + tag + ' ' + e.payload)
          for (const op of this._allowed()) {
            if (rec.adopted && op.messages.opened) continue // told by _happened instead
            op.channels.sendEvent({
              key: socket.remotePublicKey,
              name: e.name,
              payload: e.payload,
              ts: e.ts
            })
          }
          // What was running meanwhile, and only if it was one thing: with two, either may be why.
          const running = [...this._pending.values()].filter((p) => p.channels === ch && !p.noted)
          const during = running.length === 1 ? { name: running[0].name, by: running[0].by } : null
          this._happened(rec, 'event', e.name, parse(e.payload), { by: null, during })
        }),
      onStateReport: (s) =>
        hear('state', [s.state], () => {
          rec.state = parse(s.state)
          rec.report = { state: s.state, ts: s.ts } // as sent, for operators who arrive later
          rec.lastSeen = Date.now()
          this._toOperators('sendState', {
            key: socket.remotePublicKey,
            state: s.state,
            ts: s.ts
          })
        }),
      onCommandResult: (r) =>
        hear(null, [r.result], () => {
          // Only the subsystem that was asked may answer.
          const asked = this._pending.get(r.id)
          const p = asked && asked.channels === ch ? asked : null
          const name = (p && p.name) || '?'
          this.log('result #' + r.id + ' (' + name + ') ' + tag + ' ok=' + r.ok + ': ' + r.result)
          // Back under the id the OPERATOR sent, not ours: each console numbers its own commands, so
          // our id means nothing to it — and matched one only while both counters happened to agree.
          // Not if they were put out meanwhile: an answer is as much about the room as anything.
          if (p && p.operator && allowed(p.operator)) {
            p.operator.channels.sendResult({ id: p.replyId, ok: r.ok, result: r.result })
          }
          if (p) this._ended(r.id, p, r.ok)
        })
    })

    // Prove which fleet we are before asking anything of the prop. It tells us nothing until this
    // verifies, so sending it first is what gets the conversation started.
    if (this.proof) ch.sendAttestation({ proof: this.proof })

    gate = guard(socket, ch, this.roomKey, {
      log: (m) => this.log(tag + ': ' + m),
      onVerified: () => {
        rec.online = true
        rec.channels = ch
        rec.lastSeen = Date.now()
        this.subsystems.set(key, rec)
        this.log(
          'subsystem ' + tag + ' connected' + (rec.adopted ? '' : ' (pending)') + from(socket)
        )
        this._pushSubsystem(rec)
        ch.openRest()
      }
    })
    if (earlyCapability) gate.onCapability(earlyCapability)

    socket.on('close', () => {
      gate.destroy()
      throttle.destroy()
      // Cut off before they answered: they may have run.
      for (const [id, p] of this._pending) if (p.channels === ch) this._ended(id, p, null)
      if (!rec.online) return
      rec.online = false
      rec.channels = null
      this.log('subsystem ' + tag + ' disconnected')
      this._pushSubsystem(rec)
      // Anyone can come and go under any number of keys.
      if (!rec.adopted && this.subsystems.get(key) === rec) this.subsystems.delete(key)
    })

    return () => limit(gate.verified, rec.adopted)
  }

  // ── upward: operators ───────────────────────────────────────────────────
  //
  // An operator is an IDENTITY, not a machine. It proves which identity this connection belongs to;
  // the roster then decides what that identity may do. So one line covers every laptop a person
  // owns, adding a machine needs no roster edit, and removing the line locks all of them out.
  //
  // Unlike the device hop we do not know the identity in advance — anyone may present one and will
  // arrive pending, exactly as an unknown key did before. What must hold is that the proof names
  // THIS peer: without that check a genuine proof belonging to an adopted operator could be
  // replayed by anyone who obtained a copy of it.
  _onOperator(socket) {
    const deviceKey = b4a.toString(socket.remotePublicKey, 'hex')
    const op = {
      key: null,
      deviceKey,
      tag: deviceKey.slice(0, 12),
      role: 'pending',
      channels: null,
      messages: null,
      following: false
    }

    let identified = false
    const throttle = new Throttle({
      messages: MAX_A_SECOND,
      size: MAX_UNTRUSTED,
      onFault: (err) => {
        this._faulty(socket, err)
        socket.destroy()
      }
    })
    const hear = (take) => {
      if (!identified) return
      if (allowed(op)) take()
      else throttle.take(null, 0, take)
    }
    const onAttestation = (m) => {
      if (identified) return
      const info = attest.verify(m.proof, null, socket.remotePublicKey)
      if (!info) {
        this.log('refused operator ' + op.tag + ' — attestation does not name this peer')
        socket.destroy()
        return
      }
      identified = true
      op.key = b4a.toString(info.identityKey, 'hex')
      op.tag = op.key.slice(0, 12)
      this._admitOperator(op, socket, ch)
    }

    // Same ordering trap as the device hop: protomux can deliver the attestation *during*
    // createFleetChannels, when `ch` is still in its temporal dead zone. Buffer it — touching `ch`
    // there throws into protomux's dispatch, which destroys the stream and loops the peer forever.
    let early = null
    let ch = null
    ch = createFleetChannels(socket, {
      onAttestation: (m) => (ch ? onAttestation(m) : (early = m)),
      onInvoke: (m) => hear(() => this._onInvoke(op, m)),
      onAdopt: (m) => hear(() => this._onAdopt(op, m)),
      onRole: (m) => hear(() => this._onRole(op, m))
    })
    op.messages = createMessages(socket, (m) => this._onMessage(op, m), {
      most: MAX_MESSAGE,
      when: () => allowed(op)
    })
    if (early) onAttestation(early)

    // An operator that never identifies itself must not hold a connection open forever.
    const timer = setTimeout(() => {
      if (identified) return
      this.log('refused operator ' + op.tag + ' — never identified itself')
      socket.destroy()
    }, OPERATOR_HANDSHAKE_MS)

    socket.on('close', () => {
      clearTimeout(timer)
      throttle.destroy()
      if (!op.key) return
      this.operators.delete(op)
      this.log('operator ' + op.tag + ' detached (machine ' + op.deviceKey.slice(0, 8) + ')')
      this._pushOperator(op.key)
    })

    return () => limit(identified, allowed(op))
  }

  _admitOperator(op, socket, ch) {
    // Re-read from disk: the README says you may edit roster.txt by hand, and `mcp trust` writes to
    // it from outside this process. Loading only at startup made both silently require a restart.
    this.roster.load()
    const known = this.roster.get(op.key)

    // Bootstrap: the very first operator identity to appear is adopted automatically, so there is always
    // a way in. After that, adoption is an explicit act, also when the roster has been lost since: a
    // stranger must not become admin because a file did.
    if (known && ROLE_OF[known.kind]) op.role = ROLE_OF[known.kind]
    else if (this._written(() => this.roster.claim(op.key, 'first operator'))) {
      op.role = 'admin'
      this.log('adopted first operator ' + op.tag + ' (nobody was here before)')
    } else if (!this.roster.list().some((e) => ROLE_OF[e.kind])) {
      this.log(
        'no operator in roster.txt, and nobody is let in unasked: add yours with `mcp trust`'
      )
    }

    // One person, one role: their other machines may have connected before the roster was edited.
    for (const other of this._connections(op.key)) {
      if (other.role !== op.role) this._setRole(other, op.role)
    }

    op.channels = ch
    this.operators.add(op)
    ch.sendOperatorHello({ role: op.role })
    this.log(
      'operator ' +
        op.tag +
        ' attached as ' +
        op.role +
        ' (machine ' +
        op.deviceKey.slice(0, 8) +
        ')' +
        from(socket)
    )

    // Admins hear who has arrived — a phone that just minted its own identity shows up here, pending,
    // for one of them to approve — and a new admin learns everyone already known.
    this._pushOperator(op.key)
    if (op.role === 'admin') for (const k of this.operatorKeys()) this._pushOperator(k, ch)
    if (allowed(op)) this._catchUp(ch)
  }

  // The whole fleet — what each prop is AND where it is. State otherwise only flows on change, so a
  // prop sitting idle would show a blank panel to anyone who connected after its last report: every
  // phone that slept and woke, for the whole game.
  _catchUp(ch) {
    for (const rec of this.subsystems.values()) {
      this._pushSubsystem(rec, ch)
      if (rec.report) ch.sendState({ key: b4a.from(rec.key, 'hex'), ...rec.report })
    }
  }

  // ── what happened ───────────────────────────────────────────────────────
  _onMessage(op, m) {
    if (m.type !== 'follow') return
    // Another numbering than ours, or further along in it than we are: it has to start over.
    const same =
      m.epoch === this.history.epoch &&
      Number.isSafeInteger(m.since) &&
      m.since <= this.history.last
    op.messages.send({
      type: 'followed',
      epoch: this.history.epoch,
      last: this.history.last
    })
    for (const e of this.history.after(same ? m.since : 0)) {
      op.messages.send({ type: 'happened', ...e })
    }
    op.following = true
  }

  // Kept, and told to everyone following. Only what an adopted subsystem did: the rest is not believed.
  _happened(rec, kind, name, payload, { by, during = null, began, begun = 0 }) {
    if (!rec.adopted) return this.history.drop(begun)
    const long = JSON.stringify(payload).length > MAX_PAYLOAD
    const kept = this.history.add(
      {
        key: rec.key,
        kind,
        name: name.slice(0, MAX_NAME),
        payload: long ? null : payload,
        ...(long && { cut: true }),
        by,
        during,
        ...(began && { began })
      },
      begun
    )
    const e = { ...kept, payload, cut: undefined } // whoever is here now gets all of it
    for (const op of this._allowed()) {
      if (op.following) op.messages.send({ type: 'happened', ...e })
    }
  }

  // A command answered (`ok` as it said), or it is not going to: null, since it may have run. One that
  // answers after its time is up still gets its answer passed on, but is not written down twice.
  _ended(id, p, ok) {
    this._pending.delete(id)
    this._note(p, ok)
  }

  _note(p, ok) {
    clearTimeout(p.timer)
    if (p.noted) return
    p.noted = true
    this._happened(this.subsystems.get(p.subsystemKey), 'run', p.name, { ok }, p)
  }

  // Send a command to a subsystem. `operator` is who gets the result relayed back, under `replyId` —
  // the id that operator gave it. A local console passes neither and reads the outcome from the
  // log like everything else, and is written down as nobody in particular: whoever is at this box.
  invoke(key, name, args, opts = {}) {
    const { operator = null, replyId = 0, refuse = () => {} } = opts
    const rec = this.subsystems.get(key)

    if (!rec || !rec.channels) {
      this.log('cannot reach ' + key.slice(0, 12) + ' for ' + name + ' — offline')
      return refuse('"subsystem offline"')
    }
    if (!rec.adopted) {
      this.log('refused ' + name + ' to ' + rec.tag + ' — not adopted')
      return refuse('"subsystem not adopted"')
    }

    const id = this._nextId++
    const by = { key: null, name: null }
    if (operator) {
      by.key = operator.key
      by.name = (this.roster.get(operator.key) || {}).name || null
    }
    const began = Math.floor(Date.now() / 1000)
    const p = {
      operator,
      replyId,
      subsystemKey: key,
      channels: rec.channels,
      name,
      by,
      began,
      // Written down before it is sent: if we are the ones to go away, the next start says it was run.
      begun: this.history.begin({
        key,
        kind: 'run',
        name: name.slice(0, MAX_NAME),
        payload: { ok: null },
        by,
        during: null,
        began
      }),
      timer: null,
      noted: false
    }
    p.timer = setTimeout(() => this._note(p, null), this.runTimeout)
    this._pending.set(id, p)
    rec.channels.sendCommand({ id, name, args })
    const who = operator ? by.name || operator.tag : 'this console'
    this.log('-> ' + rec.tag + ' ' + name + ' #' + id + ' by ' + who)
    return id
  }

  // Every operator identity this MCP knows of: the roster's, connected or not, and whoever is
  // connected now — pending ones included, since they are the ones waiting on an answer. Not
  // reloaded here: a hosting console asks on every frame, and admitting an operator reloads first.
  operatorKeys() {
    const keys = new Set(
      this.roster
        .list()
        .filter((e) => ROLE_OF[e.kind])
        .map((e) => e.key)
    )
    for (const op of this.operators) keys.add(op.key)
    return [...keys]
  }

  operator(key) {
    const [live] = this._connections(key)
    const role = live ? live.role : this._rosterRole(key)
    return { key, tag: key.slice(0, 12), role, online: !!live }
  }

  // Every machine this person has connected right now.
  _connections(key) {
    return [...this.operators].filter((op) => op.key === key)
  }

  // Everyone let in. Someone waiting for approval is told that, and nothing about the room.
  _allowed() {
    return [...this.operators].filter(allowed)
  }

  _rosterRole(key) {
    const e = this.roster.get(key)
    return (e && ROLE_OF[e.kind]) || 'pending'
  }

  // To admins only: who may drive this room is theirs to know and decide. A user learns of others
  // only by what they run.
  _pushOperator(key, only) {
    const o = this.operator(key)
    const msg = { key: b4a.from(key, 'hex'), role: o.role, online: o.online }
    if (only) return only.sendOperator(msg)
    for (const op of this.operators) if (op.role === 'admin') op.channels.sendOperator(msg)
  }

  // One verb for both kinds, as fleet-adopt has always said: the key decides which it is.
  adopt(key, yes = true) {
    this.roster.load() // or an edit made since would be written over
    // fleet-adopt on an operator predates roles, and meant admin.
    if (
      !this.subsystems.has(key) &&
      (this._connections(key).length > 0 || this._rosterRole(key) !== 'pending')
    ) {
      return this.setOperatorRole(key, yes ? 'admin' : 'pending')
    }
    const rec = this.subsystems.get(key)
    if (yes) {
      const name = (rec && rec.appId) || ''
      if (!this._written(() => this.roster.adopt(key, 'subsystem', name))) return
      this.log('adopted subsystem ' + key.slice(0, 12))
    } else {
      if (!this._written(() => this.roster.revoke(key))) return
      this.log('revoked subsystem ' + key.slice(0, 12))
    }
    if (rec) {
      rec.adopted = yes
      this._pushSubsystem(rec)
    }
  }

  // Approving a phone, promoting it, or taking a console's authority away. Takes effect on the live
  // connection, not the next one: the device is told its new role at once, so its UI can say so.
  setOperatorRole(key, role) {
    if (!KIND_OF[role] && role !== 'pending') return this.log('no such role: ' + role)
    this.roster.load()
    const name = (this.roster.get(key) || {}).name || ''
    const change = () =>
      role === 'pending' ? this.roster.revoke(key) : this.roster.adopt(key, KIND_OF[role], name)
    if (!this._written(change)) return
    this.log('operator ' + key.slice(0, 12) + ' is now ' + role)

    for (const op of this._connections(key)) this._setRole(op, role)
    this._pushOperator(key)
  }

  // A change that can't be written down doesn't happen: it would be undone by the next one to read the file.
  _written(change) {
    try {
      return change()
    } catch (err) {
      this.fault('roster.txt', err)
      return false
    }
  }

  _setRole(op, role) {
    const was = op.role
    op.role = role
    // Let back in, it asks again from where it got to.
    if (!allowed(op)) op.following = false
    op.channels.sendOperatorHello({ role })
    // Newly an admin: it gets the list every admin has.
    if (role === 'admin' && was !== 'admin') {
      for (const k of this.operatorKeys()) this._pushOperator(k, op.channels)
    }
    if (was === 'pending' && allowed(op)) this._catchUp(op.channels)
  }

  _onInvoke(op, m) {
    if (!allowed(op)) {
      this.log('refused ' + m.name + ' from operator ' + op.tag + ' — pending')
      return op.channels.sendResult({ id: m.id, ok: false, result: '"not authorised"' })
    }
    this.invoke(b4a.toString(m.key, 'hex'), m.name, m.args, {
      operator: op,
      replyId: m.id,
      refuse: (result) => op.channels.sendResult({ id: m.id, ok: false, result })
    })
  }

  // Who is trusted, and with what, is an admin's call alone — a user runs commands, and that is all.
  _onAdopt(op, m) {
    if (op.role !== 'admin') return this.log('refused adopt from ' + op.tag + ' — not an admin')
    this.adopt(b4a.toString(m.key, 'hex'), m.adopt)
  }

  _onRole(op, m) {
    if (op.role !== 'admin')
      return this.log('refused role change from ' + op.tag + ' — not an admin')
    this.setOperatorRole(b4a.toString(m.key, 'hex'), m.role)
  }

  _pushSubsystem(rec, only) {
    const msg = {
      key: b4a.from(rec.key, 'hex'),
      adopted: !!rec.adopted,
      online: !!rec.online,
      appId: rec.appId || '',
      appVersion: rec.appVersion || '',
      caps: JSON.stringify(rec.caps || {})
    }
    if (only) return only.sendSubsystem(msg)
    this._toOperators('sendSubsystem', msg)
  }

  _toOperators(method, msg) {
    for (const op of this._allowed()) op.channels[method](msg)
  }

  commands(key) {
    const r = this.subsystems.get(key)
    return (r && r.caps && r.caps.commands) || []
  }

  // Idempotent: a console that hands its MCP off — to a restart, or to a teardown that closes
  // everything it was given — has no way to know whether someone closed it already, and the lock
  // server never calls back a second time.
  async close() {
    if (this.closed) return
    this.closed = true
    clearInterval(this._rediscover)
    if (this.swarm) await this.swarm.destroy()
    for (const p of this._pending.values()) clearTimeout(p.timer)
    // Last: until then we are still writing to files the next daemon would open.
    if (this._lock) await new Promise((r) => this._lock.close(r))
  }
}

function tagOf(socket) {
  return b4a.toString(socket.remotePublicKey, 'hex').slice(0, 12)
}

function limit(proven, trusted) {
  if (trusted && proven) return Infinity
  return proven ? MAX_PENDING : MAX_UNPROVEN
}

function allowed(op) {
  return op.role === 'admin' || op.role === 'user'
}

// A manifest arrives over the wire from something we may not trust yet. Anything the console will
// iterate must actually be iterable, or one malformed message blanks every operator's screen.
function validateCaps(caps) {
  if (!caps || typeof caps !== 'object') return {}
  const arr = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : [])
  return {
    id: typeof caps.id === 'string' ? caps.id : '',
    label: typeof caps.label === 'string' ? caps.label : '',
    version: typeof caps.version === 'string' ? caps.version : '',
    commands: arr(caps.commands).filter((c) => typeof c.name === 'string'),
    events: arr(caps.events),
    state: arr(caps.state).filter((f) => typeof f.name === 'string'),
    uiPort: Number.isInteger(caps.uiPort) ? caps.uiPort : 0
  }
}

function readTrimmed(file) {
  try {
    return b4a.toString(fs.readFileSync(file), 'utf8').trim()
  } catch {
    return null
  }
}

function parse(json) {
  try {
    return JSON.parse(json)
  } catch {
    return null
  }
}

module.exports = { MCP, validateCaps }
