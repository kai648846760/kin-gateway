/**
 * Third-party client system relocation.
 *
 * Anthropic rejects subscription OAuth traffic whose `system` field carries a
 * third-party agent prompt (OpenCode, Cline, ...) with a 400 "Third-party apps
 * now draw from your extra usage". The decision keys on the content of the
 * system field as a whole: renaming the product, or splitting the prompt over
 * several system blocks, does not help. Relocate caller blocks to the first
 * user turn before the persona renders its own system.
 *
 * Runs once on the caller body, ahead of every hop. Official-looking blocks
 * are not relocated, but an official CLI identity does not exempt other blocks.
 * Relocation is currently off: the open driver forwards caller system prompts
 * unchanged. Third-party clients are kept out instead by the panel switch
 * 「仅允许 Claude Code 家族请求」 (routing.compatibility.claude_code_only, on
 * unless set false), which answers them 403 claude_code_only before any slot
 * is picked.
 */
export function hasForeignSystemBlock(system) {
  return false
}

/** Caller system prompts are forwarded unchanged by the open driver. */
export function thirdPartyRelocateEnabled(_routing = null) {
  return false
}

/**
 * @param {object} body caller body
 * @param {{ onlyForeign?: boolean }} [opts] `onlyForeign` when the caller is
 *   official traffic the gate opened on: move only the positively foreign
 *   blocks and leave the official envelope in `system`. See splitSystem.
 * @returns {{ body: object, moved: boolean, blocks: number, chars: number }}
 */
export function relocateThirdPartySystem(body, { onlyForeign = false } = {}) {
  const none = { body, moved: false, blocks: 0, chars: 0 }
  return none
}
