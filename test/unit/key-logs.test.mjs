import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ApiKeyStore } from '../../src/lib/admin/api-keys.mjs'
import { createDatabase } from '../../src/lib/db/database.mjs'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import {
  KEYLOGS_BAN_MS,
  KeyLogsGuard,
  clientIp,
  createKeyLogsHandler,
  createSessionSigner,
  ipGuardKey,
  isTrustedProxyIp,
} from '../../src/lib/admin/key-logs.mjs'
import { KeyPenaltyStore } from '../../src/lib/admin/key-penalty.mjs'
import { publicKeyLogRow } from '../../src/lib/db/repos/key-usage.mjs'

const MASTER = 'master-secret-for-key-logs-tests'
const NOW = Date.parse('2026-12-04T12:00:00.000Z')
const HOUR = 3600_000

function freshDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-key-logs-'))
  const db = createDatabase({ dbPath: path.join(dir, 'kin.db') })
  t.after(() => {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return db
}

function setup(t, { now = NOW } = {}) {
  const db = freshDb(t)
  const store = new ApiKeyStore({ db })
  const logs = new UsageLogsRepo(db)
  const clock = { now }
  const guard = new KeyLogsGuard({ db, now: () => clock.now })
  const keyPenalties = new KeyPenaltyStore({ db, now: () => clock.now })
  const events = []
  const handle = createKeyLogsHandler({
    json(res, status, body) {
      res.status = status
      res.body = body
    },
    apiKeyStore: store,
    keyPenalties,
    guard,
    isMasterKey: (token) => token === MASTER,
    secret: 'test-secret',
    getUsageLogs: () => logs,
    log: (event) => events.push(event),
    now: () => clock.now,
  })
  const call = async (method, pathAndQuery, { bearer = '', ip = '198.51.100.7', headers = {} } = {}) => {
    const req = {
      method,
      headers: { ...headers, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      socket: { remoteAddress: ip },
    }
    const res = {
      headers: {},
      setHeader(k, v) {
        this.headers[k.toLowerCase()] = v
      },
    }
    await handle(req, res, new URL(`http://localhost${pathAndQuery}`))
    return res
  }
  const login = async (key, opts) => call('POST', '/api/keylogs/session', { bearer: key, ...opts })
  return { db, store, logs, guard, keyPenalties, clock, call, login, events }
}

function addUser(store, id, { status = 'active' } = {}) {
  const at = new Date(NOW).toISOString()
  store.users.insert({
    id,
    username: id,
    password_hash: 'x',
    role: 'user',
    status,
    concurrency: 5,
    created_at: at,
    updated_at: at,
  })
}

let seq = 0
function seedLog(logs, rec) {
  seq += 1
  logs.insertSummary({
    id: `log_${String(seq).padStart(6, '0')}`,
    request_id: `req-${seq}`,
    created_at: new Date(NOW - 60_000).toISOString(),
    log_mode: 'normal',
    method: 'POST',
    path: '/v1/messages',
    protocol: 'anthropic.messages',
    status: 200,
    model: 'claude-sonnet-5',
    api_key_kind: 'managed',
    ...rec,
  })
}

// 不能出现在查询页任何响应里的东西：槽、账号、IP、所属用户、别的 Key、出口、会话、错误详情
const FORBIDDEN = [
  'vm-secret-slot',
  'acct-secret',
  '203.0.113.9',
  'u-owner',
  'key_other',
  'other-model-only',
  'socks5://',
  'sess-secret',
  'upstream said something internal',
  'req-',
]

function assertNoLeak(body) {
  const text = JSON.stringify(body)
  for (const s of FORBIDDEN) assert.ok(!text.includes(s), `response leaks ${s}`)
  for (const k of [
    'vm_id',
    'vmId',
    'account_id',
    'accountId',
    'user_id',
    'userId',
    'api_key_id',
    'keyId',
    'ip',
    'ip_address',
    'clientIp',
    'session_id',
    'sessionId',
    'error_message',
    'errorMessage',
    'request_id',
    'requestId',
    'endpoint',
    'path',
    'via',
  ]) {
    assert.ok(!text.includes(`"${k}"`), `response carries field ${k}`)
  }
}

test('client IP: headers only count when the peer is a local proxy; IPv6 bans a whole /64', () => {
  const req = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers })
  // 公网直连网关端口：伪造的转发头没用
  assert.equal(
    clientIp(req('198.51.100.7', { 'cf-connecting-ip': '1.1.1.1', 'x-forwarded-for': '1.1.1.1' })),
    '198.51.100.7',
  )
  // cloudflared 从本机转进来：Cloudflare 写的 CF-Connecting-IP 可信
  assert.equal(clientIp(req('127.0.0.1', { 'cf-connecting-ip': '203.0.113.50' })), '203.0.113.50')
  assert.equal(clientIp(req('::ffff:127.0.0.1', { 'cf-connecting-ip': '203.0.113.50' })), '203.0.113.50')
  // 反向代理：从右往左第一个不是内网的地址（客户端自己写的最左一段不算）
  assert.equal(clientIp(req('10.0.0.2', { 'x-forwarded-for': '1.1.1.1, 203.0.113.60, 10.0.0.9' })), '203.0.113.60')
  assert.equal(clientIp(req('127.0.0.1', { 'x-real-ip': '203.0.113.61' })), '203.0.113.61')
  assert.equal(clientIp(req('127.0.0.1')), '127.0.0.1')

  assert.equal(isTrustedProxyIp('100.100.12.34'), true, 'Tailscale CGNAT')
  assert.equal(isTrustedProxyIp('172.20.0.1'), true)
  assert.equal(isTrustedProxyIp('172.32.0.1'), false)
  assert.equal(isTrustedProxyIp('fd00::1'), true)
  assert.equal(isTrustedProxyIp('2001:db8::1'), false)

  assert.equal(ipGuardKey('203.0.113.5'), '203.0.113.5')
  assert.equal(ipGuardKey('2001:db8:1:2:aaaa::1'), '2001:db8:1:2::/64')
  assert.equal(ipGuardKey('2001:db8:1:2:bbbb:cccc:dddd:eeee'), '2001:db8:1:2::/64', 'same /64, same counter')
  assert.equal(ipGuardKey('2001:db8::1'), '2001:db8:0:0::/64')
  assert.equal(ipGuardKey(''), 'unknown')
})

test('guard: the third wrong key bans the IP for 24 hours; the count starts over afterwards', (t) => {
  const db = freshDb(t)
  let now = NOW
  const guard = new KeyLogsGuard({ db, now: () => now })
  const a = guard.fail('203.0.113.5')
  assert.deepEqual([a.fails, a.remaining, a.banned], [1, 2, false])
  const b = guard.fail('203.0.113.5')
  assert.deepEqual([b.fails, b.remaining, b.banned], [2, 1, false])
  assert.equal(guard.activeBan('203.0.113.5'), null)
  const c = guard.fail('203.0.113.5', { userAgent: 'curl/8' })
  assert.deepEqual([c.fails, c.remaining, c.banned], [3, 0, true])
  assert.equal(c.banned_until, new Date(NOW + KEYLOGS_BAN_MS).toISOString())
  assert.ok(guard.activeBan('203.0.113.5'))
  assert.equal(guard.activeBan('203.0.113.6'), null, 'only that IP')
  assert.equal(guard.list()[0].state, 'banned')

  now += KEYLOGS_BAN_MS + 1000
  assert.equal(guard.activeBan('203.0.113.5'), null, 'the ban runs out by itself')
  const fresh = guard.fail('203.0.113.5')
  assert.deepEqual([fresh.fails, fresh.banned], [1, false], 'a new 24 hour count')

  // 两次输错隔了一天多：不连着算
  guard.fail('203.0.113.7')
  now += 25 * HOUR
  assert.equal(guard.fail('203.0.113.7').fails, 1)

  // 管理员解封：计数也清掉
  guard.fail('203.0.113.8')
  guard.fail('203.0.113.8')
  guard.fail('203.0.113.8')
  assert.ok(guard.activeBan('203.0.113.8'))
  assert.equal(guard.unban('203.0.113.8'), true)
  assert.equal(guard.activeBan('203.0.113.8'), null)
  assert.equal(guard.fail('203.0.113.8').fails, 1)
  assert.equal(guard.unban('203.0.113.99'), false)
})

test('session: a real key gets a token; three wrong keys ban the IP from every keylogs endpoint', async (t) => {
  const { store, login, call, events } = setup(t)
  const rec = store.create({ name: 'client-a' })

  const ok = await login(rec.key)
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.equal(ok.headers['cache-control'], 'no-store')
  assert.match(ok.body.data.token, /^kl1\./)
  assert.equal(ok.body.data.key.name, 'client-a')
  assert.equal(ok.body.data.key.status, 'active')
  assert.match(ok.body.data.key.masked, /^sk-vm-[0-9a-f]{2}…[0-9a-f]{4}$/)
  assert.ok(!JSON.stringify(ok.body).includes(rec.key), 'never echoes the plaintext key')
  assert.ok(!ok.body.data.token.includes(rec.key))

  const w1 = await login('sk-vm-' + 'a'.repeat(40))
  assert.equal(w1.status, 401)
  assert.equal(w1.body.error.code, 'invalid_api_key')
  assert.equal(w1.body.error.details.remaining, 2)
  assert.match(w1.body.error.message, /再输错 2 次/)
  const w2 = await login('nope-nope-nope-nope')
  assert.equal(w2.body.error.details.remaining, 1)
  const w3 = await login('still-wrong-still-wrong')
  assert.equal(w3.status, 429)
  assert.equal(w3.body.error.code, 'keylogs_ip_banned')
  assert.match(w3.body.error.message, /2026-12-05 12:00:00 UTC 后解封/)
  assert.equal(events.filter((e) => e.event === 'keylogs-wrong-key').length, 3)

  // 封了之后：真 Key 也不行，已有凭证也不行
  const real = await login(rec.key)
  assert.equal(real.status, 429)
  const withToken = await call('GET', '/api/keylogs/me', { bearer: ok.body.data.token })
  assert.equal(withToken.status, 429)
  // 换个 IP 不受影响
  assert.equal((await login(rec.key, { ip: '198.51.100.8' })).status, 200)
  // 伪造转发头绕不过去（对端是公网地址）
  const spoofed = await login(rec.key, { headers: { 'cf-connecting-ip': '198.51.100.9' } })
  assert.equal(spoofed.status, 429)
})

test('session: empty input, the master key, disabled keys and disabled owners are refused without a strike', async (t) => {
  const { store, login, guard } = setup(t)
  addUser(store, 'u-gone', { status: 'disabled' })
  const off = store.create({ name: 'off' })
  store.update(off.id, { status: 'disabled' })
  const orphan = store.create({ name: 'orphan', user_id: 'u-gone' })

  assert.equal((await login('')).body.error.code, 'missing_api_key')
  assert.equal((await login(MASTER)).body.error.code, 'managed_key_required')
  const disabled = await login(off.key)
  assert.equal(disabled.status, 403)
  assert.equal(disabled.body.error.code, 'api_key_disabled')
  assert.equal((await login(orphan.key)).body.error.code, 'api_key_disabled')
  assert.equal(guard.repo.get('198.51.100.7'), null, 'none of these counted as a wrong key')
})

test('session: expired, exhausted and penalty-banned keys can still look; the view says why', async (t) => {
  const { store, login, keyPenalties } = setup(t)
  const expired = store.create({ name: 'old', expires_at: '2026-01-01T00:00:00.000Z' })
  assert.equal((await login(expired.key)).body.data.key.status, 'expired')

  const spent = store.create({ name: 'spent', quota: 1 })
  store.recordUsage(spent.id, { total_cost: 2 })
  assert.equal(store.getById(spent.id).status, 'quota_exhausted')
  const spentView = (await login(spent.key)).body.data.key
  assert.equal(spentView.status, 'quota_exhausted')
  assert.ok(!('quota' in spentView) && !('quota_used' in spentView), 'no quota numbers on this page')

  const banned = store.create({ name: 'banned' })
  keyPenalties.saveConfig({
    rules: [{ id: 'cc', enabled: true, codes: ['claude_code_only'], threshold: 1, ban_steps: [60] }],
  })
  keyPenalties.observe({ api_key_kind: 'managed', api_key_id: banned.id, error_code: 'claude_code_only' })
  const view = (await login(banned.key)).body.data.key
  assert.equal(view.status, 'banned')
  assert.equal(view.banned_until, new Date(NOW + HOUR).toISOString())
  assert.match(view.ban_reason, /claude_code_only/)
})

test('token: signed, expires after 12 hours, dies with the key, a disabled key or a forged id', async (t) => {
  const { store, login, call, clock } = setup(t)
  const rec = store.create({ name: 'client-a' })
  const other = store.create({ name: 'client-b' })
  const { token } = (await login(rec.key)).body.data

  const me = await call('GET', '/api/keylogs/me', { bearer: token })
  assert.equal(me.status, 200)
  assert.equal(me.body.data.key.name, 'client-a')

  // 把凭证里的 key_id 换成别的 Key：签名对不上
  const parts = token.split('.')
  parts[1] = Buffer.from(other.id).toString('base64url')
  const forged = await call('GET', '/api/keylogs/me', { bearer: parts.join('.') })
  assert.equal(forged.status, 401)
  assert.equal(forged.body.error.code, 'keylogs_session_invalid')
  // 拿 API Key 本身当凭证：不认
  assert.equal((await call('GET', '/api/keylogs/me', { bearer: rec.key })).status, 401)
  assert.equal((await call('GET', '/api/keylogs/me')).status, 401)

  // 凭证接口的失败不计输错：不会因为页面自动刷新把自己的 IP 封掉
  for (let i = 0; i < 5; i++) await call('GET', '/api/keylogs/logs', { bearer: 'kl1.bad.token.sig' })
  assert.equal((await login(rec.key)).status, 200)

  // 另一个进程（同一密钥）签的凭证也认
  const signer = createSessionSigner('test-secret')
  assert.ok(signer.check(signer.parse(token, NOW), store.getById(rec.id)))
  assert.equal(createSessionSigner('other-secret').check(signer.parse(token, NOW), store.getById(rec.id)), false)

  store.update(rec.id, { status: 'disabled' })
  assert.equal((await call('GET', '/api/keylogs/me', { bearer: token })).body.error.code, 'api_key_disabled')
  store.update(rec.id, { status: 'active' })
  assert.equal((await call('GET', '/api/keylogs/me', { bearer: token })).status, 200)

  // 所属用户被停用：已发的凭证跟着失效
  addUser(store, 'u-later')
  const owned = store.create({ name: 'owned', user_id: 'u-later' })
  const ownedToken = (await login(owned.key)).body.data.token
  assert.equal((await call('GET', '/api/keylogs/me', { bearer: ownedToken })).status, 200)
  const u = store.users.getById('u-later')
  store.users.update({ ...u, enabled: false })
  assert.equal((await call('GET', '/api/keylogs/me', { bearer: ownedToken })).body.error.code, 'api_key_disabled')

  // 轮换 Key：旧凭证作废（指纹变了），新 Key 能重新换凭证
  const rotated = store.rotate(other.id)
  const otherToken = (await login(rotated.key)).body.data.token
  const beforeRotate = (await login(rotated.key)).body.data.token
  store.rotate(other.id)
  assert.equal(
    (await call('GET', '/api/keylogs/me', { bearer: beforeRotate })).body.error.code,
    'keylogs_session_invalid',
  )
  assert.equal((await call('GET', '/api/keylogs/me', { bearer: otherToken })).status, 401)

  clock.now = NOW + 12 * HOUR + 1
  assert.equal((await call('GET', '/api/keylogs/me', { bearer: token })).body.error.code, 'keylogs_session_invalid')
  clock.now = NOW
  store.remove(rec.id)
  assert.equal((await call('GET', '/api/keylogs/me', { bearer: token })).status, 401, 'a deleted key ends the session')
})

test('logs: only this key, newest first, only the page columns; numbered pages with a total', async (t) => {
  const { store, logs, login, call } = setup(t)
  addUser(store, 'u-owner')
  const rec = store.create({ name: 'client-a', user_id: 'u-owner' })
  const other = store.create({ name: 'client-b', user_id: 'u-owner' })
  const at = (min) => new Date(NOW - min * 60_000).toISOString()
  seedLog(logs, {
    api_key_id: rec.id,
    user_id: 'u-owner',
    created_at: at(1),
    model: 'claude-opus-5-5',
    requested_model: 'claude-opus-5-5',
    reasoning_effort: 'high',
    status: 200,
    input_tokens: 1200,
    output_tokens: 300,
    cache_read_tokens: 5000,
    cache_creation_tokens: 800,
    cache_creation_5m_tokens: 0,
    cache_creation_1h_tokens: 800,
    total_cost: 0.5,
    actual_cost: 0.4,
    duration_ms: 4200,
    first_token_ms: 900,
    generation_ms: 3000,
    vm_id: 'vm-secret-slot',
    account_id: 'acct-secret',
    final_account_id: 'acct-secret',
    ip_address: '203.0.113.9',
    session_id: 'sess-secret',
    outbound_session_id: 'sess-secret',
    via: 'agent-tui:socks5://x',
  })
  seedLog(logs, {
    api_key_id: rec.id,
    user_id: 'u-owner',
    created_at: at(2),
    status: 529,
    error_code: 'overloaded',
    error_message: 'upstream said something internal',
    actual_cost: 0,
  })
  seedLog(logs, {
    api_key_id: rec.id,
    user_id: 'u-owner',
    created_at: at(3),
    path: '/v1/messages/count_tokens',
    actual_cost: 0,
  })
  // 同一用户的另一个 Key、没有 Key 的行：都不能出现
  seedLog(logs, { api_key_id: other.id, user_id: 'u-owner', created_at: at(0.5), model: 'other-model-only' })
  seedLog(logs, { api_key_id: null, user_id: 'u-owner', created_at: at(0.6), model: 'other-model-only' })

  const { token } = (await login(rec.key)).body.data
  const res = await call('GET', '/api/keylogs/logs?page_size=2', { bearer: token })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  const page = res.body.data
  assert.equal(page.items.length, 2)
  assert.deepEqual(
    { total: page.total, page: page.page, page_size: page.page_size, pages: page.pages },
    { total: 3, page: 1, page_size: 2, pages: 2 },
    'the total counts only this key',
  )
  assert.deepEqual(page.summary, { cost: 0.4, tokens: 1200 + 300 + 5000 + 800 }, 'totals of this key only')
  const [first, second] = page.items
  assert.deepEqual(Object.keys(first).sort(), [
    'cacheCreation1hInputTokens',
    'cacheCreation5mInputTokens',
    'cacheCreationInputTokens',
    'cacheReadInputTokens',
    'cacheTtlApplied',
    'costUsd',
    'createdAt',
    'durationMs',
    'generationMs',
    'id',
    'inputTokens',
    'model',
    'outputTokens',
    'reasoningEffort',
    'statusCode',
    'ttftMs',
  ])
  assert.equal(first.model, 'claude-opus-5-5')
  assert.equal(first.reasoningEffort, 'high')
  assert.equal(first.costUsd, 0.4, 'the cost is what the key is charged (actual_cost)')
  assert.equal(first.cacheTtlApplied, '1h')
  assert.equal(first.ttftMs, 900)
  assert.equal(second.statusCode, 529)
  assertNoLeak(res.body)

  const next = await call('GET', '/api/keylogs/logs?page_size=2&page=2', { bearer: token })
  assert.equal(next.body.data.page, 2)
  assert.equal(next.body.data.items.length, 1)
  assert.equal(next.body.data.items[0].costUsd, null, 'count_tokens is not billed')
  assertNoLeak(next.body)
  // 页码超出：给最后一页；乱写的页码、条数：回到默认
  const beyond = await call('GET', '/api/keylogs/logs?page_size=2&page=99', { bearer: token })
  assert.equal(beyond.body.data.page, 2)
  assert.equal(beyond.body.data.items.length, 1)
  const junk = await call('GET', '/api/keylogs/logs?page=abc&page_size=-5', { bearer: token })
  assert.deepEqual([junk.body.data.page, junk.body.data.page_size], [1, 50])
  const huge = await call('GET', '/api/keylogs/logs?page_size=100000', { bearer: token })
  assert.equal(huge.body.data.page_size, 100, 'page size is capped')
})

test('logs: filters by time, model, effort and status, only within this key', async (t) => {
  const { store, logs, login, call } = setup(t)
  addUser(store, 'u-owner')
  const rec = store.create({ name: 'client-a', user_id: 'u-owner' })
  const other = store.create({ name: 'client-b', user_id: 'u-owner' })
  const at = (min) => new Date(NOW - min * 60_000).toISOString()
  const mine = (created, extra) => seedLog(logs, { api_key_id: rec.id, user_id: 'u-owner', created_at: at(created), ...extra })
  mine(5, { model: 'claude-opus-5-5', reasoning_effort: 'high', status: 200 })
  mine(10, { model: 'claude-opus-5-5', reasoning_effort: 'low', status: 529, error_code: 'overloaded' })
  mine(60 * 30, { model: 'claude-haiku-5-5', status: 200 })
  mine(60 * 30 + 1, { model: '', requested_model: 'claude-sonnet-5-5', reasoning_effort: 'high', status: 400 })
  // 别的 Key 用同样的模型、强度、状态：任何筛选都不能把它带出来
  seedLog(logs, { api_key_id: other.id, user_id: 'u-owner', created_at: at(1), model: 'claude-opus-5-5', reasoning_effort: 'high', status: 200 })
  seedLog(logs, { api_key_id: other.id, user_id: 'u-owner', created_at: at(2), model: 'other-model-only', status: 418 })

  const { token } = (await login(rec.key)).body.data
  const list = async (qs) => {
    const res = await call('GET', `/api/keylogs/logs?${qs}`, { bearer: token })
    assert.equal(res.status, 200, `${qs}: ${JSON.stringify(res.body)}`)
    assertNoLeak(res.body)
    return res.body.data
  }
  const models = (data) => data.items.map((r) => `${r.model}/${r.reasoningEffort ?? '-'}/${r.statusCode}`)

  assert.equal((await list('')).total, 4)
  assert.deepEqual(models(await list('model=claude-opus-5-5')), ['claude-opus-5-5/high/200', 'claude-opus-5-5/low/529'])
  assert.deepEqual(
    models(await list('model=claude-sonnet-5-5')),
    ['claude-sonnet-5-5/high/400'],
    'the billed model falls back to the requested one, as in the column',
  )
  assert.deepEqual(models(await list('effort=high')), ['claude-opus-5-5/high/200', 'claude-sonnet-5-5/high/400'])
  assert.deepEqual(models(await list('effort=none')), ['claude-haiku-5-5/-/200'])
  assert.deepEqual(models(await list('status=success')), ['claude-opus-5-5/high/200', 'claude-haiku-5-5/-/200'])
  assert.deepEqual(models(await list('status=error')), ['claude-opus-5-5/low/529', 'claude-sonnet-5-5/high/400'])
  assert.deepEqual(models(await list('status=529')), ['claude-opus-5-5/low/529'])
  assert.equal((await list('status=418')).total, 0, "another key's status code finds nothing here")
  assert.equal((await list('model=other-model-only')).total, 0)
  // 时间：左闭右开
  const lastHour = await list(`since=${encodeURIComponent(at(60))}&until=${encodeURIComponent(at(0))}`)
  assert.deepEqual(models(lastHour), ['claude-opus-5-5/high/200', 'claude-opus-5-5/low/529'])
  assert.equal((await list(`since=${encodeURIComponent(at(5))}&until=${encodeURIComponent(at(0))}`)).total, 1)
  assert.equal((await list(`until=${encodeURIComponent(at(5))}`)).total, 3)
  // 组合
  const combo = await list(`model=claude-opus-5-5&status=error&since=${encodeURIComponent(at(60))}`)
  assert.deepEqual(models(combo), ['claude-opus-5-5/low/529'])
  assert.deepEqual((await list('status=418')).summary, { cost: 0, tokens: 0 })

  for (const bad of ['status=bogus', 'status=99', 'since=yesterday', `since=${at(0)}&until=${at(5)}`, `model=${'x'.repeat(201)}`]) {
    const res = await call('GET', `/api/keylogs/logs?${bad}`, { bearer: token })
    assert.equal(res.status, 400, bad)
    assert.equal(res.body.error.code, 'invalid_filter', bad)
  }
})

test('filters: the dropdown options come from this key only', async (t) => {
  const { store, logs, login, call } = setup(t)
  addUser(store, 'u-owner')
  const rec = store.create({ name: 'client-a', user_id: 'u-owner' })
  const other = store.create({ name: 'client-b', user_id: 'u-owner' })
  const mine = (extra) => seedLog(logs, { api_key_id: rec.id, user_id: 'u-owner', ...extra })
  mine({ model: 'claude-opus-5-5', reasoning_effort: 'high', status: 200 })
  mine({ model: 'claude-opus-5-5', reasoning_effort: 'high', status: 200 })
  mine({ model: 'claude-opus-5-5', status: 529 })
  mine({ model: 'claude-haiku-5-5', reasoning_effort: 'low', status: 200 })
  seedLog(logs, { api_key_id: other.id, user_id: 'u-owner', model: 'other-model-only', reasoning_effort: 'max', status: 418 })

  const { token } = (await login(rec.key)).body.data
  const res = await call('GET', '/api/keylogs/filters', { bearer: token })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.deepEqual(res.body.data, {
    models: [
      { value: 'claude-opus-5-5', count: 3 },
      { value: 'claude-haiku-5-5', count: 1 },
    ],
    efforts: [
      { value: 'high', count: 2 },
      { value: 'low', count: 1 },
      { value: 'none', count: 1 },
    ],
    statuses: [
      { value: 200, count: 3 },
      { value: 529, count: 1 },
    ],
  })
  assertNoLeak(res.body)
  assert.equal((await call('GET', '/api/keylogs/filters')).status, 401, 'needs the query token')
  assert.equal((await call('POST', '/api/keylogs/filters', { bearer: token })).status, 405)
})

test('statistics: totals, series and models of this key only, cost = actual_cost', async (t) => {
  const { store, logs, login, call } = setup(t)
  addUser(store, 'u-owner')
  const rec = store.create({ name: 'client-a', user_id: 'u-owner' })
  const other = store.create({ name: 'client-b', user_id: 'u-owner' })
  const at = (min) => new Date(NOW - min * 60_000).toISOString()
  seedLog(logs, {
    api_key_id: rec.id,
    created_at: at(10),
    model: 'claude-opus-5-5',
    input_tokens: 100,
    output_tokens: 50,
    total_cost: 2,
    actual_cost: 0.8,
    duration_ms: 1000,
    vm_id: 'vm-secret-slot',
  })
  seedLog(logs, {
    api_key_id: rec.id,
    created_at: at(20),
    model: 'claude-sonnet-5',
    input_tokens: 10,
    output_tokens: 5,
    actual_cost: 0.2,
    duration_ms: 3000,
  })
  seedLog(logs, {
    api_key_id: rec.id,
    created_at: at(30),
    model: 'claude-sonnet-5',
    status: 500,
    error_code: 'api_error',
    actual_cost: 0,
  })
  // 昨天同一时段：对比用
  seedLog(logs, {
    api_key_id: rec.id,
    created_at: new Date(NOW - 24 * HOUR - 5 * 60_000).toISOString(),
    actual_cost: 0.5,
  })
  seedLog(logs, {
    api_key_id: other.id,
    created_at: at(5),
    model: 'other-model-only',
    actual_cost: 99,
    input_tokens: 9999,
  })

  const { token } = (await login(rec.key)).body.data
  const res = await call('GET', '/api/keylogs/statistics?range=today&tz=UTC', { bearer: token })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  const data = res.body.data
  assert.equal(data.dimension, 'model')
  assert.equal(data.totals.requests, 3)
  assert.equal(data.totals.errors, 1)
  assert.equal(Math.round(data.totals.cost * 100) / 100, 1)
  assert.equal(data.totals.inputTokens, 110)
  assert.equal(data.totals.avgDurationMs, 2000)
  assert.equal(data.previous.requests, 1)
  assert.equal(data.deltas.requests, 2)
  assert.deepEqual(
    data.models.map((m) => m.model),
    ['claude-opus-5-5', 'claude-sonnet-5'],
  )
  assert.deepEqual(
    data.series.map((s) => s.name),
    ['claude-opus-5-5', 'claude-sonnet-5'],
  )
  const costSum = data.metrics.cost.reduce((sum, point) => sum + point.s0 + point.s1, 0)
  assert.equal(Math.round(costSum * 100) / 100, 1)
  assertNoLeak(res.body)

  const month = await call('GET', '/api/keylogs/statistics?range=30days&tz=Asia/Shanghai', { bearer: token })
  assert.equal(month.body.data.totals.requests, 4)
  assert.equal(month.body.data.resolution, 'day')
  assert.equal((await call('GET', '/api/keylogs/statistics?range=all', { bearer: token })).status, 400)
})

test('rows: the public log row is a whitelist', () => {
  const row = publicKeyLogRow({
    id: 'x',
    created_at: '2026-12-04T00:00:00.000Z',
    model: 'm',
    path: '/v1/messages',
    status: 200,
    actual_cost: 0.1,
    vm_id: 'vm-secret-slot',
    ip_address: '203.0.113.9',
    error_message: 'upstream said something internal',
  })
  assertNoLeak(row)
  assert.equal(row.costUsd, 0.1)
})

test('unknown keylogs paths and wrong methods do not reach the data', async (t) => {
  const { call } = setup(t)
  assert.equal((await call('GET', '/api/keylogs/session')).status, 405)
  assert.equal((await call('POST', '/api/keylogs/logs')).status, 405)
  assert.equal((await call('GET', '/api/keylogs/whatever')).status, 404)
})

test('every keylogs query seeks idx_reqlog_key and never scans usage_logs', (t) => {
  const db = freshDb(t)
  const logs = new UsageLogsRepo(db)
  const seen = []
  const prepare = db.prepare.bind(db)
  db.prepare = (sql) => {
    if (/FROM usage_logs/.test(sql)) seen.push(sql)
    return prepare(sql)
  }
  logs.keyStatistics({ apiKeyId: 'k', range: 'today', tz: 'UTC', now: NOW })
  // 空库：日志只数条数，不取行
  logs.keyLogPage({ apiKeyId: 'k' })
  seedLog(logs, { api_key_id: 'k' })
  seedLog(logs, { api_key_id: 'k', model: 'm', status: 500 })
  logs.keyLogPage({ apiKeyId: 'k', page: 1 })
  logs.keyLogPage({
    apiKeyId: 'k',
    page: 1,
    filters: {
      since: new Date(NOW - HOUR).toISOString(),
      until: new Date(NOW).toISOString(),
      model: 'm',
      effort: 'none',
      status: 'error',
    },
  })
  logs.keyLogFacets({ apiKeyId: 'k' })
  db.prepare = prepare
  // 统计：序列 + 合计（本期、上期同一句）；日志：条数 + 行（无筛选、全筛选各一套）；筛选项
  assert.equal(new Set(seen).size, 7)
  for (const sql of seen) {
    const params = Array.from({ length: (sql.match(/\?/g) || []).length }, () => 'x')
    const detail = db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...params)
      .map((r) => r.detail)
      .join('\n')
    assert.match(detail, /USING (?:COVERING )?INDEX idx_reqlog_key \(api_key_id=\?/, detail)
    assert.doesNotMatch(detail, /SCAN usage_logs/, detail)
  }
  const dup = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'usage_logs' AND sql LIKE '%(api_key_id, created_at%'",
    )
    .all()
  assert.deepEqual(
    dup.map((r) => r.name),
    ['idx_reqlog_key'],
    'one api_key_id + created_at index, not two',
  )
})
