export type AgentKind = 'codex' | 'agy'

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g

/** Sign-in link (and Codex's device code) out of what the login command printed. */
export function agentLoginHints(agent: AgentKind, raw: string) {
  const text = raw.replace(ANSI, '').replace(/\r/g, '')
  // a long link wraps on the terminal: join "…\n…" pieces that continue a URL
  const joined = text.replace(/(https:\/\/\S+)\n(?=[^\s]*[=&%/][^\s]*)/g, '$1')
  const urls = [...joined.matchAll(/https:\/\/[^\s"'<>]+/g)].map((m) =>
    m[0].replace(/[)\]}>.,]+$/, '')
  )
  const url =
    agent === 'agy'
      ? urls.filter((u) => /accounts\.google\.com/.test(u)).pop() ||
        urls.pop() ||
        ''
      : urls.filter((u) => /auth\.openai\.com|chatgpt\.com/.test(u)).pop() ||
        urls.pop() ||
        ''
  const code =
    agent === 'codex'
      ? ([...text.matchAll(/\b([A-Z0-9]{4,5}-[A-Z0-9]{4,6})\b/g)].pop()?.[1] ??
        '')
      : ''
  return { url, code }
}
