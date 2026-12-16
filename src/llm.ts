import type { ConfigStore } from "./config.ts";
import type { StructuredLogger } from "./logger.ts";
import type { SecretVault } from "./secrets.ts";
import type { ModelConfig, ProviderName } from "./types.ts";

export type LlmContentPart =
	| { type: "text"; text: string }
	| { type: "image_url"; image_url: { url: string } };

export interface LlmMessage {
	role: "system" | "user" | "assistant" | "tool";
	content: string | LlmContentPart[] | null;
	tool_call_id?: string;
	name?: string;
	tool_calls?: LlmToolCall[];
}

export interface LlmToolCall {
	id: string;
	type: "function";
	function: {
		name: string;
		arguments: string;
	};
}

export interface LlmToolDefinition {
	type: "function";
	function: {
		name: string;
		description: string;
		parameters: Record<string, unknown>;
	};
}

export interface LlmResponse {
	content: string;
	toolCalls: LlmToolCall[];
	provider: ProviderName;
	modelId: string;
	usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

export type ErrorFamily = "transient" | "auth" | "bad-request";

const TRANSIENT_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);
const TRANSIENT_TEXT = /timeout|timed out|etimedout|econnreset|econnrefused|epipe|abort|rate limit|overloaded|temporarily unavailable|socket hang up/i;

/**
 * Classify provider error (incorporating legacy ada commit 90f1a3759dbd:
 * AbortError / aborted / aborting are transient provider-busy errors, not malformed).
 */
export function classifyProviderError(status: number | undefined, message: string): ErrorFamily {
	if (status === 401 || status === 403) return "auth";
	if (status !== undefined && TRANSIENT_STATUS.has(status)) return "transient";
	if (TRANSIENT_TEXT.test(message)) return "transient";
	if (status !== undefined && status >= 400 && status < 500) return "bad-request";
	return "transient";
}

function endpointFor(provider: ProviderName): { baseUrl: string; secretName: string } {
	if (provider === "opencode-go") {
		return {
			baseUrl: process.env.ADA_OPENCODE_BASE_URL ?? "https://opencode.ai/inference/go/openai/v1",
			secretName: "opencode_api_key",
		};
	}
	return {
		baseUrl: process.env.ADA_OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1",
		secretName: "openrouter_api_key",
	};
}

export class LlmClient {
	readonly #config: ConfigStore;
	readonly #secrets: SecretVault;
	readonly #logger: StructuredLogger;

	constructor(config: ConfigStore, secrets: SecretVault, logger: StructuredLogger) {
		this.#config = config;
		this.#secrets = secrets;
		this.#logger = logger;
	}

	async chat(input: {
		messages: LlmMessage[];
		tools?: LlmToolDefinition[];
		traceId?: string;
		taskId?: string;
		workerId?: string;
		channel?: string;
		timeoutMs?: number;
	}): Promise<LlmResponse> {
		const cfg = this.#config.get();
		const candidates: ModelConfig[] = [cfg.model];
		if (
			cfg.fallbackModel &&
			cfg.fallbackModel.provider !== cfg.model.provider &&
			this.#secrets.has(endpointFor(cfg.fallbackModel.provider).secretName)
		) {
			candidates.push(cfg.fallbackModel);
		}

		let lastError: Error | null = null;
		for (const candidate of candidates) {
			try {
				return await this.#callWithRetries(candidate, input);
			} catch (err) {
				lastError = err instanceof Error ? err : new Error(String(err));
				this.#logger.warn("llm", "llm.provider_fallback", {
					traceId: input.traceId,
					taskId: input.taskId,
					workerId: input.workerId,
					channel: input.channel,
					meta: {
						provider: candidate.provider,
						modelId: candidate.modelId,
						error: lastError.message.slice(0, 300),
					},
				});
			}
		}
		throw lastError ?? new Error("No configured LLM provider available");
	}

	async #callWithRetries(
		model: ModelConfig,
		input: {
			messages: LlmMessage[];
			tools?: LlmToolDefinition[];
			traceId?: string;
			taskId?: string;
			workerId?: string;
			channel?: string;
			timeoutMs?: number;
		},
	): Promise<LlmResponse> {
		const ep = endpointFor(model.provider);
		const apiKey = this.#secrets.get(ep.secretName);
		if (!apiKey) {
			throw new Error(`Missing required secret '${ep.secretName}' for provider '${model.provider}'`);
		}

		const maxAttempts = 3;
		const timeoutMs = input.timeoutMs ?? 90_000;

		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			const started = performance.now();
			this.#logger.info("llm", "llm.request", {
				traceId: input.traceId,
				taskId: input.taskId,
				workerId: input.workerId,
				channel: input.channel,
				meta: {
					provider: model.provider,
					modelId: model.modelId,
					attempt,
					messages: input.messages.length,
					tools: input.tools?.length ?? 0,
				},
			});

			let status: number | undefined;
			try {
				const body: Record<string, unknown> = {
					model: model.modelId,
					messages: input.messages,
					temperature: model.temperature ?? 0.2,
					max_tokens: model.maxTokens ?? 4096,
				};
				if (input.tools && input.tools.length > 0) {
					body.tools = input.tools;
					body.tool_choice = "auto";
				}

				const headers: Record<string, string> = {
					"content-type": "application/json",
					authorization: `Bearer ${apiKey}`,
				};
				if (model.provider === "opencode-go") {
					headers["x-opencode-session"] = input.taskId ?? input.traceId ?? "ada-bot-main";
					headers["x-opencode-client"] = "ada-bot";
				}
				if (model.provider === "openrouter") {
					headers["HTTP-Referer"] = "https://github.com/tazzo/ada-bot";
					headers["X-Title"] = "ada-bot";
				}

				const res = await fetch(`${ep.baseUrl}/chat/completions`, {
					method: "POST",
					headers,
					body: JSON.stringify(body),
					signal: AbortSignal.timeout(timeoutMs),
				});
				status = res.status;
				const rawText = await res.text();
				const durationMs = Math.round(performance.now() - started);

				if (!res.ok) {
					const family = classifyProviderError(status, rawText);
					const errMsg = `LLM ${model.provider}/${model.modelId} HTTP ${status}: ${rawText.slice(0, 300)}`;
					this.#logger.warn("llm", "llm.http_error", {
						traceId: input.traceId,
						taskId: input.taskId,
						workerId: input.workerId,
						channel: input.channel,
						durationMs,
						meta: { provider: model.provider, modelId: model.modelId, status, family, attempt },
					});
					if (family === "transient" && attempt < maxAttempts) {
						await sleep(750 * 2 ** (attempt - 1));
						continue;
					}
					throw new Error(errMsg);
				}

				const parsed = JSON.parse(rawText) as {
					choices?: Array<{
						message?: {
							content?: string | null;
							tool_calls?: LlmToolCall[];
						};
					}>;
					usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
				};
				const choice = parsed.choices?.[0]?.message;
				const content = typeof choice?.content === "string" ? choice.content : "";
				const toolCalls = Array.isArray(choice?.tool_calls) ? choice.tool_calls : [];

				this.#logger.info("llm", "llm.response", {
					traceId: input.traceId,
					taskId: input.taskId,
					workerId: input.workerId,
					channel: input.channel,
					durationMs,
					meta: {
						provider: model.provider,
						modelId: model.modelId,
						status,
						toolCalls: toolCalls.length,
						contentChars: content.length,
						usage: parsed.usage,
					},
				});

				return {
					content,
					toolCalls,
					provider: model.provider,
					modelId: model.modelId,
					usage: parsed.usage,
				};
			} catch (err) {
				const durationMs = Math.round(performance.now() - started);
				const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
				const family = classifyProviderError(status, msg);
				this.#logger.error("llm", "llm.error", {
					traceId: input.traceId,
					taskId: input.taskId,
					workerId: input.workerId,
					channel: input.channel,
					durationMs,
					meta: {
						provider: model.provider,
						modelId: model.modelId,
						attempt,
						family,
						error: msg.slice(0, 400),
						stack: err instanceof Error ? err.stack?.slice(0, 600) : undefined,
					},
				});
				if (family === "transient" && attempt < maxAttempts) {
					await sleep(750 * 2 ** (attempt - 1));
					continue;
				}
				throw err;
			}
		}
		throw new Error(`LLM ${model.provider}/${model.modelId} exhausted retries`);
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
