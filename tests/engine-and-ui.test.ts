import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DeliveryBell, parseDurationMs } from "../src/bell.ts";
import { MailChannel } from "../src/channels/mail.ts";
import { ConfigStore } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { createHttpServer } from "../src/http.ts";
import { LlmClient } from "../src/llm.ts";
import { StructuredLogger } from "../src/logger.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { SecretVault } from "../src/secrets.ts";
import { ExaClient } from "../src/tools/exa.ts";
import { UiStore } from "../src/ui-store.ts";
import { TaskVault } from "../src/vault.ts";
import { WorkerRunner } from "../src/worker-runner.ts";

test("UiStore hot-creates/deletes Spaces with cache-busted ESM widget modules", () => {
	const dir = mkdtempSync(join(tmpdir(), "adabot-ui-"));
	try {
		const secrets = new SecretVault(join(dir, "no-secrets"));
		const logger = new StructuredLogger(dir, secrets, false);
		const ui = new UiStore(dir, logger);

		assert.equal(ui.getSidebar().spaces.length, 0);
		const created = ui.upsertSpace({
			slug: "vault-stats",
			title: "Vault Stats",
			icon: "📊",
			blocks: [{ type: "widget", title: "Live", widgetModule: "stats.js" }],
			widgetFilename: "stats.js",
			widgetCode: "export default function render(el) { el.textContent = 'ok'; }",
		});
		assert.equal(ui.getSidebar().spaces.length, 1);
		assert.match(created.blocks[0].widgetModule ?? "", /^\/ui-modules\/stats\.js\?v=[a-f0-9]{8}$/);

		assert.equal(ui.deleteSpace("vault-stats"), true);
		assert.equal(ui.getSidebar().spaces.length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("HTTP server serves Web UI, health, upload, logs, and DeliveryBell fires due timers", async () => {
	const dir = mkdtempSync(join(tmpdir(), "adabot-http-"));
	const secrets = new SecretVault(join(dir, "no-secrets"));
	const logger = new StructuredLogger(dir, secrets, false);
	const config = new ConfigStore(dir);
	const store = new Store(dir);
	const vault = new TaskVault(dir, logger);
	const ui = new UiStore(dir, logger);
	const exa = new ExaClient(secrets, logger);
	const llm = new LlmClient(config, secrets, logger);
	const mail = new MailChannel({ secrets, store, config, logger });
	const orchestrator = new Orchestrator({ store, llm, secrets, vault, ui, exa, mail, config, logger });
	const workers = new WorkerRunner({
		dataDir: dir,
		store,
		llm,
		secrets,
		vault,
		ui,
		exa,
		mail,
		config,
		logger,
		onComplete: async () => undefined,
	});
	orchestrator.bindWorkers(workers);

	let firedName = "";
	const bell = new DeliveryBell({
		store,
		workers,
		config,
		logger,
		onTimerFire: async (t) => {
			firedName = t.name;
		},
	});

	const server = createHttpServer({
		dataDir: dir,
		startedAt: new Date().toISOString(),
		startedAtMs: Date.now(),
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

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const port = (server.address() as AddressInfo).port;
	const base = `http://127.0.0.1:${port}`;

	try {
		const rootRes = await fetch(`${base}/`);
		assert.equal(rootRes.status, 200);
		assert.equal((await rootRes.text()).includes("ada-bot"), true);

		const healthRes = await fetch(`${base}/health`);
		assert.equal(healthRes.status, 200);
		const health = (await healthRes.json()) as { status: string; integrations: { exa: boolean } };
		assert.equal(health.status, "ok");
		assert.equal(health.integrations.exa, false);

		const uplRes = await fetch(`${base}/api/upload`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ filename: "sample.csv", content: "a,b\n1,2\n" }),
		});
		assert.equal(uplRes.status, 200);
		const upl = (await uplRes.json()) as { ok: boolean; file: { downloadUrl: string } };
		assert.equal(upl.ok, true);

		const dlRes = await fetch(`${base}${upl.file.downloadUrl}`);
		assert.equal(await dlRes.text(), "a,b\n1,2\n");

		assert.equal(parseDurationMs("60s"), 60_000);
		store.createTimer({
			id: "tmr-test1",
			name: "ping",
			kind: "once",
			schedule: "1s",
			prompt: "say hi",
			channel: "web",
			nextRunAt: new Date(Date.now() - 1000).toISOString(),
		});
		const tick = await bell.tick();
		assert.equal(tick.firedTimers, 1);
		assert.equal(firedName, "ping");
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
