import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AppConfig, ProviderName } from "./types.ts";

export const KNOWN_MODELS: Array<{ provider: ProviderName; modelId: string; label: string }> = [
	{ provider: "opencode-go", modelId: "deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash (OpenCode Go)" },
	{ provider: "opencode-go", modelId: "deepseek-v4-pro", label: "DeepSeek V4 Pro (OpenCode Go)" },
	{ provider: "opencode-go", modelId: "kimi-k3", label: "Kimi K3 (OpenCode Go)" },
	{ provider: "opencode-go", modelId: "glm-5.3-flash", label: "GLM 5.3 Flash (OpenCode Go)" },
	{ provider: "opencode-go", modelId: "mimo-v2.6-flash", label: "MiMo V2.6 Flash (OpenCode Go)" },
	{ provider: "openrouter", modelId: "deepseek/deepseek-chat", label: "DeepSeek Chat (OpenRouter)" },
	{ provider: "openrouter", modelId: "anthropic/claude-3.5-sonnet", label: "Claude 3.5 Sonnet (OpenRouter)" },
	{ provider: "openrouter", modelId: "nvidia/nemotron-3-ultra-550b-a55b:free", label: "Nemotron 3 Ultra Free (OpenRouter)" },
];

export const DEFAULT_CONFIG: AppConfig = {
	model: {
		provider: (process.env.ADA_MODEL_PROVIDER as ProviderName) || "opencode-go",
		modelId: process.env.ADA_MODEL_ID || "deepseek-v4.1-flash",
		temperature: 0.2,
		maxTokens: 4096,
	},
	fallbackModel: {
		provider: "openrouter",
		modelId: process.env.ADA_FALLBACK_MODEL_ID || "deepseek/deepseek-chat",
		temperature: 0.2,
		maxTokens: 4096,
	},
	maxConcurrentWorkers: Math.max(1, Number(process.env.ADA_MAX_WORKERS ?? 4)),
	bellIntervalMs: Math.max(2_000, Number(process.env.ADA_BELL_INTERVAL_MS ?? 10_000)),
	workerStallMs: Math.max(15_000, Number(process.env.ADA_WORKER_STALL_MS ?? 120_000)),
	mailPollMs: Math.max(5_000, Number(process.env.ADA_MAIL_POLL_MS ?? 15_000)),
};

export class ConfigStore {
	readonly configPath: string;
	#current: AppConfig;

	constructor(dataDir: string) {
		this.configPath = join(dataDir, "config.json");
		mkdirSync(dirname(this.configPath), { recursive: true });
		this.#current = this.#load();
	}

	#load(): AppConfig {
		if (!existsSync(this.configPath)) {
			writeFileSync(this.configPath, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`, "utf8");
			return structuredClone(DEFAULT_CONFIG);
		}
		try {
			const parsed = JSON.parse(readFileSync(this.configPath, "utf8")) as Partial<AppConfig>;
			return {
				...DEFAULT_CONFIG,
				...parsed,
				model: {
					...DEFAULT_CONFIG.model,
					...(parsed.model ?? {}),
				},
				fallbackModel:
					parsed.fallbackModel === undefined ? DEFAULT_CONFIG.fallbackModel : parsed.fallbackModel,
			};
		} catch {
			return structuredClone(DEFAULT_CONFIG);
		}
	}

	get(): AppConfig {
		return structuredClone(this.#current);
	}

	update(patch: Partial<AppConfig>): AppConfig {
		this.#current = {
			...this.#current,
			...patch,
			model: patch.model ? { ...this.#current.model, ...patch.model } : this.#current.model,
			fallbackModel:
				patch.fallbackModel === undefined ? this.#current.fallbackModel : patch.fallbackModel,
		};
		writeFileSync(this.configPath, `${JSON.stringify(this.#current, null, 2)}\n`, "utf8");
		return this.get();
	}
}
