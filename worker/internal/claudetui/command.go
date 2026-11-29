package claudetui

// Command is the hidden subcommand that runs it.
const Command = "claude-tui"

// TrustEnv, "1", has the shim tell Claude Code yes when it asks whether
// to trust the folder it runs in: the bridge sets it for the bridge's own
// folder, and for a caller's in an account folder of the bridge's, whose
// Claude Code no one else runs. Otherwise the question is the user's to
// answer in their own Claude Code, and the run ends, saying so.
const TrustEnv = "KIN_CLAUDE_TUI_TRUST"

// BypassEnv, "1", has the shim tell Claude Code yes when it asks to accept
// running in Bypass Permissions mode (a user's claude that is a wrapper
// adding --dangerously-skip-permissions, or an account whose default mode
// it is; #5042). Claude Code records the acceptance in its config folder's
// settings.json, for every run after, so the bridge sets it only for an
// account folder of the bridge's, whose Claude Code no one else runs. In the
// account Claude Code is signed in to the acceptance is its user's to give,
// and the run ends at once, saying so.
const BypassEnv = "KIN_CLAUDE_TUI_BYPASS"

// DeadlineEnv holds, in Unix milliseconds, when a one-off run's caller
// (a /usage read, a test's "hi") stops waiting for it. The helper ends
// then on its own, saying on its stderr what Claude Code hadn't done and
// what it last drew. Killed at the caller's deadline instead, it said
// nothing, and the reading's error was its exit code alone, "exit status
// 1" on Windows (#4830).
const DeadlineEnv = "KIN_CLAUDE_TUI_BY"

// Untrusted begins what the helper says, on its stderr, as it ends over a
// folder it wasn't told to trust: the bridge then runs the turn in a
// folder of the bridge's.
const Untrusted = "Claude Code asks whether to trust the folder"

// Unanswered ends, in what the helper says as it ends, a question of
// Claude Code's it saw and answered without the answer going through
// (the trust question, the Bypass Permissions disclaimer, the Claude in
// Chrome offer): Claude Code asks it the same under every account, so
// the bridge doesn't ask the next account (@ahz2ygnhjmIJ0E0 on X: 502
// after every account had waited out 45s on the trust question).
const Unanswered = ", not answered in "

// EndedEarly begins what the helper says as it ends over a Claude Code
// that ended itself before it showed its prompt, as one that can't load
// the session it was told to go on with does. Every other way the
// interactive mode doesn't come up (no prompt in ReadyWait, a sign-in or
// a question only its user answers) is the same for a new Claude Code
// told the whole conversation: the bridge tries one again only on this.
const EndedEarly = "Claude Code ended before it showed its prompt"

// ScreenRequest is the control request that asks the helper for Claude
// Code's screen as it stands (#8075): answered at once, while Claude Code
// starts and while a message is pasted too, with the rows in its
// response's "rows" (tuidrive.Term.Screen). It only reads the screen:
// nothing is typed.
const ScreenRequest = "kin_screen"

// MCPCommand is kin-worker's tool server subcommand, the MCP server a run's
// --mcp-config names mcpbridge.ServerName. Its spec names a file it writes
// once Claude Code has listed its tools: the first message waits for it (a
// first message sent before then had none of the caller's tools).
const MCPCommand = "mcp-helper"
