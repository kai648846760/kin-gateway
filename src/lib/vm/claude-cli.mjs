/**
 * 槽位内 Claude Code CLI 的版本管理。
 *
 * 镜像里自带一个 claude（Dockerfile 固定版本，`KIN_CLAUDE_BIN`）。面板「更新 Claude Code CLI」
 * 用 npm 把指定版本装到 data/cli/claude-code（数据目录，重建容器 / 升级网关都保留），
 * 装好并能跑 `--version` 才切换；之后槽位的 /usr/local/bin/claude 由 slot-guest-bin 指过去。
 *
 * - 安装在临时前缀里进行，校验通过后整目录 rename 替换，失败不影响正在用的版本。
 * - slot-guest-bin 用 rename 换文件：正在跑的 CLI 进程继续用旧 inode，新请求起的 CLI 用新版本，
 *   不需要重启槽位。
 * - 「恢复内置版本」删掉 data/cli/claude-code，回到镜像自带的二进制。
 * - 集群远端节点的槽位用节点自己的 claude，不在这里管。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'

export const CLAUDE_CODE_PACKAGE = '@anthropic-ai/claude-code'
const BUNDLED_CLAUDE_BIN = process.env.KIN_CLAUDE_BIN || '/usr/local/bin/claude'
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const INSTALL_TIMEOUT_MS = 10 * 60_000

export function managedCliRoot(projectRoot) {
  return path.join(projectRoot, 'data', 'cli', 'claude-code')
}

function managedBinIn(prefix) {
  return path.join(prefix, 'bin', 'claude')
}

function metaPath(projectRoot) {
  return path.join(projectRoot, 'data', 'cli', 'claude-code.json')
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

/** 槽位实际使用的 claude：data 里装过就用它，否则用镜像自带的。 */
export function resolveClaudeBin(projectRoot) {
  if (projectRoot) {
    const managed = managedBinIn(managedCliRoot(projectRoot))
    if (isFile(managed)) return managed
  }
  return BUNDLED_CLAUDE_BIN
}

export function bundledClaudeBin() {
  return BUNDLED_CLAUDE_BIN
}

function run(cmd, args, { timeout = 30_000, env } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { timeout, maxBuffer: 8 * 1024 * 1024, env: env || process.env },
      (err, stdout, stderr) => {
        if (err) {
          const tail = String(stderr || stdout || err.message || '')
            .trim()
            .split('\n')
            .slice(-6)
            .join('\n')
          reject(new Error(tail || String(err.message || err)))
          return
        }
        resolve(String(stdout || '').trim())
      },
    )
  })
}

/** `claude --version` → "2.1.330"；跑不起来返回 null。 */
export async function claudeBinVersion(bin) {
  if (!bin || !isFile(bin)) return null
  try {
    const out = await run(bin, ['--version'], {
      timeout: 20_000,
      env: { ...process.env, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    })
    return /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(out)?.[1] || null
  } catch {
    return null
  }
}

/** npm registry 上的最新版本；网络不通返回 null。 */
export async function latestClaudeVersion() {
  try {
    const out = await run('npm', ['view', CLAUDE_CODE_PACKAGE, 'version', '--no-update-notifier'], { timeout: 25_000 })
    const v = out.split('\n').pop()?.trim() || ''
    return VERSION_RE.test(v) ? v : null
  } catch {
    return null
  }
}

function readMeta(projectRoot) {
  try {
    return JSON.parse(fs.readFileSync(metaPath(projectRoot), 'utf8'))
  } catch {
    return null
  }
}

/** 进程内单例任务：同一时间只跑一次安装。 */
const job = {
  running: false,
  action: null,
  target: null,
  phase: null,
  started_at: null,
  finished_at: null,
  error: null,
  result: null,
}

function jobView() {
  return { ...job }
}

/**
 * 当前状态：槽位在用的版本 / 来源、镜像自带版本、npm 最新版本、进行中的任务。
 * `withLatest=false` 时不查 registry（轮询任务进度用）。
 */
export async function claudeCliStatus(projectRoot, { withLatest = true } = {}) {
  const bin = resolveClaudeBin(projectRoot)
  const managed = bin !== BUNDLED_CLAUDE_BIN
  const [current, bundled, latest] = await Promise.all([
    claudeBinVersion(bin),
    managed ? claudeBinVersion(BUNDLED_CLAUDE_BIN) : null,
    withLatest ? latestClaudeVersion() : null,
  ])
  const meta = managed ? readMeta(projectRoot) : null
  return {
    current,
    source: managed ? 'managed' : 'bundled',
    bundled: managed ? bundled : current,
    latest,
    update_available: Boolean(latest && current && latest !== current),
    installed_at: meta?.installed_at || null,
    job: jobView(),
  }
}

async function installInto(prefix, version) {
  fs.rmSync(prefix, { recursive: true, force: true })
  fs.mkdirSync(prefix, { recursive: true, mode: 0o755 })
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-npm-cache-'))
  try {
    await run(
      'npm',
      [
        'install',
        '--global',
        '--prefix',
        prefix,
        '--cache',
        cache,
        '--no-fund',
        '--no-audit',
        '--no-update-notifier',
        `${CLAUDE_CODE_PACKAGE}@${version}`,
      ],
      { timeout: INSTALL_TIMEOUT_MS },
    )
  } finally {
    fs.rmSync(cache, { recursive: true, force: true })
  }
}

/**
 * 后台安装指定版本（'latest' 或 x.y.z）。返回 false 表示已有任务在跑。
 * `onInstalled(bin)` 在切换完成后调用（重新暂存 slot-guest-bin）。
 */
export function startClaudeCliUpdate(projectRoot, { version = 'latest', onInstalled } = {}) {
  if (job.running) return false
  const target = String(version || 'latest').trim()
  if (target !== 'latest' && !VERSION_RE.test(target)) throw new Error('版本号格式不对，例如 2.1.332')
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
  const root = managedCliRoot(projectRoot)
  const next = `${root}.next`
  const prev = `${root}.prev`
  ;(async () => {
    const from = await claudeBinVersion(resolveClaudeBin(projectRoot))
    const resolved = target === 'latest' ? await latestClaudeVersion() : target
    if (!resolved) throw new Error('查不到 npm 上的最新版本（registry 不可达）')
    job.target = resolved
    job.phase = 'installing'
    await installInto(next, resolved)
    job.phase = 'verifying'
    const got = await claudeBinVersion(managedBinIn(next))
    if (!got) throw new Error('新版本装好后 `claude --version` 跑不起来，已放弃切换')
    job.phase = 'switching'
    fs.rmSync(prev, { recursive: true, force: true })
    if (fs.existsSync(root)) fs.renameSync(root, prev)
    fs.renameSync(next, root)
    fs.rmSync(prev, { recursive: true, force: true })
    fs.writeFileSync(
      metaPath(projectRoot),
      `${JSON.stringify({ version: got, installed_at: new Date().toISOString() }, null, 2)}\n`,
    )
    await onInstalled?.(managedBinIn(root))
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

/** 恢复镜像自带的版本：删掉 data 里装的那份，再重新暂存。 */
export async function resetClaudeCli(projectRoot, { onInstalled } = {}) {
  if (job.running) return false
  const from = await claudeBinVersion(resolveClaudeBin(projectRoot))
  fs.rmSync(managedCliRoot(projectRoot), { recursive: true, force: true })
  fs.rmSync(metaPath(projectRoot), { force: true })
  await onInstalled?.(BUNDLED_CLAUDE_BIN)
  const to = await claudeBinVersion(BUNDLED_CLAUDE_BIN)
  Object.assign(job, {
    action: 'reset',
    target: to,
    error: null,
    result: { from, to },
    finished_at: new Date().toISOString(),
  })
  return true
}
