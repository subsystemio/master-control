const test = require('brittle')
const fs = require('bare-fs')
const path = require('bare-path')
const os = require('bare-os')
const { History } = require('../lib/history.js')

function at(t) {
  const dir = path.join(os.tmpdir(), 'mcp-history-' + Date.now() + '-' + Math.random())
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, 'happened.jsonl')
}

const names = (entries) => entries.map((e) => e.name)

test('what happened is numbered, and read back after a restart', function (t) {
  const file = at(t)
  const h = new History(file).open()
  const a = h.add({ key: 'a', name: 'one' })
  h.add({ key: 'b', name: 'two' })
  t.alike(names(h.after(0)), ['one', 'two'])
  t.alike(names(h.after(a.seq)), ['two'])

  const again = new History(file).open()
  t.is(again.epoch, h.epoch, 'the same numbering')
  t.alike(names(again.after(a.seq)), ['two'])
  t.ok(again.add({ key: 'a', name: 'three' }).seq > h.last, 'and it only goes up')
})

test('numbers lost to a power cut are never handed out again', function (t) {
  const file = at(t)
  const h = new History(file).open()
  h.add({ key: 'a', name: 'one' })
  const saved = fs.readFileSync(file)
  const lost = h.add({ key: 'a', name: 'lost' })

  fs.writeFileSync(file, saved.toString() + '{"seq":2,"ts":17')
  const again = new History(file).open()
  t.alike(names(again.after(0)), ['one'], 'the half-written line is passed over')
  again.add({ key: 'a', name: 'next' })
  t.alike(names(again.after(lost.seq)), ['next'], 'who saw the lost one still hears the next')
  t.alike(names(new History(file).open().after(0)), ['one', 'next'])
})

test('a chatty subsystem pushes out only its own, and not who ran what', function (t) {
  const h = new History(at(t), { most: 3 }).open()
  h.add({ key: 'quiet', name: 'reset' })
  h.add({ key: 'chatty', kind: 'run', name: 'ran' })
  for (let i = 0; i < 10; i++) h.add({ key: 'chatty', kind: 'event', name: 'n' + i })
  t.alike(names(h.after(0)), ['reset', 'ran', 'n7', 'n8', 'n9'])
})

test('a week later it is gone, but the numbers are not', function (t) {
  const file = at(t)
  let now = Date.now()
  const h = new History(file, { now: () => now }).open()
  const { seq } = h.add({ key: 'a', name: 'old' })
  now += 8 * 24 * 60 * 60 * 1000
  t.alike(h.after(0), [])
  const again = new History(file, { now: () => now }).open()
  const third = new History(file, { now: () => now }).open()
  t.ok(third.last > again.last && again.last > seq)
  t.is(third.epoch, h.epoch)
})

test('the file does not grow without end', function (t) {
  const file = at(t)
  const h = new History(file, { most: 5 }).open()
  for (let i = 0; i < 2500; i++) h.add({ key: 'a', name: 'n' })
  const lines = fs.readFileSync(file).toString().trim().split('\n').length
  t.ok(lines < 1100, lines + ' lines')
  t.is(new History(file, { most: 5 }).open().after(0).length, 5)
})

test('a lost or unreadable file begins another numbering', function (t) {
  const file = at(t)
  const h = new History(file).open()
  fs.writeFileSync(file, 'nonsense\n')
  t.not(new History(file).open().epoch, h.epoch)
})

test('a disk that takes nothing is said once, and what happened is still told', function (t) {
  const file = at(t)
  fs.mkdirSync(path.dirname(path.dirname(file)), { recursive: true })
  fs.writeFileSync(path.dirname(file), 'a file where the folder should be')
  let faults = 0
  const h = new History(file, { onFault: () => faults++ }).open()
  h.add({ key: 'a', name: 'one' })
  h.add({ key: 'a', name: 'two' })
  t.alike(names(h.after(0)), ['one', 'two'])
  t.is(faults, 1)
})

test('what was running when we stopped is told by the next start, once', function (t) {
  const file = at(t)
  const h = new History(file).open()
  const a = h.begin({ key: 'a', name: 'answered' })
  h.begin({ key: 'a', name: 'cut off' })
  h.add({ key: 'a', name: 'done' }, a)
  h.drop(h.begin({ key: 'a', name: 'dropped' }))
  t.alike(names(h.after(0)), ['done'])
  const lines = fs.readFileSync(file).toString().trim().split('\n')
  t.is(lines.filter((l) => l.includes('"done"')).length, 1)
  t.ok(JSON.parse(lines.find((l) => l.includes('"done"'))).ended, 'how it ended and that it did')
  const next = new History(file).open().after(0)
  t.alike(names(next), ['done', 'cut off'])
  t.absent('ended' in next[0], 'which is not for telling')
  t.alike(names(new History(file).open().after(0)), ['done', 'cut off'])
})

test('one failed write loses nothing written after it', function (t) {
  const file = at(t)
  const h = new History(file).open()
  h.add({ key: 'a', name: 'one' })
  fs.appendFileSync(file, '{"seq":')
  h._failed = true // as after a disk that filled up halfway through a line
  h.add({ key: 'a', name: 'two' })
  t.alike(names(new History(file).open().after(0)), ['one', 'two'])
})

test('a start that cannot be written down has a numbering of its own', function (t) {
  const file = at(t)
  const { epoch } = new History(file).open()
  fs.mkdirSync(file + '.new') // in the way of the rewrite
  t.not(new History(file).open().epoch, epoch)
})

test('a clock that is wrong for one start throws nothing away', function (t) {
  const file = at(t)
  let now = Date.now()
  const open = () => new History(file, { now: () => now }).open()
  open().add({ key: 'a', name: 'one' })
  now += 400 * 24 * 60 * 60 * 1000
  t.alike(names(open().after(0)), [], 'too old by that clock')
  now -= 400 * 24 * 60 * 60 * 1000
  t.alike(names(open().after(0)), ['one'])
})
