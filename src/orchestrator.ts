import { randomUUID } from "node:crypto";
import type { MailChannel } from "./channels/mail.ts";
import { KNOWN_MODELS, type ConfigStore } from "./config.ts";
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
	UiSpaceBlock,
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
		const delivText =
			deliverables.length > 0
				? `\n\nDeliverables:\n${deliverables
						.map((d) => `- [${d.filename}](${d.downloadUrl}) (${d.sizeBytes} bytes)`)
						.join("\n")}`
				: "";
		const prefix = success
			? `Task **${workItem.title}** (\`${workItem.id}\`, worker \`${workerId}\`) completed.`
			: `Task **${workItem.title}** (\`${workItem.id}\`, worker \`${workerId}\`) failed.`;
		const text = `${prefix}\n\n${summary}${delivText}`;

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
		const tools: LlmToolDefinition[] = [
			{
				type: "function",
				function: {
					name: "spawn_or_route_worker",
					description:
						"Delegate heavy work (shell commands, file analysis, scripts, package installs, reports, deliverables, vault project notes) to a background worker. IMPORTANT: If the user is asking for a modification or follow-up on an ALREADY ACTIVE task/scope, pass its existing taskId or matching scope so the modification is routed to the active worker instead of spawning a duplicate.",
					parameters: {
						type: "object",
						properties: {
							title: { type: "string", description: "Short task title" },
							scope: { type: "string", description: "Stable kebab-case scope key (e.g. 'sales-report', 'env-audit')" },
							instructions: { type: "string", description: "Clear, self-contained instructions for the worker" },
							taskId: { type: "string", description: "Existing active taskId if this is a follow-up modification" },
						},
						required: ["title", "scope", "instructions"],
					},
				},
			},
			{
				type: "function",
				function: {
					name: "list_work",
					description: "List active and recent work items and running workers.",
					parameters: { type: "object", properties: {} },
				},
			},
			{
				type: "function",
				function: {
					name: "update_vault_rule",
					description:
						"Save an operator rule or preference into /data/vault/ (e.g. Tech/Rules/operator-rules.md or AGENTS.md) and immediately run ./indexer.sh and ./check-links.sh.",
					parameters: {
						type: "object",
						properties: {
							relPath: { type: "string", description: "Vault path, default 'Tech/Rules/operator-rules.md'" },
							content: { type: "string", description: "Markdown rule content" },
							append: { type: "boolean", description: "Append to existing file (default true)" },
						},
						required: ["content"],
					},
				},
			},
			{
				type: "function",
				function: {
					name: "manage_ui_space",
					description:
						"Hot-create, update, or delete a custom sidebar Space or dashboard widget inside /data/ui/ with zero server restart.",
					parameters: {
						type: "object",
						properties: {
							action: { type: "string", enum: ["upsert", "delete", "list"] },
							slug: { type: "string", description: "URL-safe space slug (e.g. 'vault-stats')" },
							title: { type: "string", description: "Sidebar label & page title" },
							subtitle: { type: "string" },
							icon: { type: "string", description: "Short emoji or symbol" },
							blocks: {
								type: "array",
								description: "UI blocks: { type: 'markdown'|'stats'|'table'|'links'|'widget', title, content, items, columns, rows, links, widgetModule, props }",
								items: { type: "object" },
							},
							widgetFilename: { type: "string", description: "Optional ESM module filename (e.g. 'vault-widget.js')" },
							widgetCode: { type: "string", description: "Optional native browser ESM module exporting default function render(container, ctx)" },
						},
						required: ["action"],
					},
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

		if (this.#exa.isConfigured()) {
			tools.push(
				{
					type: "function",
					function: {
						name: "exa_search",
						description: "Search the live web using Exa (available because exa_api_key secret is mounted).",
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
						description: "Read full web page contents for URLs found by exa_search.",
						parameters: {
							type: "object",
							properties: { urls: { type: "array", items: { type: "string" } } },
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

		const activeSummary =
			openWork.length === 0
				? "None."
				: openWork
						.map(
							(w) =>
								`- taskId=${w.id} | scope=${w.scope} | status=${w.status} | workerId=${w.workerId ?? "none"} | alive=${this.#workers.isWorkerAlive(w.workerId)} | title=${w.title}`,
						)
						.join("\n");

		const recentHistory = this.#store
			.listMessages({ limit: 16 })
			.filter((m) => m.id !== userMsg.id)
			.map<LlmMessage>((m) => ({
				role: m.role === "assistant" ? "assistant" : "user",
				content: `[${m.channel}/${m.sender}] ${m.text}`,
			}));

		const attachmentPrompt =
			attachments.length > 0
				? `\n\nUploaded attachments:\n${attachments
						.map((a) => `- ${a.filename} (${a.mimeType}, ${a.sizeBytes} bytes) path=${a.path}`)
						.join("\n")}`
				: "";

		const messages: LlmMessage[] = [
			{
				role: "system",
				content: [
					"You are Ada (`ada-bot`), an always-free personal orchestrator agent.",
					"Your job: reply quickly and clearly in chat, keep yourself free by delegating heavy/file/shell/deliverable work to background workers via `spawn_or_route_worker`, manage UI Spaces via `manage_ui_space`, persist operator rules in `/data/vault/` via `update_vault_rule`, manage timers via `manage_timer`, and use `check_secrets` / `exa_search` / `send_email` when relevant.",
					"",
					"CRITICAL RULES:",
					"1. Never leak or invent secrets. `check_secrets` only reports availability by name.",
					"2. Whenever the user asks for shell execution, security checks, file analysis, package installation, deliverables, or multi-step work, call `spawn_or_route_worker` immediately.",
					"3. ANTI-DUPLICATION ROUTING: Check the Active Work Items list below! If the user is sending a follow-up modification/addition to an already-active task, call `spawn_or_route_worker` with that existing `taskId` and `scope` so it routes to the SAME running worker.",
					"4. If the user teaches you a rule or preference, call `update_vault_rule` immediately so it is persisted and indexed in `/data/vault/`.",
					"5. If the user asks to create or modify a UI Space/dashboard/widget, call `manage_ui_space` directly (no server restart needed).",
					"6. Reply in the same language as the user's message.",
					"",
					`Active model: ${cfg.model.provider}/${cfg.model.modelId}`,
					`Secret availability: ${secretInv.map((s) => `${s.name}=${s.available ? "yes" : "no"}`).join(", ")}`,
					`Active running workers count: ${activeWorkers.length}/${cfg.maxConcurrentWorkers}`,
					`Open work items:\n${activeSummary}`,
					"",
					"## Local Task Vault Context",
					vaultCtx,
				].join("\n"),
			},
			...recentHistory,
			{
				role: "user",
				content: `[${input.channel}/${input.sender}] ${input.text}${attachmentPrompt}`,
			},
		];

		let createdWorkId: string | null = null;
		let activeWorkerId: string | null = null;
		let routedToExistingWorker = false;
		let replyText = "";

		try {
			for (let turn = 1; turn <= 6; turn++) {
				const res = await this.#llm.chat({
					messages,
					tools: this.#buildTools(),
					traceId,
					channel: input.channel,
				});

				if (res.toolCalls.length === 0) {
					replyText = res.content.trim();
					break;
				}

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

							const existing = this.#workers.findActiveByScopeOrTask(requestedTaskId, scope);
							if (existing) {
								this.#workers.routeAmendment(existing.workerId, instructions, traceId);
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
								const workerId = this.#workers.spawn(work, { attachments, traceId });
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
						} else if (name === "list_work") {
							resultText = JSON.stringify({
								open: this.#store.listOpenWorkItems(),
								recent: this.#store.listWorkItems(15),
								activeWorkers: this.#workers.activeWorkers().map((w) => ({
									workerId: w.workerId,
									taskId: w.taskId,
									scope: w.scope,
								})),
							});
						} else if (name === "update_vault_rule") {
							const relPath = String(args.relPath ?? "Tech/Rules/operator-rules.md");
							const content = String(args.content ?? "");
							const append = args.append === undefined ? true : Boolean(args.append);
							const resVault = this.#vault.writeDoc(relPath, content, append);
							resultText = JSON.stringify({ ok: true, ...resVault });
						} else if (name === "manage_ui_space") {
							const action = String(args.action ?? "list");
							if (action === "list") {
								resultText = JSON.stringify(this.#ui.getSidebar());
							} else if (action === "delete") {
								const ok = this.#ui.deleteSpace(String(args.slug ?? ""));
								resultText = JSON.stringify({ ok });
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
								resultText = JSON.stringify({ ok: true, space });
							}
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
						} else if (name === "set_model") {
							const provider = String(args.provider ?? "opencode-go") as ProviderName;
							const modelId = String(args.modelId ?? "deepseek-v4.1-flash");
							const updated = this.#config.update({ model: { ...cfg.model, provider, modelId } });
							this.#logger.info("config", "config.model_updated", {
								traceId,
								meta: { provider, modelId },
							});
							resultText = JSON.stringify({ ok: true, model: updated.model, knownModels: KNOWN_MODELS });
						} else if (name === "exa_search") {
							resultText = await this.#exa.search(
								String(args.query ?? ""),
								typeof args.numResults === "number" ? args.numResults : 5,
								traceId,
							);
						} else if (name === "exa_contents") {
							const urls = Array.isArray(args.urls) ? args.urls.map(String) : [];
							resultText = await this.#exa.contents(urls, traceId);
						} else if (name === "send_email") {
							const sent = await this.#mail.send({
								to: args.to ? String(args.to) : undefined,
								subject: String(args.subject ?? "Message from ada-bot"),
								text: String(args.text ?? ""),
								traceId,
							});
							resultText = JSON.stringify({ ok: true, ...sent });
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
