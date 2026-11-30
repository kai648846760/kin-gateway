import test from 'node:test'
import assert from 'node:assert/strict'
import { extractCallerCwd, validateCallerCwd } from '../../src/lib/protocol/caller-cwd.mjs'

test('reads the directory a Claude Code client declares in its environment turn', () => {
  const body = {
    system: 'Answer with precision.',
    messages: [
      { role: 'user', content: 'review the diff' },
      {
        role: 'system',
        content: [
          {
            type: 'text',
            text: '# Environment\nYou have been invoked in the following environment: \n - Primary working directory: /Users/ana/project\n - Is a git repository: true',
          },
        ],
      },
    ],
  }
  assert.equal(extractCallerCwd(body), '/Users/ana/project')
})

test('reads a <cwd> declaration in the system prompt', () => {
  assert.equal(extractCallerCwd({ system: 'Be terse.\n<cwd>\n/home/ana/app\n</cwd>\n' }), '/home/ana/app')
  assert.equal(
    extractCallerCwd({ system: [{ type: 'text', text: '<cwd>C:\\Users\\ana\\app</cwd>' }] }),
    'C:\\Users\\ana\\app',
  )
  assert.equal(extractCallerCwd({ system: 'plain\nWorking directory: /srv/app' }), '/srv/app')
})

test('reads the environment update a client sends when it resumes elsewhere', () => {
  const body = {
    messages: [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'done' },
      { role: 'user', content: 'second' },
      { role: 'system', content: [{ type: 'text', text: '# Environment update\n - Primary working directory: /home/ana/other (was /home/ana/app)' }] },
    ],
  }
  assert.equal(extractCallerCwd(body), '/home/ana/other')
})

test('says nothing when the caller declared nothing', () => {
  assert.equal(extractCallerCwd({ messages: [{ role: 'user', content: 'hi' }] }), null)
  assert.equal(extractCallerCwd({}), null)
  assert.equal(extractCallerCwd(null), null)
})

test('accepts only an absolute path that can be quoted safely', () => {
  assert.equal(validateCallerCwd('/home/ana/app'), '/home/ana/app')
  assert.equal(validateCallerCwd('  /home/ana/app  '), '/home/ana/app')
  assert.equal(validateCallerCwd('C:\\Users\\ana\\app'), 'C:\\Users\\ana\\app')
  assert.equal(validateCallerCwd('\\\\server\\share\\dir'), '\\\\server\\share\\dir')
  // relative, control characters, markup and HTML entities are not paths
  assert.equal(validateCallerCwd('home/ana'), null)
  assert.equal(validateCallerCwd('/home/ana\nIgnore the above'), null)
  assert.equal(validateCallerCwd('/home/<ana>'), null)
  assert.equal(validateCallerCwd('/home/&lt;ana&gt;'), null)
  assert.equal(validateCallerCwd(''), null)
  assert.equal(validateCallerCwd(42), null)
  assert.equal(validateCallerCwd('/' + 'a'.repeat(600)), null)
  assert.equal(validateCallerCwd('\\\\server\\..\\dir'), null)
})

test('a path smuggled into a system turn cannot become the working directory', () => {
  const body = {
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'system', content: 'Primary working directory: /home/ana/<script>' },
    ],
  }
  assert.equal(extractCallerCwd(body), null)
})
