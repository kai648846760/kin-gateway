/**
 * Control-plane version, changelog, and GitHub release check.
 * Host install/update lives in install.sh (repo root). The panel's 「立即更新」
 * writes data/upgrade/request.json; the host's kin-gateway-upgrade.path unit
 * (installed by install.sh) runs `install.sh update` and writes status.json.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MODULE_PROJECT = path.resolve(__dirname, '..', '..', '..')

/**
 * Release source. Empty by default: the 2.0 line has no public repository or
 * release feed yet, so the update check reports `disabled` and no upgrade
 * command is offered. Set KIN_GITHUB_REPO=owner/name to turn it on.
 */
export function releaseRepo() {
  return String(process.env.KIN_GITHUB_REPO || '').trim()
}

export function installScriptUrl(repo = releaseRepo()) {
  return repo ? `https://raw.githubusercontent.com/${repo}/main/install.sh` : ''
}

const DEFAULT_CACHE_MS = 5 * 60 * 1000
const GITHUB_TIMEOUT_MS = 8000
const releaseCache = { at: 0, value: null, error: null }

export function projectRoot(explicit) {
  return explicit || process.env.KIN_PROJECT_ROOT || process.env.KIN_HOST_ROOT || MODULE_PROJECT
}

export function readLocalVersion(root = projectRoot()) {
  const candidates = [
    path.join(root, 'VERSION'),
    path.join(MODULE_PROJECT, 'VERSION'),
    path.join(root, 'package.json'),
    path.join(MODULE_PROJECT, 'package.json'),
  ]
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue
      const raw = fs.readFileSync(file, 'utf8')
      if (file.endsWith('package.json')) {
        const ver = JSON.parse(raw).version
        if (ver) return normalizeVersion(ver) || '0.0.0'
        continue
      }
      const ver = raw.trim()
      if (ver) return ver
    } catch {
      // try next
    }
  }
  return '0.0.0'
}

const ARCH_ALIASES = Object.freeze({ amd64: 'amd64', x86_64: 'amd64', x64: 'amd64', arm64: 'arm64', aarch64: 'arm64' })
const RELEASE_TAG_RE = /^v?(\d+\.\d+\.\d+)(?:-(amd64|x86_64|arm64|aarch64))?$/i

/** Docker architecture name for uname / Node / Docker spellings; '' when unsupported. */
export function normalizeArch(value) {
  return (
    ARCH_ALIASES[
      String(value || '')
        .trim()
        .toLowerCase()
    ] || ''
  )
}

/** `v1.2.3`, `1.2.3-arm64`, `v1.2.3-aarch64` → { version, tag, arch }; arch is '' without a suffix. */
export function parseReleaseTag(value) {
  const m = String(value || '')
    .trim()
    .match(RELEASE_TAG_RE)
  if (!m) return null
  return { version: m[1], tag: `v${m[1]}`, arch: m[2] ? normalizeArch(m[2]) : '' }
}

export function normalizeVersion(value) {
  return parseReleaseTag(value)?.version || ''
}

export function normalizeTag(value) {
  return parseReleaseTag(value)?.tag || ''
}

export function isReleaseTag(value) {
  return /^v\d+\.\d+\.\d+$/.test(String(value || '').trim())
}

/**
 * Control-plane image tag for a release on this architecture. amd64 keeps the
 * bare tag (a manifest list, so existing installs keep working); arm64 pins
 * its single-arch image so a host-wide DOCKER_DEFAULT_PLATFORM cannot swap it.
 */
export function imageTagFor(tag, arch = process.arch) {
  const parsed = parseReleaseTag(tag)
  const target = normalizeArch(arch)
  if (!parsed || !target) return ''
  return target === 'arm64' ? `${parsed.tag}-arm64` : parsed.tag
}

export function compareSemver(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return 1
    if (pa[i] < pb[i]) return -1
  }
  return 0
}

function parseSemver(value) {
  const n = normalizeVersion(value)
  const parts = n.split('.').map((x) => Number.parseInt(x, 10))
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0]
}

function bulletsOf(body) {
  return String(body || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '))
    .map((line) => line.slice(2).trim())
}

function firstParagraph(body) {
  const block = String(body || '')
    .split(/\n\s*\n/)[0]
    ?.trim()
  if (!block) return ''
  if (block.startsWith('- ')) return ''
  return block
    .split('\n')
    .filter((line) => !line.trim().startsWith('- '))
    .join('\n')
    .trim()
}

export function parseChangelog(markdown) {
  const text = String(markdown || '').replace(/\r\n/g, '\n')
  const parts = text.split(/^## /m).slice(1)
  const entries = []
  for (const part of parts) {
    const nl = part.indexOf('\n')
    const heading = (nl === -1 ? part : part.slice(0, nl)).trim()
    const body = (nl === -1 ? '' : part.slice(nl + 1)).trim()
    if (/^unreleased$/i.test(heading)) {
      entries.push({
        version: 'unreleased',
        tag: null,
        date: null,
        heading,
        title: firstParagraph(body),
        body,
        bullets: bulletsOf(body),
        needs_wrap_cli_sync: /wrap-cli\/sync/i.test(body),
      })
      continue
    }
    const m = heading.match(/^v?(\d+\.\d+\.\d+)\s*[—–-]\s*(\d{4}-\d{2}-\d{2})?/)
    if (!m) continue
    entries.push({
      version: m[1],
      tag: `v${m[1]}`,
      date: m[2] || null,
      heading,
      title: firstParagraph(body),
      body,
      bullets: bulletsOf(body),
      needs_wrap_cli_sync: /wrap-cli\/sync/i.test(body),
    })
  }
  return entries
}

export function loadChangelog(root = projectRoot()) {
  const candidates = [path.join(root, 'CHANGELOG.md'), path.join(MODULE_PROJECT, 'CHANGELOG.md')]
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue
      return parseChangelog(fs.readFileSync(file, 'utf8'))
    } catch {
      // try next
    }
  }
  return []
}

export function changelogSince(entries, currentVersion) {
  const current = normalizeVersion(currentVersion)
  return (entries || []).filter((entry) => {
    if (!entry?.version || entry.version === 'unreleased') return false
    return compareSemver(entry.version, current) > 0
  })
}

const DEFAULT_INSTALL_DIR = '/opt/kin-gateway'

/**
 * Host command that runs the release's install.sh straight from GitHub, so the
 * update logic is always the newest (the copy in the install dir is whatever the
 * installed version shipped). `--dir` only when the install is not in the default place.
 */
export function hostScriptCommand(action, { target = '', root } = {}) {
  const repo = releaseRepo()
  if (!repo) return ''
  const tag = normalizeTag(target)
  const dir = hostInstallDir(root)
  const args = [action]
  if (tag) args.push('--version', tag)
  if (dir && dir !== DEFAULT_INSTALL_DIR) args.push('--dir', /^[\w./-]+$/.test(dir) ? dir : `'${dir.replace(/'/g, `'\\''`)}'`)
  return `curl -fsSL ${installScriptUrl(repo)} | sudo bash -s -- ${args.join(' ')}`
}

export function upgradeCommand(target, root) {
  return hostScriptCommand('update', { target, root })
}

/** Install dir as seen on the host (the container mounts it at the same path by default). */
export function hostInstallDir(root) {
  return String(process.env.KIN_HOST_ROOT || '').trim() || projectRoot(root)
}

export function defaultUpgradeCommand() {
  return upgradeCommand()
}

export function githubApiHeaders(accept = 'application/vnd.github+json') {
  const headers = {
    Accept: accept,
    'User-Agent': 'kin-gateway-release-check',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  const token = process.env.GITHUB_TOKEN || process.env.KIN_GITHUB_TOKEN
  if (token) headers.Authorization = `Bearer ${token}`
  return headers
}

function githubHeaders() {
  return githubApiHeaders()
}

export function publicRelease(payload) {
  if (!payload || typeof payload !== 'object') return null
  const tag = payload.tag_name || payload.tag || ''
  const version = normalizeVersion(tag)
  if (!version) return null
  return {
    version,
    tag: normalizeTag(version),
    name: payload.name || `kin-gateway ${version}`,
    html_url: payload.html_url || (releaseRepo() ? `https://github.com/${releaseRepo()}/releases/tag/${normalizeTag(version)}` : ''),
    published_at: payload.published_at || payload.created_at || null,
    notes: String(payload.body || '').trim(),
  }
}

export async function fetchLatestRelease({
  fetchImpl = globalThis.fetch,
  now = Date.now,
  cacheMs = DEFAULT_CACHE_MS,
} = {}) {
  const ts = now()
  if (releaseCache.value && !releaseCache.error && ts - releaseCache.at < cacheMs) {
    return { release: releaseCache.value, error: null, cached: true }
  }
  if (!releaseRepo()) return { release: null, error: null, cached: false, disabled: true }
  if (!fetchImpl) {
    releaseCache.at = 0
    releaseCache.error = 'fetch_unavailable'
    return { release: releaseCache.value, error: 'fetch_unavailable', cached: false }
  }
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${releaseRepo()}/releases/latest`, {
      headers: githubHeaders(),
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    })
    if (!res.ok) {
      const error = `github_http_${res.status}`
      releaseCache.at = 0
      releaseCache.error = error
      return { release: releaseCache.value, error, cached: false }
    }
    const release = publicRelease(await res.json())
    if (!release) {
      const error = 'github_empty'
      releaseCache.at = 0
      releaseCache.error = error
      return { release: releaseCache.value, error, cached: false }
    }
    releaseCache.at = ts
    releaseCache.value = release
    releaseCache.error = null
    return { release, error: null, cached: false }
  } catch (err) {
    const error = String(err?.message || err || 'github_unreachable')
    releaseCache.at = 0
    releaseCache.error = error
    return { release: releaseCache.value, error, cached: false }
  }
}

export function clearReleaseCache() {
  releaseCache.at = 0
  releaseCache.value = null
  releaseCache.error = null
}

export async function buildUpdateStatus({ projectRoot: root, currentVersion, upgrade, fetchImpl, now, cacheMs } = {}) {
  const project = projectRoot(root)
  const current = currentVersion || readLocalVersion(project)
  const entries = loadChangelog(project)
  const remote = await fetchLatestRelease({ fetchImpl, now, cacheMs })
  if (remote.disabled) {
    return {
      current,
      current_tag: normalizeTag(current),
      latest: null,
      latest_tag: null,
      update_available: null,
      check_status: 'disabled',
      html_url: '',
      published_at: null,
      name: null,
      notes: '',
      changelog: [],
      needs_wrap_cli_sync: false,
      upgrade_command: '',
      check_command: '',
      repo: '',
      source_error: null,
      ...(upgrade ? { upgrade } : {}),
    }
  }
  const latest = remote.error ? null : remote.release?.version || null
  const newer = changelogSince(entries, current)
  const updateAvailable = latest ? compareSemver(latest, current) > 0 : null
  const needsWrap = newer.some((entry) => entry.needs_wrap_cli_sync)
  return {
    current,
    current_tag: normalizeTag(current),
    latest,
    latest_tag: latest ? normalizeTag(latest) : null,
    update_available: updateAvailable,
    check_status: latest ? 'ok' : 'failed',
    html_url: remote.release?.html_url || `https://github.com/${releaseRepo()}/releases`,
    published_at: remote.release?.published_at || null,
    name: remote.release?.name || null,
    notes: remote.release?.notes || newer[0]?.title || '',
    changelog: newer,
    needs_wrap_cli_sync: needsWrap,
    upgrade_command: upgradeCommand(updateAvailable ? latest : '', root),
    check_command: hostScriptCommand('check', { root }),
    repo: releaseRepo(),
    source_error: remote.error,
    ...(upgrade ? { upgrade } : {}),
  }
}

function upgradeDir(root) {
  return path.join(projectRoot(root), 'data', 'upgrade')
}

/** The host update agent (install.sh's systemd path unit) is installed. */
export function upgradeAgentInstalled(root) {
  return fs.existsSync(path.join(upgradeDir(root), 'agent'))
}

/** Last update the host agent ran: { state, message, version, at } or null. */
export async function readHostUpgradeStatus({ projectRoot: root } = {}) {
  const dir = upgradeDir(root)
  let status = null
  try {
    status = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8'))
  } catch {}
  const pending = fs.existsSync(path.join(dir, 'request.json'))
  if (!status && !pending) return null
  const state = pending ? 'queued' : String(status?.state || 'idle')
  return {
    state,
    message: status?.message || '',
    version: status?.version || null,
    at: status?.at || null,
    log_command: `tail -n 100 ${path.join(projectRoot(root), 'data', 'upgrade', 'upgrade.log')}`,
  }
}

/** Ask the host agent to update. Never runs anything itself. */
export async function startHostUpgrade({
  projectRoot: root,
  currentVersion,
  confirm = false,
  version,
  fetchImpl,
  now,
} = {}) {
  if (!releaseRepo()) {
    return {
      status: 409,
      error: { message: '未配置更新地址，无法在线升级', code: 'release_source_unset' },
    }
  }
  const requested = version != null && String(version).trim() !== '' ? parseReleaseTag(version) : null
  if (version != null && String(version).trim() !== '' && !requested) {
    return { status: 400, error: { message: '无效版本', code: 'invalid_version' } }
  }
  const status = await buildUpdateStatus({ projectRoot: root, currentVersion, fetchImpl, now })
  if (!requested && status.source_error) {
    return { status: 502, error: { message: '无法检查最新版本，请稍后重试', code: 'release_check_failed' } }
  }
  const target = requested ? requested.tag : status.latest_tag
  if (!isReleaseTag(target)) return { status: 400, error: { message: '无效版本', code: 'invalid_version' } }
  const command = upgradeCommand(target, root)
  if (!confirm) return { status: 200, data: { ...status, started: false, target, command } }
  if (!status.update_available && !version) {
    return { status: 200, data: { ...status, started: false, target, command, message: 'already_latest' } }
  }
  if (!upgradeAgentInstalled(root)) {
    return {
      status: 409,
      error: {
        message: '宿主机没有安装自动更新服务，请在服务器上执行更新命令',
        code: 'host_upgrade_required',
        command,
        target,
      },
      data: { ...status, started: false, target, command },
    }
  }
  const previous = await readHostUpgradeStatus({ projectRoot: root })
  if (previous && (previous.state === 'running' || previous.state === 'queued')) {
    return {
      status: 409,
      error: { message: '控制面更新正在进行', code: 'upgrade_in_progress' },
      data: { ...status, started: false, target, command, upgrade: previous },
    }
  }
  try {
    const dir = upgradeDir(root)
    fs.mkdirSync(dir, { recursive: true })
    const tmp = path.join(dir, `.request-${process.pid}.json`)
    fs.writeFileSync(tmp, JSON.stringify({ version: target, at: new Date().toISOString() }) + '\n')
    fs.renameSync(tmp, path.join(dir, 'request.json'))
  } catch {
    return {
      status: 502,
      error: { message: '无法提交更新请求，请检查数据目录权限', code: 'upgrade_start_failed' },
      data: { ...status, started: false, target, command },
    }
  }
  return {
    status: 202,
    data: {
      ...status,
      started: true,
      target,
      command,
      message: 'upgrade_started',
      upgrade: { state: 'queued', target, message: '', log_command: `tail -n 100 ${path.join(projectRoot(root), 'data', 'upgrade', 'upgrade.log')}` },
    },
  }
}
