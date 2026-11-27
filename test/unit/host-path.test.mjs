import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildHostMap,
  discoverSelfMounts,
  mapHostPath,
  parseMounts,
  resetHostPathCache,
  toHostPath,
} from '../../src/lib/vm/host-path.mjs'

const PROJECT = '/opt/kin-gateway'

function mountsJson(pairs) {
  return JSON.stringify(pairs.map(([Source, Destination]) => ({ Source, Destination, Type: 'bind' })))
}

test('slot mounts resolve to host paths when the install dir is not /opt/kin-gateway', () => {
  const entries = buildHostMap({ projectRoot: PROJECT, hostRoot: '/srv/stack/kin-gateway' })
  assert.equal(mapHostPath('/opt/kin-gateway/vms/vm-01/cli-home', entries), '/srv/stack/kin-gateway/vms/vm-01/cli-home')
  assert.equal(mapHostPath('/opt/kin-gateway/bin/kin-worker', entries), '/srv/stack/kin-gateway/bin/kin-worker')
})

test('per-mount sources win over the project root, including named volumes', () => {
  const entries = buildHostMap({
    projectRoot: PROJECT,
    hostRoot: '/srv/stack/kin-gateway',
    mounts: parseMounts(
      mountsJson([
        ['/var/lib/docker/volumes/kin_vms/_data', '/opt/kin-gateway/vms'],
        ['/srv/stack/kin-gateway/bin', '/opt/kin-gateway/bin'],
      ]),
    ),
  })
  assert.equal(mapHostPath('/opt/kin-gateway/vms/vm-02/run', entries), '/var/lib/docker/volumes/kin_vms/_data/vm-02/run')
  assert.equal(mapHostPath('/opt/kin-gateway/bin/kin-kernel', entries), '/srv/stack/kin-gateway/bin/kin-kernel')
})

test('paths outside the project tree are never rewritten', () => {
  const entries = buildHostMap({ projectRoot: PROJECT, hostRoot: '/srv/stack/kin-gateway' })
  assert.equal(mapHostPath('/var/run/docker.sock', entries), '/var/run/docker.sock')
  assert.equal(mapHostPath('/opt/kin-gateway-other/data', entries), '/opt/kin-gateway-other/data')
})

test('native deploy maps to itself when nothing is configured', () => {
  const entries = buildHostMap({ projectRoot: PROJECT })
  assert.equal(mapHostPath('/opt/kin-gateway/vms/vm-01', entries), '/opt/kin-gateway/vms/vm-01')
})

test('self-inspection skips containers that do not carry the project tree', () => {
  const seen = []
  const mounts = discoverSelfMounts({
    projectRoot: PROJECT,
    sockPath: '/etc/hostname', // any existing path: stands in for a mounted docker.sock
    names: ['not-us', 'kin-gateway'],
    dockerJson: (name) => {
      seen.push(name)
      if (name === 'not-us') return mountsJson([['/elsewhere', '/srv/other']])
      return mountsJson([['/srv/stack/kin-gateway/vms', '/opt/kin-gateway/vms']])
    },
  })
  assert.deepEqual(seen.slice(0, 2), ['not-us', 'kin-gateway'])
  assert.deepEqual(mounts, [{ source: '/srv/stack/kin-gateway/vms', destination: '/opt/kin-gateway/vms' }])
})

test('explicit host root env overrides discovery', () => {
  resetHostPathCache()
  const mapped = toHostPath('/opt/kin-gateway/vms/vm-03/run', {
    projectRoot: PROJECT,
    env: { KIN_HOST_ROOT: '/data/kin-gateway' },
    sockPath: '/nonexistent-docker-sock',
  })
  resetHostPathCache()
  assert.equal(mapped, '/data/kin-gateway/vms/vm-03/run')
})
