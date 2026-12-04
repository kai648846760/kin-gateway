// The tap on Claude Code's stream (ported, MIT; see LICENSE.third-party). Claude
// Code, a Bun program, loads this before itself (BUN_OPTIONS --preload).
// Its requests to Anthropic go through Bun.FetchSession: this makes that
// a FetchSession whose fetch is the real one's, the request, connection
// and TLS untouched, and copies the reply of each of the main turn's
// requests (x-claude-code-request-class: main), as it streams, to the
// file KIN_CLAUDE_TAP names: a JSON line an event, and the reply's
// anthropic-ratelimit-unified-* headers as it opens. Claude Code reads
// its own copy of the stream as before.
//
// The tap copies every other request to /v1/messages too, whatever its
// class (titles, summaries, the suggestion after a turn, a cache warm):
// the helper tells the main turn's streams to the bridge as before, and
// keeps the others' usage for the worker to report as the CLI's own
// calls (tap.calls, driver's cli_usage). The request's class and path
// are copied beside each of its streams, so the helper can tell which is
// which.
//
// KIN_CLAUDE_GUARD names a file of the bridge's holding the
// CLAUDE_CODE_EXTRA_BODY a turn of the client's gave (its safeguards).
// Claude Code reads that variable as it builds each request, but only
// from its own environment, which nothing outside can change once it
// runs: each request to /v1/messages is given the file's safeguards, as
// Claude Code would have put them there had the variable said so, and
// the variable is set to it for the requests after. The file says it was
// seen (<file>.live) at the first request it could be put in.
//
// The file's effort, beside the extra body, is the level the run was told
// since it started (#5584): each main request asks it in
// output_config.effort, in place of the --effort Claude Code started
// with. The interactive mode takes another level only from a person
// typing /effort, which saves it as the user's default for new sessions;
// a --settings file is read once, as Claude Code starts.
//
// KIN_CLAUDE_THINKING_DISPLAY is the thinking display the run was started
// at (-p's --thinking-display, which the interactive mode doesn't take):
// each request that thinks asks it in thinking.display, where the
// interactive mode would ask "omitted", or "updates" for the short notes
// between tool calls, and its caller would see no summary of the thinking.
//
// KIN_CLAUDE_CALLER_ENV is the caller's machine facts (CallerEnvEnv): the
// environment report Claude Code puts in each request after the user's
// turn tells them where it would tell the slot's own directory, platform,
// shell and scratchpad folder, which the model would take for the
// caller's (its tools run on the caller's machine). So does each
// "# Environment update" it sends as the slot's facts change (a new
// process's scratchpad folder), and none of what such an update says of
// the slot's earlier ones.
(() => {
  const file = process.env.KIN_CLAUDE_TAP;
  // the helper may want only the side requests' usage (KIN_CLAUDE_CALLS),
  // with no file for the turn's own streams: a -p run's own stream is
  // told by the bridge, and only the calls beside it are missing
  const callsFile = process.env.KIN_CLAUDE_CALLS;
  const guard = process.env.KIN_CLAUDE_GUARD;
  delete process.env.KIN_CLAUDE_GUARD;
  const display = /^(summarized|omitted)$/.test(process.env.KIN_CLAUDE_THINKING_DISPLAY || "")
    ? process.env.KIN_CLAUDE_THINKING_DISPLAY
    : "";
  delete process.env.KIN_CLAUDE_THINKING_DISPLAY;
  // KIN_CLAUDE_CALLER_ENV: the caller's machine facts, items of Claude
  // Code's environment report (" - Platform: darwin"); null when not given
  let callerEnv = null;
  try {
    const v = JSON.parse(process.env.KIN_CLAUDE_CALLER_ENV || "null");
    if (Array.isArray(v)) callerEnv = v.filter((x) => typeof x === "string" && /^ - [^\n\r\u2028\u2029]*$/.test(x));
  } catch {}
  delete process.env.KIN_CLAUDE_CALLER_ENV;
  if (!file && !callsFile) return;
  // none of it is handed on to what Claude Code runs, nor says it is here
  delete process.env.KIN_CLAUDE_TAP;
  const ours = /(^|\s)--preload(=|\s+)\S*kin-claude-tap-\S*/;
  // the tap is loaded in this process already: what it runs is not given
  // it again, or a CLI started from a tool would be tapped twice
  const opts = (process.env.BUN_OPTIONS || "").replace(ours, "").trim();
  if (opts) process.env.BUN_OPTIONS = opts;
  else delete process.env.BUN_OPTIONS;
  const argv = process.execArgv;
  for (let i = argv.length - 1; i >= 0; i--) {
    if (!/kin-claude-tap-/.test(argv[i])) continue;
    if (argv[i].startsWith("--preload=")) argv.splice(i, 1);
    else if (argv[i - 1] === "--preload") argv.splice(--i, 2);
  }

  const fs = require("fs");
  // nothing Claude Code runs writes to this tap's file: this process does
  delete process.env.KIN_CLAUDE_CALLS;
  let fd;
  if (file) {
    try {
      fd = fs.openSync(file, "a");
    } catch {
      return;
    }
  } else if (!callsFile) {
    return;
  }
  const put = (v) => {
    if (!fd) return;
    try {
      fs.writeSync(fd, JSON.stringify(v) + "\n");
    } catch {}
  };
  const Real = globalThis.Bun && Bun.FetchSession;
  if (typeof Real !== "function") {
    put({ tap: "none" });
    return;
  }
  let streams = 0;
  let live = false;
  // calls are the side requests' replies, with the usage each reported
  // (read), for the helper to tell as the CLI's own calls
  const calls = [];
  // written is how many of calls have reached the file
  let written = 0;
  const flushCall = () => {
    if (written >= calls.length) return;
    try {
      fs.appendFileSync(callsFile, JSON.stringify(calls[written]) + "\n");
      written++;
    } catch {}
  };
  // StartValueMax (tap.go)
  const envValueMax = 16384;
  // body is a request's body with the guard file's safeguards and effort:
  // the same bytes when they are what it has, or when it has none to
  // replace (a request Claude Code builds without the extra body). The
  // effort goes in the main turn's requests (main) alone, never in what
  // Claude Code asks beside them (titles, summaries, its classifiers).
  const guarded = (body, main) => {
    if (!guard || typeof body !== "string") return body;
    const carries = body.indexOf('"safeguards"') >= 0;
    if (!carries && !main) return body;
    let text, now;
    try {
      text = fs.readFileSync(guard, "utf8");
      now = JSON.parse(text);
    } catch {
      return body;
    }
    if (!now || typeof now !== "object") return body;
    // the file is the extra body Claude Code is to send, and the effort
    // beside it, which is no field of a request
    const { effort, ...extra } = now;
    const level = main && typeof effort === "string" ? effort : "";
    const safeguards = carries && "safeguards" in extra;
    if (!safeguards && !main) return body;
    let req;
    try {
      req = JSON.parse(body);
    } catch {
      return body;
    }
    if (!req || typeof req !== "object") return body;
    if (safeguards && !("safeguards" in req)) return body;
    if (!live) {
      live = true;
      try {
        fs.writeFileSync(guard + ".live", "");
      } catch {}
    }
    let changed = false;
    if (safeguards) {
      // the variable is set to a file that fits what a program is
      // started with (envValueMax): whatever Claude Code runs inherits
      // it, and Linux refuses to start one with a variable over 128KiB
      // (#6848). A larger file's safeguards are put in each request
      // here, over the variable's stand-in
      const env = effort === undefined ? text : JSON.stringify(extra);
      if (env.length <= envValueMax && process.env.CLAUDE_CODE_EXTRA_BODY !== env) process.env.CLAUDE_CODE_EXTRA_BODY = env;
      if (JSON.stringify(req.safeguards) !== JSON.stringify(extra.safeguards)) {
        req.safeguards = extra.safeguards;
        changed = true;
        put({ guard: "set" });
      }
    }
    if (level && !(req.output_config && req.output_config.effort === level)) {
      req.output_config = { ...(req.output_config || {}), effort: level };
      changed = true;
    }
    return changed ? JSON.stringify(req) : body;
  };
  // The environment report Claude Code puts in each request, a system turn
  // after the user's ("# Environment\nYou have been invoked in …"), is of
  // the machine it runs on: the slot, not the caller's, whose tools the
  // model uses. So is the update it sends when those facts change ("#
  // Environment update", a new process's scratchpad folder, "Is a git
  // repository: true (was false)"), and what an update says became of one
  // told before ("The scratchpad directory announced earlier (<path>) is
  // out of use …"). machine are the items that say so, of either; told is
  // the report or update with the caller's (callerEnv) where the first of
  // them was and none of the slot's. The same text always comes out the
  // same, so a request's prefix, and its cache, stays as it was.
  const machine = new RegExp(
    "^ - (?:" +
      [
        "(?:Primary working directory|Is a git repository|Version control system|Platform|Shell|OS Version|Scratchpad directory|Additional working directories(?: added| removed)?):",
        "The (?:primary working directory|version control system|scratchpad directory) announced earlier ",
        "The primary working directory is no longer ",
        "This is (?:a git worktree|an isolated copy of the repository)",
        "The git stash stack is shared with the main checkout",
      ].join("|") +
      ")",
  );
  // the items of a list (" - Additional working directories added:") are
  // the lines under it, indented further
  const listed = /^ - Additional working directories(?: added| removed)?:/;
  const told = (text) => {
    // only the report's own items, its first paragraph: what Claude Code
    // puts after them in the same turn (the model, the tools, the agents)
    // is no part of it
    const cut = text.indexOf("\n\n");
    const items = cut < 0 ? text : text.slice(0, cut);
    const out = [];
    let placed = false;
    let nested = false;
    for (const line of items.split("\n")) {
      if (nested) {
        if (/^ {2,}- /.test(line)) continue;
        nested = false;
      }
      if (machine.test(line)) {
        nested = listed.test(line);
        if (!placed) out.push(...callerEnv);
        placed = true;
        continue;
      }
      out.push(line);
    }
    return out.join("\n") + (cut < 0 ? "" : text.slice(cut));
  };
  // reported is a request's body with each of Claude Code's own reports
  // and updates told: the turn's JSON string is put in place where the
  // system turn holds it, every other byte as Claude Code wrote it (its
  // escapes too, such as cch= in the conversation's text: the billing hash
  // is taken of the body as it is sent, below this). A body without one,
  // or where it is not where Claude Code puts it, goes as it was. A body
  // may hold an update with no report before it (a conversation summed up
  // since).
  const reported = (body) => {
    if (!callerEnv || typeof body !== "string" || body.indexOf("# Environment") < 0) {
      return body;
    }
    let req;
    try {
      req = JSON.parse(body);
    } catch {
      return body;
    }
    const messages = req && Array.isArray(req.messages) ? req.messages : [];
    let out = body;
    for (const m of messages) {
      if (!m || m.role !== "system") continue;
      const bare = typeof m.content === "string";
      const first = !bare && Array.isArray(m.content) ? m.content[0] : null;
      const text = bare ? m.content : first && first.type === "text" ? first.text : null;
      if (typeof text !== "string" || !text.startsWith("# Environment")) continue;
      const now = told(text);
      if (now === text) continue;
      const lead = bare ? '"role":"system","content":' : '"role":"system","content":[{"type":"text","text":';
      out = out.split(lead + JSON.stringify(text)).join(lead + JSON.stringify(now).replaceAll("cch=", "cch\\u003d"));
    }
    return out;
  };
  // shown is a request's body asking the run's thinking display: the same
  // bytes when it asks it already, or doesn't think (thinking off, or
  // Sonnet's between_tools, which takes no display). Every request that
  // thinks asks it, not the main turn's alone: what Claude Code asks
  // beside it from the same conversation keeps the same configuration,
  // and so its cache. Claude Code writes its body compact: the
  // configuration is the "thinking" key holding an object, a thinking
  // block's text a string.
  const shown = (body) => {
    if (!display || typeof body !== "string" || body.indexOf('"thinking":{') < 0) return body;
    let req;
    try {
      req = JSON.parse(body);
    } catch {
      return body;
    }
    const t = req && req.thinking;
    if (!t || typeof t !== "object" || (t.type !== "adaptive" && t.type !== "enabled") || t.display === display) return body;
    req.thinking = { ...t, display };
    return JSON.stringify(req);
  };
  // read tells each event of stream s, then its end: cut when it broke
  // off, as a dropped connection or Claude Code's own Esc ends it; the
  // usage of a side request's reply (see calls) is kept for report
  const read = async (s, body, side) => {
    const dec = new TextDecoder();
    let buf = "";
    let usage = null;
    const event = (text) => {
      const data = text
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).replace(/^ /, ""))
        .join("\n");
      if (!data) return;
      let e;
      try {
        e = JSON.parse(data);
      } catch {
        return;
      }
      if (e && e.type !== "ping") put({ s, e });
      if (!side || !e) return;
      if (e.type === "message_start" && e.message && e.message.usage) usage = e.message.usage;
      else if (e.type === "message_delta" && e.usage) usage = { ...(usage || {}), ...e.usage };
    };
    try {
      for await (const chunk of body) {
        buf = (buf + dec.decode(chunk, { stream: true })).replace(/\r\n?/g, "\n");
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          event(buf.slice(0, i));
          buf = buf.slice(i + 2);
        }
      }
      if (buf.trim()) event(buf);
      put({ s, end: "done" });
    } catch (err) {
      put({ s, end: "cut" });
    }
    if (side) {
      calls.push({ class: side.class, path: side.path, usage, ended: "done" });
      // written as its reply ends: a -p run's turn is over at its result,
      // which comes before the process exits, and the worker reads the
      // file then
      flushCall();
    }
  };
  // readJson keeps a side request's usage from a whole (non-streaming)
  // reply: message.usage, as a stream's message_start carries it
  const readJson = async (body, side) => {
    let text = "";
    try {
      for await (const chunk of body) text += new TextDecoder().decode(chunk, { stream: true });
    } catch {
      return;
    }
    let m;
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    if (!m || typeof m !== "object") return;
    const usage = m.usage || null;
    calls.push({ class: side.class, path: side.path, usage, ended: "done" });
    flushCall();
  };
  class FetchSession extends Real {
    async fetch(input, init) {
      try {
        const url = String((input && input.url) || input);
        // the guard goes in the turn's requests alone: a count_tokens
        // beside them carries no safeguards to replace
        if (init && /\/v1\/messages(\?|$)/.test(url)) {
          const headers = new Headers(init.headers || (input && input.headers) || undefined);
          const body = shown(guarded(reported(init.body), headers.get("x-claude-code-request-class") === "main"));
          if (body !== init.body) init = { ...init, body };
        }
      } catch {}
      const res = await super.fetch(input, init);
      try {
        const url = String((input && input.url) || input);
        const headers = new Headers((init && init.headers) || (input && input.headers) || undefined);
        // a request's class and the path past /v1/messages (a cache touch):
        // a class other than main, or a cache touch, is a side request; a
        // request naming no class is the turn's own, as tap.go reads it
        const cls = headers.get("x-claude-code-request-class") || "";
        const path = url.replace(/^[a-z]+:\/\/[^/]+/, "").replace(/\?.*$/, "");
        const side = cls !== "" && (cls !== "main" || (path !== "" && path !== "/v1/messages"));
        // a calls-only tap (a -p run) copies side requests alone: the turn's
        // own stream is the bridge's already
        // a side request's reply may not stream (a title, a classifier):
        // its usage is in the JSON body, read whole for the report
        if (
          /\/v1\/messages(\/|\?|$)/.test(url) &&
          res.body &&
          /^text\/event-stream/.test(res.headers.get("content-type") || "") &&
          (fd || side)
        ) {
          const [theirs, mine] = res.body.tee();
          Object.defineProperty(res, "body", { value: theirs, configurable: true });
          // told before Claude Code has the reply, so the helper knows a
          // stream is coming before any of its messages
          const s = ++streams;
          // with the account's allowance as Anthropic tells it on the
          // reply, which -p tells in its rate_limit_event
          const h = {};
          res.headers.forEach((v, k) => {
            if (/^anthropic-ratelimit-unified-/i.test(k)) h[k.toLowerCase()] = v;
          });
          put(Object.assign({ s, open: true }, Object.keys(h).length ? { h } : {}, { cls, path }));
          read(s, mine, side ? { class: cls, path } : null);
        } else if (side && /\/v1\/messages(\/|\?|$)/.test(url) && res.body && /^application\/json\b/i.test(res.headers.get("content-type") || "")) {
          // a side request answered whole: its usage is in the body, which
          // Claude Code reads from a copy
          const [theirs, mine] = res.body.tee();
          Object.defineProperty(res, "body", { value: theirs, configurable: true });
          readJson(mine, { class: cls, path });
        }
      } catch {}
      return res;
    }
  }
  try {
    Bun.FetchSession = FetchSession;
  } catch {}
  put({ tap: Bun.FetchSession === FetchSession ? "on" : "none" });
  // KIN_CLAUDE_CALLS names a file of the helper's the side requests' usage
  // goes in, one a line, as each reply ends: the helper reads it at the
  // end of a turn and the process's end, and the worker reports it
  if (callsFile) {
    // one line at a time, so the reader never sees half a line; the worker
    // takes the file away once it has read it, and the next line makes a
    // new one, so a side call is never lost to that
    setInterval(flushCall, 200).unref?.();
    process.on("exit", () => {
      while (written < calls.length) flushCall();
    });
  }
})();
