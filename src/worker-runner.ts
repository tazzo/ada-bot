import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { MailChannel } from "./channels/mail.ts";
import { modelContextWindow, type ConfigStore } from "./config.ts";
import { estimateMessageTokens, evaluateContextBudget, formatContextBanner } from "./context-budget.ts";
import type { Store } from "./db.ts";
import type { LlmClient, LlmContentPart, LlmMessage, LlmToolDefinition } from "./llm.ts";
import type { StructuredLogger } from "./logger.ts";
import type { SecretVault } from "./secrets.ts";
import type { ExaClient } from "./tools/exa.ts";
import { listSafeDir, readSafeFile, resolveSafeDataPath, writeSafeFile } from "./tools/files.ts";
import { runSandboxedShell } from "./tools/shell.ts";
import type { AttachmentRef, DeliverableRef, UiSpaceBlock, WorkItemRecord } from "./types.ts";
import type { UiStore } from "./ui-store.ts";
import type { TaskVault } from "./vault.ts";

export interface ActiveWorkerState {
	workerId: string;
	taskId: string;
	scope: string;
	aborted: boolean;
	abortController: AbortController;
	pendingAmendments: string[];
	startedAt: number;
}

export interface WorkerCompletionEvent {
	workItem: WorkItemRecord;
	workerId: string;
	summary: string;
	deliverables: DeliverableRef[];
	success: boolean;
	error?: string;
}

const MIME_BY_EXT: Record<string, string> = {
	".md": "text/markdown; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".csv": "text/csv; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".py": "text/x-python; charset=utf-8",
	".pdf": "application/pdf",
	".png": "image/png",
	".svg": "image/svg+xml",
};

export class WorkerRunner {
	readonly #dataDir: string;
	readonly #store: Store;
	readonly #llm: LlmClient;
	readonly #secrets: SecretVault;
	readonly #vault: TaskVault;
	readonly #ui: UiStore;
	readonly #exa: ExaClient;
	readonly #mail: MailChannel;
	readonly #config: ConfigStore;
	readonly #logger: StructuredLogger;
	readonly #active = new Map<string, ActiveWorkerState>();
	readonly #onComplete: (event: WorkerCompletionEvent) => Promise<void>;

	constructor(deps: {
		dataDir: string;
		store: Store;
		llm: LlmClient;
		secrets: SecretVault;
		vault: TaskVault;
		ui: UiStore;
		exa: ExaClient;
		mail: MailChannel;
		config: ConfigStore;
		logger: StructuredLogger;
		onComplete: (event: WorkerCompletionEvent) => Promise<void>;
	}) {
		this.#dataDir = deps.dataDir;
		this.#store = deps.store;
		this.#llm = deps.llm;
		this.#secrets = deps.secrets;
		this.#vault = deps.vault;
		this.#ui = deps.ui;
		this.#exa = deps.exa;
		this.#mail = deps.mail;
		this.#config = deps.config;
		this.#logger = deps.logger;
		this.#onComplete = deps.onComplete;
	}

	activeWorkers(): ActiveWorkerState[] {
		return Array.from(this.#active.values());
	}

	isWorkerAlive(workerId: string | null | undefined): boolean {
		if (!workerId) return false;
		const w = this.#active.get(workerId);
		return w !== undefined && !w.aborted;
	}

	findActiveByScopeOrTask(taskId?: string, scope?: string): ActiveWorkerState | null {
		if (taskId) {
			for (const w of this.#active.values()) {
				if (w.taskId === taskId && !w.aborted) return w;
			}
		}
		if (scope) {
			const norm = normalizeScope(scope);
			for (const w of this.#active.values()) {
				if (normalizeScope(w.scope) === norm && !w.aborted) return w;
			}
		}
		return null;
	}

	/** Route a follow-up modification directly to an already-running worker without spawning a duplicate. */
	routeAmendment(workerId: string, instruction: string, traceId?: string): boolean {
		const active = this.#active.get(workerId);
		if (!active || active.aborted) return false;
		active.pendingAmendments.push(instruction);
		const item = this.#store.getWorkItem(active.taskId);
		if (item) {
			this.#store.updateWorkItem(item.id, {
				description: `${item.description}\n\n[Follow-up modification]: ${instruction}`,
			});
		}
		this.#logger.info("worker", "worker.routed_amendment", {
			traceId,
			taskId: active.taskId,
			workerId,
			meta: { scope: active.scope, pendingCount: active.pendingAmendments.length },
		});
		return true;
	}

	/** Simulate or force-stop a worker (used by recovery tests or manual cancellation). */
	killWorker(workerId: string, reason = "killed"): boolean {
		const active = this.#active.get(workerId);
		if (!active) return false;
		active.aborted = true;
		active.abortController.abort();
		this.#active.delete(workerId);
		this.#store.finishWorker(workerId, "killed", reason);
		this.#logger.warn("worker", "worker.killed", {
			taskId: active.taskId,
			workerId,
			meta: { reason },
		});
		return true;
	}

	spawn(
		workItem: WorkItemRecord,
		options: { attachments?: AttachmentRef[]; contextHints?: string[]; traceId?: string; reason?: string } = {},
	): string {
		const workerId = `w-${randomUUID().slice(0, 8)}`;
		const taskDir = join(this.#dataDir, "workspace", "tasks", workItem.id);
		mkdirSync(taskDir, { recursive: true });

		this.#store.createWorker({ id: workerId, taskId: workItem.id, scope: workItem.scope });
		this.#store.updateWorkItem(workItem.id, {
			status: "running",
			workerId,
			attempts: workItem.attempts + 1,
		});

		const state: ActiveWorkerState = {
			workerId,
			taskId: workItem.id,
			scope: workItem.scope,
			aborted: false,
			abortController: new AbortController(),
			pendingAmendments: [],
			startedAt: Date.now(),
		};
		this.#active.set(workerId, state);

		this.#logger.info("worker", "worker.spawned", {
			traceId: options.traceId,
			taskId: workItem.id,
			workerId,
			channel: workItem.channel,
			meta: {
				scope: workItem.scope,
				title: workItem.title,
				attempt: workItem.attempts + 1,
				reason: options.reason ?? "new",
			},
		});

		// Launch asynchronously in background so orchestrator returns immediately
		void this.#runLoop(state, workItem, taskDir, options.attachments ?? [], options.contextHints ?? [], options.traceId);
		return workerId;
	}

	#buildTools(): LlmToolDefinition[] {
		const tools: LlmToolDefinition[] = [
			{
				type: "function",
				function: {
					name: "bash",
					description:
						"Execute a bash command inside the sandboxed workspace (runs as non-root user 'ada', zero secrets in env). Use for analysis, python3/node scripts, virtualenvs in /data/tools, or inspecting files.",
					parameters: {
						type: "object",
						properties: {
							command: { type: "string", description: "Bash command to run" },
							cwd: { type: "string", description: "Optional working directory inside /data" },
							timeoutMs: { type: "number", description: "Timeout in ms (default 60000)" },
						},
						required: ["command"],
					},
				},
			},
			{
				type: "function",
				function: {
					name: "read_file",
					description: "Read a text file inside /data (including uploaded files, vault files, or workspace files).",
					parameters: {
						type: "object",
						properties: { path: { type: "string", description: "File path (absolute under /data or relative to task dir)" } },
						required: ["path"],
					},
				},
			},
			{
				type: "function",
				function: {
					name: "inspect_image",
					description:
						"Visually inspect an image file (JPEG, PNG, WebP, GIF) inside /data using the multimodal vision model. Always use this instead of bash/python heuristics to see what an image shows.",
					parameters: {
						type: "object",
						properties: {
							path: { type: "string", description: "Path to the image file inside /data" },
							question: { type: "string", description: "What to describe or verify in the image" },
						},
						required: ["path"],
					},
				},
			},
			{
				type: "function",
				function: {
					name: "write_file",
					description: "Write a file inside /data (for deliverables, scripts, or reports).",
					parameters: {
						type: "object",
						properties: {
							path: { type: "string", description: "Target path under /data or relative to task dir" },
							content: { type: "string", description: "Full file contents" },
						},
						required: ["path", "content"],
					},
				},
			},
			{
				type: "function",
				function: {
					name: "list_files",
					description: "List directory entries inside /data.",
					parameters: {
						type: "object",
						properties: { path: { type: "string", description: "Directory path (default task dir)" } },
					},
				},
			},
			{
				type: "function",
				function: {
					name: "register_deliverable",
					description: "Register an output file you created as a downloadable deliverable for this task.",
					parameters: {
						type: "object",
						properties: {
							path: { type: "string", description: "Path to the created file inside /data" },
							filename: { type: "string", description: "Optional friendly download filename" },
						},
						required: ["path"],
					},
				},
			},
			{
				type: "function",
				function: {
					name: "update_vault",
					description:
						"Write or append a note, project document, or reusable skill inside /data/vault/ (e.g. Tech/Projects/..., Tech/Tools/skills/...). Automatically ensures META.md and runs ./indexer.sh + ./check-links.sh.",
					parameters: {
						type: "object",
						properties: {
							relPath: { type: "string", description: "Relative path inside /data/vault/ (e.g. Tech/Projects/demo/notes.md)" },
							content: { type: "string", description: "Markdown content" },
							append: { type: "boolean", description: "Append instead of overwrite" },
						},
						required: ["relPath", "content"],
					},
				},
			},
			{
				type: "function",
				function: {
					name: "manage_ui_space",
					description:
						"Hot-create, update, or delete a custom sidebar Space or ESM widget inside /data/ui/ with zero server restart.",
					parameters: {
						type: "object",
						properties: {
							action: { type: "string", enum: ["upsert", "delete", "list"] },
							slug: { type: "string", description: "URL-safe space slug (e.g. 'vault-dashboard')" },
							title: { type: "string", description: "Sidebar label & page title" },
							subtitle: { type: "string" },
							icon: { type: "string", description: "Short emoji or symbol" },
							blocks: {
								type: "array",
								description: "UI blocks: { type: 'markdown'|'stats'|'table'|'links'|'widget', title, content, items, columns, rows, links, widgetModule, props }",
								items: { type: "object" },
							},
							widgetFilename: { type: "string", description: "Optional ESM module filename (e.g. 'vault-live.js')" },
							widgetCode: { type: "string", description: "Optional native browser ESM module exporting default function render(container, ctx)" },
						},
						required: ["action"],
					},
				},
			},
			{
				type: "function",
				function: {
					name: "compact_context",
					description:
						"Self-compact your working context whenever your context quota crosses 50% (or earlier if old bash logs/tool outputs are cluttering your context). Calling this DROPS all old tool calls and logs from your conversation and restarts you cleanly on the next turn with ONLY the original task plus the concise state you pass here. Optionally persist durable notes to /data/vault/ before resetting.",
					parameters: {
						type: "object",
						properties: {
							doneSoFar: { type: "string", description: "Concise summary of completed steps and verified results so far" },
							keyFactsAndPaths: { type: "string", description: "Essential facts, file paths, URLs, or deliverables you still need" },
							nextGoal: { type: "string", description: "Exact remaining steps to complete the task" },
							persistToVault: {
								type: "object",
								description: "Optional durable note to save in /data/vault/ before compacting",
								properties: {
									relPath: { type: "string", description: "Relative path inside /data/vault/ (e.g. Tech/Projects/...)" },
									content: { type: "string" },
									append: { type: "boolean" },
								},
								required: ["relPath", "content"],
							},
						},
						required: ["doneSoFar", "nextGoal"],
					},
				},
			},
			{
				type: "function",
				function: {
					name: "finish_task",
					description: "Call when the task (and any follow-up modifications) is completely finished.",
					parameters: {
						type: "object",
						properties: {
							summary: { type: "string", description: "Clear, factual summary of the completed work and results" },
						},
						required: ["summary"],
					},
				},
			},
		];

		if (this.#exa.isConfigured()) {
			tools.push(
				{
					type: "function",
					function: {
						name: "exa_search",
						description: "Search the web using Exa and return titles, URLs, and highlights.",
						parameters: {
							type: "object",
							properties: {
								query: { type: "string" },
								numResults: { type: "number" },
							},
							required: ["query"],
						},
					},
				},
				{
					type: "function",
					function: {
						name: "exa_contents",
						description: "Read page text for URLs returned by exa_search.",
						parameters: {
							type: "object",
							properties: {
								urls: { type: "array", items: { type: "string" } },
							},
							required: ["urls"],
						},
					},
				},
			);
		}
		if (this.#mail.isConfigured()) {
			tools.push({
				type: "function",
				function: {
					name: "send_email",
					description: "Send an email via AgentMail (ada-bot@agentmail.to) to the operator or specified address.",
					parameters: {
						type: "object",
						properties: {
							to: { type: "string", description: "Optional recipient (defaults to configured operator email)" },
							subject: { type: "string" },
							text: { type: "string" },
						},
						required: ["subject", "text"],
					},
				},
			});
		}
		return tools;
	}

	async #runLoop(
		state: ActiveWorkerState,
		workItem: WorkItemRecord,
		taskDir: string,
		attachments: AttachmentRef[],
		contextHints: string[] = [],
		traceId?: string,
	): Promise<void> {
		const started = performance.now();
		const deliverables: DeliverableRef[] = [...workItem.deliverables];
		const traceLines: string[] = [
			`# Task Trace: ${workItem.id}`,
			`- Title: ${workItem.title}`,
			`- Scope: ${workItem.scope}`,
			`- Worker: ${state.workerId}`,
			`- Started: ${new Date().toISOString()}`,
			"",
		];

		const vaultContext = this.#vault.readContext();
		const attachmentNote =
			attachments.length > 0
				? `\n\nAttached files available on disk:\n${attachments
						.map((a) => `- ${a.filename} (${a.mimeType}, ${a.sizeBytes} bytes) at path: ${a.path}`)
						.join("\n")}`
				: "";
		const hintsNote =
			contextHints.length > 0
				? `\n\nContext pointers from Ada (read these files/paths first if relevant):\n${contextHints
						.map((h) => `- ${h}`)
						.join("\n")}`
				: "";

		const userText = `Task ID: ${workItem.id}\nTitle: ${workItem.title}\nScope: ${workItem.scope}\n\nInstructions:\n${workItem.description}${hintsNote}${attachmentNote}`;
		const imageParts: LlmContentPart[] = [];
		for (const att of attachments) {
			if (/^image\/(jpeg|jpg|png|webp|gif)$/i.test(att.mimeType) && existsSync(att.path)) {
				try {
					const buf = readFileSync(att.path);
					if (buf.length <= 8 * 1024 * 1024) {
						imageParts.push({
							type: "image_url",
							image_url: { url: `data:${att.mimeType};base64,${buf.toString("base64")}` },
						});
					}
				} catch {
					// Ignore unreadable attachment
				}
			}
		}

		const baseSystemPrompt = [
			"You are a focused background worker for ada-bot.",
			`Your task directory is: ${taskDir}`,
			`Persistent data root is: ${this.#dataDir} (vault: ${this.#dataDir}/vault, deliverables: ${this.#dataDir}/deliverables, tools/venvs: ${this.#dataDir}/tools, hot UI assets served at /ui-assets/<path>: ${this.#dataDir}/ui/assets).`,
			"Rules:",
			"1. Execute the task thoroughly using your tools. Never fabricate command outputs or file contents.",
			"2. If you create a deliverable file for the user, save it (e.g. in /data/deliverables/ or task dir) and call register_deliverable so the user gets a download link.",
			"3. If an image is attached, it is ALREADY visible to you directly in the user message (and you also have `inspect_image` for any image path on disk). Do NOT use bash/python to resize or inspect images unless explicitly asked; answer directly after at most ONE visual check and call `finish_task` immediately.",
			"4. SELF-COMPACTION: Monitor the `[Context quota: ...]` banner at the bottom of your system prompt. Once you cross 50% of the model context window (or earlier if old bash logs/tool calls are noisy), call `compact_context` to discard old tool logs/outputs and restart cleanly with ONLY your progress summary, key paths/facts, and remaining goal (hard cut triggers automatically at ~78%).",
			"5. Follow ALL operator rules from the Local Task Vault below.",
			"6. When done, call finish_task with a concise, accurate summary of what you actually produced and verified.",
			"",
			"## Local Task Vault Rules & Context",
			vaultContext,
		].join("\n");

		const systemMsg: LlmMessage = { role: "system", content: baseSystemPrompt };
		const initialUserMsg: LlmMessage = {
			role: "user",
			content: imageParts.length > 0 ? [{ type: "text", text: userText }, ...imageParts] : userText,
		};
		const messages: LlmMessage[] = [systemMsg, initialUserMsg];

		const maxTurns = 48;
		let finishedSummary: string | null = null;
		let lastPromptTokens = 0;
		let compactionCount = 0;

		try {
			for (let turn = 1; turn <= maxTurns; turn++) {
				if (state.aborted) return;
				this.#store.heartbeatWorker(state.workerId);

				// Drain any follow-up modifications routed to this active worker (one-at-a-time boundary)
				while (state.pendingAmendments.length > 0) {
					const amendment = state.pendingAmendments.shift()!;
					traceLines.push(`- [Amendment routed] ${amendment}`);
					messages.push({
						role: "user",
						content: `FOLLOW-UP MODIFICATION FROM OPERATOR (incorporate this into your current work before finishing):\n${amendment}`,
					});
				}

				const cfg = this.#config.get();
				const modelMax = modelContextWindow(cfg.model.provider, cfg.model.modelId);
				const softLimit = Math.round(modelMax * cfg.context.workerSoftRatio);
				const hardLimit = Math.round(modelMax * cfg.context.workerHardRatio);
				let currentTokens = Math.max(lastPromptTokens, estimateMessageTokens(messages));
				let budget = evaluateContextBudget({
					usedTokens: currentTokens,
					softLimit,
					hardLimit,
					modelContextWindow: modelMax,
				});

				// Hard safety-net cut (75-80%) if worker didn't self-compact in time
				if (turn > 2 && messages.length > 4 && budget.level === "hard") {
					const beforeTokens = currentTokens;
					let autoHandoff = `Emergency context compaction after turn ${turn - 1}.\nRecent trace:\n${traceLines.slice(-18).join("\n")}`;
					try {
						const sumRes = await this.#llm.chat({
							messages: [
								{
									role: "system",
									content:
										"Compress this worker's state into a compact handoff: (1) Done so far, (2) Essential facts/file paths/deliverables, (3) Remaining steps. Drop all raw logs and verbose tool outputs.",
								},
								{
									role: "user",
									content: `Task: ${workItem.title}\nOriginal instructions: ${workItem.description}\nTrace:\n${traceLines.slice(-40).join("\n")}`,
								},
							],
							traceId,
							taskId: workItem.id,
							workerId: state.workerId,
							channel: workItem.channel,
							timeoutMs: 30_000,
						});
						if (sumRes.content.trim()) autoHandoff = sumRes.content.trim();
					} catch {
						// Keep trace-based fallback handoff
					}
					compactionCount += 1;
					messages.length = 0;
					messages.push(systemMsg, initialUserMsg, {
						role: "user",
						content: `[AUTO-COMPACTED WORKER CONTEXT #${compactionCount} — old tool calls/logs dropped at hard cap]\n\n${autoHandoff}`,
					});
					lastPromptTokens = estimateMessageTokens(messages);
					currentTokens = lastPromptTokens;
					budget = evaluateContextBudget({
						usedTokens: currentTokens,
						softLimit,
						hardLimit,
						modelContextWindow: modelMax,
					});
					traceLines.push(`- [compact_context hard-cap] ${beforeTokens} -> ${currentTokens} tokens`);
					this.#logger.warn("worker", "worker.context_compacted", {
						traceId,
						taskId: workItem.id,
						workerId: state.workerId,
						meta: { reason: "hard-cap", beforeTokens, afterTokens: currentTokens, compactionCount },
					});
				}

				systemMsg.content = `${baseSystemPrompt}\n\n## Live Context Quota\n${formatContextBanner("worker", budget)}`;

				const res = await this.#llm.chat({
					messages,
					tools: this.#buildTools(),
					traceId,
					taskId: workItem.id,
					workerId: state.workerId,
					channel: workItem.channel,
				});
				if (typeof res.usage?.prompt_tokens === "number" && res.usage.prompt_tokens > 0) {
					lastPromptTokens = res.usage.prompt_tokens;
				}

				if (state.aborted) return;
				this.#store.heartbeatWorker(state.workerId);

				if (res.toolCalls.length === 0) {
					// If an amendment arrived while LLM was thinking, continue loop to incorporate it!
					if (state.pendingAmendments.length > 0) {
						messages.push({ role: "assistant", content: res.content });
						continue;
					}
					finishedSummary = res.content.trim() || "Task completed.";
					traceLines.push(`- [Turn ${turn}] Final response (${finishedSummary.length} chars)`);
					break;
				}

				messages.push({
					role: "assistant",
					content: res.content || null,
					tool_calls: res.toolCalls,
				});

				let pendingSelfCompaction: { handoff: string; beforeTokens: number } | null = null;

				for (const call of res.toolCalls) {
					if (state.aborted) return;
					this.#store.heartbeatWorker(state.workerId);
					const toolName = call.function.name;
					let args: Record<string, unknown> = {};
					try {
						args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
					} catch {
						args = {};
					}

					let toolOutput = "";
					try {
						if (toolName === "bash") {
							const cmd = String(args.command ?? "");
							const cwd = args.cwd ? resolveSafeDataPath(this.#dataDir, String(args.cwd), taskDir) : taskDir;
							const result = await runSandboxedShell({
								command: cmd,
								cwd,
								dataDir: this.#dataDir,
								secrets: this.#secrets,
								timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : 60_000,
							});
							traceLines.push(`- [bash] exit=${result.exitCode} (${result.durationMs}ms): ${cmd.slice(0, 120)}`);
							toolOutput = JSON.stringify({
								exitCode: result.exitCode,
								timedOut: result.timedOut,
								stdout: result.stdout,
								stderr: result.stderr,
							});
						} else if (toolName === "read_file") {
							toolOutput = readSafeFile(this.#dataDir, String(args.path ?? ""), taskDir);
							traceLines.push(`- [read_file] ${String(args.path ?? "")}`);
						} else if (toolName === "inspect_image") {
							const fullPath = resolveSafeDataPath(this.#dataDir, String(args.path ?? ""), taskDir);
							if (!existsSync(fullPath)) throw new Error(`Image not found: ${fullPath}`);
							const buf = readFileSync(fullPath);
							if (buf.length > 8 * 1024 * 1024) throw new Error("Image exceeds 8 MiB limit");
							const ext = extname(fullPath).toLowerCase();
							const mime =
								ext === ".png"
									? "image/png"
									: ext === ".webp"
										? "image/webp"
										: ext === ".gif"
											? "image/gif"
											: "image/jpeg";
							const question = `${String(args.question ?? "Describe accurately what this image shows.")}\nAnswer concisely in 3-5 sentences.`;
							const visionRes = await this.#llm.chat({
								messages: [
									{
										role: "user",
										content: [
											{ type: "text", text: question },
											{ type: "image_url", image_url: { url: `data:${mime};base64,${buf.toString("base64")}` } },
										],
									},
								],
								traceId,
								taskId: workItem.id,
								workerId: state.workerId,
								channel: workItem.channel,
							});
							traceLines.push(`- [inspect_image] ${fullPath} (${buf.length} bytes)`);
							toolOutput = visionRes.content || "No visual description returned.";
						} else if (toolName === "write_file") {
							const written = writeSafeFile(this.#dataDir, String(args.path ?? ""), String(args.content ?? ""), taskDir);
							toolOutput = JSON.stringify({ ok: true, ...written });
							traceLines.push(`- [write_file] ${written.path} (${written.bytes} bytes)`);
						} else if (toolName === "list_files") {
							const entries = listSafeDir(this.#dataDir, String(args.path ?? "."), taskDir);
							toolOutput = JSON.stringify({ entries });
						} else if (toolName === "register_deliverable") {
							const fullPath = resolveSafeDataPath(this.#dataDir, String(args.path ?? ""), taskDir);
							if (!existsSync(fullPath)) {
								throw new Error(`Deliverable file does not exist: ${fullPath}`);
							}
							const st = statSync(fullPath);
							const filename = String(args.filename ?? basename(fullPath));
							const id = `deliv-${randomUUID().slice(0, 8)}`;
							const ext = extname(filename).toLowerCase();
							const ref: DeliverableRef = {
								id,
								filename,
								path: fullPath,
								mimeType: MIME_BY_EXT[ext] ?? "application/octet-stream",
								sizeBytes: st.size,
								downloadUrl: `/api/deliverables/${workItem.id}/${id}`,
								createdAt: new Date().toISOString(),
							};
							deliverables.push(ref);
							this.#store.updateWorkItem(workItem.id, { deliverables });
							traceLines.push(`- [deliverable] ${filename} -> ${ref.downloadUrl}`);
							toolOutput = JSON.stringify({ ok: true, deliverable: ref });
						} else if (toolName === "update_vault") {
							const resVault = this.#vault.writeDoc(
								String(args.relPath ?? ""),
								String(args.content ?? ""),
								Boolean(args.append),
							);
							traceLines.push(`- [update_vault] ${resVault.path} (${resVault.output})`);
							toolOutput = JSON.stringify({ ok: true, ...resVault });
						} else if (toolName === "manage_ui_space") {
							const action = String(args.action ?? "list");
							if (action === "list") {
								toolOutput = JSON.stringify(this.#ui.getSidebar());
							} else if (action === "delete") {
								const ok = this.#ui.deleteSpace(String(args.slug ?? ""));
								traceLines.push(`- [manage_ui_space] delete ${String(args.slug ?? "")} ok=${ok}`);
								toolOutput = JSON.stringify({ ok });
							} else {
								const space = this.#ui.upsertSpace({
									slug: String(args.slug ?? "custom-space"),
									title: String(args.title ?? "Custom Space"),
									subtitle: args.subtitle ? String(args.subtitle) : undefined,
									icon: args.icon ? String(args.icon) : "◆",
									blocks: Array.isArray(args.blocks) ? (args.blocks as UiSpaceBlock[]) : [],
									widgetFilename: args.widgetFilename ? String(args.widgetFilename) : undefined,
									widgetCode: args.widgetCode ? String(args.widgetCode) : undefined,
								});
								traceLines.push(`- [manage_ui_space] upsert ${space.slug}`);
								toolOutput = JSON.stringify({ ok: true, space });
							}
						} else if (toolName === "send_email") {
							const sent = await this.#mail.send({
								to: args.to ? String(args.to) : undefined,
								subject: String(args.subject ?? "Message from ada-bot"),
								text: String(args.text ?? ""),
								traceId,
							});
							traceLines.push(`- [send_email] to=${sent.to} id=${sent.messageId}`);
							toolOutput = JSON.stringify({ ok: true, ...sent });
						} else if (toolName === "exa_search") {
							toolOutput = await this.#exa.search(
								String(args.query ?? ""),
								typeof args.numResults === "number" ? args.numResults : 5,
								traceId,
							);
							traceLines.push(`- [exa_search] ${String(args.query ?? "")}`);
						} else if (toolName === "exa_contents") {
							const urls = Array.isArray(args.urls) ? args.urls.map(String) : [];
							toolOutput = await this.#exa.contents(urls, traceId);
							traceLines.push(`- [exa_contents] ${urls.length} urls`);
						} else if (toolName === "compact_context") {
							const doneSoFar = String(args.doneSoFar ?? "").trim();
							const keyFacts = String(args.keyFactsAndPaths ?? "").trim();
							const nextGoal = String(args.nextGoal ?? "").trim();
							let vaultResult: unknown = null;
							if (args.persistToVault && typeof args.persistToVault === "object") {
								const pv = args.persistToVault as { relPath?: unknown; content?: unknown; append?: unknown };
								if (typeof pv.relPath === "string" && typeof pv.content === "string") {
									vaultResult = this.#vault.writeDoc(pv.relPath, pv.content, Boolean(pv.append));
									traceLines.push(`- [compact_context -> vault] ${pv.relPath}`);
								}
							}
							const handoff = [
								"## Done So Far",
								doneSoFar || "(none specified)",
								...(keyFacts ? ["", "## Key Facts, Paths & Deliverables", keyFacts] : []),
								"",
								"## Next Goal",
								nextGoal || "Continue and complete the task.",
							].join("\n");
							pendingSelfCompaction = { handoff, beforeTokens: currentTokens };
							toolOutput = JSON.stringify({ ok: true, compacted: true, persistedToVault: Boolean(vaultResult) });
						} else if (toolName === "finish_task") {
							if (state.pendingAmendments.length > 0) {
								toolOutput = "New follow-up modification arrived; please incorporate it before calling finish_task.";
							} else {
								finishedSummary = String(args.summary ?? "Task completed.").trim();
								toolOutput = JSON.stringify({ ok: true, status: "completed" });
							}
						} else {
							toolOutput = `Unknown tool: ${toolName}`;
						}
					} catch (err) {
						toolOutput = `Tool error (${toolName}): ${this.#secrets.redact(err instanceof Error ? err.message : String(err))}`;
					}

					messages.push({
						role: "tool",
						tool_call_id: call.id,
						name: toolName,
						content: this.#secrets.redact(toolOutput),
					});
				}

				if (pendingSelfCompaction !== null && finishedSummary === null) {
					compactionCount += 1;
					messages.length = 0;
					messages.push(systemMsg, initialUserMsg, {
						role: "user",
						content: `[SELF-COMPACTED WORKER CONTEXT #${compactionCount} — old tool calls/logs dropped]\n\n${pendingSelfCompaction.handoff}`,
					});
					const afterTokens = estimateMessageTokens(messages);
					lastPromptTokens = afterTokens;
					traceLines.push(
						`- [compact_context self] ${pendingSelfCompaction.beforeTokens} -> ${afterTokens} tokens`,
					);
					this.#logger.info("worker", "worker.context_compacted", {
						traceId,
						taskId: workItem.id,
						workerId: state.workerId,
						meta: {
							reason: "self",
							beforeTokens: pendingSelfCompaction.beforeTokens,
							afterTokens,
							compactionCount,
						},
					});
				}

				if (finishedSummary !== null && state.pendingAmendments.length === 0) {
					break;
				}
			}

			if (state.aborted) return;

			const finalSummary = this.#secrets.redact(finishedSummary ?? "Worker reached turn limit and saved partial output.");
			traceLines.push("", `## Summary`, finalSummary, "", `Finished: ${new Date().toISOString()}`);
			writeFileSync(join(taskDir, "trace.md"), `${traceLines.join("\n")}\n`, "utf8");

			const completedItem = this.#store.updateWorkItem(workItem.id, {
				status: "done",
				deliverables,
				summary: finalSummary,
				completedAt: new Date().toISOString(),
			})!;
			this.#store.finishWorker(state.workerId, "done");
			this.#active.delete(state.workerId);

			this.#logger.info("worker", "worker.completed", {
				traceId,
				taskId: workItem.id,
				workerId: state.workerId,
				channel: workItem.channel,
				durationMs: Math.round(performance.now() - started),
				meta: { deliverables: deliverables.length },
			});

			await this.#onComplete({
				workItem: completedItem,
				workerId: state.workerId,
				summary: finalSummary,
				deliverables,
				success: true,
			});
		} catch (err) {
			if (state.aborted) return;
			const errMsg = this.#secrets.redact(err instanceof Error ? err.message : String(err));
			this.#store.finishWorker(state.workerId, "failed", errMsg);
			this.#active.delete(state.workerId);

			const latest = this.#store.getWorkItem(workItem.id);
			const attempts = latest?.attempts ?? workItem.attempts + 1;
			if (attempts >= 3) {
				const failedItem = this.#store.updateWorkItem(workItem.id, {
					status: "failed",
					summary: `Failed after ${attempts} attempts: ${errMsg}`,
					completedAt: new Date().toISOString(),
				})!;
				this.#logger.error("worker", "worker.failed_permanent", {
					traceId,
					taskId: workItem.id,
					workerId: state.workerId,
					durationMs: Math.round(performance.now() - started),
					meta: { attempts, error: errMsg },
				});
				await this.#onComplete({
					workItem: failedItem,
					workerId: state.workerId,
					summary: failedItem.summary ?? errMsg,
					deliverables,
					success: false,
					error: errMsg,
				});
			} else {
				// Leave work row open as 'queued' so the Delivery Bell respawns cleanly
				this.#store.updateWorkItem(workItem.id, { status: "queued", workerId: null });
				this.#logger.warn("worker", "worker.failed_retryable", {
					traceId,
					taskId: workItem.id,
					workerId: state.workerId,
					durationMs: Math.round(performance.now() - started),
					meta: { attempts, error: errMsg },
				});
			}
		}
	}

	canSpawnMore(): boolean {
		return this.#active.size < this.#config.get().maxConcurrentWorkers;
	}
}

export function normalizeScope(scope: string): string {
	return scope
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}
