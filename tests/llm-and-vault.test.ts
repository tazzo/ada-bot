import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { classifyProviderError } from "../src/llm.ts";
import { StructuredLogger } from "../src/logger.ts";
import { SecretVault } from "../src/secrets.ts";
import { TaskVault } from "../src/vault.ts";

test("classifyProviderError treats AbortError and timeouts as transient (commit 90f1a3759dbd)", () => {
	assert.equal(classifyProviderError(undefined, "AbortError: The operation was aborted"), "transient");
	assert.equal(classifyProviderError(undefined, "Request timed out (ETIMEDOUT)"), "transient");
	assert.equal(classifyProviderError(429, "rate limit exceeded"), "transient");
	assert.equal(classifyProviderError(503, "Service Unavailable"), "transient");
	assert.equal(classifyProviderError(401, "Unauthorized"), "auth");
	assert.equal(classifyProviderError(400, "Invalid JSON payload"), "bad-request");
});

test("TaskVault initializes skeleton, writes rules, and passes indexer.sh + check-links.sh", () => {
	const dir = mkdtempSync(join(tmpdir(), "adabot-vault-"));
	try {
		const secrets = new SecretVault(join(dir, "empty-secrets"));
		const logger = new StructuredLogger(dir, secrets, false);
		const vault = new TaskVault(dir, logger);

		assert.equal(existsSync(join(dir, "vault", "AGENTS.md")), true);
		assert.equal(existsSync(join(dir, "vault", "index.md")), true);
		assert.equal(existsSync(join(dir, "vault", "indexer.sh")), true);
		assert.equal(existsSync(join(dir, "vault", "check-links.sh")), true);

		const res = vault.writeDoc("Tech/Rules/operator-rules.md", "- Always answer technical reports in bullet points.", true);
		assert.equal(res.indexOk, true);
		assert.equal(res.linksOk, true);

		const ctx = vault.readContext();
		assert.equal(ctx.includes("Always answer technical reports in bullet points."), true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
