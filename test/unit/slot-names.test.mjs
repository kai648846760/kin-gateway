import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { normalizeSlotPrefix } from '../../src/lib/vm/slot-names.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))

// The prefix is read once at import, so each setting is probed in its own process.
function namesWith(prefix) {
  const env = { ...process.env }
  delete env.KIN_SLOT_PREFIX
  if (prefix !== undefined) env.KIN_SLOT_PREFIX = prefix
  const script = `
    const n = await import('./src/lib/vm/slot-names.mjs')
    const e = await import('./src/lib/vm/egress.mjs')
    const s = await import('./src/lib/vm/shared-egress.mjs')
    const r = await import('./src/lib/vm/egress-residue.mjs')
    const iptables = (args) => ({ ok: true, stdout: args[1] === 'filter'
      ? ['-N ' + e.chainName('px-abcdef0123456789'), '-A FORWARD -i ' + e.bridgeName('px-abcdef0123456789') + ' -j ' + e.chainName('px-abcdef0123456789'), '-N KEGforeign1', '-N LOEGforeign1'].join('\\n')
      : '' })
    console.log(JSON.stringify({
      prefix: n.SLOT_PREFIX,
      label: n.slotLabel('vm.id'),
      container: n.slotContainerName('vm-02'),
      network: e.networkName('px-abc'),
      bridge: e.bridgeName('px-abcdef0123456789'),
      chain: e.chainName('px-abcdef0123456789'),
      shared: s.sharedBridgeName('node12345678'),
      nets: ['kin-eg-px-a', 'kin-02-net', 'loki-eg-px-a', 'loki-02-net'].filter((x) => n.NETWORK_RE.test(x)),
      helpers: ['kin-cp-egress-px-a', 'kin-02-egress', 'loki-cp-egress-px-a', 'loki-02-egress', 'loki-egress-px-a'].filter((x) => n.EGRESS_CONTAINER_RE.test(x)),
      chains: r.scanIptablesChains({ runIptables: iptables }).items.map((i) => [i.name, i.chain, i.bridge]),
    }))
  `
  return JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: ROOT, env, encoding: 'utf8' }).trim().split('\n').pop(),
  )
}

test('normalizeSlotPrefix keeps short lowercase names and falls back to kin', () => {
  assert.equal(normalizeSlotPrefix('loki'), 'loki')
  assert.equal(normalizeSlotPrefix(' LOKI '), 'loki')
  assert.equal(normalizeSlotPrefix(undefined), 'kin')
  assert.equal(normalizeSlotPrefix(''), 'kin')
  assert.equal(normalizeSlotPrefix('l'), 'kin')
  assert.equal(normalizeSlotPrefix('9lives'), 'kin')
  assert.equal(normalizeSlotPrefix('lo-ki'), 'kin')
  assert.equal(normalizeSlotPrefix('abcdefghi'), 'kin')
})

test('without KIN_SLOT_PREFIX every name stays what existing installs use', () => {
  const n = namesWith(undefined)
  assert.equal(n.prefix, 'kin')
  assert.equal(n.label, 'kin.vm.id')
  assert.equal(n.container, 'kin-02')
  assert.equal(n.bridge, 'kegabcdef012345')
  assert.equal(n.chain, 'KEGabcdef012345')
  assert.equal(n.shared, 'kegshnode1234')
  assert.deepEqual(n.nets, ['kin-eg-px-a', 'kin-02-net'])
  assert.deepEqual(n.helpers, ['kin-cp-egress-px-a', 'kin-02-egress'])
  assert.equal(n.network, 'kin-eg-px-abc')
  assert.deepEqual(n.chains, [
    ['KEGabcdef012345', 'KEGabcdef012345', 'kegabcdef012345'],
    ['KEGforeign1', 'KEGforeign1', 'kegforeign1'],
  ])
})

test('KIN_SLOT_PREFIX=loki renames everything and never claims kin-* resources', () => {
  const n = namesWith('loki')
  assert.equal(n.prefix, 'loki')
  assert.equal(n.label, 'loki.vm.id')
  assert.equal(n.container, 'loki-02')
  assert.equal(n.network, 'loki-eg-px-abc')
  // 15-char interface cap: the tag shrinks by one, bridge and chain still pair up.
  assert.equal(n.bridge, 'loegabcdef01234')
  assert.equal(n.bridge.length, 15)
  assert.equal(n.chain, 'LOEGabcdef01234')
  assert.ok(n.shared.length <= 15 && n.shared.startsWith('loegsh'))
  assert.deepEqual(n.nets, ['loki-eg-px-a', 'loki-02-net'])
  assert.deepEqual(n.helpers, ['loki-cp-egress-px-a', 'loki-02-egress', 'loki-egress-px-a'])
  assert.deepEqual(n.chains, [
    ['LOEGabcdef01234', 'LOEGabcdef01234', 'loegabcdef01234'],
    ['LOEGforeign1', 'LOEGforeign1', 'loegforeign1'],
  ])
})
