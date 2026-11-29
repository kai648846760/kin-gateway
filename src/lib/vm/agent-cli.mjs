/**
 * Codex / Antigravity CLI versions in the slots (推理驱动 page「更新 CLI」).
 *
 * The slot images bake codex and agy into /opt/kin-agents/bin. A newer one is
 * installed under data/cli/<agent>/ (kept across container rebuilds and
 * gateway upgrades) and staged into slot-guest-bin, the slots' shared
 * /usr/local/bin, which comes before /opt/kin-agents/bin on PATH: sessions
 * already running keep the old binary, new sessions start the new one.
 * - Codex: npm @openai/codex@<version>; its standalone binary is
 *   node_modules/@openai/codex-linux-<arch>/vendor/<triple>/bin/codex.
 * - Antigravity: agy updates itself (`agy update`); the first copy is the
 *   release the slot images pin, checked by sha512.
 * The install happens in a side folder and replaces the current one only once
 * `--version` runs, so a failed update leaves the slots as they were.
 */
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const AGENT_CLIS = Object.freeze(['codex', 'agy'])
export const CODEX_PACKAGE = '@openai/codex'
/** What the slot images bake in (docker/kin-os/*: /etc/kin-agents). */
export const IMAGE_VERSIONS = Object.freeze({ codex: '0.172.0', agy: '1.5.20' })
const AGY_RELEASES = Object.freeze({
  x64: {
    url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20-6722198040346624/linux-x64/cli_linux_x64.tar.gz',
    sha512:
      '18f3e9fde2aa605762b1b0950915fa6675ec19c2fbc207119ef20b1e8ff02ff6a85e5c7b90e3db44004127dc32bd0b5da717284624d339b7c559a143a30f2f4c',
  },
  arm64: {
    url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20-6722198040346624/linux-arm/cli_linux_arm64.tar.gz',
    sha512:
      '03b1ead36217ab57eb10ab7ddeb2957133da12011b8b579786419a35c51a94757a66240af2cbd0e6de20a29020f9c8447d46baf8e812330f3f351e247f3755df',
  },
})
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.]+)?$/
const INSTALL_TIMEOUT_MS = 10 * 60_000

function known(agent) {
  if (!AGENT_CLIS.includes(agent)) throw Object.assign(new Error(`unknown agent CLI: ${agent}`), { status: 404 })
  return agent
}

export function agentCliRoot(projectRoot, agent) {
  return path.join(projectRoot, 'data', 'cli', known(agent))
}

function binIn(dir, agent) {
  return path.join(dir, agent)
}

/** The managed binary for a slot's /usr/local/bin, or null to use the image's own. */
export function managedAgentBin(projectRoot, agent) {
  const bin = binIn(agentCliRoot(projectRoot, agent), agent)
  try {
    return fs.statSync(bin).isFile() ? bin : null
  } catch {
    return null
  }
}

function run(cmd, args, { timeout = 30_000, env } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024, env: env || process.env }, (err, stdout, stderr) => {
      if (err) {
        const tail = String(stderr || stdout || err.message || '').trim().split('\n').slice(-6).join('\n')
        reject(new Error(tail || String(err.message || err)))
        return
      }
      resolve(String(stdout || '').trim())
    })
  })
}

/** `<bin> --version` → "0.172.0"; null when it does not run. */
export async function agentBinVersion(bin) {
  if (!bin) return null
  try {
    const out = await run(bin, ['--version'], { timeout: 20_000, env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } })
    return out.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?/)?.[0] || null
  } catch {
    return null
  }
}

export async function latestCodexVersion() {
  try {
    const out = await run('npm', ['view', CODEX_PACKAGE, 'version', '--no-update-notifier'], { timeout: 25_000 })
    return VERSION_RE.test(out) ? out : null
  } catch {
    return null
  }
}

function metaPath(projectRoot, agent) {
  return path.join(projectRoot, 'data', 'cli', `${agent}.json`)
}

function readMeta(projectRoot, agent) {
  try {
    return JSON.parse(fs.readFileSync(metaPath(projectRoot, agent), 'utf8'))
  } catch {
    return null
  }
}

const jobs = Object.fromEntries(
  AGENT_CLIS.map((a) => [a, { running: false, action: null, target: null, phase: null, started_at: null, finished_at: null, error: null, result: null }]),
)

/** In use (managed or the image's), the image's, the newest known, and the running job. */
export async function agentCliStatus(projectRoot, agent, { withLatest = true } = {}) {
  known(agent)
  const bin = managedAgentBin(projectRoot, agent)
  const meta = bin ? readMeta(projectRoot, agent) : null
  const current = bin ? (await agentBinVersion(bin)) || meta?.version || null : IMAGE_VERSIONS[agent]
  // agy says which version is newest only by updating; Codex asks npm
  const latest = withLatest && agent === 'codex' ? await latestCodexVersion() : null
  return {
    agent,
    current,
    source: bin ? 'managed' : 'bundled',
    bundled: IMAGE_VERSIONS[agent],
    latest,
    update_available: Boolean(latest && current && latest !== current),
    self_updating: agent === 'agy',
    installed_at: meta?.installed_at || null,
    job: { ...jobs[agent] },
  }
}

/** The Codex package's standalone binary for this machine. */
function codexVendorBin(prefix) {
  const triple = process.arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl'
  const pkg = process.arch === 'arm64' ? 'codex-linux-arm64' : 'codex-linux-x64'
  const roots = [path.join(prefix, 'lib', 'node_modules', '@openai'), path.join(prefix, 'node_modules', '@openai')]
  for (const root of roots) {
    for (const base of [path.join(root, 'codex', 'node_modules', '@openai', pkg), path.join(root, pkg), path.join(root, 'codex')]) {
      const bin = path.join(base, 'vendor', triple, 'bin', 'codex')
      if (fs.existsSync(bin)) return bin
      const older = path.join(base, 'vendor', triple, 'codex', 'codex')
      if (fs.existsSync(older)) return older
    }
  }
  return null
}

async function installCodex(next, version) {
  const prefix = path.join(next, 'npm')
  fs.mkdirSync(prefix, { recursive: true, mode: 0o755 })
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-npm-cache-'))
  try {
    await run(
      'npm',
      ['install', '--global', '--prefix', prefix, '--cache', cache, '--no-fund', '--no-audit', '--no-update-notifier', `${CODEX_PACKAGE}@${version}`],
      { timeout: INSTALL_TIMEOUT_MS },
    )
  } finally {
    fs.rmSync(cache, { recursive: true, force: true })
  }
  const vendor = codexVendorBin(prefix)
  if (!vendor) throw new Error('npm 包里找不到这个架构的 codex 程序')
  fs.copyFileSync(vendor, binIn(next, 'codex'))
  fs.chmodSync(binIn(next, 'codex'), 0o755)
  fs.rmSync(prefix, { recursive: true, force: true })
}

async function downloadAgy(dest) {
  const rel = AGY_RELEASES[process.arch === 'arm64' ? 'arm64' : 'x64']
  const res = await fetch(rel.url, { signal: AbortSignal.timeout(INSTALL_TIMEOUT_MS) })
  if (!res.ok) throw new Error(`下载 agy 失败：HTTP ${res.status}`)
  const data = Buffer.from(await res.arrayBuffer())
  if (crypto.createHash('sha512').update(data).digest('hex') !== rel.sha512) throw new Error('下载的 agy 校验和不对，已放弃')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-agy-'))
  try {
    fs.writeFileSync(path.join(tmp, 'agy.tgz'), data)
    await run('tar', ['-xzf', path.join(tmp, 'agy.tgz'), '-C', tmp, 'antigravity'])
    fs.copyFileSync(path.join(tmp, 'antigravity'), dest)
    fs.chmodSync(dest, 0o755)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

async function installAgy(projectRoot, next) {
  const bin = binIn(next, 'agy')
  const current = managedAgentBin(projectRoot, 'agy')
  if (current) {
    fs.copyFileSync(current, bin)
    fs.chmodSync(bin, 0o755)
  } else {
    await downloadAgy(bin)
  }
  // agy replaces its own file with the newest release (or says it is newest)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-agy-home-'))
  try {
    const env = { ...process.env, HOME: home }
    delete env.AGY_CLI_DISABLE_AUTO_UPDATE
    await run(bin, ['update'], { timeout: INSTALL_TIMEOUT_MS, env })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}

/**
 * Installs in the background ('latest' or x.y.z for Codex; agy always takes its
 * newest). false: an update of this CLI is already running. `onInstalled(bin)`
 * runs after the switch (stage the binary into slot-guest-bin).
 */
export function startAgentCliUpdate(projectRoot, agent, { version = 'latest', onInstalled } = {}) {
  known(agent)
  const job = jobs[agent]
  if (job.running) return false
  const target = String(version || 'latest').trim()
  if (target !== 'latest' && !VERSION_RE.test(target)) throw new Error('版本号格式不对，例如 0.173.0')
  Object.assign(job, {
    running: true,
    action: 'update',
    target,
    phase: 'resolving',
    started_at: new Date().toISOString(),
    finished_at: null,
    error: null,
    result: null,
  })
  const root = agentCliRoot(projectRoot, agent)
  const next = `${root}.next`
  const prev = `${root}.prev`
  ;(async () => {
    const from = (await agentCliStatus(projectRoot, agent, { withLatest: false })).current
    fs.rmSync(next, { recursive: true, force: true })
    fs.mkdirSync(next, { recursive: true, mode: 0o755 })
    job.phase = 'installing'
    if (agent === 'codex') {
      const resolved = target === 'latest' ? await latestCodexVersion() : target
      if (!resolved) throw new Error('查不到 npm 上的最新版本（registry 不可达）')
      job.target = resolved
      await installCodex(next, resolved)
    } else {
      await installAgy(projectRoot, next)
    }
    job.phase = 'verifying'
    const got = await agentBinVersion(binIn(next, agent))
    if (!got) throw new Error(`新版本装好后 \`${agent} --version\` 跑不起来，已放弃切换`)
    job.target = got
    job.phase = 'switching'
    fs.rmSync(prev, { recursive: true, force: true })
    if (fs.existsSync(root)) fs.renameSync(root, prev)
    fs.renameSync(next, root)
    fs.rmSync(prev, { recursive: true, force: true })
    fs.writeFileSync(metaPath(projectRoot, agent), `${JSON.stringify({ version: got, installed_at: new Date().toISOString() }, null, 2)}\n`)
    await onInstalled?.(binIn(root, agent))
    job.result = { from, to: got }
  })()
    .catch((err) => {
      job.error = String(err?.message || err)
      fs.rmSync(next, { recursive: true, force: true })
    })
    .finally(() => {
      job.running = false
      job.phase = null
      job.finished_at = new Date().toISOString()
    })
  return true
}

/** Back to the image's own version: drop the managed copy, then unstage it. */
export async function resetAgentCli(projectRoot, agent, { onInstalled } = {}) {
  known(agent)
  const job = jobs[agent]
  if (job.running) return false
  const from = (await agentCliStatus(projectRoot, agent, { withLatest: false })).current
  fs.rmSync(agentCliRoot(projectRoot, agent), { recursive: true, force: true })
  fs.rmSync(metaPath(projectRoot, agent), { force: true })
  await onInstalled?.(null)
  Object.assign(job, { action: 'reset', target: IMAGE_VERSIONS[agent], error: null, result: { from, to: IMAGE_VERSIONS[agent] }, finished_at: new Date().toISOString() })
  return true
}
