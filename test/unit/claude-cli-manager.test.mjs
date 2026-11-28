import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  bundledClaudeBin,
  claudeBinVersion,
  claudeCliStatus,
  managedCliRoot,
  resolveClaudeBin,
  startClaudeCliUpdate,
} from '../../src/lib/vm/claude-cli.mjs'

function root(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-cli-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('slots use the bundled claude until the panel installs one under data/cli', (t) => {
  const dir = root(t)
  assert.equal(resolveClaudeBin(dir), bundledClaudeBin())
  assert.equal(resolveClaudeBin(undefined), bundledClaudeBin())
  const bin = path.join(managedCliRoot(dir), 'bin', 'claude')
  fs.mkdirSync(path.dirname(bin), { recursive: true })
  fs.writeFileSync(bin, '#!/bin/sh\necho "2.1.399 (Claude Code)"\n', { mode: 0o755 })
  assert.equal(resolveClaudeBin(dir), bin)
})

test('version is read from `claude --version`; a broken binary reads as unknown', async (t) => {
  const dir = root(t)
  const ok = path.join(dir, 'ok')
  fs.writeFileSync(ok, '#!/bin/sh\necho "2.1.399 (Claude Code)"\n', { mode: 0o755 })
  const bad = path.join(dir, 'bad')
  fs.writeFileSync(bad, '#!/bin/sh\nexit 3\n', { mode: 0o755 })
  assert.equal(await claudeBinVersion(ok), '2.1.399')
  assert.equal(await claudeBinVersion(bad), null)
  assert.equal(await claudeBinVersion(path.join(dir, 'missing')), null)
})

test('status reports the managed version without hitting the registry when asked', async (t) => {
  const dir = root(t)
  const bin = path.join(managedCliRoot(dir), 'bin', 'claude')
  fs.mkdirSync(path.dirname(bin), { recursive: true })
  fs.writeFileSync(bin, '#!/bin/sh\necho "2.1.399 (Claude Code)"\n', { mode: 0o755 })
  const st = await claudeCliStatus(dir, { withLatest: false })
  assert.equal(st.current, '2.1.399')
  assert.equal(st.source, 'managed')
  assert.equal(st.latest, null)
  assert.equal(st.job.running, false)
})

test('update rejects malformed versions before touching npm', (t) => {
  const dir = root(t)
  assert.throws(() => startClaudeCliUpdate(dir, { version: '1.0; rm -rf /' }), /版本号格式不对/)
  assert.throws(() => startClaudeCliUpdate(dir, { version: '../x' }), /版本号格式不对/)
})
