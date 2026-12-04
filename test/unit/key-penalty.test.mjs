import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDatabase } from '../../src/lib/db/database.mjs'
import {
  DEFAULT_KEY_PENALTY,
  KEY_PENALTY_SETTING,
  KeyPenaltyStore,
  banMinutesFor,
  keyBanMessage,
  makeKeyBanError,
  normalizeKeyPenaltyConfig,
} from '../../src/lib/admin/key-penalty.mjs'
import { applyUnban, planRequestUnban } from '../../src/lib/core/refusal-unban.mjs'
import { RequestLogStore } from '../../src/lib/admin/request-log.mjs'
import { classifyRequestError } from '../../src/lib/admin/error-class.mjs'
import { toUsageLogRow } from '../../src/lib/db/repos/usage-logs-view.mjs'

const T0 = Date.parse('2026-12-04T12:00:00.000Z')
const MIN = 60_000

function withStore(fn, { rules } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-key-penalty-'))
  const db = createDatabase({ dataDir: dir })
  let now = T0
  const clock = {
    get: () => now,
    advance: (ms) => {
      now += ms
    },
  }
  const store = new KeyPenaltyStore({ db, now: () => now })
  if (rules) assert.equal(store.saveConfig({ rules }).ok, true)
  try {
    return fn(store, clock, db)
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const RULE = {
  id: 'cc',
  name: '',
  enabled: true,
  codes: ['claude_code_only'],
  threshold: 3,
  window_minutes: 0,
  ban_steps: [60, 1440, 0],
}

const hit = (store, extra = {}) =>
  store.observe({
    api_key_kind: 'managed',
    api_key_id: 'key-1',
    status: 403,
    error_code: 'claude_code_only',
    final_state: 'claude_code_only',
    request_id: 'req-' + Math.random().toString(16).slice(2),
    ...extra,
  })

test('rules: validation names each problem; good rules normalize', () => {
  const bad = normalizeKeyPenaltyConfig({
    rules: [
      { codes: [], threshold: 0, ban_steps: [] },
      { codes: ['api_key_banned', 'Bad Code'], threshold: 3, ban_steps: [0, 60] },
      { codes: ['x_y'], threshold: 3, ban_steps: [1440, 60] },
    ],
  })
  assert.equal(bad.config, null)
  const text = bad.problems.join('\n')
  assert.match(text, /第 1 条规则至少选一个错误码/)
  assert.match(text, /第 1 条规则的累计次数/)
  assert.match(text, /第 1 条规则的封禁阶梯要有/)
  assert.match(text, /不能用 api_key_banned/)
  assert.match(text, /「bad code」格式不对/)
  assert.match(text, /永久封禁只能放在最后一级/)
  assert.match(text, /第 3 条规则的封禁时长要逐级不减/)

  const good = normalizeKeyPenaltyConfig({
    rules: [{ enabled: true, codes: ['Claude_Code_Only', 'claude_code_only'], threshold: '5', ban_steps: [30, 30] }],
  })
  assert.deepEqual(good.problems, [])
  const [rule] = good.config.rules
  assert.match(rule.id, /^r_[0-9a-f]{8}$/)
  assert.deepEqual(rule.codes, ['claude_code_only'])
  assert.equal(rule.threshold, 5)
  assert.equal(rule.window_minutes, 0)
  assert.deepEqual(rule.ban_steps, [30, 30])
})

test('rules: default is one disabled claude_code_only ×3 rule; saved rules persist', () =>
  withStore((store, _clock, db) => {
    assert.deepEqual(store.config(), DEFAULT_KEY_PENALTY)
    assert.equal(store.config().rules[0].enabled, false)
    assert.equal(hit(store), null, 'a disabled rule counts nothing')
    const saved = store.saveConfig({ rules: [RULE] })
    assert.equal(saved.ok, true)
    const again = new KeyPenaltyStore({ db })
    assert.deepEqual(again.config().rules, [RULE])
    assert.equal(store.saveConfig({ rules: [{ ...RULE, threshold: 0 }] }).ok, false)
    assert.deepEqual(new KeyPenaltyStore({ db }).config().rules, [RULE], 'a rejected save changes nothing')
    assert.ok(KEY_PENALTY_SETTING)
  }))

test('ban: the third claude_code_only bans the key for the first step; ladder escalates to permanent', () =>
  withStore(
    (store, clock) => {
      assert.equal(hit(store).banned, false)
      assert.equal(hit(store).banned, false)
      assert.equal(store.activeBan('key-1'), null)
      const third = hit(store, { request_id: 'req-third' })
      assert.equal(third.banned, true)
      assert.equal(third.rec.offenses, 1)
      assert.equal(third.rec.banned_until, new Date(T0 + 60 * MIN).toISOString())
      assert.equal(third.rec.ban_request_id, 'req-third')
      assert.match(third.rec.ban_reason, /累计 3 次「非官方客户端」（claude_code_only）/)
      assert.deepEqual(third.rec.hits, {}, 'the count starts over after a ban')
      assert.ok(store.activeBan('key-1'))
      assert.equal(store.activeBan('key-2'), null)

      // a request already running when the ban landed does not count
      assert.equal(hit(store), null)

      clock.advance(61 * MIN)
      assert.equal(store.activeBan('key-1'), null, 'a timed ban runs out by itself')
      hit(store)
      hit(store)
      const second = hit(store)
      assert.equal(second.banned, true)
      assert.equal(second.rec.offenses, 2)
      assert.equal(second.rec.banned_until, new Date(clock.get() + 1440 * MIN).toISOString())

      clock.advance(1441 * MIN)
      hit(store)
      hit(store)
      const third2 = hit(store)
      assert.equal(third2.rec.offenses, 3)
      assert.equal(third2.rec.banned_until, null, 'the last step is permanent')
      clock.advance(10_000 * 24 * 60 * MIN)
      assert.ok(store.activeBan('key-1'), 'a permanent ban never runs out')
      assert.equal(banMinutesFor(RULE, 9), 0, 'past the ladder the last step repeats')
    },
    { rules: [RULE] },
  ))

test('ban: the time window drops old hits; other codes, other keys and non-managed keys do not count', () =>
  withStore(
    (store, clock) => {
      hit(store)
      clock.advance(6 * MIN)
      hit(store)
      clock.advance(6 * MIN)
      // the first hit is 12 minutes old now: out of a 10 minute window
      assert.equal(hit(store).banned, false)
      assert.equal(store.get('key-1').hits.w.length, 2)
      assert.equal(hit(store).banned, true)

      assert.equal(hit(store, { api_key_id: 'key-2', error_code: 'pool_overloaded', final_state: 'exhausted' }), null)
      assert.equal(hit(store, { api_key_kind: 'master', api_key_id: 'master' }), null)
      assert.equal(hit(store, { api_key_id: null }), null)
      // the gateway's own rejection of a banned key is never a strike
      assert.equal(hit(store, { api_key_id: 'key-2', error_code: 'api_key_banned', final_state: 'claude_code_only' }), null)
      assert.equal(store.get('key-2'), null)
    },
    { rules: [{ ...RULE, id: 'w', window_minutes: 10 }] },
  ))

test('ban: a rule matches the final state too (refusal_device rows carry error_code refusal_guard)', () =>
  withStore(
    (store) => {
      const r = hit(store, { error_code: 'refusal_guard', final_state: 'refusal_device' })
      assert.equal(r.banned, true)
      assert.match(r.rec.ban_reason, /refusal_device/)
    },
    { rules: [{ ...RULE, id: 'dev', name: '设备封禁', codes: ['refusal_device'], threshold: 1 }] },
  ))

test('unban: keeps the strike count by default; reset removes the row', () =>
  withStore(
    (store) => {
      hit(store)
      hit(store)
      hit(store)
      assert.ok(store.activeBan('key-1'))
      const lifted = store.unban('key-1')
      assert.equal(lifted.offenses, 1)
      assert.equal(lifted.banned_at, null)
      assert.equal(store.activeBan('key-1'), null)
      hit(store)
      hit(store)
      const next = hit(store)
      assert.equal(next.rec.offenses, 2, 'the next ban goes on up the ladder')
      assert.equal(next.rec.banned_until, new Date(T0 + 1440 * MIN).toISOString())

      assert.equal(store.unban('key-1', { resetOffenses: true }), null)
      assert.equal(store.get('key-1'), null)
      assert.equal(store.activeBan('key-1'), null)
      assert.equal(store.unban('missing'), false)
    },
    { rules: [RULE] },
  ))

test('activeBan: another process’s ban shows up once the cache refreshes', () =>
  withStore(
    (store, clock, db) => {
      assert.equal(store.activeBan('key-1'), null)
      const other = new KeyPenaltyStore({ db, now: () => clock.get() })
      hit(other)
      hit(other)
      hit(other)
      assert.equal(store.activeBan('key-1'), null, 'cached for a few seconds')
      clock.advance(16_000)
      assert.ok(store.activeBan('key-1'))
    },
    { rules: [RULE] },
  ))

test('ban error: 403 api_key_banned with the reason and the time it ends', () => {
  const err = makeKeyBanError({
    banned_until: '2026-12-04T15:30:00.000Z',
    ban_reason: '累计 3 次「非官方客户端」（claude_code_only）',
  })
  assert.equal(err.status, 403)
  assert.equal(err.body.error.code, 'api_key_banned')
  assert.equal(err.body.error.type, 'permission_error')
  assert.match(err.body.error.message, /解封时间 2026-12-04 15:30:00 UTC/)
  assert.equal(err.body.error.details.banned_until, '2026-12-04T15:30:00.000Z')
  assert.match(keyBanMessage({ banned_until: null }), /永久封禁/)
})

test('logs: a banned-key rejection is 被拦截 and not a muted auth error', () => {
  const row = { status: 403, error_code: 'api_key_banned', error_message: '该 API Key 已被封禁', api_key_id: 'key-1' }
  assert.equal(classifyRequestError(row).error_class, 'request')
  const view = toUsageLogRow({ ...row, id: 1, created_at: new Date(T0).toISOString() }, { users: new Map(), keys: new Map(), accounts: new Map(), vms: new Map(), pools: new Map(), endpoints: new Map() })
  assert.equal(view.blockedBy, 'key_penalty')
  assert.equal(view.blockedReason, '该 API Key 已被封禁')
})

test('request log: every finished request reaches onFinish, logging off included', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-key-penalty-log-'))
  const db = createDatabase({ dataDir: dir })
  try {
    const log = new RequestLogStore({ dataDir: dir, db, mode: 'off' })
    const seen = []
    log.onFinish((ev) => seen.push(ev))
    log.onFinish(() => {
      throw new Error('an observer failing does not stop the log')
    })
    log.finish(
      { request_id: 'req-off', mode: 'off' },
      { api_key_kind: 'managed', api_key_id: 'key-1', status: 403, error_code: 'claude_code_only', final_state: 'claude_code_only' },
    )
    assert.deepEqual(seen, [
      {
        request_id: 'req-off',
        api_key_kind: 'managed',
        api_key_id: 'key-1',
        status: 403,
        error_code: 'claude_code_only',
        final_state: 'claude_code_only',
      },
    ])
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('log detail 解禁: a banned key is listed for its requests and lifted with its strikes kept', () =>
  withStore(
    (store) => {
      hit(store)
      hit(store)
      hit(store)
      const repos = { keys: store }
      const log = { request_id: 'req-x', api_key_id: 'key-1', error_code: 'api_key_banned', status: 403 }
      const items = planRequestUnban(log, repos, T0)
      assert.equal(items.length, 1)
      assert.equal(items[0].store, 'api_key')
      assert.equal(items[0].key, 'key-1')
      assert.equal(items[0].violations, 1)
      assert.equal(items[0].expires_at, new Date(T0 + 60 * MIN).toISOString())
      const lifted = applyUnban(items, repos)
      assert.equal(lifted.length, 1)
      assert.equal(store.activeBan('key-1'), null)
      assert.equal(store.get('key-1').offenses, 1)
      assert.deepEqual(planRequestUnban(log, repos, T0), [], 'nothing left to lift')
      assert.deepEqual(planRequestUnban({ ...log, api_key_id: 'key-2' }, repos, T0), [])
    },
    { rules: [RULE] },
  ))
