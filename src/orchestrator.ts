import { randomUUID } from "node:crypto";
import type { MailChannel } from "./channels/mail.ts";
import { KNOWN_MODELS, modelContextWindow, type ConfigStore } from "./config.ts";
import { estimateMessageTokens, evaluateContextBudget, formatContextBanner } from "./context-budget.ts";
import type { Store } from "./db.ts";
import type { LlmClient, LlmMessage, LlmToolDefinition } from "./llm.ts";
import type { StructuredLogger } from "./logger.ts";
import type { SecretVault } from "./secrets.ts";
import type { ExaClient } from "./tools/exa.ts";
import type {
	AttachmentRef,
	Channel,
	ChatMessageRecord,
	ProviderName,
	TimerKind,
} from "./types.ts";
import type { UiStore } from "./ui-store.ts";
import type { TaskVault } from "./vault.ts";
import type { WorkerCompletionEvent, WorkerRunner } from "./worker-runner.ts";
import { parseDurationMs } from "./bell.ts";

export interface IncomingMessage {
	channel: Channel;
	sender: string;
	text: string;
	attachments?: AttachmentRef[];
	replyTo?: string;
	traceId?: string;
}

export interface OrchestratorReply {
	traceId: string;
	userMessage: ChatMessageRecord;
	assistantMessage: ChatMessageRecord;
	workItemId: string | null;
	workerId: string | null;
	routedToExistingWorker: boolean;
}

export class Orchestrator {
	readonly #store: Store;
	readonly #llm: LlmClient;
	readonly #secrets: SecretVault;
	readonly #vault: TaskVault;
	readonly #ui: UiStore;
	readonly #exa: ExaClient;
	readonly #mail: MailChannel;
	readonly #config: ConfigStore;
	readonly #logger: StructuredLogger;
	#workers!: WorkerRunner;
	readonly #eventListeners = new Set<(event: string, payload: unknown) => void>();
	#turnChain: Promise<unknown> = Promise.resolve();

	constructor(deps: {
		store: Store;
		llm: LlmClient;
		secrets: SecretVault;
		vault: TaskVault;
		ui: UiStore;
		exa: ExaClient;
		mail: MailChannel;
		config: ConfigStore;
		logger: StructuredLogger;
	}) {
		this.#store = deps.store;
		this.#llm = deps.llm;
		this.#secrets = deps.secrets;
		this.#vault = deps.vault;
		this.#ui = deps.ui;
		this.#exa = deps.exa;
		this.#mail = deps.mail;
		this.#config = deps.config;
		this.#logger = deps.logger;
	}

	bindWorkers(workers: WorkerRunner): void {
		this.#workers = workers;
	}

	onEvent(listener: (event: string, payload: unknown) => void): () => void {
		this.#eventListeners.add(listener);
		return () => this.#eventListeners.delete(listener);
	}

	#emit(event: string, payload: unknown): void {
		for (const fn of this.#eventListeners) {
			try {
				fn(event, payload);
			} catch {
				// ignore
			}
		}
	}

	async handleMessage(input: IncomingMessage): Promise<OrchestratorReply> {
		// Serialize quick orchestrator turns so SQLite & conversation order stay coherent
		const run = this.#turnChain.then(() => this.#processMessage(input));
		this.#turnChain = run.catch(() => undefined);
		return await run;
	}

	async handleWorkerCompletion(event: WorkerCompletionEvent): Promise<void> {
		const { workItem, workerId, summary, deliverables, success } = event;
		if (workItem.channel === "system") {
			this.#logger.info("orchestrator", "orchestrator.system_task_completed", {
				taskId: workItem.id,
				workerId,
				channel: workItem.channel,
				meta: { success, title: workItem.title },
			});
			this.#emit("work.updated", workItem);
			return;
		}
		const delivText =
			deliverables.length > 0
				? `\n\n${deliverables
						.map((d) => `- [${d.filename}](${d.downloadUrl})`)
						.join("\n")}`
				: "";

		let humanText = "";
		try {
			const recentUser = this.#store
				.listMessages({ limit: 8 })
				.reverse()
				.find((m) => m.role === "user" && m.channel === workItem.channel);
			const res = await this.#llm.chat({
				messages: [
					{
						role: "system",
						content: [
							"You are Ada, a warm, concise personal assistant reporting back to your human user after a background worker finished a job.",
							"Write a short, natural, human-friendly update (2-4 lines max) in the same language as the user's request.",
							"NEVER include raw task IDs, worker IDs, internal file paths (/data/...), sha256 hashes, HTTP status codes, or robotic templates like 'Task ... completed'.",
							"Just tell the user clearly what was done (or what went wrong if it failed) and highlight the useful outcome.",
						].join("\n"),
					},
					{
						role: "user",
						content: [
							`User request context: ${recentUser?.text ?? workItem.title}`,
							`Outcome: ${success ? "SUCCESS" : "FAILED"}`,
							`Deliverables: ${deliverables.map((d) => d.filename).join(", ") || "none"}`,
							`Worker internal technical report:\n${summary}`,
						].join("\n\n"),
					},
				],
				taskId: workItem.id,
				workerId,
				channel: workItem.channel,
				timeoutMs: 25_000,
			});
			humanText = this.#secrets.redact(res.content.trim());
		} catch (err) {
			this.#logger.warn("orchestrator", "orchestrator.humanize_fallback", {
				taskId: workItem.id,
				workerId,
				meta: { error: err instanceof Error ? err.message : String(err) },
			});
		}

		const fallback = success
			? `Fatto: ${workItem.title}.`
			: `Non sono riuscita a completare "${workItem.title}": ${summary.slice(0, 240)}`;
		const text = `${humanText || fallback}${delivText}`;

		const msg = this.#store.addMessage({
			channel: workItem.channel,
			role: "assistant",
			sender: "ada",
			text,
			taskId: workItem.id,
			workerId,
			deliverables,
		});

		this.#logger.info("orchestrator", "orchestrator.delivery_posted", {
			taskId: workItem.id,
			workerId,
			channel: workItem.channel,
			meta: { success, deliverables: deliverables.length, messageId: msg.id },
		});
		this.#emit("message.created", msg);
		this.#emit("work.updated", workItem);

		if (workItem.channel === "mail" && this.#mail.isConfigured()) {
			try {
				await this.#mail.send({
					to: workItem.replyTo ?? undefined,
					subject: `Re: ${workItem.title}`,
					text,
				});
			} catch (err) {
				this.#logger.error("orchestrator", "orchestrator.mail_delivery_failed", {
					taskId: workItem.id,
					meta: { error: err instanceof Error ? err.message : String(err) },
				});
			}
		}
	}

	#buildTools(): LlmToolDefinition[] {
		// STRICT SECRETARY ARCHITECTURE:
		// Ada NEVER executes work directly (no bash, no file read/write, no web search, no UI/vault edits, no email sends).
		// She ONLY plans, delegates/routes to background workers, queries engine status, checks secret availability,
		// schedules timers, and switches active model — staying 100% free to reply immediately on every channel.
		return [
			{
				type: "function",
				function: {
					name: "spawn_or_route_worker",
					description:
						"Delegate ANY operational task (shell commands, file analysis, vault rule/note updates, UI Space/menu changes, web search, email sending, package installs, deliverables) to a background worker. IMPORTANT: If the user is asking for a modification or follow-up on an ALREADY ACTIVE task/scope, pass its existing taskId or matching scope so it routes to the SAME running worker instead of spawning a duplicate.",
					parameters: {
						type: "object",
						properties: {
							title: { type: "string", description: "Short task title" },
							scope: { type: "string", description: "Stable kebab-case scope key (e.g. 'sales-report', 'ui-menu', 'vault-rules')" },
							instructions: { type: "string", description: "Clear, self-contained plan and instructions for the worker" },
							contextHints: {
								type: "array",
								description:
									"Optional list of specific /data/vault/... files, /data/... paths, or memory pointers the worker should read first for this task",
								items: { type: "string" },
							},
							taskId: { type: "string", description: "Existing active taskId if this is a follow-up modification" },
						},
						required: ["title", "scope", "instructions"],
					},
				},
			},
			{
				type: "function",
				function: {
					name: "message_worker",
					description:
						"Send a follow-up question, status check, or steering instruction to an already-running worker without blocking.",
					parameters: {
						type: "object",
						properties: {
							workerId: { type: "string", description: "Active workerId" },
							message: { type: "string", description: "Message or instruction to deliver to the worker" },
						},
						required: ["workerId", "message"],
					},
				},
			},
			{
				type: "function",
				function: {
					name: "list_work",
					description: "Inspect engine state: open/recent work items, active workers, sidebar Spaces, and vault stats.",
					parameters: { type: "object", properties: {} },
				},
			},
			{
				type: "function",
				function: {
					name: "manage_timer",
					description: "Create, list, or delete operator timers/reminders.",
					parameters: {
						type: "object",
						properties: {
							action: { type: "string", enum: ["create", "list", "delete"] },
							id: { type: "string", description: "Timer ID for delete" },
							name: { type: "string", description: "Friendly timer name" },
							kind: { type: "string", enum: ["once", "interval", "daily", "weekly"] },
							schedule: {
								type: "string",
								description: "Delay/interval like '60s', '5m', '1h' or ISO timestamp for 'once'",
							},
							prompt: { type: "string", description: "Message/instruction delivered when timer fires" },
						},
						required: ["action"],
					},
				},
			},
			{
				type: "function",
				function: {
					name: "check_secrets",
					description:
						"Check which Docker secrets are currently mounted and available (returns secret NAMES and boolean status ONLY, never values) and refresh dynamic capabilities.",
					parameters: { type: "object", properties: {} },
				},
			},
			{
				type: "function",
				function: {
					name: "compact_context",
					description:
						"Self-compact your own orchestrator conversation context to stay slim and sharp. Decide what to keep in `summary`, what durable facts/decisions to persist to /data/vault/Tech/Memory/ via `vaultMemoryNotes` (delegated automatically to a background worker), and discard everything else. All raw messages remain safely archived in SQLite.",
					parameters: {
						type: "object",
						properties: {
							summary: {
								type: "string",
								description:
									"Concise working memory to carry forward: active topics, open decisions, ongoing commitments, and current operator preferences",
							},
							keepLastMessages: {
								type: "number",
								description: "How many most recent raw messages to keep uncompacted after the cursor (default 4, range 0-12)",
							},
							vaultMemoryNotes: {
								type: "string",
								description:
									"Optional durable facts, rules, or project updates to persist into /data/vault/Tech/Memory/ (a background worker will write and re-index them)",
							},
						},
						required: ["summary"],
					},
				},
			},
			{
				type: "function",
				function: {
					name: "set_model",
					description: "Change the active LLM provider/model for both orchestrator and workers.",
					parameters: {
						type: "object",
						properties: {
							provider: { type: "string", enum: ["opencode-go", "openrouter"] },
							modelId: { type: "string" },
						},
						required: ["provider", "modelId"],
					},
				},
			},
		];
	}

	async #processMessage(input: IncomingMessage): Promise<OrchestratorReply> {
		const traceId = input.traceId ?? `tr-${randomUUID().slice(0, 8)}`;
		const started = performance.now();
		const attachments = input.attachments ?? [];

		const userMsg = this.#store.addMessage({
			channel: input.channel,
			role: "user",
			sender: input.sender,
			text: input.text,
			attachments,
			traceId,
		});

		this.#logger.info("orchestrator", "message.inbound", {
			traceId,
			channel: input.channel,
			meta: { sender: input.sender, messageId: userMsg.id, attachments: attachments.length, chars: input.text.length },
		});
		this.#emit("message.created", userMsg);

		const activeWorkers = this.#workers.activeWorkers();
		const openWork = this.#store.listOpenWorkItems();
		const secretInv = this.#secrets.inventory();
		const vaultCtx = this.#vault.readContext(3500);
		const cfg = this.#config.get();
		const modelMax = modelContextWindow(cfg.model.provider, cfg.model.modelId);
		const orchSoft = Math.min(cfg.context.orchestratorSoftTokens, Math.round(modelMax * 0.4));
		const orchHard = Math.min(cfg.context.orchestratorHardTokens, Math.round(modelMax * 0.6));

		let orchCtx = this.#store.getOrchestratorContext();
		let historyRows = this.#store
			.listMessagesAfter(orchCtx.compactedUpToId, 200)
			.filter((m) => m.id !== userMsg.id);

		const activeSummary =
			openWork.length === 0
				? "None."
				: openWork
						.map(
							(w) =>
								`- taskId=${w.id} | scope=${w.scope} | status=${w.status} | workerId=${w.workerId ?? "none"} | alive=${this.#workers.isWorkerAlive(w.workerId)} | title=${w.title}`,
						)
						.join("\n");

		const buildHistoryMessages = (rows: ChatMessageRecord[], summaryText: string): LlmMessage[] => {
			const out: LlmMessage[] = [];
			if (summaryText.trim().length > 0) {
				out.push({
					role: "assistant",
					content: `[Compacted memory from earlier turns]\n${summaryText.trim()}`,
				});
			}
			for (const m of rows) {
				out.push({
					role: m.role === "assistant" ? "assistant" : "user",
					content: m.role === "assistant" ? m.text : `[${m.channel}/${m.sender}] ${m.text}`,
				});
			}
			return out;
		};

		let recentHistory = buildHistoryMessages(historyRows, orchCtx.summary);
		const attachmentPrompt =
			attachments.length > 0
				? `\n\nUploaded attachments:\n${attachments
						.map((a) => `- ${a.filename} (${a.mimeType}, ${a.sizeBytes} bytes) path=${a.path}`)
						.join("\n")}`
				: "";

		const systemBase = [
			"You are Ada (`ada-bot`), the operator's always-free personal secretary and orchestrator.",
			"Your role: reply immediately and clearly in chat, plan work, delegate ALL execution to background workers via `spawn_or_route_worker` (passing `contextHints` so each worker knows which vault/disk files to read), communicate with active workers via `message_worker`, and monitor engine state via `list_work` / `check_secrets`.",
			"You have NO execution tools (no bash, no file read/write, no direct web search, no direct UI or vault edits, no direct email sends). You NEVER get stuck doing work yourself — you ALWAYS stay free to talk to the operator, mail, or supervisor.",
			"",
			"CRITICAL RULES:",
			"1. Never leak or invent secrets. `check_secrets` only reports availability by name.",
			"2. Whenever the user asks for ANY operational action — shell commands, file analysis, saving a vault rule/note, creating/removing a UI Space/menu item, searching the web with Exa, sending a NEW email from Web/Supervisor, installing packages, or creating deliverables — call `spawn_or_route_worker` immediately with a crisp plan (and `contextHints` when specific vault/data paths matter) and return right away.",
			"3. EMAIL CHANNEL RULE (messages arriving from `[mail/...]`): Your reply text on `mail` is AUTOMATICALLY emailed back to the sender when you do NOT spawn a worker! So if an inbound email is a test, greeting, or simple status/chat question you can answer directly (or via `list_work` / `check_secrets`), DO NOT spawn a worker just to send a reply email — answer directly in 1 turn so the user receives one fast reply in seconds. Only spawn a worker from an email if the email asks for real background work (commands, files, Exa search, UI/vault edits, deliverables), and NEVER tell that worker to call `send_email` to reply to the sender because the engine automatically emails your final completion summary.",
			"4. ANTI-DUPLICATION ROUTING: Check the Open Work Items list below! If the user is sending a follow-up modification/addition to an already-active task, call `spawn_or_route_worker` with that existing `taskId` and `scope` (or `message_worker`) so it routes to the SAME running worker.",
			"5. SELF-COMPACTION (SLIM CONTEXT): Watch the `[Context quota: ...]` line below. Keep your own context very lean! When you cross the soft threshold (or finish a big topic), call `compact_context` to keep only what matters in `summary`, send durable facts to `/data/vault/Tech/Memory/` via `vaultMemoryNotes`, and discard noisy old turns.",
			"6. For quick UI changes (adding/removing a sidebar Space), tell the worker to use `manage_ui_space` directly and call `finish_task` right away so it completes in a few seconds.",
			"7. Reply in the same language as the user's message, in a natural, concise human tone (1-3 lines). Do NOT clutter chat replies with internal task IDs, worker IDs, scopes, or technical file paths unless the user explicitly asks for technical details.",
			"",
			`Active model: ${cfg.model.provider}/${cfg.model.modelId}`,
			`Secret availability: ${secretInv.map((s) => `${s.name}=${s.available ? "yes" : "no"}`).join(", ")}`,
			`Active running workers count: ${activeWorkers.length}/${cfg.maxConcurrentWorkers}`,
			`Open work items:\n${activeSummary}`,
			"",
			"## Local Task Vault Context",
			vaultCtx,
		].join("\n");

		const currentUserMsg: LlmMessage = {
			role: "user",
			content: `[${input.channel}/${input.sender}] ${input.text}${attachmentPrompt}`,
		};

		let estimatedTokens = Math.max(
			orchCtx.lastPromptTokens,
			estimateMessageTokens([{ role: "system", content: systemBase }, ...recentHistory, currentUserMsg]),
		);
		let budget = evaluateContextBudget({
			usedTokens: estimatedTokens,
			softLimit: orchSoft,
			hardLimit: orchHard,
			modelContextWindow: modelMax,
		});

		// Hard safety-net auto-compaction if Ada exceeded her slim hard cap without self-compacting
		if (budget.level === "hard" && historyRows.length > 6) {
			const beforeTokens = estimatedTokens;
			const keepTail = 4;
			const toCompact = historyRows.slice(0, Math.max(0, historyRows.length - keepTail));
			const newCursor = toCompact[toCompact.length - 1]?.id ?? orchCtx.compactedUpToId;
			let autoSummary = orchCtx.summary;
			try {
				const sumRes = await this.#llm.chat({
					messages: [
						{
							role: "system",
							content:
								"Compress Ada's orchestrator conversation into a crisp working memory summary (max 15 bullet points): active threads, operator rules/preferences, open work items, and important decisions. Drop chitchat and obsolete details.",
						},
						{
							role: "user",
							content: [
								orchCtx.summary ? `Previous summary:\n${orchCtx.summary}` : "",
								"Messages to compact:\n" +
									toCompact.map((m) => `[${m.channel}/${m.sender}] ${m.text.slice(0, 600)}`).join("\n"),
							]
								.filter(Boolean)
								.join("\n\n"),
						},
					],
					traceId,
					channel: input.channel,
					timeoutMs: 25_000,
				});
				if (sumRes.content.trim()) autoSummary = this.#secrets.redact(sumRes.content.trim());
			} catch {
				autoSummary = `${orchCtx.summary ? `${orchCtx.summary}\n` : ""}Auto-compacted ${toCompact.length} older messages up to #${newCursor}.`;
			}
			orchCtx = this.#store.saveOrchestratorContext({
				summary: autoSummary,
				compactedUpToId: newCursor,
				lastPromptTokens: 0,
			});
			historyRows = historyRows.slice(-keepTail);
			recentHistory = buildHistoryMessages(historyRows, orchCtx.summary);
			estimatedTokens = estimateMessageTokens([{ role: "system", content: systemBase }, ...recentHistory, currentUserMsg]);
			this.#store.updateOrchestratorPromptTokens(estimatedTokens);
			budget = evaluateContextBudget({
				usedTokens: estimatedTokens,
				softLimit: orchSoft,
				hardLimit: orchHard,
				modelContextWindow: modelMax,
			});
			this.#logger.warn("orchestrator", "orchestrator.context_compacted", {
				traceId,
				channel: input.channel,
				meta: { reason: "hard-cap", beforeTokens, afterTokens: estimatedTokens, compactedUpToId: newCursor },
			});
		}

		const contextBanner = formatContextBanner("orchestrator", budget);
		const messages: LlmMessage[] = [
			{
				role: "system",
				content: `${systemBase}\n\n## Live Context Quota\n${contextBanner}`,
			},
			...recentHistory,
			{
				role: "user",
				content: `${contextBanner}\n\n[${input.channel}/${input.sender}] ${input.text}${attachmentPrompt}`,
			},
		];

		let createdWorkId: string | null = null;
		let activeWorkerId: string | null = null;
		let routedToExistingWorker = false;
		let calledAnyTool = false;
		let guardRetries = 0;
		let replyText = "";

		try {
			for (let turn = 1; turn <= 6; turn++) {
				const res = await this.#llm.chat({
					messages,
					tools: this.#buildTools(),
					traceId,
					channel: input.channel,
				});
				if (typeof res.usage?.prompt_tokens === "number" && res.usage.prompt_tokens > 0) {
					this.#store.updateOrchestratorPromptTokens(res.usage.prompt_tokens);
				}

				if (res.toolCalls.length === 0) {
					const draft = res.content.trim();
					// Anti-hallucination guard: if Ada claims she delegated/started a worker or performed an action
					// without making ANY real tool call in this turn, force her to actually call the tool.
					const claimsDelegation =
						!calledAnyTool &&
						guardRetries < 2 &&
						/\b(worker|delegat|delega|avviat[oa]|fatto subito|manage_ui_space|spawn_or_route_worker|send_email|exa_search|scope\s+`)/i.test(
							draft,
						);
					if (claimsDelegation) {
						guardRetries += 1;
						this.#logger.warn("orchestrator", "orchestrator.hallucinated_tool_guard", {
							traceId,
							channel: input.channel,
							meta: { guardRetries, draftPreview: draft.slice(0, 160) },
						});
						messages.push({ role: "assistant", content: draft });
						messages.push({
							role: "user",
							content:
								"[SYSTEM GUARD] You wrote a reply claiming you delegated or executed an action, but you made ZERO tool calls. Do NOT pretend to spawn a worker or execute actions in text. Call `spawn_or_route_worker` (or the appropriate tool) right now.",
						});
						continue;
					}
					replyText = draft;
					break;
				}

				calledAnyTool = true;
				messages.push({
					role: "assistant",
					content: res.content || null,
					tool_calls: res.toolCalls,
				});

				for (const call of res.toolCalls) {
					const name = call.function.name;
					let args: Record<string, unknown> = {};
					try {
						args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
					} catch {
						args = {};
					}

					let resultText = "";
					try {
						if (name === "spawn_or_route_worker") {
							const title = String(args.title ?? "Background task");
							const scope = String(args.scope ?? "general");
							const instructions = String(args.instructions ?? input.text);
							const requestedTaskId = args.taskId ? String(args.taskId) : undefined;
							const contextHints = Array.isArray(args.contextHints)
								? args.contextHints.map(String).filter((s) => s.trim().length > 0)
								: [];

							const existing = this.#workers.findActiveByScopeOrTask(requestedTaskId, scope);
							if (existing) {
								const routedText =
									contextHints.length > 0
										? `${instructions}\n\nContext pointers:\n${contextHints.map((h) => `- ${h}`).join("\n")}`
										: instructions;
								this.#workers.routeAmendment(existing.workerId, routedText, traceId);
								createdWorkId = existing.taskId;
								activeWorkerId = existing.workerId;
								routedToExistingWorker = true;
								resultText = JSON.stringify({
									ok: true,
									routedToExistingWorker: true,
									taskId: existing.taskId,
									workerId: existing.workerId,
									scope: existing.scope,
								});
							} else {
								const taskId = `task-${randomUUID().slice(0, 8)}`;
								const work = this.#store.createWorkItem({
									id: taskId,
									title,
									description: instructions,
									scope,
									channel: input.channel,
									replyTo: input.replyTo ?? null,
								});
								const workerId = this.#workers.spawn(work, { attachments, contextHints, traceId });
								createdWorkId = taskId;
								activeWorkerId = workerId;
								this.#emit("work.updated", this.#store.getWorkItem(taskId));
								resultText = JSON.stringify({
									ok: true,
									routedToExistingWorker: false,
									taskId,
									workerId,
									scope,
								});
							}
						} else if (name === "message_worker") {
							const wId = String(args.workerId ?? "");
							const msg = String(args.message ?? "");
							const ok = this.#workers.routeAmendment(wId, msg, traceId);
							if (ok) {
								activeWorkerId = wId;
								routedToExistingWorker = true;
							}
							resultText = JSON.stringify({ ok, workerId: wId });
						} else if (name === "list_work") {
							resultText = JSON.stringify({
								open: this.#store.listOpenWorkItems(),
								recent: this.#store.listWorkItems(15),
								activeWorkers: this.#workers.activeWorkers().map((w) => ({
									workerId: w.workerId,
									taskId: w.taskId,
									scope: w.scope,
								})),
								sidebarSpaces: this.#ui.getSidebar().spaces,
								vault: this.#vault.stats(),
							});
						} else if (name === "manage_timer") {
							const action = String(args.action ?? "list");
							if (action === "list") {
								resultText = JSON.stringify({ timers: this.#store.listTimers() });
							} else if (action === "delete") {
								resultText = JSON.stringify({ ok: this.#store.deleteTimer(String(args.id ?? "")) });
							} else {
								const kind = (String(args.kind ?? "once") as TimerKind) || "once";
								const schedule = String(args.schedule ?? "60s");
								const nowMs = Date.now();
								const dur = parseDurationMs(schedule);
								const parsedIso = Date.parse(schedule);
								const nextRunAt =
									dur !== null
										? new Date(nowMs + dur).toISOString()
										: Number.isFinite(parsedIso)
											? new Date(parsedIso).toISOString()
											: new Date(nowMs + 60_000).toISOString();
								const timer = this.#store.createTimer({
									id: `tmr-${randomUUID().slice(0, 8)}`,
									name: String(args.name ?? "Reminder"),
									kind,
									schedule,
									prompt: String(args.prompt ?? "Timer triggered"),
									channel: input.channel === "timer" ? "web" : input.channel,
									nextRunAt,
								});
								this.#logger.info("timer", "timer.created", {
									traceId,
									channel: input.channel,
									meta: { timerId: timer.id, kind: timer.kind, nextRunAt: timer.nextRunAt },
								});
								resultText = JSON.stringify({ ok: true, timer });
							}
						} else if (name === "check_secrets") {
							const inv = this.#secrets.reload();
							this.#logger.info("secrets", "secrets.checked", {
								traceId,
								channel: input.channel,
								meta: { available: inv.filter((s) => s.available).map((s) => s.name) },
							});
							resultText = JSON.stringify({
								secrets: inv,
								integrations: {
									opencode: this.#secrets.has("opencode_api_key"),
									openrouter: this.#secrets.has("openrouter_api_key"),
									exa: this.#exa.isConfigured(),
									agentmail: this.#mail.isConfigured(),
								},
							});
						} else if (name === "compact_context") {
							const summaryText = this.#secrets.redact(String(args.summary ?? "").trim());
							if (!summaryText) throw new Error("Field 'summary' is required for compact_context");
							const keepLast = Math.min(Math.max(Math.floor(Number(args.keepLastMessages ?? 4)), 0), 12);
							const cutoffIdx = Math.max(0, historyRows.length - keepLast);
							const newCursor =
								cutoffIdx > 0
									? historyRows[cutoffIdx - 1].id
									: keepLast === 0
										? userMsg.id - 1
										: orchCtx.compactedUpToId;
							const saved = this.#store.saveOrchestratorContext({
								summary: summaryText,
								compactedUpToId: Math.max(orchCtx.compactedUpToId, newCursor),
								lastPromptTokens: Math.ceil(summaryText.length / 4) + 1200,
							});
							orchCtx = saved;

							let vaultTaskId: string | null = null;
							const vaultNotes = typeof args.vaultMemoryNotes === "string" ? args.vaultMemoryNotes.trim() : "";
							if (vaultNotes.length > 0) {
								const persistTaskId = `task-${randomUUID().slice(0, 8)}`;
								const persistWork = this.#store.createWorkItem({
									id: persistTaskId,
									title: "Persist compacted memory to Task Vault",
									description: [
										"Persist the following durable memory notes into /data/vault/Tech/Memory/ (update STATE.md, OPEN.md, SUMMARY.md, or today's daily log under Tech/Memory/logs/ as appropriate) using `update_vault` so ./indexer.sh and ./check-links.sh run cleanly.",
										"Do not invent facts; keep entries concise and factual.",
										"",
										vaultNotes,
									].join("\n"),
									scope: "vault-memory-persist",
									channel: "system",
									replyTo: null,
								});
								this.#workers.spawn(persistWork, { traceId, reason: "orchestrator-compaction-vault" });
								vaultTaskId = persistTaskId;
							}

							this.#logger.info("orchestrator", "orchestrator.context_compacted", {
								traceId,
								channel: input.channel,
								meta: {
									reason: "self",
									beforeTokens: estimatedTokens,
									compactedUpToId: saved.compactedUpToId,
									compactionsCount: saved.compactionsCount,
									keepLast,
									vaultTaskId,
								},
							});
							resultText = JSON.stringify({
								ok: true,
								compactedUpToId: saved.compactedUpToId,
								compactionsCount: saved.compactionsCount,
								vaultPersistTaskId: vaultTaskId,
							});
						} else if (name === "set_model") {
							const provider = String(args.provider ?? "opencode-go") as ProviderName;
							const modelId = String(args.modelId ?? "deepseek-v4.1-flash");
							const updated = this.#config.update({ model: { ...cfg.model, provider, modelId } });
							this.#logger.info("config", "config.model_updated", {
								traceId,
								meta: { provider, modelId },
							});
							resultText = JSON.stringify({ ok: true, model: updated.model, knownModels: KNOWN_MODELS });
						} else {
							resultText = `Unknown tool: ${name}`;
						}
					} catch (err) {
						resultText = `Tool error (${name}): ${this.#secrets.redact(err instanceof Error ? err.message : String(err))}`;
					}

					messages.push({
						role: "tool",
						tool_call_id: call.id,
						name,
						content: this.#secrets.redact(resultText),
					});
				}
			}
		} catch (err) {
			const errMsg = this.#secrets.redact(err instanceof Error ? err.message : String(err));
			this.#logger.error("orchestrator", "orchestrator.turn_error", {
				traceId,
				channel: input.channel,
				durationMs: Math.round(performance.now() - started),
				meta: { error: errMsg },
			});
			replyText = `I encountered an error processing your request: ${errMsg}`;
		}

		const safeReply = this.#secrets.redact(replyText || "Done.");
		const assistantMsg = this.#store.addMessage({
			channel: input.channel,
			role: "assistant",
			sender: "ada",
			text: safeReply,
			taskId: createdWorkId,
			workerId: activeWorkerId,
			traceId,
		});

		this.#logger.info("orchestrator", "message.outbound", {
			traceId,
			taskId: createdWorkId ?? undefined,
			workerId: activeWorkerId ?? undefined,
			channel: input.channel,
			durationMs: Math.round(performance.now() - started),
			meta: { messageId: assistantMsg.id, routedToExistingWorker, chars: safeReply.length },
		});
		this.#emit("message.created", assistantMsg);

		return {
			traceId,
			userMessage: userMsg,
			assistantMessage: assistantMsg,
			workItemId: createdWorkId,
			workerId: activeWorkerId,
			routedToExistingWorker,
		};
	}
}
