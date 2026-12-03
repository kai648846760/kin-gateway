package main

import (
	"context"
	"flag"
	"log"
	"os"
	"os/signal"
	"syscall"

	"github.com/kai648846760/kin-gateway/worker/internal/agenttui"
	"github.com/kai648846760/kin-gateway/worker/internal/claudetui"
	"github.com/kai648846760/kin-gateway/worker/internal/config"
	"github.com/kai648846760/kin-gateway/worker/internal/driver"
	"github.com/kai648846760/kin-gateway/worker/internal/mcpbridge"
	"github.com/kai648846760/kin-gateway/worker/internal/oauthcmd"
	"github.com/kai648846760/kin-gateway/worker/internal/reaper"
)

func main() {
	if len(os.Args) < 2 {
		log.Printf("usage: kin-worker serve --config PATH | oauth ...")
		os.Exit(2)
	}
	switch os.Args[1] {
	case "oauth":
		os.Exit(oauthcmd.Run(os.Args[2:], os.Stdin, os.Stdout))
	case "serve":
		os.Exit(runServe(os.Args[2:]))
	case claudetui.Command:
		// Started by the worker for a slot whose inference driver is Claude
		// Code's interactive mode: runs it in a terminal of its own and speaks
		// `claude -p`'s stream-json on stdin/stdout. Not an operator command.
		if err := claudetui.Run(os.Args[2:]); err != nil {
			log.Printf("kin-worker %s: %v", claudetui.Command, err)
			os.Exit(1)
		}
		os.Exit(0)
	case agenttui.Command:
		// Started by the worker for a Codex or agy slot: runs the agent's
		// interactive mode in a terminal of its own and speaks `claude -p`'s
		// stream-json on stdin/stdout. Not an operator command.
		if err := agenttui.Run(os.Args[2:]); err != nil {
			log.Printf("kin-worker %s: %v", agenttui.Command, err)
			os.Exit(1)
		}
		os.Exit(0)
	case agenttui.GateCommand:
		// agy's PreToolUse hook in an agy slot's session: denies every tool call.
		if err := agenttui.RunGate(os.Args[2:]); err != nil {
			os.Exit(1)
		}
		os.Exit(0)
	case "mcp-helper":
		// Started by the native Claude Code CLI as its stdio MCP server for the
		// caller's tools; not an operator command.
		if len(os.Args) != 3 {
			log.Printf("usage: kin-worker mcp-helper SPEC")
			os.Exit(2)
		}
		if err := mcpbridge.Run(os.Args[2], os.Stdin, os.Stdout); err != nil {
			log.Printf("kin-worker mcp-helper: %v", err)
			os.Exit(1)
		}
		os.Exit(0)
	default:
		log.Printf("unknown kin-worker command %q", os.Args[1])
		os.Exit(2)
	}
}

func runServe(args []string) int {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	configPath := fs.String("config", "", "path to worker JSON config")
	if err := fs.Parse(args); err != nil || *configPath == "" || fs.NArg() != 0 {
		log.Printf("usage: kin-worker serve --config PATH")
		return 2
	}
	cfg, err := config.Load(*configPath)
	if err != nil {
		log.Printf("kin-worker: %v", err)
		return 1
	}
	server, err := driver.New(cfg)
	if err != nil {
		log.Printf("kin-worker: %v", err)
		return 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	// the slot container's first process: the orphans of its CLIs come here
	reaper.Start(ctx)
	if err := server.Serve(ctx); err != nil {
		log.Printf("kin-worker serve: %v", err)
		return 1
	}
	return 0
}
