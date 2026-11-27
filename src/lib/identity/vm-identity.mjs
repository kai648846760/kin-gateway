/**
 * VM slot metadata used to seed the native Claude CLI.
 * The CLI process, not the gateway, owns outbound identity and transport.
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { atomicWriteJson, writeJsonIfChanged } from '../vm/vm-file.mjs'
import { readSlotCredentialIdentity } from '../oauth/oauth-credentials.mjs'
import { buildSlotSettingsEnv } from '../protocol/seed-policy.mjs'
import { buildKinSeedJson } from './workstation-profile.mjs'
import { isHexDeviceId } from './workstation-fingerprint.mjs'

export function readJsonSafe(p, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return fallback
  }
}

/** Version metadata is owned by the native CLI, not synthesized by the gateway. */
export const OFFICIAL_CLI_VERSION = 'native'

export function formatMetadataUserId({ deviceId, accountUuid, sessionId }) {
  // Slot metadata only; the native CLI assembles the provider request.
  return JSON.stringify({
    device_id: deviceId || '',
    account_uuid: accountUuid || '',
    session_id: sessionId || '',
  })
}

function sha256Hex(s) {
  return crypto
    .createHash('sha256')
    .update(String(s || ''))
    .digest('hex')
}

/** 64-hex (generated or official machineID) goes out as-is. Legacy UUID stays hashed. */
export function outboundDeviceId(raw, fallback = 'kin-vm') {
  const s = String(raw || '').trim()
  if (isHexDeviceId(s)) return s
  return sha256Hex(s || fallback)
}

export function loadVmIdentity(exec = {}) {
  const home = exec.homeDir || ''
  const claudeDir = path.join(home, '.claude')
  const settings = readJsonSafe(path.join(claudeDir, 'settings.json'), {}) || {}
  const homeClaude = readJsonSafe(path.join(home, '.claude.json'), {}) || {}
  const dirClaude = readJsonSafe(path.join(claudeDir, '.claude.json'), {}) || {}
  const claudeJson = { ...dirClaude, ...homeClaude }
  const fp = exec.vm?.fingerprint || {}
  const oauth = exec.oauth || {}
  const seed = exec.seedPolicy || {}

  const timezone = fp.timezone || exec.timezone || 'UTC'
  const locale = fp.locale || exec.locale || 'en_US.UTF-8'
  // Slot fingerprint is the only device source. Leftover ~/.claude.json
  // machineID is never used by the gateway.
  const deviceId = outboundDeviceId(fp.device_id, exec.vmId || 'kin-vm')
  const sessionId = fp.session_id || crypto.randomUUID()
  const slotCred = readSlotCredentialIdentity(home)
  // Slot worker credentials.json is the only credential location.
  // Do not take account identity from leftover .claude.json / client inbound.
  const accountUuid = slotCred?.account_uuid || oauth.account_uuid || ''
  const orgUuid = slotCred?.org_uuid || oauth.org_uuid || ''
  // Credential email only — never leftover ~/.claude.json or inbound caller.
  const email = slotCred?.email || oauth.email || null
  // The native CLI decides its actual version and wire identity at runtime.
  const cliVersion = OFFICIAL_CLI_VERSION

  // Do not merge leftover settings.env — old scripts (kill-switch /
  // ANTHROPIC_BASE_URL) would win over the current seed contract.
  const env = buildSlotSettingsEnv(seed, {
    timezone,
    locale,
    extra: seed.settings_json_override?.env,
  })

  const settingsOut = {
    ...(seed.settings_json_override && typeof seed.settings_json_override === 'object'
      ? seed.settings_json_override
      : {}),
    env,
    theme: seed.theme || settings.theme || 'dark',
    autoUpdates: false,
    grove_enabled: false,
  }

  return {
    vmId: exec.vmId || null,
    cliVersion,
    timezone,
    locale,
    kernel: fp.kernel_release || exec.kernel || null,
    email,
    accountUuid,
    orgUuid,
    deviceId,
    sessionId,
    machineId: deviceId,
    userId: claudeJson.userID || null,
    displayName: claudeJson.oauthAccount?.displayName || null,
    settings: settingsOut,
    metadataUserId: formatMetadataUserId({ deviceId, accountUuid, sessionId }),
    // Kept for panel/telemetry compatibility; the value is intentionally empty.
    userAgent: null,
    fingerprint: {
      device_id: fp.device_id || deviceId,
      session_id: sessionId,
      locale,
      timezone,
      os_pretty: fp.os_pretty || exec.osPretty || null,
      kernel_release: fp.kernel_release || exec.kernel || null,
    },
  }
}

export function persistVmSettings(exec, identity) {
  if (!exec?.homeDir || !identity) return { wrote: false }
  const claudeDir = path.join(exec.homeDir, '.claude')
  fs.mkdirSync(claudeDir, { recursive: true })
  // Only settings.json affects CLI behavior — skip rewrite when unchanged (T7).
  const wrote = writeJsonIfChanged(path.join(claudeDir, 'settings.json'), identity.settings)
  // Descriptive sidecars carry timestamps; write atomically only when settings changed
  // to avoid per-request churn.
  if (wrote) {
    atomicWriteJson(path.join(claudeDir, 'kin-identity.json'), {
      vm_id: identity.vmId,
      cli_version: identity.cliVersion,
      timezone: identity.timezone,
      locale: identity.locale,
      kernel: identity.kernel,
      account_uuid: identity.accountUuid,
      org_uuid: identity.orgUuid,
      device_id: identity.deviceId,
      session_id: identity.sessionId,
      written_at: new Date().toISOString(),
    })
    atomicWriteJson(
      path.join(claudeDir, 'kin-seed.json'),
      buildKinSeedJson(
        {
          id: identity.vmId,
          kernel: exec.vm?.kernel || null,
          timezone: identity.timezone,
          locale: identity.locale,
          fingerprint: exec.vm?.fingerprint || identity.fingerprint,
        },
        exec.seedPolicy || {},
        {
          cli_version: identity.cliVersion,
          timezone: identity.timezone,
          locale: identity.locale,
        },
      ),
    )
  }
  return { wrote }
}
