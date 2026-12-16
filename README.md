# ada-bot

Lightweight, self-hostable Muse-like personal agent built with **Node 24 + TypeScript + SQLite (`node:sqlite`)** and zero external runtime dependencies.

## Features

- **Always-Free Orchestrator + Lightweight Background Workers**: Immediate chat responses while scoped workers execute tasks asynchronously (no Git worktrees, no deploy freezes, no fixed personas).
- **Anti-Duplication Scope Routing & Delivery Bell**: Follow-up edits on an active task are routed directly to the running worker; an internal Delivery Bell watches SQLite work rows and respawns dead or stalled workers until completion.
- **Hot Self-Modifiable UI (Zero Restart)**: Sidebar **Spaces** and native browser ESM widgets live in `/data/ui/` and update live via SSE with content-hash cache busting (`?v=<sha8>`) and error isolation.
- **Local Task Vault (`/data/vault/`)**: Pre-initialized on first boot with `AGENTS.md`, `META.md`, `Tech/Rules/`, `Tech/Projects/`, `Tech/Tools/skills/`, and pure-Bash `indexer.sh` + `check-links.sh` (no Git required).
- **Zero-Leak Docker Secrets**: Entrypoint loads `/run/secrets/*` into private engine memory, scrubs secret env vars, and immediately drops privileges to UID `1001` (`ada`). Worker shells cannot read `/run/secrets/*` or see API keys in `env`.
- **Three Channels**: Web UI (no password; bind to loopback or Tailscale), Email (`AgentMail`, optional), and `supervisor` HTTP API (`/agents/ada/messages`, `/agents/ada/entries`, `/health`, `/work`, `/logs`).
- **Structured NDJSON Logging**: `/data/logs/engine.ndjson` with automatic rotation, strict secret redaction, and HTTP querying via `GET /logs`.

## Quick Start (Self-Hosting)

1. Create the minimum required Docker secret (`opencode_api_key`):
   ```bash
   mkdir -p secrets data
   printf '%s' 'YOUR_OPENCODE_GO_API_KEY' > secrets/opencode_api_key
   chmod 0400 secrets/opencode_api_key
   ```
2. Start the container:
   ```bash
   cp .env.example .env
   docker compose up -d --build
   ```
3. Open `http://127.0.0.1:7820/` in your browser (or check `curl http://127.0.0.1:7820/health`).

### Adding Optional Secrets Dynamically

Mount additional secrets in `compose.yaml` (`exa_api_key`, `openrouter_api_key`, `agentmail_api_key`), recreate the container with `docker compose up -d`, and tell Ada in chat (e.g. *"Exa secret is now mounted, search the web for..."*).

## Development & Tests

```bash
npm install
npm run check
npm test
```
