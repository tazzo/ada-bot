import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { SecretStatus } from "./types.ts";

const KNOWN_SECRETS: Array<{ name: string; envKeys: string[] }> = [
	{ name: "opencode_api_key", envKeys: ["OPENCODE_API_KEY", "OPENCODE_GO_API_KEY"] },
	{ name: "openrouter_api_key", envKeys: ["OPENROUTER_API_KEY"] },
	{ name: "exa_api_key", envKeys: ["EXA_API_KEY"] },
	{ name: "agentmail_api_key", envKeys: ["AGENTMAIL_API_KEY"] },
	{ name: "supervisor_token", envKeys: ["ADA_SUPERVISOR_TOKEN", "ADA_HTTP_TOKEN"] },
];

const SENSITIVE_ENV_PATTERN = /(API_KEY|TOKEN|SECRET|PASSWORD|PRIVATE_KEY|PASS|CREDENTIAL)/i;

export class SecretVault {
	readonly #values = new Map<string, string>();
	readonly #sources = new Map<string, SecretStatus["source"]>();
	readonly #secretsDir: string;

	constructor(secretsDir = process.env.ADA_SECRETS_DIR ?? "/run/secrets") {
		this.#secretsDir = secretsDir;
		this.load();
	}

	/**
	 * Load secrets from Docker secrets (/run/secrets/*), *_FILE env vars, and fallback env vars.
	 * Sensitive env vars are deleted from process.env immediately after capture so child processes
	 * never inherit them.
	 */
	load(): void {
		// 1. Scan Docker secrets directory (/run/secrets/*)
		if (existsSync(this.#secretsDir)) {
			try {
				const entries = readdirSync(this.#secretsDir);
				for (const name of entries) {
					if (name.startsWith(".")) continue;
					const fullPath = join(this.#secretsDir, name);
					try {
						const st = statSync(fullPath);
						if (!st.isFile()) continue;
						const value = readFileSync(fullPath, "utf8").trim();
						if (value.length > 0) {
							this.#values.set(name, value);
							this.#sources.set(name, "docker-secret");
						}
					} catch {
						// After privilege drop, root-only secrets are unreadable — keep already-loaded values.
					}
				}
			} catch {
				// Directory unreadable after privilege drop — normal.
			}
		}

		// 2. Support <ENV>_FILE and direct env fallback (mainly for local dev/tests)
		for (const def of KNOWN_SECRETS) {
			if (this.#values.has(def.name)) continue;
			for (const envKey of def.envKeys) {
				const filePath = process.env[`${envKey}_FILE`];
				if (filePath && existsSync(filePath)) {
					try {
						const value = readFileSync(filePath, "utf8").trim();
						if (value.length > 0) {
							this.#values.set(def.name, value);
							this.#sources.set(def.name, "env-file");
							break;
						}
					} catch {
						// Ignore unreadable file
					}
				}
				const direct = process.env[envKey]?.trim();
				if (direct && direct.length > 0) {
					this.#values.set(def.name, direct);
					this.#sources.set(def.name, "env");
					break;
				}
			}
		}

		// 3. Scrub secret values from process.env so they can never leak to child shells
		for (const key of Object.keys(process.env)) {
			if (SENSITIVE_ENV_PATTERN.test(key) && !key.endsWith("_DIR")) {
				delete process.env[key];
			}
		}
	}

	/** Attempt to refresh secrets (for dynamically added readable secrets) without losing loaded ones. */
	reload(): SecretStatus[] {
		this.load();
		return this.inventory();
	}

	/** Internal engine accessor. Never expose return values to logs, tools, or HTTP responses. */
	get(name: string): string | undefined {
		return this.#values.get(name);
	}

	has(name: string): boolean {
		const v = this.#values.get(name);
		return v !== undefined && v.length > 0;
	}

	/** Safe inventory exposing ONLY secret names and boolean availability — NEVER values. */
	inventory(): SecretStatus[] {
		const names = new Set<string>(KNOWN_SECRETS.map((s) => s.name));
		for (const loaded of this.#values.keys()) {
			names.add(loaded);
		}
		return Array.from(names)
			.sort()
			.map((name) => ({
				name,
				available: this.has(name),
				source: this.#sources.get(name) ?? "missing",
			}));
	}

	/** Strictly redact any loaded secret value from strings before logging or returning to users. */
	redact(input: string): string {
		let out = input;
		for (const [name, value] of this.#values.entries()) {
			if (value.length >= 6 && out.includes(value)) {
				out = out.split(value).join(`[REDACTED:${name}]`);
			}
		}
		return out;
	}

	/** Build a strictly sanitized environment for worker shell execution (zero secrets). */
	sanitizedChildEnv(dataDir: string): NodeJS.ProcessEnv {
		return {
			PATH: process.env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
			HOME: join(dataDir, "home"),
			USER: "ada",
			LOGNAME: "ada",
			SHELL: "/bin/bash",
			LANG: process.env.LANG ?? "C.UTF-8",
			TZ: process.env.TZ ?? "Europe/Rome",
			TMPDIR: join(dataDir, "tmp"),
			ADA_DATA_DIR: dataDir,
			ADA_VAULT_DIR: join(dataDir, "vault"),
			ADA_WORKSPACE_DIR: join(dataDir, "workspace"),
		};
	}
}
