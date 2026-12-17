import type { LlmMessage } from "./llm.ts";

export interface ContextBudgetSnapshot {
	usedTokens: number;
	softLimit: number;
	hardLimit: number;
	modelContextWindow: number;
	pctOfModel: number;
	pctOfHard: number;
	level: "ok" | "soft" | "strong" | "hard";
}

/** Rough token estimate (~4 chars/token) used before the provider returns exact prompt_tokens. */
export function estimateMessageTokens(messages: readonly LlmMessage[]): number {
	let chars = 0;
	for (const m of messages) {
		if (typeof m.content === "string") {
			chars += m.content.length;
		} else if (Array.isArray(m.content)) {
			for (const part of m.content) {
				if (part.type === "text") chars += part.text.length;
				else chars += 1600; // Approximate image token overhead (~400 tokens)
			}
		}
		if (m.tool_calls) {
			chars += JSON.stringify(m.tool_calls).length;
		}
		chars += 24; // Role/framing overhead
	}
	return Math.ceil(chars / 4);
}

export function evaluateContextBudget(input: {
	usedTokens: number;
	softLimit: number;
	hardLimit: number;
	modelContextWindow: number;
}): ContextBudgetSnapshot {
	const used = Math.max(0, Math.round(input.usedTokens));
	const hard = Math.max(1_000, Math.round(input.hardLimit));
	const soft = Math.min(Math.max(1_000, Math.round(input.softLimit)), hard);
	const strong = Math.round(soft + (hard - soft) * 0.55);
	const modelMax = Math.max(hard, Math.round(input.modelContextWindow));

	let level: ContextBudgetSnapshot["level"] = "ok";
	if (used >= hard) level = "hard";
	else if (used >= strong) level = "strong";
	else if (used >= soft) level = "soft";

	return {
		usedTokens: used,
		softLimit: soft,
		hardLimit: hard,
		modelContextWindow: modelMax,
		pctOfModel: Math.round((used / modelMax) * 1000) / 10,
		pctOfHard: Math.round((used / hard) * 1000) / 10,
		level,
	};
}

export function formatContextBanner(role: "orchestrator" | "worker", snap: ContextBudgetSnapshot): string {
	const fmt = (n: number) => n.toLocaleString("en-US");
	const base =
		role === "orchestrator"
			? `[Context quota: ${fmt(snap.usedTokens)} / ${fmt(snap.hardLimit)} tokens (${snap.pctOfHard}% of your ${fmt(snap.hardLimit)} slim budget; soft warn ${fmt(snap.softLimit)}; model max ${fmt(snap.modelContextWindow)})]`
			: `[Context quota: ${fmt(snap.usedTokens)} / ${fmt(snap.modelContextWindow)} tokens (${snap.pctOfModel}% of model max; soft compaction zone starts at ${fmt(snap.softLimit)}, hard cut at ${fmt(snap.hardLimit)})]`;

	if (snap.level === "hard") {
		return `${base}\n[URGENT: Hard context limit reached. Call \`compact_context\` IMMEDIATELY to discard old logs/tool outputs and keep only essential facts before continuing.]`;
	}
	if (snap.level === "strong") {
		return `${base}\n[NOTICE: Context is getting full and quality degrades past 50%. Call \`compact_context\` soon: drop old tool logs/calls, persist durable facts to /data/vault/ if needed, and keep only what you need for the remaining work.]`;
	}
	if (snap.level === "soft") {
		return `${base}\n[HINT: Context crossed the soft threshold. Consider calling \`compact_context\` at the next natural pause to stay sharp and drop unnecessary history/logs.]`;
	}
	return base;
}
