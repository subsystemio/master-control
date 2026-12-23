const test = require('brittle')
const createTestnet = require('hyperdht/testnet')
const fs = require('bare-fs')
const path = require('bare-path')
const os = require('bare-os')
const b4a = require('b4a')
const Hyperswarm = require('hyperswarm')
const Protomux = require('protomux')
const DHT = require('hyperdht')
const Capability = require('hyperswarm-capability')
const EventEmitter = require('bare-events')
const NoiseWrap = require('hyperdht/lib/noise-wrap')
const {
  UIHost,
  IPC,
  Link,
  room: { roomKey },
  identity,
  attest,
  channels,
  protocol
} = require('@subsystemio/runtime')
const { loadOrCreateKeyPair } = identity
const { MCP } = require('../lib/mcp.js')
const { Client } = require('../lib/client.js')
const { LocalController } = require('../lib/local.js')
const { Roster } = require('../lib/roster.js')
const { Strangers } = require('../lib/strangers.js')
const { Throttle } = require('../lib/throttle.js')
const { guard } = require('../lib/peer-mux.js')

// Real peers on a local DHT — no mocks, and no waiting on the public network.
async function fleet(t, { privateRoom = false, attested = true, runTimeout, faults = false } = {}) {
  const testnet = await createTestnet(3, { teardown: t.teardown })
  const bootstrap = testnet.bootstrap
  const root = path.join(os.tmpdir(), 'mcp-test-' + Math.floor(Date.now() + Math.random() * 1e6))

  // The real flow, compressed: the box mints a device key, an offline identity attests it, and the
  // daemon starts with that proof in place. Without one, no subsystem will attach to it.
  const mcpDir = path.join(root, 'mcp')
  fs.mkdirSync(mcpDir, { recursive: true })
  const mnemonic = attest.generateMnemonic()
  const identityKey = await attest.identityKeyOf(mnemonic)
  const device = loadOrCreateKeyPair(path.join(mcpDir, '.identity'))
  if (attested) {
    fs.writeFileSync(path.join(mcpDir, '.proof'), await attest.attest(mnemonic, device.publicKey))
  }

  // lockPort 0: several MCPs share this process, which the real singleton lock forbids
  const mcp = new MCP({
    dir: mcpDir,
    bootstrap,
    privateRoom,
    lockPort: 0,
    runTimeout,
    onLog: () => {}
  })
  await mcp.start()

  const made = []
  const addSubsystem = async (app, opts = {}) => {
    const dir = path.join(root, 'sub' + made.length)
    fs.mkdirSync(dir, { recursive: true })
    const ui = new UIHost({ port: 0, log: () => {} })
    const ipc = new IPC(ui, { log: () => {} })
    await app(ipc, () => {})
    const link = new Link(ipc, {
      // An unattested MCP has no identity, so it falls back to its own key for the topic. Point the
      // subsystem at whatever the MCP is actually announcing on, so the negative test can meet it.
      identityKey: 'identityKey' in opts ? opts.identityKey : attested ? identityKey : mcp.pubkey,
      roomKey: 'roomKey' in opts ? opts.roomKey : mcp.roomKey,
      storeDir: path.join(dir, '.identity'),
      receiptFile: path.join(dir, '.receipt'),
      bootstrap,
      uiPort: opts.uiPort,
      log: () => {}
    })
    link.open()
    made.push(link)
    return { ipc, link }
  }

  // `words` joins this machine to an existing operator identity, the way a second laptop would.
  const addOperator = async ({ words, ...opts } = {}) => {
    const dir = path.join(root, 'op' + made.length)
    fs.mkdirSync(dir, { recursive: true })
    if (words) {
      const kp = loadOrCreateKeyPair(path.join(dir, '.identity'))
      fs.writeFileSync(path.join(dir, '.proof'), await attest.attest(words, kp.publicKey))
    }
    const c = new Client({ dir, mcpKey: mcp.pubkey, bootstrap, onLog: () => {}, ...opts })
    await c.start()
    made.push(c)
    return c
  }

  t.teardown(async () => {
    for (const m of made) await m.close()
    await mcp.close()
    // A bug of ours looks like a bad peer to the mcp, so say when there should have been none.
    const bad = mcp.logLines.find((l) => l.includes('reading from'))
    if (bad && !faults) throw new Error(bad)
    try {
      fs.rmSync(root, { recursive: true })
    } catch {}
  })

  return { mcp, mcpDir, bootstrap, identityKey, mnemonic, device, addSubsystem, addOperator }
}

const until = async (fn, ms = 20000) => {
  const stop = Date.now() + ms
  while (Date.now() < stop) {
    const v = fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, 50))
  }
  return null
}

// the smallest possible subsystem
const counter = (ipc, ready) => {
  let n = 0
  ipc.describe({
    id: 'counter',
    version: '1.0.0',
    commands: [{ name: 'bump' }],
    events: [{ name: 'bumped' }],
    state: [{ name: 'done', type: 'bool', display: 'tick', role: 'terminal' }]
  })
  ipc.onCommand((name) => {
    if (name !== 'bump') throw new Error('unknown command: ' + name)
    n++
    ipc.emit('bumped', { n })
    ipc.reportState({ done: n >= 2, n })
    return n
  })
  ipc.reportState({ done: false, n: 0 })
  if (ready) ready()
  return async () => {}
}

test('an mcp discovers a subsystem and reads its manifest', async function (t) {
  const { mcp, addSubsystem } = await fleet(t)
  await addSubsystem(counter)

  const rec = await until(() => [...mcp.subsystems.values()].find((r) => r.caps && r.caps.id))
  t.ok(rec, 'the subsystem was found')
  t.is(rec.appId, 'counter')
  t.is(rec.caps.commands[0].name, 'bump')
  t.absent(rec.adopted, 'unknown subsystems arrive un-adopted')
})

test('a subsystem reports the port its screen is served on', async function (t) {
  const { mcp, addSubsystem } = await fleet(t)
  await addSubsystem(counter, { uiPort: 9080 })

  const rec = await until(() => [...mcp.subsystems.values()].find((r) => r.caps && r.caps.id))
  t.is(rec.caps.uiPort, 9080, 'the console knows where to tunnel')
})

test('a headless subsystem reports no port at all', async function (t) {
  const { mcp, addSubsystem } = await fleet(t)
  await addSubsystem(counter)

  const rec = await until(() => [...mcp.subsystems.values()].find((r) => r.caps && r.caps.id))
  t.is(rec.caps.uiPort, 0, 'nothing for the console to offer')
})

test('an un-adopted subsystem cannot be commanded, an adopted one can', async function (t) {
  const { mcp, addSubsystem, addOperator } = await fleet(t)
  await addSubsystem(counter)
  const op = await addOperator()

  await until(() => op.admin, 20000)
  t.ok(op.admin, 'the first operator on an empty roster becomes admin')

  const key = await until(() => [...op.subsystems.keys()][0])
  t.ok(key, 'the operator sees the fleet through the mcp')

  op.command(key, 'bump', {})
  await new Promise((r) => setTimeout(r, 500))
  t.absent(
    await until(() => (op.subsystems.get(key).state || {}).n, 1500),
    'refused while un-adopted'
  )

  op.adopt(key, true)
  await until(() => op.subsystems.get(key).adopted)
  op.command(key, 'bump', {})

  const n = await until(() => (op.subsystems.get(key).state || {}).n)
  t.is(n, 1, 'the command lands once adopted')
  t.ok(mcp.roster.has(key, 'subsystem'), 'adoption is persisted to the roster')
})

test('a hosting console commands a subsystem the same as a remote one', async function (t) {
  const { mcp, addSubsystem } = await fleet(t)
  await addSubsystem(counter)

  const key = await until(() => [...mcp.subsystems.keys()][0])
  const local = new LocalController(mcp)
  local.adopt(key, true)
  await until(() => mcp.subsystems.get(key).adopted)
  local.command(key, 'bump', {})

  const n = await until(() => (mcp.subsystems.get(key).state || {}).n)
  t.is(n, 1, 'a no-arg command from the box hosting the fleet lands')
})

// A prop never announces, so it cannot be found — it does the finding. That is fine when the prop
// is the one that boots late, which is the case the MCP's own announce covers. This is the other
// direction: the console restarts under a prop that never went anywhere.
test('a prop reattaches to a console that restarts', async function (t) {
  const { mcp, mcpDir, bootstrap, addSubsystem } = await fleet(t)
  await addSubsystem(counter)

  t.ok(await until(() => [...mcp.subsystems.keys()][0]), 'attached to the first console')
  await mcp.close()

  const next = new MCP({ dir: mcpDir, bootstrap, lockPort: 0, onLog: () => {} })
  await next.start()
  t.teardown(() => next.close())

  const started = Date.now()
  const back = await until(() => [...next.subsystems.keys()][0], 120000)
  t.ok(back, 'the prop found the replacement console')
  t.comment('reattached in ' + ((Date.now() - started) / 1000).toFixed(1) + 's')
})

test('a second operator sees nothing and commands nothing until let in', async function (t) {
  const { addSubsystem, addOperator } = await fleet(t)
  await addSubsystem(counter)

  const admin = await addOperator()
  await until(() => admin.admin)
  const key = await until(() => [...admin.subsystems.keys()][0])
  admin.adopt(key, true)
  await until(() => admin.subsystems.get(key).adopted)

  const guest = await addOperator()
  await until(() => guest.role !== 'connecting')
  t.is(guest.role, 'pending', 'a second, unlisted operator is not an admin')
  t.absent(guest.admin)

  // Its client refuses locally, so go round it, the way a modified one would.
  guest.channels.sendInvoke({ id: 1, key: b4a.from(key, 'hex'), name: 'bump', args: '{}' })
  await until(() => guest.logLines.some((l) => l.includes('not authorised')))
  t.is(admin.subsystems.get(key).state.n, 0, 'its command is refused')
  t.is(guest.subsystems.size, 0, 'and it is told nothing about the room')

  const guestKey = b4a.toString(guest.identityKey, 'hex')
  admin.setRole(guestKey, 'user')
  t.ok(await until(() => (guest.subsystems.get(key) || {}).state), 'let in, it gets all of it')

  admin.setRole(guestKey, 'pending')
  await until(() => guest.role === 'pending')
  t.is(guest.subsystems.size, 0, 'and put out again, it keeps none of it')
  admin.command(key, 'bump', {})
  await until(() => admin.subsystems.get(key).state.n === 1)
  t.is(guest.subsystems.size, 0, 'nor hears what happens next')
})

test('a private room changes the topic without changing authority', async function (t) {
  const open = await fleet(t)
  const closed = await fleet(t, { privateRoom: true })

  t.ok(closed.mcp.roomKey, 'a private room mints a secret')
  t.absent(open.mcp.roomKey, 'an open one does not')
  t.unlike(closed.mcp.topic, open.mcp.topic, 'the topics differ')
})

test('in a private room the capability gate admits only the right secret', async function (t) {
  const { mcp, addSubsystem } = await fleet(t, { privateRoom: true })

  await addSubsystem(counter) // gets the real room key from the fixture
  await addSubsystem(counter, { roomKey: roomKey('some other room') })

  const seen = await until(() => {
    const named = [...mcp.subsystems.values()].filter((r) => r.caps && r.caps.id)
    return named.length ? named : null
  })

  t.is(seen.length, 1, 'exactly one subsystem got through')
  t.is(mcp.subsystems.size, 1, 'the wrong secret never became a subsystem at all')
})

test('the roster round-trips through disk', async function (t) {
  const file = path.join(os.tmpdir(), 'roster-' + Date.now() + '.txt')
  t.teardown(() => {
    try {
      fs.rmSync(file)
    } catch {}
  })

  const key = b4a.toString(b4a.alloc(32, 7), 'hex')
  new Roster(file).adopt(key, 'subsystem', 'front desk')

  const reloaded = new Roster(file)
  t.ok(reloaded.has(key, 'subsystem'))
  t.is(reloaded.get(key).name, 'front desk')
  t.absent(reloaded.has(key, 'operator'), 'kind is part of the check')

  reloaded.revoke(key)
  t.absent(new Roster(file).has(key), 'revoking survives a reload')
})

// The wiring, not the crypto: a prop that meets an MCP on the right topic but gets no valid
// attestation must stay silent. This is the case that matters in a venue — an MCP whose proof was
// never imported looks fine from the outside and must still command nothing.
test('an unattested mcp never gets a subsystem to attach', async function (t) {
  const { mcp, addSubsystem } = await fleet(t, { attested: false })

  const { link } = await addSubsystem(async (ipc) => {
    ipc.describe({
      id: 'lamp',
      version: '1.0.0',
      commands: [{ name: 'on' }],
      events: [],
      state: []
    })
    ipc.onCommand(() => 'lit')
  })

  t.absent(mcp.identityKey, 'the mcp has no identity without a proof')

  // Give discovery a generous window: the point is that nothing attaches, so we must be sure we
  // waited long enough for it to have happened.
  await new Promise((resolve) => setTimeout(resolve, 6000))

  t.absent(link.mcp, 'the subsystem never attached')
  const rec = mcp.subsystems.get(link.identity())
  if (rec) t.absent(rec.appId, 'and disclosed no manifest')
  else t.pass('the mcp saw no subsystem at all')
})

// The reason operators are identities and not machines.
test('a second machine joins an operator identity with no roster edit', async function (t) {
  const { mcp, addOperator } = await fleet(t)

  const laptop = await addOperator()
  await until(() => laptop.role === 'admin')
  t.is(laptop.role, 'admin', 'the first operator identity is adopted')

  const words = b4a.toString(fs.readFileSync(path.join(laptop.dir, 'words.txt')), 'utf8').trim()
  t.ok(words.split(' ').length === 24, 'the console saved words for a second machine')

  const before = mcp.roster.list('operator').length

  const phone = await addOperator({ words })
  await until(() => phone.role === 'admin')
  t.is(phone.role, 'admin', 'the second machine is admin immediately')
  t.is(mcp.roster.list('operator').length, before, 'and the roster did not grow')
  t.is(
    phone.identityKey && b4a.toString(phone.identityKey, 'hex'),
    b4a.toString(laptop.identityKey, 'hex'),
    'both machines report one identity'
  )

  // Different machines, one person.
  t.not(phone.pubkey, laptop.pubkey, 'they are genuinely different device keys')
})

test('revoking an operator identity locks out every machine it has', async function (t) {
  const { mcp, addOperator } = await fleet(t)
  const laptop = await addOperator()
  await until(() => laptop.role === 'admin')
  const words = b4a.toString(fs.readFileSync(path.join(laptop.dir, 'words.txt')), 'utf8').trim()

  const identityHex = b4a.toString(laptop.identityKey, 'hex')
  mcp.roster.revoke(identityHex)
  t.absent(mcp.roster.get(identityHex), 'one line removed')

  // A brand new machine on that identity is now pending, not admin. The roster is not empty (the
  // subsystem-free fleet still has no operators, so guard against auto-adopt by adding a decoy).
  mcp.roster.adopt('a'.repeat(64), 'operator', 'someone else')
  const replacement = await addOperator({ words })
  await until(() => replacement.role !== 'connecting')
  t.is(replacement.role, 'pending', 'the revoked identity gets nothing on any machine')
})

test('an operator attestation naming another machine is refused', async function (t) {
  const { mcp, addOperator } = await fleet(t)
  const laptop = await addOperator()
  await until(() => laptop.role === 'admin')

  // Steal the adopted operator's proof and present it from a different keypair.
  const stolen = fs.readFileSync(path.join(laptop.dir, '.proof'))
  const dir = path.join(path.dirname(laptop.dir), 'thief')
  fs.mkdirSync(dir, { recursive: true })
  loadOrCreateKeyPair(path.join(dir, '.identity'))
  fs.writeFileSync(path.join(dir, '.proof'), stolen)

  const thief = new Client({
    dir,
    mcpKey: mcp.pubkey,
    bootstrap: laptop.bootstrap,
    onLog: () => {}
  })
  await thief.start()
  t.teardown(() => thief.close())

  // Assert the refusal actually fired, or this test would pass simply by never connecting.
  await until(() => mcp.logLines.some((l) => l.includes('does not name this peer')))
  t.ok(
    mcp.logLines.some((l) => l.includes('does not name this peer')),
    'the mcp refused the replayed proof'
  )
  t.not(thief.role, 'admin', 'and it never became an admin')
  t.absent(thief.connected, 'the connection was dropped')
})

test('a result comes back under the id its operator sent, not the mcp’s own', async function (t) {
  const { mcp, addSubsystem, addOperator } = await fleet(t)
  await addSubsystem(counter)
  const op = await addOperator()
  await until(() => op.admin)
  const key = await until(() => [...op.subsystems.keys()][0])
  op.adopt(key, true)
  await until(() => op.subsystems.get(key).adopted)

  // The hosting console goes first, so the mcp's counter is ahead of this operator's. Matching ids
  // used to be luck: both counters started at 1.
  new LocalController(mcp).command(key, 'bump', {})
  await until(() => (mcp.subsystems.get(key).state || {}).n === 1)

  const id = op.command(key, 'bump', {})
  const line = await until(() => op.logLines.find((l) => l.includes('result #')))
  t.is(id, 1, "the operator's first command")
  t.ok(line && line.includes('result #1 (bump) ok=true: 2'), line)
})

test('an operator who connects late sees state that has not changed since', async function (t) {
  const { mcp, addSubsystem, addOperator } = await fleet(t)
  await addSubsystem(counter)
  const key = await until(() => {
    const rec = [...mcp.subsystems.values()][0]
    return rec && rec.state && rec.key
  })

  // Nothing on the prop changes from here on: whatever this operator sees, it got on arrival.
  const op = await addOperator()
  const state = await until(() => op.subsystems.get(key) && op.subsystems.get(key).state, 10000)
  t.alike(state, { done: false, n: 0 }, 'the last report, not a blank panel')
})

test('a phone mints its own identity, waits pending, and an admin approves it live', async function (t) {
  const { addSubsystem, addOperator } = await fleet(t)
  await addSubsystem(counter)
  const laptop = await addOperator()
  await until(() => laptop.admin)
  const prop = await until(() => [...laptop.subsystems.keys()][0])
  laptop.adopt(prop, true)
  await until(() => laptop.subsystems.get(prop).adopted)

  // No words copied anywhere: the phone is a stranger with an identity of its own.
  const phone = await addOperator()
  await until(() => phone.role === 'pending')
  const phoneKey = b4a.toString(phone.identityKey, 'hex')
  const seen = await until(() => laptop.operators.get(phoneKey))
  t.is(seen && seen.role, 'pending', 'the admin sees the phone waiting')
  t.is(phone.operators.size, 0, 'a pending operator is not told who else is here')

  laptop.adopt(phoneKey, true)
  await until(() => phone.admin)
  t.ok(phone.admin, 'approved on the same connection, no reconnect')
  t.is((await until(() => laptop.operators.get(phoneKey).role === 'admin')) && 'admin', 'admin')

  phone.command(prop, 'bump', {})
  t.is(await until(() => (phone.subsystems.get(prop).state || {}).n), 1, 'and can command')

  laptop.adopt(phoneKey, false)
  await until(() => phone.role === 'pending')
  t.is(phone.role, 'pending', 'revoked just as fast')
})

test('a user commands, but decides nothing about trust — until an admin promotes it', async function (t) {
  const { mcp, addSubsystem, addOperator } = await fleet(t)
  await addSubsystem(counter)
  const laptop = await addOperator()
  await until(() => laptop.admin)
  const prop = await until(() => [...laptop.subsystems.keys()][0])
  laptop.adopt(prop, true)
  await until(() => laptop.subsystems.get(prop).adopted)

  const phone = await addOperator()
  await until(() => phone.role === 'pending')
  const phoneKey = b4a.toString(phone.identityKey, 'hex')
  await until(() => laptop.operators.get(phoneKey))

  laptop.setRole(phoneKey, 'user')
  await until(() => phone.role === 'user')
  t.is(phone.role, 'user', 'approved as a user, live')
  t.ok(mcp.roster.has(phoneKey, 'user'), 'written to the roster as a user')

  phone.command(prop, 'bump', {})
  t.is(await until(() => (phone.subsystems.get(prop).state || {}).n), 1, 'a user runs commands')

  // What a user may NOT do. Its client refuses locally, so go round it, the way a modified one would.
  phone.channels.sendAdopt({ key: b4a.from(prop, 'hex'), adopt: false })
  phone.channels.sendRole({ key: b4a.from('d'.repeat(64), 'hex'), role: 'admin' })
  await new Promise((r) => setTimeout(r, 500))
  t.ok(mcp.subsystems.get(prop).adopted, 'a user cannot un-adopt a prop')
  t.absent(mcp.roster.has('d'.repeat(64)), 'a user cannot make anyone an admin')
  t.is(phone.operators.size, 0, 'a user is not told who else is here')

  laptop.setRole(phoneKey, 'admin')
  await until(() => phone.admin)
  t.ok(mcp.roster.has(phoneKey, 'operator'), 'promoted: an operator line, as admins always were')
  t.ok(await until(() => phone.operators.size > 0), 'an admin hears about every operator at once')
})

test('a roster of only users is not empty: a stranger does not become its admin', async function (t) {
  const { mcp, addOperator } = await fleet(t)
  mcp.roster.adopt('e'.repeat(64), 'user', 'someone')
  const stranger = await addOperator()
  await until(() => stranger.role !== 'connecting')
  t.is(stranger.role, 'pending')
})

// An admin, and one adopted counter.
async function room(t, opts) {
  const f = await fleet(t, opts)
  await f.addSubsystem(opts.app || counter)
  const admin = await f.addOperator(opts.admin)
  await until(() => admin.admin)
  const key = await until(() => [...admin.subsystems.keys()][0])
  admin.adopt(key, true)
  await until(() => admin.subsystems.get(key).adopted)
  return { ...f, admin, key }
}

const wordsOf = (op) => b4a.toString(fs.readFileSync(path.join(op.dir, 'words.txt')), 'utf8').trim()

test('two machines of one person both stay live, and either may leave', async function (t) {
  const { mcp, admin: laptop, key, addOperator } = await room(t, {})
  const phone = await addOperator({ words: wordsOf(laptop) })
  await until(() => phone.subsystems.get(key))

  phone.command(key, 'bump', {})
  t.ok(await until(() => laptop.subsystems.get(key).state.n === 1), 'the first still hears')
  t.ok(await until(() => phone.subsystems.get(key).state.n === 1), 'and so does the second')

  await phone.close()
  await until(() => mcp.logLines.some((l) => l.includes('detached')))
  laptop.command(key, 'bump', {})
  t.ok(await until(() => laptop.subsystems.get(key).state.n === 2), 'one leaving takes no other')
  t.ok(mcp.operator(b4a.toString(laptop.identityKey, 'hex')).online, 'the person is still here')
})

test('a role changes on every machine a person has', async function (t) {
  const { admin, addOperator } = await room(t, {})
  const one = await addOperator()
  await until(() => one.role === 'pending')
  const two = await addOperator({ words: wordsOf(one) })
  await until(() => two.role === 'pending')

  admin.setRole(b4a.toString(one.identityKey, 'hex'), 'user')
  t.ok(await until(() => one.role === 'user' && two.role === 'user'), 'let in on both')
  admin.setRole(b4a.toString(one.identityKey, 'hex'), 'pending')
  t.ok(await until(() => one.role === 'pending' && two.role === 'pending'), 'and out on both')
})

test('everyone hears who ran what, and what it did', async function (t) {
  const heard = []
  const { mcp, admin, key, addOperator } = await room(t, {
    admin: { onHappened: (e) => heard.push(e) }
  })
  const user = await addOperator()
  await until(() => user.role === 'pending')
  const userKey = b4a.toString(user.identityKey, 'hex')
  mcp.roster.adopt(userKey, 'user', 'alice')
  admin.setRole(userKey, 'user')
  await until(() => user.role === 'user')

  user.command(key, 'bump', {})
  await until(() => heard.length === 2)
  const by = { key: userKey, name: 'alice' }
  t.alike(
    heard.map(({ seq, ts, began, ...e }) => e),
    [
      {
        key,
        kind: 'event',
        name: 'bumped',
        payload: { n: 1 },
        by: null,
        during: { name: 'bump', by }
      },
      { key, kind: 'run', name: 'bump', payload: { ok: true }, by, during: null }
    ]
  )
  t.ok(
    admin.logLines.some((l) => l.includes('alice ran bump on ')),
    'the console says it too'
  )

  t.ok(heard[1].began <= heard[1].ts, 'and when it was sent')
  const said = admin.logLines.filter((l) => l.includes('event "bumped"'))
  t.is(said.length, 1, 'an event comes one way, not both')

  user.command(key, 'nope', {})
  await until(() => heard.length === 3)
  t.alike(heard[2].payload, { ok: false }, 'one that failed says so')

  new LocalController(mcp).command(key, 'bump', {})
  await until(() => heard.length === 5)
  t.alike(heard[4].by, { key: null, name: null }, 'from the box itself, nobody in particular')
})

test('who was away hears what it missed, once, across a restart of the mcp too', async function (t) {
  const { mcp, mcpDir, bootstrap, admin, key, addOperator } = await room(t, {})
  const words = wordsOf(admin)
  admin.command(key, 'bump', {})
  await until(() => admin.seen.seq === 2)
  const seen = admin.seen
  await admin.close()

  new LocalController(mcp).command(key, 'bump', {})
  await until(() => mcp.history.after(seen.seq).length === 2)
  await mcp.close()
  const next = new MCP({ dir: mcpDir, bootstrap, lockPort: 0, onLog: () => {} })
  await next.start()
  t.teardown(() => next.close())

  const missed = []
  const back = await addOperator({ words, seen, onHappened: (e) => missed.push(e) })
  await until(() => missed.length === 2)
  t.alike(
    missed.map((e) => e.name),
    ['bumped', 'bump'],
    'only what came after'
  )

  const all = []
  await addOperator({ words, onHappened: (e) => all.push(e) })
  await until(() => all.length === 4)
  t.is(all.length, 4, 'someone new hears everything kept')

  const lost = []
  const stale = { epoch: 'another', seq: 2 }
  await addOperator({ words, seen: stale, onHappened: (e) => lost.push(e) })
  t.ok(await until(() => lost.length === 4), 'and so does one that followed another numbering')

  await until(() => next.subsystems.get(key) && next.subsystems.get(key).online)
  new LocalController(next).command(key, 'bump', {})
  t.ok(await until(() => missed.length === 4), 'then live, from the same place')
  t.is(back.seen.seq, missed[3].seq)

  back.messages.send({ type: 'follow', epoch: back.seen.epoch, since: 0 })
  back.messages.send({ type: 'follow', epoch: back.seen.epoch, since: back.seen.seq })
  new LocalController(next).command(key, 'bump', {})
  await until(() => missed.length >= 6)
  t.is(missed.length, 6, 'told again, it takes nothing twice')
})

test('let in later, and again after being put out, misses nothing', async function (t) {
  const { admin, key, addOperator } = await room(t, {})
  const heard = []
  const user = await addOperator({ onHappened: (e) => heard.push(e.seq) })
  await until(() => user.role === 'pending')
  const userKey = b4a.toString(user.identityKey, 'hex')
  const bump = async () => {
    const { seq } = admin.seen
    admin.command(key, 'bump', {})
    await until(() => admin.seen.seq === seq + 2)
  }

  await bump()
  t.is(heard.length, 0, 'nothing while waiting')
  admin.setRole(userKey, 'user')
  await until(() => heard.length === 2)
  admin.setRole(userKey, 'pending')
  await until(() => user.role === 'pending')
  await bump()
  t.is(heard.length, 2, 'nor after being put out')
  admin.setRole(userKey, 'user')
  await bump()
  await until(() => heard.length === 6)
  t.alike(heard, [1, 2, 3, 4, 5, 6], 'all of it, in order, once')

  // Let in again, but slow to ask: anything told before it does would hide what it missed.
  admin.setRole(userKey, 'pending')
  await until(() => user.role === 'pending')
  await bump()
  const { send } = user.messages
  user.messages.send = () => {}
  admin.setRole(userKey, 'user')
  await until(() => user.role === 'user')
  await bump()
  t.is(heard.length, 6, 'nothing until it asks')
  send({ type: 'follow', epoch: user.seen.epoch, since: user.seen.seq })
  await until(() => heard.length === 10)
  t.alike(heard.slice(6), [7, 8, 9, 10])
})

test('a command cut off, or never answered, is written down as unknown', async function (t) {
  const stuck = async (ipc) => {
    ipc.describe({ id: 'stuck', version: '1.0.0', commands: [{ name: 'wait' }] })
    ipc.onCommand((name, { ms }) => new Promise((resolve) => setTimeout(resolve, ms)))
  }
  const heard = []
  const { mcp, admin, key } = await room(t, {
    app: stuck,
    runTimeout: 300,
    admin: { onHappened: (e) => heard.push(e) }
  })
  admin.command(key, 'wait', { ms: 900 })
  await until(() => heard.length === 1)
  t.alike(heard[0].payload, { ok: null }, 'too long')
  t.ok(
    await until(() => admin.logLines.some((l) => l.includes('ok=true'))),
    'a late answer arrives'
  )
  t.is(heard.length, 1, 'but is not written down twice')

  mcp.runTimeout = 60000
  admin.command(key, 'wait', { ms: 5000 })
  await until(() => mcp.logLines.some((l) => l.includes('wait #2')))
  for (const conn of mcp.swarm.connections) {
    if (b4a.toString(conn.remotePublicKey, 'hex') === key) conn.destroy()
  }
  await until(() => heard.length === 2)
  t.alike(heard[1].payload, { ok: null }, 'cut off')
})

test('a long payload is told whole, but not kept', async function (t) {
  const long = async (ipc) => {
    ipc.describe({ id: 'long', version: '1.0.0', commands: [{ name: 'go' }], events: [] })
    ipc.onCommand(() => ipc.emit('said', 'x'.repeat(5000)))
  }
  const heard = []
  const { admin, key, addOperator } = await room(t, {
    app: long,
    admin: { onHappened: (e) => heard.push(e) }
  })
  admin.command(key, 'go', {})
  await until(() => heard.length === 2)
  t.is(heard[0].payload.length, 5000, 'whole for who is here')
  t.absent('cut' in heard[0])
  t.ok(
    admin.logLines.every((l) => l.length < 2100),
    'but not in a line of the log'
  )

  const later = []
  await addOperator({ words: wordsOf(admin), onHappened: (e) => later.push(e) })
  await until(() => later.length === 2)
  t.is(later[0].payload, null)
  t.ok(later[0].cut)
})

test('a client from before mcp/messages still gets events the old way', async function (t) {
  const { mcp, bootstrap, admin, key } = await room(t, {})
  const heard = []
  const keyPair = loadOrCreateKeyPair(path.join(path.dirname(admin.dir), 'old'))
  const swarm = new Hyperswarm({ keyPair, bootstrap })
  t.teardown(() => swarm.destroy())
  swarm.on('connection', async (socket) => {
    socket.on('error', () => {})
    const ch = channels.createFleetChannels(socket, { onEvent: (e) => heard.push(e.name) })
    ch.sendAttestation({ proof })
  })
  const proof = await attest.attest(wordsOf(admin), keyPair.publicKey)
  swarm.join(b4a.from(mcp.pubkey, 'hex'), { server: false, client: true })
  await until(() => mcp.operators.size === 2)

  admin.command(key, 'bump', {})
  await until(() => heard.length)
  t.alike(heard, ['bumped'])
})

// A peer that keeps to no protocol but its own.
async function stranger(t, { mcp, bootstrap }, onsocket) {
  const swarm = new Hyperswarm({ bootstrap })
  t.teardown(() => swarm.destroy())
  const opened = new Promise((resolve) =>
    swarm.on('connection', (socket) => {
      socket.on('error', () => {})
      onsocket(Protomux.from(socket))
      resolve()
    })
  )
  swarm.join(b4a.from(mcp.pubkey, 'hex'), { server: false, client: true })
  await opened
  await new Promise((resolve) => setTimeout(resolve, 300))
}

function encode(state, buffer) {
  b4a.copy(buffer, state.buffer, state.start)
  state.start += buffer.length
}

test('a stranger that opens a channel twice does not take the mcp down', async function (t) {
  const f = await fleet(t)
  for (const protocol of ['mcp/fleet', 'subsystem/auth']) {
    await stranger(t, f, (mux) => {
      mux.createChannel({ protocol, unique: false }).open()
      mux.createChannel({ protocol, unique: false }).open()
    })
    await stranger(t, f, (mux) => {
      const first = mux.createChannel({ protocol })
      first.open()
      mux.createChannel({ protocol: 'mcp/messages' }).open()
      first.close()
      mux.createChannel({ protocol }).open()
    })
  }
  const op = await f.addOperator()
  t.ok(await until(() => op.admin), 'it still serves')
})

test('a stranger may not send much, and is not read when it does', async function (t) {
  const f = await fleet(t, { faults: true, privateRoom: true })
  const tooMuch = () => f.mcp.logLines.filter((l) => l.includes('too much at once')).length
  const send = (protocol, size) => {
    const encoding = { preencode: (s, b) => (s.end += b.length), encode, decode() {} }
    return stranger(t, f, (mux) => {
      const channel = mux.createChannel({ protocol })
      const type = channel.addMessage({ encoding })
      channel.open()
      type.send(b4a.alloc(size))
    })
  }
  await send('mcp/fleet', 5000)
  t.ok(await until(() => tooMuch() > 0), 'as an operator')
  const before = tooMuch()
  await send('subsystem/auth', 5000)
  t.ok(await until(() => tooMuch() > before), 'as a subsystem')
})

test('nor when it was the mcp that dialled', async function (t) {
  const f = await fleet(t, { faults: true })
  const swarm = new Hyperswarm({ bootstrap: f.bootstrap })
  t.teardown(() => swarm.destroy())
  let dialled = false
  swarm.on('connection', (socket) => {
    socket.on('error', () => {})
    dialled = !socket.isInitiator
    const channel = Protomux.from(socket).createChannel({ protocol: 'mcp/fleet' })
    const raw = { preencode: (s, b) => (s.end += b.length), encode, decode() {} }
    const type = channel.addMessage({ encoding: raw })
    channel.open()
    type.send(b4a.alloc(5000))
  })
  await swarm.join(f.mcp.topic, { server: true, client: false }).flushed()
  await f.mcp.swarm.flush()
  await f.mcp._fleet.refresh({ client: true, server: true })
  t.ok(await until(() => f.mcp.logLines.some((l) => l.includes('too much at once'))))
  t.ok(dialled)
})

test('nor is one unfinished held for long', async function (t) {
  const f = await fleet(t, { faults: true })
  await stranger(t, f, (mux) => {
    const raw = mux.stream.rawStream
    raw.write(b4a.from([255, 255, 255])) // 16 MB to come, it says
    setTimeout(() => raw.write(b4a.alloc(200000)), 100)
  })
  t.ok(await until(() => f.mcp.logLines.some((l) => l.includes('too much at once'))))
})

test('what a subsystem says before its proof waits, and is not read if none comes', async function (t) {
  const f = await fleet(t, { privateRoom: true })
  let sent = 0
  const early = (mux) => {
    mux.createChannel({ protocol: 'subsystem/auth' }).open()
    const events = mux.createChannel({ protocol: 'subsystem/events' })
    const describe = events.addMessage({ encoding: protocol.describe })
    events.open()
    describe.send({ appId: 'early', appVersion: '1', caps: '{}' })
    sent++
  }
  await stranger(t, f, early)
  await until(() => f.mcp.logLines.some((l) => l.includes('never proved the room secret')))
  t.ok(sent > 0)
  t.absent(f.mcp.logLines.some((l) => l.includes('"early"')))

  const key = f.mcp.roomKey
  await stranger(t, f, (mux) => {
    const auth = mux.createChannel({ protocol: 'subsystem/auth' })
    const proof = auth.addMessage({ encoding: protocol.capability })
    auth.open()
    const events = mux.createChannel({ protocol: 'subsystem/events' })
    const describe = events.addMessage({ encoding: protocol.describe })
    events.open()
    describe.send({ appId: 'proved', appVersion: '1', caps: '{}' })
    setTimeout(() => proof.send({ proof: new Capability().generate(mux.stream, key) }), 200)
  })
  t.ok(
    await until(() => f.mcp.logLines.some((l) => l.includes('is "proved"'))),
    'read once it does'
  )
})

test('one that says a lot is heard only so often', async function (t) {
  const f = await fleet(t, { faults: true })
  await stranger(t, f, (mux) => {
    mux.createChannel({ protocol: 'subsystem/auth' }).open()
    const events = mux.createChannel({ protocol: 'subsystem/events' })
    events.addMessage({ encoding: protocol.describe })
    const event = events.addMessage({ encoding: protocol.event })
    events.open()
    mux.cork()
    for (let i = 0; i < 5000; i++) event.send({ name: 'spam', payload: '1', ts: 1 })
    mux.uncork()
  })
  await until(() => f.mcp.logLines.some((l) => l.includes('event "spam"')))
  const heard = f.mcp.logLines.filter((l) => l.includes('event "spam"')).length
  t.ok(heard > 0 && heard <= 150, 'heard ' + heard)
})

test('nor may it have us hold one channel open after another', async function (t) {
  const f = await fleet(t, { faults: true, privateRoom: true })
  await stranger(t, f, (mux) => {
    mux.createChannel({ protocol: 'subsystem/auth' }).open()
    for (let i = 0; i < 3; i++) {
      mux.createChannel({ protocol: 'subsystem/events', unique: false }).open()
    }
  })
  t.ok(await until(() => f.mcp.logLines.some((l) => l.includes('subsystem/events twice'))))
})

test('however much one says, its last state and description are heard', async function (t) {
  const f = await fleet(t)
  const app = (ipc) => {
    ipc.describe({ id: 'busy', version: '1', commands: [] })
    for (let n = 1; n <= 80; n++) ipc.reportState({ n })
  }
  const admin = await f.addOperator()
  await until(() => admin.admin)
  let ipc = null
  await f.addSubsystem((i) => (ipc = i))
  const rec = await until(() => [...admin.subsystems.values()].find((s) => s.online))
  app(ipc)
  t.ok(await until(() => rec.state && rec.state.n === 80), 'the state')
  for (let n = 1; n <= 80; n++) ipc.reportState({ n: -n })
  ipc.describe({ id: 'renamed', version: '2', commands: [] })
  t.ok(await until(() => admin.subsystems.get(rec.key).appId === 'renamed'), 'the description')
  t.ok(await until(() => admin.subsystems.get(rec.key).state.n === -80))
})

test('a roster that cannot be read makes no one admin either', async function (t) {
  const dir = path.join(os.tmpdir(), 'unreadable-' + Date.now())
  const file = path.join(dir, 'roster.txt')
  fs.mkdirSync(file, { recursive: true }) // there, and not a file
  t.teardown(() => fs.rmSync(dir, { recursive: true }))
  const key = 'a'.repeat(64)
  const roster = new Roster(file)
  t.absent(roster.claim(key, ''))
  t.exception(() => roster.adopt(key, 'operator', ''), /cannot be read/)
  t.absent(roster.has(key), 'and a change that was not written did not happen')
  t.ok(new Roster(path.join(dir, 'none.txt')).claim(key, ''), 'one never there does')
})

test('what goes wrong with something heard late is no more than a fault', async function (t) {
  const faults = []
  const onFault = (err) => faults.push(err.message)
  const throttle = new Throttle({ messages: 1, size: 10, onFault })
  throttle.take('state', 1, () => {})
  throttle.take('state', 1, () => {
    throw new Error('odd')
  })
  await until(() => faults.length)
  t.alike(faults, ['odd'])
  throttle.destroy()
})

test('so many characters a second as well, and the last of a kind still comes', async function (t) {
  const taken = []
  const throttle = new Throttle({ messages: 50, size: 100, onFault: t.fail })
  throttle.take(null, 60, () => taken.push('a'))
  throttle.take(null, 60, () => taken.push('b'))
  throttle.take('state', 60, () => taken.push('old'))
  throttle.take('state', 90, () => taken.push('new'))
  t.alike(taken, ['a'])
  t.ok(await until(() => taken.length > 1))
  t.alike(taken, ['a', 'new'])
  throttle.destroy()
})

test('nor open channel after channel', async function (t) {
  const f = await fleet(t, { faults: true })
  await stranger(t, f, (mux) => {
    mux.createChannel({ protocol: 'subsystem/auth' }).open()
    for (let i = 0; i < 40; i++) mux.createChannel({ protocol: 'other' + i }).open()
  })
  t.ok(await until(() => f.mcp.logLines.some((l) => l.includes('too many channels'))))
})

test('nothing is read after what ended a connection', async function (t) {
  const f = await fleet(t, { privateRoom: true })
  await stranger(t, f, (mux) => {
    const auth = mux.createChannel({ protocol: 'subsystem/auth' })
    const proof = auth.addMessage({ encoding: protocol.capability })
    auth.open()
    setTimeout(() => {
      mux.cork()
      for (let i = 0; i < 20; i++) proof.send({ proof: b4a.alloc(32) })
      mux.uncork()
    }, 100)
  })
  const wrong = () => f.mcp.logLines.filter((l) => l.includes('wrong room secret')).length
  t.ok(await until(() => wrong() > 0))
  t.ok(wrong() < 5, 'said ' + wrong() + ' times') // once a connection, and it may have come back
})

test('whoever proves nothing in time is dropped', async function (t) {
  const dropped = []
  const strangers = new Strangers({ proveMs: 10, onDrop: (s, why) => dropped.push([s.n, why]) })
  for (const n of [0, 1]) {
    const socket = new EventEmitter()
    Object.assign(socket, { n, destroy: () => socket.emit('close') })
    strangers.add(socket, { most: () => 4096, proven: () => n === 1 })
  }
  await until(() => dropped.length)
  t.alike(dropped, [[0, 'proved nothing']])
})

test('a change to the roster that cannot be written takes nobody down with it', async function (t) {
  const f = await room(t, {})
  fs.mkdirSync(path.join(f.mcp.dir, 'roster.txt.new')) // in the way of every write
  f.admin.adopt(f.key, false)
  t.ok(await until(() => f.mcp.logLines.some((l) => l.includes('roster.txt'))), 'it says so')
  t.ok(f.admin.connected && f.admin.subsystems.get(f.key).adopted, 'and all is as it was')
})

test('strangers make room for each other, and never for anyone let in', async function (t) {
  const dropped = []
  const strangers = new Strangers({ onDrop: (socket) => dropped.push(socket.n) })
  const sockets = []
  for (let n = 0; n < 60; n++) {
    const socket = new EventEmitter()
    Object.assign(socket, { n, destroy: () => socket.emit('close') })
    sockets.push(socket)
    strangers.add(socket, { most: () => (n < 5 ? Infinity : 4096), proven: () => n < 5 })
  }
  t.alike(dropped, [5, 6, 7, 8, 9, 10, 11])
  for (const socket of sockets) socket.destroy()
})

test('a lost roster lets nobody in by itself', async function (t) {
  const f = await fleet(t)
  const admin = await f.addOperator()
  await until(() => admin.admin)
  for (const lose of [(file) => fs.writeFileSync(file, ''), (file) => fs.unlinkSync(file)]) {
    lose(path.join(f.mcp.dir, 'roster.txt'))
    const stranger = await f.addOperator()
    t.ok(await until(() => stranger.role === 'pending'))
  }
  t.ok(
    await until(() => f.mcp.logLines.some((l) => l.includes('mcp trust'))),
    'and says what to do'
  )
})

test('someone waiting to be let in may send more, and anyone let in what they like', async function (t) {
  const f = await room(t, { faults: true })
  const long = 'x'.repeat(2 * 1024 * 1024)
  const tooMuch = () => f.mcp.logLines.some((l) => l.includes('too much at once'))

  f.admin.command(f.key, 'nothing', { long })
  f.admin.command(f.key, 'bump', {})
  t.ok(await until(() => f.admin.subsystems.get(f.key).state.n === 1))
  t.absent(tooMuch(), 'let in')

  const guest = await f.addOperator()
  await until(() => guest.role === 'pending')
  // The client won't ask while it waits, so say it for it.
  const ask = (args) =>
    guest.channels.sendInvoke({ id: 1, key: b4a.from(f.key, 'hex'), name: 'nothing', args })
  ask(JSON.stringify('x'.repeat(100000)))
  t.ok(await until(() => f.mcp.logLines.some((l) => l.includes('refused nothing'))), 'more')
  t.absent(tooMuch())
  ask(JSON.stringify(long))
  t.ok(await until(tooMuch), 'but not that much')
})

test('an odd follow starts over, and one far too long is not read', async function (t) {
  const { mcp, admin, key } = await room(t, {})
  admin.command(key, 'bump', {})
  await until(() => admin.seen.seq === 2)
  const { epoch } = admin.seen
  const heard = []
  admin._onMessage = (m) => heard.push(m.type)

  admin.messages.send({ type: 'follow', epoch, since: { toString: 1, valueOf: 1 } })
  await until(() => heard.length === 3)
  t.alike(heard, ['followed', 'happened', 'happened'])

  admin.messages.send({ type: 'follow', epoch: 'x'.repeat(5000), since: 0 })
  admin.messages.send({ type: 'follow', epoch, since: 2 })
  await until(() => heard.length === 4)
  t.alike(heard.slice(3), ['followed'], 'only the second was answered')
})

test('put out before the answer comes, it does not come', async function (t) {
  const slow = async (ipc) => {
    ipc.describe({ id: 'slow', version: '1.0.0', commands: [{ name: 'code' }] })
    ipc.onCommand(() => new Promise((resolve) => setTimeout(resolve, 600, 'secret')))
  }
  const { mcp, admin, key, addOperator } = await room(t, { app: slow })
  const user = await addOperator()
  await until(() => user.role === 'pending')
  const userKey = b4a.toString(user.identityKey, 'hex')
  admin.setRole(userKey, 'user')
  await until(() => user.role === 'user')
  user.command(key, 'code', {})
  await until(() => mcp.logLines.some((l) => l.includes('code #1')))
  admin.setRole(userKey, 'pending')
  await until(() => admin.seen.seq === 1)
  await new Promise((resolve) => setTimeout(resolve, 200))
  t.absent(user.logLines.some((l) => l.includes('secret')))
})

test('an event from a prop nobody has adopted is shown, and not kept', async function (t) {
  const { mcp, addSubsystem, addOperator } = await fleet(t)
  const { ipc } = await addSubsystem(counter)
  const op = await addOperator()
  await until(() => op.admin && op.subsystems.size)
  ipc.emit('hello', {})
  t.ok(await until(() => op.logLines.some((l) => l.includes('event "hello"'))))
  t.is(mcp.history.after(0).length, 0)
})

test('a name written in the roster survives an approval from a console', async function (t) {
  const { mcp, admin, addOperator } = await room(t, {})
  const user = await addOperator()
  await until(() => user.role === 'pending')
  const file = path.join(mcp.dir, 'roster.txt')
  fs.appendFileSync(file, 'user ' + 'e'.repeat(64) + '  bob\n')
  admin.setRole(b4a.toString(user.identityKey, 'hex'), 'user')
  await until(() => user.role === 'user')
  t.is(new Roster(file).get('e'.repeat(64)).name, 'bob')
})

test('garbage costs a peer its connection, and nobody else theirs', async function (t) {
  const f = await room(t, { faults: true })
  const faults = () => f.mcp.logLines.filter((l) => l.includes('reading from')).length
  for (const byte of [1, 127, 253, 254, 255]) {
    await stranger(t, f, (mux) => mux.stream.write(b4a.alloc(9, byte)))
  }
  t.ok(await until(() => faults() > 0), 'and is written down')
  f.admin.command(f.key, 'bump', {})
  t.ok(await until(() => f.admin.subsystems.get(f.key).state.n === 1), 'the room goes on')
})

test('garbage inside a message is no different', async function (t) {
  const f = await room(t, { faults: true })
  for (const protocol of ['mcp/fleet', 'subsystem/auth']) {
    await stranger(t, f, (mux) => {
      const channel = mux.createChannel({ protocol })
      const raw = { preencode: (s, b) => (s.end += b.length), encode, decode() {} }
      const types = [0, 1, 2, 3, 4, 5].map(() => channel.addMessage({ encoding: raw }))
      channel.open()
      for (const type of types) type.send(b4a.alloc(20, 255))
    })
  }
  f.admin.command(f.key, 'bump', {})
  t.ok(await until(() => f.admin.subsystems.get(f.key).state.n === 1), 'the room goes on')
})

test('nor is garbage while connecting', async function (t) {
  const f = await room(t, { faults: true })
  const dht = new DHT({ bootstrap: f.bootstrap, host: '127.0.0.1' })
  t.teardown(() => dht.destroy())
  const mcpKey = b4a.from(f.mcp.pubkey, 'hex')
  let tried = 0
  for (const byte of [1, 127, 253, 255]) {
    const createHandshake = (keyPair, key) => {
      const handshake = new NoiseWrap(keyPair, key)
      handshake.send = () => {
        tried++
        return handshake.handshake.send(b4a.alloc(9, byte))
      }
      return handshake
    }
    const socket = dht.connect(mcpKey, { createHandshake })
    socket.on('error', () => {})
    await new Promise((resolve) => setTimeout(resolve, 300))
    socket.destroy()
  }
  t.is(tried, 4)
  f.admin.command(f.key, 'bump', {})
  t.ok(await until(() => f.admin.subsystems.get(f.key).state.n === 1), 'the room goes on')
})

test('nor from a relay a peer names', async function (t) {
  const f = await room(t, { faults: true })
  const dht = new DHT({ bootstrap: f.bootstrap, host: '127.0.0.1' })
  t.teardown(() => dht.destroy())
  let dialled = 0
  const relay = dht.createServer((socket) => {
    socket.on('error', () => {})
    if (b4a.equals(socket.remotePublicKey, dht.defaultKeyPair.publicKey)) return // our own end
    dialled++
    socket.write(b4a.alloc(9, 255))
  })
  const keyPair = DHT.keyPair()
  await relay.listen(keyPair)
  const socket = dht.connect(b4a.from(f.mcp.pubkey, 'hex'), { relayThrough: keyPair.publicKey })
  socket.on('error', () => {})
  t.ok(await until(() => dialled > 0), 'the mcp went to it')
  await new Promise((resolve) => setTimeout(resolve, 500))
  f.admin.command(f.key, 'bump', {})
  t.ok(await until(() => f.admin.subsystems.get(f.key).state.n === 1), 'the room goes on')
  socket.destroy()
})

test('garbage costs a console no more than the connection', async function (t) {
  const { bootstrap } = await createTestnet(3, { teardown: t.teardown })
  const swarm = new Hyperswarm({ bootstrap })
  t.teardown(() => swarm.destroy())
  let met = 0
  swarm.on('connection', (socket) => {
    socket.on('error', () => {})
    met++
    socket.write(b4a.alloc(9, 255))
  })
  await swarm.join(swarm.keyPair.publicKey, { server: true, client: false }).flushed()

  const dir = path.join(os.tmpdir(), 'console-' + Date.now())
  fs.mkdirSync(dir, { recursive: true })
  const client = new Client({ dir, mcpKey: swarm.keyPair.publicKey, bootstrap })
  t.teardown(async () => {
    await client.close()
    fs.rmSync(dir, { recursive: true })
  })
  await client.start()
  t.ok(await until(() => client.logLines.some((l) => l.includes('reading from'))), 'it says so')
  t.ok(await until(() => met > 1), 'and tries again')
})

test('what fails while connecting is the stream’s own error', async function (t) {
  const failing = () => {
    throw new TypeError('no')
  }
  const stream = new EventEmitter()
  Object.assign(stream, { connect: failing, changeRemote: failing })
  stream.destroy = (err) => stream.emit('error', err)
  const dht = { connect: null, createRawStream: () => stream }
  guard({ dht, server: { createHandshake: null } }, t.fail)

  const errors = []
  stream.on('error', (err) => errors.push(err.message))
  dht.createRawStream().connect()
  t.alike(errors, ['no'])
  await t.exception.all(stream.changeRemote(), /no/)
})

test('a prop nobody adopted is forgotten when it goes', async function (t) {
  const { mcp, addSubsystem, addOperator } = await fleet(t)
  const { link } = await addSubsystem(counter)
  const op = await addOperator()
  const key = await until(() => [...op.subsystems.keys()][0])
  await link.close()
  t.ok(await until(() => !op.subsystems.get(key).online), 'who saw it hears it left')
  t.is(mcp.subsystems.size, 0)
})

test('what a prop nobody adopted says of itself has a limit', async function (t) {
  const { mcp, addSubsystem } = await fleet(t)
  const { ipc } = await addSubsystem(counter)
  const rec = await until(() => [...mcp.subsystems.values()].find((r) => r.state))
  const long = 'x'.repeat(100000)
  ipc.reportState({ long })
  ipc.emit('long', long)
  ipc.describe({ id: long, version: '1.0.0', commands: [] })
  ipc.emit('after', {})
  await until(() => mcp.logLines.some((l) => l.includes('event "after"')))
  t.alike(rec.state, { done: false, n: 0 })
  t.is(rec.appId, 'counter')
  t.absent(mcp.logLines.some((l) => l.includes('event "long"')))
})

test('a role edited in the roster reaches machines already here with the next one', async function (t) {
  const { mcp, admin, addOperator } = await room(t, {})
  const one = await addOperator()
  await until(() => one.role === 'pending')
  const roster = new Roster(path.join(mcp.dir, 'roster.txt'))
  roster.adopt(b4a.toString(one.identityKey, 'hex'), 'user', 'alice')
  const two = await addOperator({ words: wordsOf(one) })
  t.ok(await until(() => two.role === 'user' && one.role === 'user'))
  t.ok(admin.admin)
})

test('a console on the box itself starts with what was kept', async function (t) {
  const { mcp, mcpDir, bootstrap, key } = await room(t, {})
  new LocalController(mcp).command(key, 'bump', {})
  await until(() => mcp.history.after(0).length === 2)
  await mcp.close()
  const next = new MCP({ dir: mcpDir, bootstrap, lockPort: 0, onLog: () => {} })
  await next.start()
  t.teardown(() => next.close())
  t.ok(new LocalController(next).logLines.some((l) => l.includes(' ran bump on ')))
})

test('a console keeps its room with an mcp from before mcp/messages', async function (t) {
  const testnet = await createTestnet(3, { teardown: t.teardown })
  const { bootstrap } = testnet
  const root = path.join(os.tmpdir(), 'mcp-old-' + Date.now())
  const keyPair = loadOrCreateKeyPair(path.join(root, 'mcp'))
  const swarm = new Hyperswarm({ keyPair, bootstrap })
  const prop = b4a.alloc(32, 7)
  let ch = null
  swarm.on('connection', (socket) => {
    socket.on('error', () => {})
    Protomux.from(socket).pair({ protocol: 'mcp/fleet' }, () => {
      ch = channels.createFleetChannels(socket, {
        onAttestation() {
          ch.sendOperatorHello({ role: 'user' })
          const about = { appId: 'lamp', appVersion: '1', caps: '{}' }
          ch.sendSubsystem({ key: prop, adopted: true, online: true, ...about })
        }
      })
    })
  })
  await swarm.join(keyPair.publicKey, { server: true, client: false }).flushed()

  const op = new Client({ dir: path.join(root, 'op'), mcpKey: keyPair.publicKey, bootstrap })
  await op.start()
  t.teardown(async () => {
    await op.close()
    await swarm.destroy()
    fs.rmSync(root, { recursive: true })
  })
  await until(() => op.subsystems.size === 1)
  ch.sendOperatorHello({ role: 'pending' })
  ch.sendOperatorHello({ role: 'user' })
  ch.sendEvent({ key: prop, name: 'lit', payload: '{}', ts: 1 })
  t.ok(await until(() => op.logLines.some((l) => l.includes('event "lit"'))), 'events come')
  t.is(op.role, 'user')
  t.is(op.subsystems.size, 1, 'it would not be sent again')
})

test('a command cut off by a restart is shown at the time it was run', async function (t) {
  const root = path.join(os.tmpdir(), 'mcp-began-' + Date.now())
  fs.mkdirSync(root, { recursive: true })
  const at = new Date(Date.now() - 5000 * 1000)
  const entry = {
    key: 'f'.repeat(64),
    kind: 'run',
    name: 'reset',
    payload: { ok: null },
    by: { key: null, name: null },
    during: null,
    began: Math.floor(at.getTime() / 1000)
  }
  const lines = [
    { epoch: 'e', last: 0 },
    { begun: 1, entry }
  ]
  const file = path.join(root, 'happened.jsonl')
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l) + '\n').join(''))

  const { bootstrap } = await createTestnet(3, { teardown: t.teardown })
  const mcp = new MCP({ dir: root, bootstrap, lockPort: 0, onLog: () => {} })
  await mcp.start()
  const op = new Client({ dir: path.join(root, 'op'), mcpKey: mcp.pubkey, bootstrap })
  await op.start()
  t.teardown(async () => {
    await op.close()
    await mcp.close()
    fs.rmSync(root, { recursive: true })
  })
  const time = at.toTimeString().slice(0, 8)
  const shown = (l) => l.includes(time) && l.includes(' ran reset ')
  t.ok(await until(() => op.logLines.some(shown)), 'on a console elsewhere')
  t.ok(mcp.logLines.some(shown), 'and on the box itself')
})
