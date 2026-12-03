package driver

import (
	"encoding/json"

	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"

	"github.com/kai648846760/kin-gateway/worker/internal/agenttui"
	"github.com/kai648846760/kin-gateway/worker/internal/config"
)

// normalizeAgent is the envelope's agent: "" for Claude Code, else one of
// agenttui's agents.
func normalizeAgent(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case agenttui.AgentCodex, "openai":
		return agenttui.AgentCodex
	case agenttui.AgentAgy, "antigravity", "gemini", "google":
		return agenttui.AgentAgy
	}
	return ""
}

// cliName is how an error names the program a session drives: the agent's
// CLI for an agent session, Claude Code for the native one. A slot's error
// must not say Claude Code when it was Codex or agy that failed.
func cliName(agent string) string {
	switch agent {
	case agenttui.AgentCodex:
		return "Codex"
	case agenttui.AgentAgy:
		return "agy"
	}
	return "Claude Code"
}

func (s *cliSession) cliName() string { return cliName(s.agent) }

// agentExecutable finds the agent's CLI: KIN_CODEX_BIN / KIN_AGY_BIN, else
// the name on PATH, else /opt/kin-agents/bin where the slot images install both.
func agentExecutable(agent string) (string, error) {
	env, name := "KIN_CODEX_BIN", "codex"
	if agent == agenttui.AgentAgy {
		env, name = "KIN_AGY_BIN", "agy"
	}
	bin := strings.TrimSpace(os.Getenv(env))
	if bin == "" {
		bin = name
	}
	if !filepath.IsAbs(bin) {
		found, err := exec.LookPath(bin)
		if err != nil {
			// the slot images put both CLIs here (a slot mounts its own /usr/local/bin)
			found = filepath.Join("/opt/kin-agents/bin", name)
			if _, statErr := os.Stat(found); statErr != nil {
				return "", fmt.Errorf("%s CLI is not installed in this slot (%s): rebuild the slot image", name, err)
			}
		}
		bin = found
	}
	if info, err := os.Stat(bin); err != nil || info.IsDir() {
		return "", fmt.Errorf("%s CLI unavailable at %s", name, bin)
	}
	return bin, nil
}

// codexNative is the native Codex binary an npm-installed launcher (bin/codex.js,
// a Node script) would run, and the environment the launcher gives it. Run
// directly, a session is spared the launcher's Node process (~48 MB resident
// for as long as Codex runs, where Node cannot execve). "" when bin is not
// such a launcher or the binary is not where the package keeps it.
func codexNative(bin string) (string, []string) {
	real, err := filepath.EvalSymlinks(bin)
	if err != nil || filepath.Ext(real) != ".js" {
		return "", nil
	}
	root := filepath.Dir(filepath.Dir(real)) // …/@openai/codex
	pkg, triple := codexPlatform()
	if pkg == "" {
		return "", nil
	}
	for _, vendor := range []string{
		filepath.Join(root, "node_modules", "@openai", pkg, "vendor"),
		// hoisted beside the package
		filepath.Join(filepath.Dir(root), pkg, "vendor"),
		filepath.Join(root, "vendor"),
	} {
		native := filepath.Join(vendor, triple, "bin", "codex")
		if info, err := os.Stat(native); err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			// what bin/codex.js sets before it runs the binary
			return native, []string{"CODEX_MANAGED_PACKAGE_ROOT=" + root, "CODEX_MANAGED_BY_NPM=1"}
		}
	}
	return "", nil
}

// codexPlatform is the npm package and target triple of this machine's
// Codex binary, as bin/codex.js picks them.
func codexPlatform() (string, string) {
	switch runtime.GOOS + "/" + runtime.GOARCH {
	case "linux/amd64":
		return "codex-linux-x64", "x86_64-unknown-linux-musl"
	case "linux/arm64":
		return "codex-linux-arm64", "aarch64-unknown-linux-musl"
	case "darwin/amd64":
		return "codex-darwin-x64", "x86_64-apple-darwin"
	case "darwin/arm64":
		return "codex-darwin-arm64", "aarch64-apple-darwin"
	}
	return "", ""
}

// agentHome is the slot user's home (the parent of the Claude config folder):
// Codex keeps its sign-in in <home>/.codex, agy in <home>/.gemini, the same
// places `codex login` / `agy acp --login` in the slot's terminal use.
func agentHome(cfg config.Config) string {
	configDir := cfg.ClaudeConfigDir
	if configDir == "" {
		configDir = filepath.Dir(cfg.CredentialPath)
	}
	return filepath.Dir(configDir)
}

// agentEnvironment is the agent's environment: process basics and the slot's
// egress, nothing that picks another provider or credential.
func agentEnvironment(cfg config.Config, home string) []string {
	values := []string{}
	for _, entry := range os.Environ() {
		key := entry
		if index := strings.IndexByte(entry, '='); index >= 0 {
			key = entry[:index]
		}
		upper := strings.ToUpper(key)
		if !safeInheritedEnvKey(upper) || strings.HasPrefix(upper, "OPENAI_") || strings.HasPrefix(upper, "GEMINI_") || strings.HasPrefix(upper, "CODEX_") {
			continue
		}
		values = append(values, entry)
	}
	values = append(values, "HOME="+home)
	if strings.TrimSpace(cfg.ProxyURL) != "" && !strings.EqualFold(strings.TrimSpace(cfg.EgressMode), "transparent") {
		values = append(values, "HTTP_PROXY="+cfg.ProxyURL, "HTTPS_PROXY="+cfg.ProxyURL, "ALL_PROXY="+cfg.ProxyURL,
			"http_proxy="+cfg.ProxyURL, "https_proxy="+cfg.ProxyURL, "all_proxy="+cfg.ProxyURL)
	}
	return values
}

// startAgentSession runs a conversation on Codex or agy through kin-worker
// agent-tui, which speaks the same stream-json as Claude Code's -p: the
// session, its turns and the replay of a caller's history are the driver's,
// as for Claude Code. There is no transcript to resume after a restart: a
// new process is told the history (cliInput).
func startAgentSession(cfg config.Config, key string, options sessionOptions) (*cliSession, error) {
	bin, err := agentExecutable(options.agent)
	if err != nil {
		return nil, err
	}
	helper, err := workerExecutable()
	if err != nil {
		return nil, fmt.Errorf("locate kin-worker for %s: %w", options.agent, err)
	}
	home := agentHome(cfg)
	agentDir := filepath.Join(home, ".codex")
	if options.agent == agenttui.AgentAgy {
		agentDir = home
	}
	nativeID := newNativeSessionID()
	spec := agenttui.Spec{
		Agent: options.agent, Bin: bin, Model: options.model, Effort: options.effort, System: options.system,
		Home: agentDir, Workdir: filepath.Join(home, ".kin-agent", options.agent+"-"+nativeID[:8]),
	}
	if options.agent == agenttui.AgentAgy {
		spec.Gate = []string{helper, agenttui.GateCommand}
	}
	if options.agent == agenttui.AgentCodex {
		if native, env := codexNative(bin); native != "" {
			spec.Bin, spec.Env = native, env
		}
	}
	// the caller's tools over the MCP bridge, as for Claude Code: the agent's
	// own MCP client starts kin-worker mcp-helper on the session's spec
	spec.Helper = helper
	if options.agentMode == agenttui.ModePrint {
		spec.Mode = agenttui.ModePrint
	}
	bridge, err := newToolBridge(cfg.SocketPath, cfg.InternalToken, options.tools, options.names, options.choice, helper)
	if err != nil {
		return nil, err
	}
	if bridge != nil {
		spec.MCPSpec = filepath.Join(bridge.dir, "spec.json")
	}
	fail := func(err error) (*cliSession, error) {
		bridge.close()
		return nil, err
	}
	encoded, err := json.Marshal(spec)
	if err != nil {
		return fail(err)
	}
	// The caller's system prompt is part of the spec, and one argv element may
	// not exceed 128 KiB (MAX_ARG_STRLEN): past argvLimit the spec goes to a
	// file the subcommand reads. It is removed once the agent has it.
	specArg, specDir := string(encoded), ""
	if len(encoded) > argvLimit {
		dir, dirErr := os.MkdirTemp(agentHome(cfg), ".kin-spec-")
		if dirErr != nil {
			return fail(fmt.Errorf("create the %s spec directory: %w", options.agent, dirErr))
		}
		path := filepath.Join(dir, "spec.json")
		if err := os.WriteFile(path, encoded, 0o600); err != nil {
			_ = os.RemoveAll(dir)
			return fail(fmt.Errorf("write the %s spec: %w", options.agent, err))
		}
		specArg, specDir = "@"+path, dir
	}
	cmd := exec.Command(helper, agenttui.Command, specArg)
	// The agent's own screen stays in the slot (its scratch folder is where it
	// writes its instructions and skills); the caller's directory is named in
	// the instructions it is given, never mounted.
	cmd.Dir = home
	cmd.Env = agentEnvironment(cfg, home)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return fail(fmt.Errorf("open %s stdout: %w", options.agent, err))
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return fail(fmt.Errorf("open %s stderr: %w", options.agent, err))
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return fail(fmt.Errorf("open %s stdin: %w", options.agent, err))
	}
	if err := cmd.Start(); err != nil {
		_ = os.RemoveAll(specDir)
		startErr := fmt.Errorf("start %s: %w", options.agent, err)
		if isArgTooLong(startErr) {
			return fail(&requestError{message: "this request's model configuration exceeds what one agent process can be started with: " + startErr.Error()})
		}
		return fail(startErr)
	}
	session := &cliSession{key: key, nativeID: nativeID, model: options.model, system: options.system, maxTokens: options.maxTokens,
		effort: options.effort, interactive: true, agent: options.agent, agentMode: options.agentMode, tools: bridge, cmd: cmd, stdin: stdin,
		events: make(chan cliRecord, 128), done: make(chan struct{}), stopSignal: make(chan struct{}), promptDir: specDir}
	go readStdout(session, stdout)
	go readStderr(session, stderr)
	return session, nil
}
