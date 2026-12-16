import type { StructuredLogger } from "../logger.ts";
import type { SecretVault } from "../secrets.ts";

const EXA_BASE = "https://api.exa.ai";

export interface ExaHit {
	title?: string;
	url?: string;
	publishedDate?: string;
	author?: string;
	text?: string;
	highlights?: string[];
}

export class ExaClient {
	readonly #secrets: SecretVault;
	readonly #logger: StructuredLogger;

	constructor(secrets: SecretVault, logger: StructuredLogger) {
		this.#secrets = secrets;
		this.#logger = logger;
	}

	isConfigured(): boolean {
		return this.#secrets.has("exa_api_key");
	}

	async search(query: string, numResults = 5, traceId?: string): Promise<string> {
		const apiKey = this.#secrets.get("exa_api_key");
		if (!apiKey) {
			throw new Error("Exa web search is not enabled: secret 'exa_api_key' is not mounted.");
		}
		const count = Math.min(Math.max(Number(numResults) || 5, 1), 10);
		const started = performance.now();
		const res = await fetch(`${EXA_BASE}/search`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-api-key": apiKey },
			body: JSON.stringify({
				query,
				numResults: count,
				contents: { highlights: { numSentences: 2, highlightsPerUrl: 1 } },
			}),
			signal: AbortSignal.timeout(25_000),
		});
		const durationMs = Math.round(performance.now() - started);
		if (!res.ok) {
			const txt = (await res.text()).slice(0, 300);
			this.#logger.warn("exa", "exa.search_failed", { traceId, durationMs, meta: { status: res.status, query } });
			throw new Error(`Exa /search HTTP ${res.status}: ${txt}`);
		}
		const data = (await res.json()) as { results?: ExaHit[] };
		const hits = (data.results ?? []).slice(0, count);
		this.#logger.info("exa", "exa.search_ok", { traceId, durationMs, meta: { query, hits: hits.length } });
		if (hits.length === 0) return "No Exa results found.";
		return hits
			.map((hit, i) => {
				const date = hit.publishedDate ? ` (${hit.publishedDate.slice(0, 10)})` : "";
				const snippet = (hit.highlights?.[0] ?? hit.text ?? "").replace(/\s+/g, " ").slice(0, 300);
				return `${i + 1}. ${hit.title ?? "Untitled"}${date}\n   ${hit.url ?? ""}\n   ${snippet}`;
			})
			.join("\n");
	}

	async contents(urls: string[], traceId?: string): Promise<string> {
		const apiKey = this.#secrets.get("exa_api_key");
		if (!apiKey) {
			throw new Error("Exa web search is not enabled: secret 'exa_api_key' is not mounted.");
		}
		const target = urls.slice(0, 5);
		if (target.length === 0) throw new Error("At least one URL is required.");
		const started = performance.now();
		const res = await fetch(`${EXA_BASE}/contents`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-api-key": apiKey },
			body: JSON.stringify({ ids: target, text: { maxCharacters: 4000 } }),
			signal: AbortSignal.timeout(25_000),
		});
		const durationMs = Math.round(performance.now() - started);
		if (!res.ok) {
			const txt = (await res.text()).slice(0, 300);
			this.#logger.warn("exa", "exa.contents_failed", { traceId, durationMs, meta: { status: res.status } });
			throw new Error(`Exa /contents HTTP ${res.status}: ${txt}`);
		}
		const data = (await res.json()) as { results?: ExaHit[] };
		const pages = data.results ?? [];
		this.#logger.info("exa", "exa.contents_ok", { traceId, durationMs, meta: { count: pages.length } });
		if (pages.length === 0) return "No contents returned.";
		return pages
			.map((p) => `## ${p.title ?? "Untitled"}\n${p.url ?? ""}\n\n${(p.text ?? "").slice(0, 4000)}`)
			.join("\n\n");
	}
}
