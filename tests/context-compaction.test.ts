import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { modelContextWindow } from "../src/config.ts";
import { estimateMessageTokens, evaluateContextBudget, formatContextBanner } from "../src/context-budget.ts";
import { Store } from "../src/db.ts";

test("worker context budget nudges at 50%+, warns strongly at 65%+, and hard-cuts at 78%", () => {
	const modelMax = modelContextWindow("opencode-go", "deepseek-v4.1-flash");
	assert.equal(modelMax, 1_000_000);

	const softLimit = Math.round(modelMax * 0.5);
	const hardLimit = Math.round(modelMax * 0.78);

	const okSnap = evaluateContextBudget({ usedTokens: 200_000, softLimit, hardLimit, modelContextWindow: modelMax });
	assert.equal(okSnap.level, "ok");

	const softSnap = evaluateContextBudget({ usedTokens: 520_000, softLimit, hardLimit, modelContextWindow: modelMax });
	assert.equal(softSnap.level, "soft");
	assert.match(formatContextBanner("worker", softSnap), /HINT:.*compact_context/);

	const strongSnap = evaluateContextBudget({ usedTokens: 680_000, softLimit, hardLimit, modelContextWindow: modelMax });
	assert.equal(strongSnap.level, "strong");
	assert.match(formatContextBanner("worker", strongSnap), /NOTICE:.*50%/);

	const hardSnap = evaluateContextBudget({ usedTokens: 785_000, softLimit, hardLimit, modelContextWindow: modelMax });
	assert.equal(hardSnap.level, "hard");
	assert.match(formatContextBanner("worker", hardSnap), /URGENT:.*compact_context/);
});

test("orchestrator slim context budget (40k soft / 60k hard) and SQLite compaction cursor", () => {
	const dir = mkdtempSync(join(tmpdir(), "adabot-ctx-"));
	const store = new Store(dir);
	try {
		const m1 = store.addMessage({ channel: "web", role: "user", sender: "op", text: "first message" });
		const m2 = store.addMessage({ channel: "web", role: "assistant", sender: "ada", text: "first reply" });
		const m3 = store.addMessage({ channel: "web", role: "user", sender: "op", text: "second message" });
		const m4 = store.addMessage({ channel: "web", role: "assistant", sender: "ada", text: "second reply" });

		assert.equal(store.listMessagesAfter(0).length, 4);
		const saved = store.saveOrchestratorContext({
			summary: "Discussed topic 1 and agreed on next step.",
			compactedUpToId: m2.id,
			lastPromptTokens: 4200,
		});
		assert.equal(saved.compactionsCount, 1);
		assert.equal(saved.compactedUpToId, m2.id);

		// Raw history stays intact, while active window after cursor only includes m3 & m4
		assert.equal(store.listMessages({ limit: 50 }).length, 4);
		const active = store.listMessagesAfter(saved.compactedUpToId);
		assert.deepEqual(
			active.map((m) => m.id),
			[m3.id, m4.id],
		);

		const est = estimateMessageTokens([
			{ role: "system", content: "a".repeat(400) },
			{ role: "user", content: m1.text },
		]);
		assert.ok(est >= 100);

		const snap = evaluateContextBudget({
			usedTokens: 45_000,
			softLimit: 40_000,
			hardLimit: 60_000,
			modelContextWindow: 1_000_000,
		});
		assert.equal(snap.level, "soft");
		assert.match(formatContextBanner("orchestrator", snap), /45,000 \/ 60,000 tokens/);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
