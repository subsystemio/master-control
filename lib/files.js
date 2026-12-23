const fs = require('bare-fs')
const path = require('bare-path')

// Beside it and then renamed over it, so there is always a whole file, whenever the power goes.
function replaceFile(file, text, { flush = false } = {}) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(file + '.new', text)
  if (flush) sync(file + '.new')
  fs.renameSync(file + '.new', file)
  if (flush) sync(dir)
}

// For whoever runs us, and nobody else on the box.
function keepPrivate(file) {
  try {
    fs.chmodSync(file, 0o600)
  } catch {
    // Not there, or on a filesystem without modes, such as FAT on a card.
  }
}

function sync(file) {
  const fd = fs.openSync(file, 'r')
  try {
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

module.exports = { replaceFile, keepPrivate }
