/**
 * Self-contained slot image for cluster nodes: the kin-os guest image plus the
 * open-source Messages worker and egress helper. A remote node
 * never bind-mounts these image binaries from the control plane.
 *
 * The tag carries a content hash of the payload: a rebuilt cli-node with the
 * same VERSION is a different image (version strings do not prove bytes).
 * Built on the node itself via POST /build with a gzip tar context streamed
 * over SSH, so neither a registry nor node → ghcr credentials for our payload are needed.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { OS_CATALOG, imageForKernel, kvmImageForKernel } from '../vm/os-catalog.mjs'
import { EGRESS_BIN } from '../vm/egress.mjs'
import { ClusterError } from './ssh-link.mjs'
import { tarStream } from './tar.mjs'
import { slotLabel } from '../vm/slot-names.mjs'

// Service binaries are supplied by the persistent per-slot slot-bin mount.
export const REMOTE_WORKER_BIN = '/opt/kin-live/kin-worker'

function inspectLinuxAmd64Elf(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || [])
  if (bytes.length < 64) return { ok: false, error: 'binary is too small to be an ELF' }
  if (bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46) return { ok: false, error: 'binary is not ELF' }
  if (bytes[4] !== 2 || bytes[5] !== 1 || bytes.readUInt16LE(18) !== 62) return { ok: false, error: 'binary is not linux amd64 ELF64' }
  return { ok: true }
}

function binOr(envKey, fallback) {
  const env = String(process.env[envKey] || '').trim()
  return env && fs.existsSync(env) ? env : fallback
}

function requireElf(file, label) {
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const head = Buffer.alloc(64)
    fs.readSync(fd, head, 0, 64, 0)
    const check = inspectLinuxAmd64Elf(head)
    if (!check.ok) throw new ClusterError(500, 'slot_payload_invalid', `${label} 不是 linux amd64 ELF：${file}`)
  } catch (err) {
    if (err instanceof ClusterError) throw err
    throw new ClusterError(500, 'slot_payload_missing', `${label} 缺失：${file}`)
  } finally {
    if (fd != null) fs.closeSync(fd)
  }
}

function requireExecutable(file, label) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || (stat.mode & 0o111) === 0) throw new Error('not executable')
  } catch {
    throw new ClusterError(500, 'slot_payload_missing', `${label} 缺失或不可执行：${file}`)
  }
}
/**
 * Files that go into the image, as tar entries `{ name, src?, body?, mode }`.
 * Throws slot_payload_missing / slot_payload_invalid with the offending path.
 */
export function slotPayload(projectRoot, { runtime } = {}) {
  const files = []
  // Remote nodes require amd64 payloads, even when this control plane runs ARM64.
  const worker = binOr('KIN_CLUSTER_WORKER_BIN', binOr('KIN_WORKER_BIN', path.join(projectRoot, 'bin', 'kin-worker')))
  requireElf(worker, 'kin-worker')
  files.push({ name: 'usr/local/bin/kin-worker', src: worker, mode: 0o755 })
  const claude = binOr('KIN_CLUSTER_CLAUDE_BIN', binOr('KIN_CLAUDE_BIN', '/usr/local/bin/claude'))
  requireExecutable(claude, 'claude')
  files.push({ name: 'usr/local/bin/claude', src: claude, mode: 0o755 })
  const egress = binOr(
    'KIN_CLUSTER_EGRESS_BIN',
    fs.existsSync(EGRESS_BIN) ? EGRESS_BIN : path.join(projectRoot, 'bin', 'kin-egress'),
  )
  requireElf(egress, 'kin-egress')
  files.push({ name: 'usr/local/bin/kin-egress', src: egress, mode: 0o755 })
  return files
}

const digestCache = new Map()

/** Content digest, cached by path + size + mtime so preflight does not rehash 100 MB each call. */
function fileDigest(file) {
  const st = fs.statSync(file)
  const key = `${file}\0${st.size}\0${st.mtimeMs}`
  const hit = digestCache.get(file)
  if (hit?.key === key) return hit.digest
  const digest = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  digestCache.set(file, { key, digest })
  return digest
}

export function slotDockerfile(baseImage, { runtime } = {}) {
  if (runtime === 'kvm') {
    return [
      `FROM ${baseImage}`,
      'COPY opt/kin/ /opt/kin-guest/opt/kin/',
      'COPY usr/local/bin/ /opt/kin-guest/usr/local/bin/',
      `LABEL ${slotLabel('slot.full')}=1`,
      '',
    ].join('\n')
  }
  return [
    `FROM ${baseImage}`,
    'COPY opt/kin/ /opt/kin/',
    'COPY usr/local/bin/ /usr/local/bin/',
    `LABEL ${slotLabel('slot.full')}=1`,
    '',
  ].join('\n')
}

/**
 * `{ ref, base, hash, files, runtime }`. The tag is local to each node (never pushed):
 * kin-gateway/kin-slot-<kernel>:<hash12> or kin-gateway/kin-slot-kvm-<kernel>:<hash12>.
 * Docker output is identical when runtime is omitted.
 */
export function slotImageSpec(projectRoot, kernel, { runtime } = {}) {
  if (!OS_CATALOG[kernel]) throw new ClusterError(400, 'invalid_kernel', `未知系统：${kernel}`)
  const kvm = runtime === 'kvm'
  const base = kvm ? kvmImageForKernel(kernel) : imageForKernel(kernel)
  const files = slotPayload(projectRoot, { runtime })
  const hash = crypto.createHash('sha256')
  hash.update(slotDockerfile(base, { runtime: kvm ? 'kvm' : 'docker' }))
  for (const f of files) {
    hash.update(`${f.name}\0${f.mode}\0`)
    hash.update(f.body ? crypto.createHash('sha256').update(f.body).digest('hex') : fileDigest(f.src))
  }
  const digest = hash.digest('hex').slice(0, 12)
  return {
    ref: kvm ? `kin-gateway/kin-slot-kvm-${kernel}:${digest}` : `kin-gateway/kin-slot-${kernel}:${digest}`,
    base,
    hash: digest,
    files,
    runtime: kvm ? 'kvm' : 'docker',
  }
}

/**
 * Cloud OS stays on the registry. A node pulls `base` only when that image is
 * missing. The mother uploads the payload layer only when the slot tag is missing.
 */
export function slotImageAction({ slotPresent, basePresent } = {}) {
  if (slotPresent) return 'skip'
  if (!basePresent) return 'pull-base'
  return 'build-payload'
}

export function slotBuildContext(spec) {
  const runtime = spec.runtime === 'kvm' ? 'kvm' : 'docker'
  const entries = [
    { name: 'Dockerfile', body: Buffer.from(slotDockerfile(spec.base, { runtime })), mode: 0o644 },
    ...spec.files,
  ]
  return tarStream(entries).pipe(zlib.createGzip({ level: 6 }))
}
