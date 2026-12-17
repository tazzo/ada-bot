import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AppConfig, ProviderName } from "./types.ts";

export const KNOWN_MODELS: Array<{ provider: ProviderName; modelId: string; label: string; contextWindow: number }> = [
	{ provider: "opencode-go", modelId: "deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash (OpenCode Go)", contextWindow: 1_000_000 },
	{ provider: "opencode-go", modelId: "deepseek-v4-pro", label: "DeepSeek V4 Pro (OpenCode Go)", contextWindow: 1_000_000 },
	{ provider: "opencode-go", modelId: "kimi-k3", label: "Kimi K3 (OpenCode Go)", contextWindow: 1_048_576 },
	{ provider: "opencode-go", modelId: "glm-5.3-flash", label: "GLM 5.3 Flash (OpenCode Go)", contextWindow: 1_000_000 },
	{ provider: "opencode-go", modelId: "mimo-v2.6-flash", label: "MiMo V2.6 Flash (OpenCode Go)", contextWindow: 1_048_576 },
	{ provider: "openrouter", modelId: "deepseek/deepseek-chat", label: "DeepSeek Chat (OpenRouter)", contextWindow: 128_000 },
	{ provider: "openrouter", modelId: "anthropic/claude-3.5-sonnet", label: "Claude 3.5 Sonnet (OpenRouter)", contextWindow: 200_000 },
	{ provider: "openrouter", modelId: "nvidia/nemotron-3-ultra-550b-a55b:free", label: "Nemotron 3 Ultra Free (OpenRouter)", contextWindow: 128_000 },
];

export function modelContextWindow(provider: ProviderName, modelId: string): number {
	const found = KNOWN_MODELS.find((m) => m.provider === provider && m.modelId === modelId);
	if (found) return found.contextWindow;
	return provider === "opencode-go" ? 1_000_000 : 128_000;
}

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
	context: {
		orchestratorSoftTokens: Math.max(8_000, Number(process.env.ADA_ORCH_SOFT_TOKENS ?? 40_000)),
		orchestratorHardTokens: Math.max(16_000, Number(process.env.ADA_ORCH_HARD_TOKENS ?? 60_000)),
		workerSoftRatio: Math.min(0.7, Math.max(0.2, Number(process.env.ADA_WORKER_SOFT_RATIO ?? 0.5))),
		workerHardRatio: Math.min(0.9, Math.max(0.55, Number(process.env.ADA_WORKER_HARD_RATIO ?? 0.78))),
	},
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
				context: {
					...DEFAULT_CONFIG.context,
					...(parsed.context ?? {}),
				},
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
			context: patch.context ? { ...this.#current.context, ...patch.context } : this.#current.context,
		};
		writeFileSync(this.configPath, `${JSON.stringify(this.#current, null, 2)}\n`, "utf8");
		return this.get();
	}
}
