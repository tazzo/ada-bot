import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { StructuredLogger } from "../src/logger.ts";
import { SecretVault } from "../src/secrets.ts";

test("SecretVault loads Docker secrets, scrubs env, redacts logs, and hides values in inventory", () => {
	const dir = mkdtempSync(join(tmpdir(), "adabot-sec-"));
	const secretsDir = join(dir, "secrets");
	const dataDir = join(dir, "data");
	try {
		const fakeKey = "sk-opencode-super-secret-value-12345";
		mkdirSync(secretsDir, { recursive: true });
		writeFileSync(join(secretsDir, "opencode_api_key"), `${fakeKey}\n`, "utf8");
		process.env.EXA_API_KEY = "exa-env-secret-99999";

		const vault = new SecretVault(secretsDir);
		assert.equal(vault.has("opencode_api_key"), true);
		assert.equal(vault.has("exa_api_key"), true);
		assert.equal(process.env.EXA_API_KEY, undefined, "Sensitive env var must be scrubbed");

		const inv = vault.inventory();
		const invJson = JSON.stringify(inv);
		assert.equal(invJson.includes(fakeKey), false, "Inventory must never contain secret values");
		assert.equal(invJson.includes("exa-env-secret-99999"), false);

		const childEnv = vault.sanitizedChildEnv(dataDir);
		assert.equal(Object.values(childEnv).some((v) => v?.includes(fakeKey)), false);

		const logger = new StructuredLogger(dataDir, vault, false);
		logger.info("test", "secret.check", {
			taskId: "task-1",
			meta: { leakAttempt: `key is ${fakeKey}` },
		});
		const entries = logger.query({ taskId: "task-1" });
		assert.equal(entries.length, 1);
		assert.equal(JSON.stringify(entries[0]).includes(fakeKey), false);
		assert.equal(JSON.stringify(entries[0]).includes("[REDACTED:opencode_api_key]"), true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
