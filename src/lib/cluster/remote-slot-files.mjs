/**
 * Slot files for VMs placed on a cluster node.
 *
 * The control plane keeps writing vms/<id>/ locally (every existing writer is
 * unchanged); this module copies the files the container reads to the node's
 * <root>/vms/<id>/ over SFTP. One exception, credentials.json: after a slot is
 * running the *remote* copy is authoritative, because `kin-worker oauth
 * refresh` rotates the refresh token inside the container. Pushing a local copy
 * over a rotated one would revoke the account, so credentials are only pushed
 * on an explicit import and otherwise pulled.
 *
 * Guest isolation: the host only touches files directly inside a bind-mount
 * root (`run/`, `claude/`) or host-only paths. The guest can plant entries
 * inside those directories but can never replace the directories themselves,
 * and remote-fs never follows a final symlink. `claude/` is mounted at
 * /home/kincli/.claude for exactly this reason: inside the writable home the
 * guest could swap `.claude` for a link to anywhere on the node.
 */

import fs from 'node:fs'
import crypto from 'node:crypto'
import path from 'node:path'
import { nodeSession, remoteSlotDir, remoteSlotOwner, vmNodeId } from './placement.mjs'
import {
  hasCredentialPresence,
  mirrorWorkerCredentialsToVm,
  stripSlotCredentialEmailBytes,
  stripWorkerCredentialEmail,
} from '../oauth/oauth-credentials.mjs'
import { EGRESS_BIN } from '../vm/egress.mjs'
import { readJsonCached } from '../vm/vm-file.mjs'
import {
  openSftp,
  privateDirectoriesScript,
  readRemoteFileNoFollow,
  remoteFileSha256,
  remoteSymlink,
  runRemote,
  shellQuote,
  writeRemoteFile,
} from './remote-fs.mjs'
import { isKvmRuntime } from '../vm/runtime-kind.mjs'
import { isCodexVm } from '../vm/vm-kind.mjs'
const SEED_SETTINGS_FILES = Object.freeze([
  'cli-home/.claude/settings.json',
  'cli-home/.claude/claude.setting',
  'cli-home/.claude/kin-seed.json',
])
export const SLOT_FILE_SETS = Object.freeze({
  run: ['run/worker.json', 'run/internal.token'],
  seed: [...SEED_SETTINGS_FILES, 'machine-id'],
  // Policy publication must not overwrite node-owned identity or OAuth files.
  seed_settings: SEED_SETTINGS_FILES,
  telemetry: ['run/worker.json', ...SEED_SETTINGS_FILES],
})
const CREDENTIALS = 'cli-home/.claude/credentials.json'
const SLOT_BINARIES = Object.freeze(['kin-worker', 'kin-egress', 'claude'])

function clusterBin(envKey, fallback) {
  const value = process.env[envKey]
  return value && String(value).trim() ? String(value).trim() : fallback
}

/** Local vms/<id>/ path → node path: the home's `.claude` lives in the host-owned `claude/` mount. */
export function remoteSlotPath(rel) {
  return rel.startsWith('cli-home/.claude/') ? `claude/${rel.slice('cli-home/.claude/'.length)}` : rel
}

const prepared = new WeakMap()
const REMOTE_FILE_MODE = 0o600

async function prepareRemoteDir(session, vm) {
  let done = prepared.get(session.client)
  if (!done) {
    done = new Set()
    prepared.set(session.client, done)
  }
  if (done.has(vm.id)) return
  const dir = remoteSlotDir(session.host, vm.id)
  const owner = remoteSlotOwner(session.host, vm)
  // Mount roots only: nothing here resolves through a path the guest can rewrite.
  const roots = [`${dir}/run`, `${dir}/claude`, `${dir}/claude/telemetry`, `${dir}/cli-home`].map(shellQuote).join(' ')
  const binDir = shellQuote(`${dir}/slot-bin`)
  const chown =
    session.host.uid === 0 ? ` && chown ${owner.uid}:${owner.gid} ${shellQuote(dir)} ${roots} ${binDir}` : ''
  const privateDirs = [].map((name) => `${dir}/run/${name}`)
  const privateScript = privateDirectoriesScript(privateDirs, session.host.uid === 0 ? owner : null)
  const command = `umask 077 && mkdir -p ${roots} ${binDir} && chmod 700 ${shellQuote(dir)} ${roots} && chmod 755 ${binDir}${chown}${privateScript ? ` && ${privateScript}` : ''}`
  await runRemote(session.client, command, { timeoutMs: 20_000 })
  done.add(vm.id)
}

export function forgetRemoteDir(client, vmId) {
  prepared.get(client)?.delete(vmId)
}

function ownerFor(session, vm) {
  return session.host.uid === 0 ? remoteSlotOwner(session.host, vm) : null
}

/** Push the named sets (`run`, `seed`). Missing local files are skipped. */
export async function pushSlotFiles(vm, slotDir, sets = ['run', 'seed'], session = null) {
  const s = session || (await nodeSession(vmNodeId(vm)))
  await prepareRemoteDir(s, vm)
  const sftp = await openSftp(s.client)
  const remote = remoteSlotDir(s.host, vm.id)
  const owner = ownerFor(s, vm)
  const pushed = []
  for (const rel of sets.flatMap((name) => SLOT_FILE_SETS[name] || [])) {
    const local = path.join(slotDir, rel)
    let data
    try {
      data = fs.readFileSync(local)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      continue
    }
    // Never mirror local modes: a drvfs / 0777 checkout would publish tokens world-readable on the node.
    await writeRemoteFile(sftp, `${remote}/${remoteSlotPath(rel)}`, data, { mode: REMOTE_FILE_MODE, owner })
    pushed.push(rel)
  }
  return { pushed }
}

/**
 * Publish the egress helper into the node-level mount a shared helper runs from.
 *
 * A per-VM helper takes its binary from that VM's own slot-bin, which is also
 * where the push path puts it. A shared helper belongs to the node rather than
 * to any VM — it outlives every single one of them — so its container binds
 * `<root>/egress/slot-bin`, and nothing was putting a binary there.
 *
 * Only kin-egress goes here. The rest of slot-bin is the guest's open runtime
 * (worker and native CLI), which a helper never executes.
 *
 * Owned by the SSH user, because that is who the helper container runs as
 * (`${host.uid}:${host.gid}` in remoteEgressContainer). With CAP_DAC_OVERRIDE
 * dropped, container root cannot traverse a directory owned by someone else —
 * the failure looks like `permission denied` on the config, not on the binary.
 */
export async function pushSharedEgressBinary(session, projectRoot) {
  const host = session.host
  const dir = `${host.root}/egress/slot-bin`
  const local = clusterBin(
    'KIN_CLUSTER_EGRESS_BIN',
    clusterBin('KIN_EGRESS_BIN', fs.existsSync(EGRESS_BIN) ? EGRESS_BIN : path.join(projectRoot, 'bin', 'kin-egress')),
  )
  let data
  try {
    data = fs.readFileSync(local)
  } catch {
    return { ok: false, error: `kin-egress binary not found: ${local}`, code: 'egress_binary_missing' }
  }
  const owner = { uid: host.uid, gid: host.gid }
  const chown = host.uid === 0 ? '' : ` && chown ${owner.uid}:${owner.gid} ${shellQuote(dir)}`
  await runRemote(session.client, `umask 022 && mkdir -p ${shellQuote(dir)} && chmod 755 ${shellQuote(dir)}${chown}`, {
    timeoutMs: 20_000,
  })
  const target = `${dir}/kin-egress`
  const sha = crypto.createHash('sha256').update(data).digest('hex')
  // Every shared helper start lands here; resending an unchanged binary over a
  // slow node link is what pushed panel requests past the proxy timeout when
  // the per-slot push did it unconditionally.
  const reused = (await remoteFileSha256(session.client, target)) === sha
  if (!reused) {
    const sftp = await openSftp(session.client)
    await writeRemoteFile(sftp, target, data, { mode: 0o755, owner })
  }
  return { ok: true, dir, path: target, sha256: sha, reused }
}

/** Publish Go service payloads into the persistent per-slot mount. */
export async function pushSlotBinaries(vm, projectRoot, session = null) {
  const s = session || (await nodeSession(vmNodeId(vm)))
  await prepareRemoteDir(s, vm)
  const sftp = await openSftp(s.client)
  const remote = `${remoteSlotDir(s.host, vm.id)}/slot-bin`
  const owner = ownerFor(s, vm)
  const pushed = []
  const digest = crypto.createHash('sha256')
  for (const name of SLOT_BINARIES) {
    const defaultBin = path.join(projectRoot, 'bin', name)
    const local =
      name === 'kin-worker'
        ? clusterBin('KIN_CLUSTER_WORKER_BIN', clusterBin('KIN_WORKER_BIN', defaultBin))
        : name === 'claude'
          ? clusterBin('KIN_CLUSTER_CLAUDE_BIN', clusterBin('KIN_CLAUDE_BIN', '/usr/local/bin/claude'))
          : clusterBin(
              'KIN_CLUSTER_EGRESS_BIN',
              clusterBin('KIN_EGRESS_BIN', fs.existsSync(EGRESS_BIN) ? EGRESS_BIN : defaultBin),
            )
    let data
    try {
      data = fs.readFileSync(local)
    } catch {
      continue
    }
    // Every slot start (OAuth, recovery, watchdog) lands here; resending unchanged
    // binaries over a slow node link pushed panel requests past the proxy timeout.
    const target = `${remote}/${name}`
    const sha = crypto.createHash('sha256').update(data).digest('hex')
    if ((await remoteFileSha256(s.client, target)) !== sha) {
      await writeRemoteFile(sftp, target, data, { mode: 0o755, owner })
    }
    digest.update(name).update(data)
    pushed.push(name)
  }
  return { pushed, digest: digest.digest('hex') }
}

/** Files whose remote SHA-256 already matches are left in place. Nothing is deleted. */
export function selectChangedPayloadFiles(files, remoteShaByRel) {
  return files.filter((file) => !file.sha256 || remoteShaByRel.get(file.rel) !== file.sha256)
}

function writeTimeoutMs(size) {
  return size > 32 * 1024 * 1024 ? 15 * 60 * 1000 : 60_000
}

function hashStream(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    fs.createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')))
  })
}

async function withSha256(file) {
  if (file.sha256) return file
  if (file.body) return { ...file, sha256: crypto.createHash('sha256').update(file.body).digest('hex') }
  return { ...file, sha256: await hashStream(file.src) }
}

async function publishSlotBinFiles(sftp, client, remote, files, owner) {
  const hashed = []
  for (const file of files) hashed.push(await withSha256(file))
  const remoteSha = new Map()
  for (const file of hashed) remoteSha.set(file.rel, await remoteFileSha256(client, `${remote}/${file.rel}`))
  const changed = selectChangedPayloadFiles(hashed, remoteSha)
  for (const file of changed) {
    const data = file.body || fs.readFileSync(file.src)
    await writeRemoteFile(sftp, `${remote}/${file.rel}`, data, {
      mode: file.mode,
      owner,
      timeoutMs: writeTimeoutMs(data.length),
    })
  }
  return { written: changed.map((file) => file.rel), skipped: hashed.length - changed.length }
}

/** Explicit import only: replace the remote credential with the local one. */
export async function pushSlotCredentials(vm, slotDir, session = null) {
  const s = session || (await nodeSession(vmNodeId(vm)))
  await prepareRemoteDir(s, vm)
  const local = path.join(slotDir, CREDENTIALS)
  if (!fs.existsSync(local)) return { pushed: false }
  const sanitized = stripSlotCredentialEmailBytes(fs.readFileSync(local))
  if (sanitized.changed) stripWorkerCredentialEmail(path.join(slotDir, 'cli-home'))
  const sftp = await openSftp(s.client)
  const remote = remoteSlotDir(s.host, vm.id)
  await writeRemoteFile(sftp, `${remote}/${remoteSlotPath(CREDENTIALS)}`, sanitized.data, {
    mode: REMOTE_FILE_MODE,
    owner: ownerFor(s, vm),
  })
  // Official CLI reads ~/.claude/.credentials.json; one store, same as local slots.
  await remoteSymlink(sftp, 'credentials.json', `${remote}/claude/.credentials.json`)
  return { pushed: true }
}

/** Pull the node credential and repair its metadata even when local bytes already match. */
export async function pullSlotCredentials(vm, slotDir, session = null) {
  const s = session || (await nodeSession(vmNodeId(vm)))
  const remotePath = `${remoteSlotDir(s.host, vm.id)}/${remoteSlotPath(CREDENTIALS)}`
  const remote = await readRemoteFileNoFollow(s.client, remotePath)
  if (!remote) return { pulled: false, reason: 'remote_missing' }
  const sanitized = stripSlotCredentialEmailBytes(remote)
  const bytes = sanitized.data
  const local = path.join(slotDir, CREDENTIALS)
  let mode = 0o600
  let same = false
  try {
    same = fs.readFileSync(local).equals(bytes)
    mode = fs.statSync(local).mode & 0o777
  } catch {}
  if (!same) {
    fs.mkdirSync(path.dirname(local), { recursive: true, mode: 0o700 })
    const tmp = `${local}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, bytes, { mode })
    // The local seal must survive whatever umask Node runs with.
    fs.chmodSync(tmp, mode)
    fs.renameSync(tmp, local)
  }
  let sftp = null
  if (sanitized.changed) {
    sftp = await openSftp(s.client)
    await writeRemoteFile(sftp, remotePath, bytes, {
      mode: REMOTE_FILE_MODE,
      owner: ownerFor(s, vm),
    })
  }
  const vmPath = path.join(path.dirname(slotDir), `${vm.id}.json`)
  let record = readJsonCached(vmPath)
  // Unchanged credentials must not clear an existing auth cooldown on every start.
  if (!same || !hasCredentialPresence(record?.claude)) {
    record = mirrorWorkerCredentialsToVm(vmPath, path.join(slotDir, 'cli-home'))
  }
  if (record) vm.claude = record.claude
  if (!isCodexVm(vm)) {
    await remoteSymlink(
      sftp || (await openSftp(s.client)),
      'credentials.json',
      `${remoteSlotDir(s.host, vm.id)}/claude/.credentials.json`,
    )
  }
  return same && !sanitized.changed ? { pulled: false, reason: 'same' } : { pulled: true }
}

/**
 * Start/reload reconcile: a remote credential wins (it may be rotated); only a
 * slot whose node dir has none yet gets the local one.
 */
export async function reconcileSlotCredentials(vm, slotDir, session) {
  const pulled = await pullSlotCredentials(vm, slotDir, session)
  if (pulled.reason !== 'remote_missing') return pulled
  return pushSlotCredentials(vm, slotDir, session)
}

/** Point the node official CLI at worker credentials.json without rewriting its bytes. */
export async function ensureRemoteOfficialCredentialLink(vm, slotDir, session = null) {
  const s = session || (await nodeSession(vmNodeId(vm)))
  const remoteCred = `${remoteSlotDir(s.host, vm.id)}/${remoteSlotPath(CREDENTIALS)}`
  const sftp = await openSftp(s.client)
  const regular = await new Promise((resolve, reject) => {
    sftp.lstat(remoteCred, (error, stat) => {
      if (error?.code === 2) return resolve(null)
      if (error) return reject(error)
      resolve(stat.isFile())
    })
  })
  if (regular === null) return { linked: false, reason: 'remote_missing' }
  if (!regular) return { linked: false, reason: 'remote_not_regular' }
  await remoteSymlink(sftp, 'credentials.json', `${path.posix.dirname(remoteCred)}/.credentials.json`)
  return { linked: true }
}

const queues = new Map()

// Startup can exhaust a node's SSH MaxSessions; retry without racing later writes.
const SLOT_PUSH_RETRY_DELAYS_MS = Object.freeze([1_000, 5_000, 15_000])

function jittered(ms) {
  return Math.round(ms * (0.75 + Math.random() * 0.5))
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.())
}

/** Fire-and-forget push, serialized per VM so a slow push never races the next one. */
export function queueSlotPush(
  vm,
  slotDir,
  sets,
  { logger = console, push = pushSlotFiles, retryDelaysMs = SLOT_PUSH_RETRY_DELAYS_MS, wait = sleep } = {},
) {
  const prev = queues.get(vm.id) || Promise.resolve()
  const next = prev
    .catch(() => {})
    .then(async () => {
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await push(vm, slotDir, sets)
        } catch (err) {
          if (err?.code === 'host_key_mismatch' || err?.code === 'auth_failed' || attempt >= retryDelaysMs.length) {
            throw err
          }
          logger.warn(
            JSON.stringify({
              event: 'remote_slot_push_retry',
              vm_id: vm.id,
              sets,
              attempt: attempt + 1,
              error: String(err?.message || err),
            }),
          )
          // Re-read local files on every attempt so a retry publishes the newest copy.
          await wait(jittered(retryDelaysMs[attempt]))
        }
      }
    })
    .catch((err) => {
      logger.warn(
        JSON.stringify({ event: 'remote_slot_push_failed', vm_id: vm.id, sets, error: String(err?.message || err) }),
      )
    })
    .finally(() => {
      if (queues.get(vm.id) === next) queues.delete(vm.id)
    })
  queues.set(vm.id, next)
  return next
}

/** Delete the node-side slot tree (explicit delete / factory reset only). */
export async function removeRemoteSlotDir(vm, session) {
  const dir = remoteSlotDir(session.host, vm.id)
  await runRemote(session.client, `rm -rf ${shellQuote(dir)}`, { timeoutMs: 60_000 })
  forgetRemoteDir(session.client, vm.id)
}
