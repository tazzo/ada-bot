import { chownSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DeliveryBell } from "./bell.ts";
import { MailChannel } from "./channels/mail.ts";
import { ConfigStore } from "./config.ts";
import { Store } from "./db.ts";
import { createHttpServer } from "./http.ts";
import { LlmClient } from "./llm.ts";
import { StructuredLogger } from "./logger.ts";
import { Orchestrator } from "./orchestrator.ts";
import { SecretVault } from "./secrets.ts";
import { ExaClient } from "./tools/exa.ts";
import { UiStore } from "./ui-store.ts";
import { TaskVault } from "./vault.ts";
import { WorkerRunner } from "./worker-runner.ts";

const startedAtMs = Date.now();
const startedAt = new Date(startedAtMs).toISOString();

const DATA_DIR = resolve(process.env.ADA_DATA_DIR ?? "/data");
const BIND_HOST = process.env.ADA_HTTP_BIND ?? "0.0.0.0";
const HTTP_PORT = Number(process.env.ADA_HTTP_PORT ?? 7820);
const ADA_UID = Number(process.env.ADA_UID ?? 1001);
const ADA_GID = Number(process.env.ADA_GID ?? 1001);

// 1. Load Docker secrets (/run/secrets/*) into private in-memory SecretVault BEFORE privilege drop.
const secrets = new SecretVault(process.env.ADA_SECRETS_DIR ?? "/run/secrets");

// 2. If running as root inside Docker, prepare /data ownership and immediately drop privileges to UID 1001 (ada).
if (typeof process.getuid === "function" && process.getuid() === 0) {
	for (const sub of ["", "logs", "vault", "ui", "workspace", "uploads", "deliverables", "tools", "home", "tmp"]) {
		const dir = sub ? join(DATA_DIR, sub) : DATA_DIR;
		mkdirSync(dir, { recursive: true });
		try {
			chownSync(dir, ADA_UID, ADA_GID);
		} catch {
			// Ignore if filesystem does not support chown
		}
	}
	if (typeof process.setgroups === "function") process.setgroups([ADA_GID]);
	if (typeof process.setgid === "function") process.setgid(ADA_GID);
	if (typeof process.setuid === "function") process.setuid(ADA_UID);
	process.env.HOME = join(DATA_DIR, "home");
	process.env.USER = "ada";
}

// 3. Boot core subsystems as non-root user
const logger = new StructuredLogger(DATA_DIR, secrets, true);
const config = new ConfigStore(DATA_DIR);
const store = new Store(DATA_DIR);
const vault = new TaskVault(DATA_DIR, logger);
const ui = new UiStore(DATA_DIR, logger);
const exa = new ExaClient(secrets, logger);
const llm = new LlmClient(config, secrets, logger);
const mail = new MailChannel({ secrets, store, config, logger });

const orchestrator = new Orchestrator({
	store,
	llm,
	secrets,
	vault,
	ui,
	exa,
	mail,
	config,
	logger,
});

const workers = new WorkerRunner({
	dataDir: DATA_DIR,
	store,
	llm,
	secrets,
	vault,
	ui,
	exa,
	mail,
	config,
	logger,
	onComplete: async (event) => {
		await orchestrator.handleWorkerCompletion(event);
	},
});
orchestrator.bindWorkers(workers);

const bell = new DeliveryBell({
	store,
	workers,
	config,
	logger,
	onTimerFire: async (timer) => {
		await orchestrator.handleMessage({
			channel: "timer",
			sender: `timer:${timer.name}`,
			text: `[Scheduled timer '${timer.name}' fired]\n${timer.prompt}`,
		});
	},
});

// Ensure default daily vault memory maintenance timer exists
if (!store.listTimers().some((t) => t.name === "vault-memory-sync")) {
	store.createTimer({
		id: "tmr-vault-memory-sync",
		name: "vault-memory-sync",
		kind: "daily",
		schedule: "24h",
		prompt:
			"Daily memory maintenance: delegate a worker to review recent completed tasks and conversations, update /data/vault/Tech/Memory/STATE.md, OPEN.md, and today's daily log under Tech/Memory/logs/, and run ./indexer.sh and ./check-links.sh inside /data/vault/.",
		channel: "web",
		nextRunAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
	});
}

const server = createHttpServer({
	dataDir: DATA_DIR,
	startedAt,
	startedAtMs,
	store,
	config,
	secrets,
	logger,
	vault,
	ui,
	exa,
	mail,
	orchestrator,
	workers,
	bell,
});

server.listen(HTTP_PORT, BIND_HOST, () => {
	logger.info("engine", "engine.started", {
		meta: {
			pid: process.pid,
			uid: process.getuid ? process.getuid() : null,
			bind: `${BIND_HOST}:${HTTP_PORT}`,
			dataDir: DATA_DIR,
			model: config.get().model,
			secrets: secrets.inventory().map((s) => `${s.name}:${s.available ? "ok" : "missing"}`),
		},
	});
	bell.start();
	mail.start(async (m) => {
		const reply = await orchestrator.handleMessage({
			channel: "mail",
			sender: m.from,
			text: `Subject: ${m.subject}\n\n${m.text}`,
			replyTo: m.from,
		});
		// If a worker was spawned, skip sending an interim "worker started" email ACK;
		// handleWorkerCompletion will send one clean final email when the worker finishes.
		return reply.workItemId ? undefined : reply.assistantMessage.text;
	});
});

function shutdown(signal: string): void {
	logger.info("engine", "engine.stopping", { meta: { signal } });
	bell.stop();
	mail.stop();
	server.close(() => {
		store.close();
		process.exit(0);
	});
	setTimeout(() => process.exit(0), 5_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
