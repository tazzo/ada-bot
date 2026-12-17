import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
	AttachmentRef,
	Channel,
	ChatMessageRecord,
	DeliverableRef,
	OrchestratorContextState,
	TimerKind,
	TimerRecord,
	WorkItemRecord,
	WorkStatus,
	WorkerRecord,
	WorkerStatus,
} from "./types.ts";

export class Store {
	readonly dbPath: string;
	readonly #db: DatabaseSync;

	constructor(dataDir: string) {
		this.dbPath = join(dataDir, "ada-bot.sqlite");
		mkdirSync(dirname(this.dbPath), { recursive: true });
		this.#db = new DatabaseSync(this.dbPath);
		this.#db.exec("PRAGMA journal_mode = WAL;");
		this.#db.exec("PRAGMA busy_timeout = 5000;");
		this.#migrate();
	}

	#migrate(): void {
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS messages (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				channel TEXT NOT NULL,
				role TEXT NOT NULL,
				sender TEXT NOT NULL,
				text TEXT NOT NULL,
				task_id TEXT,
				worker_id TEXT,
				attachments_json TEXT NOT NULL DEFAULT '[]',
				deliverables_json TEXT NOT NULL DEFAULT '[]',
				trace_id TEXT,
				created_at TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS work_items (
				id TEXT PRIMARY KEY,
				title TEXT NOT NULL,
				description TEXT NOT NULL,
				scope TEXT NOT NULL,
				status TEXT NOT NULL,
				channel TEXT NOT NULL,
				reply_to TEXT,
				worker_id TEXT,
				deliverables_json TEXT NOT NULL DEFAULT '[]',
				summary TEXT,
				attempts INTEGER NOT NULL DEFAULT 0,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				completed_at TEXT
			);

			CREATE TABLE IF NOT EXISTS workers (
				id TEXT PRIMARY KEY,
				task_id TEXT NOT NULL,
				scope TEXT NOT NULL,
				status TEXT NOT NULL,
				last_heartbeat_at TEXT NOT NULL,
				created_at TEXT NOT NULL,
				finished_at TEXT,
				last_error TEXT
			);

			CREATE TABLE IF NOT EXISTS timers (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				kind TEXT NOT NULL,
				schedule TEXT NOT NULL,
				prompt TEXT NOT NULL,
				channel TEXT NOT NULL,
				next_run_at TEXT NOT NULL,
				last_run_at TEXT,
				enabled INTEGER NOT NULL DEFAULT 1,
				created_at TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS uploads (
				id TEXT PRIMARY KEY,
				filename TEXT NOT NULL,
				mime_type TEXT NOT NULL,
				size_bytes INTEGER NOT NULL,
				path TEXT NOT NULL,
				created_at TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS mail_seen (
				message_id TEXT PRIMARY KEY,
				thread_id TEXT,
				processed_at TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS orchestrator_context (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				summary TEXT NOT NULL DEFAULT '',
				compacted_up_to_id INTEGER NOT NULL DEFAULT 0,
				compactions_count INTEGER NOT NULL DEFAULT 0,
				last_prompt_tokens INTEGER NOT NULL DEFAULT 0,
				updated_at TEXT NOT NULL
			);

			CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages(created_at);
			CREATE INDEX IF NOT EXISTS idx_work_status ON work_items(status);
			CREATE INDEX IF NOT EXISTS idx_timers_next_run ON timers(enabled, next_run_at);
		`);
	}

	close(): void {
		this.#db.close();
	}

	// ---- Messages ----
	addMessage(input: {
		channel: Channel;
		role: "user" | "assistant" | "system";
		sender: string;
		text: string;
		taskId?: string | null;
		workerId?: string | null;
		attachments?: AttachmentRef[];
		deliverables?: DeliverableRef[];
		traceId?: string | null;
	}): ChatMessageRecord {
		const createdAt = new Date().toISOString();
		const stmt = this.#db.prepare(`
			INSERT INTO messages (channel, role, sender, text, task_id, worker_id, attachments_json, deliverables_json, trace_id, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`);
		const result = stmt.run(
			input.channel,
			input.role,
			input.sender,
			input.text,
			input.taskId ?? null,
			input.workerId ?? null,
			JSON.stringify(input.attachments ?? []),
			JSON.stringify(input.deliverables ?? []),
			input.traceId ?? null,
			createdAt,
		);
		return {
			id: Number(result.lastInsertRowid),
			channel: input.channel,
			role: input.role,
			sender: input.sender,
			text: input.text,
			taskId: input.taskId ?? null,
			workerId: input.workerId ?? null,
			attachments: input.attachments ?? [],
			deliverables: input.deliverables ?? [],
			traceId: input.traceId ?? null,
			createdAt,
		};
	}

	listMessages(options: { limit?: number; channel?: string } = {}): ChatMessageRecord[] {
		const limit = Math.min(Math.max(Number(options.limit ?? 100), 1), 500);
		const rows = options.channel
			? (this.#db
					.prepare("SELECT * FROM messages WHERE channel = ? ORDER BY id DESC LIMIT ?")
					.all(options.channel, limit) as Record<string, unknown>[])
			: (this.#db
					.prepare("SELECT * FROM messages ORDER BY id DESC LIMIT ?")
					.all(limit) as Record<string, unknown>[]);
		return rows.reverse().map((r) => this.#mapMessage(r));
	}

	listMessagesAfter(afterId: number, limit = 200): ChatMessageRecord[] {
		const capped = Math.min(Math.max(Number(limit), 1), 500);
		const rows = this.#db
			.prepare("SELECT * FROM messages WHERE id > ? ORDER BY id ASC LIMIT ?")
			.all(afterId, capped) as Record<string, unknown>[];
		return rows.map((r) => this.#mapMessage(r));
	}

	// ---- Orchestrator Context Compaction ----
	getOrchestratorContext(): OrchestratorContextState {
		const row = this.#db
			.prepare("SELECT * FROM orchestrator_context WHERE id = 1")
			.get() as Record<string, unknown> | undefined;
		if (!row) {
			return {
				summary: "",
				compactedUpToId: 0,
				compactionsCount: 0,
				lastPromptTokens: 0,
				updatedAt: new Date(0).toISOString(),
			};
		}
		return {
			summary: String(row.summary ?? ""),
			compactedUpToId: Number(row.compacted_up_to_id ?? 0),
			compactionsCount: Number(row.compactions_count ?? 0),
			lastPromptTokens: Number(row.last_prompt_tokens ?? 0),
			updatedAt: String(row.updated_at),
		};
	}

	saveOrchestratorContext(input: { summary: string; compactedUpToId: number; lastPromptTokens?: number }): OrchestratorContextState {
		const prev = this.getOrchestratorContext();
		const now = new Date().toISOString();
		const nextCount = prev.compactionsCount + 1;
		const tokens = input.lastPromptTokens ?? 0;
		this.#db
			.prepare(`
				INSERT INTO orchestrator_context (id, summary, compacted_up_to_id, compactions_count, last_prompt_tokens, updated_at)
				VALUES (1, ?, ?, ?, ?, ?)
				ON CONFLICT(id) DO UPDATE SET
					summary = excluded.summary,
					compacted_up_to_id = excluded.compacted_up_to_id,
					compactions_count = excluded.compactions_count,
					last_prompt_tokens = excluded.last_prompt_tokens,
					updated_at = excluded.updated_at
			`)
			.run(input.summary, input.compactedUpToId, nextCount, tokens, now);
		return this.getOrchestratorContext();
	}

	updateOrchestratorPromptTokens(tokens: number): void {
		const prev = this.getOrchestratorContext();
		const now = new Date().toISOString();
		this.#db
			.prepare(`
				INSERT INTO orchestrator_context (id, summary, compacted_up_to_id, compactions_count, last_prompt_tokens, updated_at)
				VALUES (1, ?, ?, ?, ?, ?)
				ON CONFLICT(id) DO UPDATE SET
					last_prompt_tokens = excluded.last_prompt_tokens,
					updated_at = excluded.updated_at
			`)
			.run(prev.summary, prev.compactedUpToId, prev.compactionsCount, Math.max(0, Math.round(tokens)), now);
	}

	#mapMessage(r: Record<string, unknown>): ChatMessageRecord {
		return {
			id: Number(r.id),
			channel: String(r.channel) as Channel,
			role: String(r.role) as "user" | "assistant" | "system",
			sender: String(r.sender),
			text: String(r.text),
			taskId: r.task_id === null ? null : String(r.task_id),
			workerId: r.worker_id === null ? null : String(r.worker_id),
			attachments: safeJsonArray<AttachmentRef>(r.attachments_json),
			deliverables: safeJsonArray<DeliverableRef>(r.deliverables_json),
			traceId: r.trace_id === null ? null : String(r.trace_id),
			createdAt: String(r.created_at),
		};
	}

	// ---- Work Items ----
	createWorkItem(input: {
		id: string;
		title: string;
		description: string;
		scope: string;
		channel: Channel;
		replyTo?: string | null;
	}): WorkItemRecord {
		const now = new Date().toISOString();
		this.#db
			.prepare(`
				INSERT INTO work_items (id, title, description, scope, status, channel, reply_to, worker_id, deliverables_json, summary, attempts, created_at, updated_at, completed_at)
				VALUES (?, ?, ?, ?, 'queued', ?, ?, NULL, '[]', NULL, 0, ?, ?, NULL)
			`)
			.run(input.id, input.title, input.description, input.scope, input.channel, input.replyTo ?? null, now, now);
		return this.getWorkItem(input.id)!;
	}

	getWorkItem(id: string): WorkItemRecord | null {
		const row = this.#db.prepare("SELECT * FROM work_items WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		return row ? this.#mapWorkItem(row) : null;
	}

	listWorkItems(limit = 50): WorkItemRecord[] {
		const rows = this.#db
			.prepare("SELECT * FROM work_items ORDER BY updated_at DESC LIMIT ?")
			.all(Math.min(Math.max(limit, 1), 200)) as Record<string, unknown>[];
		return rows.map((r) => this.#mapWorkItem(r));
	}

	listOpenWorkItems(): WorkItemRecord[] {
		const rows = this.#db
			.prepare("SELECT * FROM work_items WHERE status IN ('queued', 'running', 'waiting') ORDER BY created_at ASC")
			.all() as Record<string, unknown>[];
		return rows.map((r) => this.#mapWorkItem(r));
	}

	updateWorkItem(
		id: string,
		patch: {
			status?: WorkStatus;
			workerId?: string | null;
			deliverables?: DeliverableRef[];
			summary?: string | null;
			attempts?: number;
			description?: string;
			completedAt?: string | null;
		},
	): WorkItemRecord | null {
		const existing = this.getWorkItem(id);
		if (!existing) return null;
		const now = new Date().toISOString();
		this.#db
			.prepare(`
				UPDATE work_items
				SET status = ?, worker_id = ?, deliverables_json = ?, summary = ?, attempts = ?, description = ?, updated_at = ?, completed_at = ?
				WHERE id = ?
			`)
			.run(
				patch.status ?? existing.status,
				patch.workerId === undefined ? existing.workerId : patch.workerId,
				JSON.stringify(patch.deliverables ?? existing.deliverables),
				patch.summary === undefined ? existing.summary : patch.summary,
				patch.attempts ?? existing.attempts,
				patch.description ?? existing.description,
				now,
				patch.completedAt === undefined ? existing.completedAt : patch.completedAt,
				id,
			);
		return this.getWorkItem(id);
	}

	workCounts(): Record<WorkStatus, number> {
		const rows = this.#db
			.prepare("SELECT status, COUNT(*) as cnt FROM work_items GROUP BY status")
			.all() as Array<{ status: string; cnt: number }>;
		const counts: Record<WorkStatus, number> = { queued: 0, running: 0, waiting: 0, done: 0, failed: 0 };
		for (const r of rows) {
			if (r.status in counts) counts[r.status as WorkStatus] = Number(r.cnt);
		}
		return counts;
	}

	#mapWorkItem(r: Record<string, unknown>): WorkItemRecord {
		return {
			id: String(r.id),
			title: String(r.title),
			description: String(r.description),
			scope: String(r.scope),
			status: String(r.status) as WorkStatus,
			channel: String(r.channel) as Channel,
			replyTo: r.reply_to === null ? null : String(r.reply_to),
			workerId: r.worker_id === null ? null : String(r.worker_id),
			deliverables: safeJsonArray<DeliverableRef>(r.deliverables_json),
			summary: r.summary === null ? null : String(r.summary),
			attempts: Number(r.attempts),
			createdAt: String(r.created_at),
			updatedAt: String(r.updated_at),
			completedAt: r.completed_at === null ? null : String(r.completed_at),
		};
	}

	// ---- Workers ----
	createWorker(input: { id: string; taskId: string; scope: string }): WorkerRecord {
		const now = new Date().toISOString();
		this.#db
			.prepare(`
				INSERT INTO workers (id, task_id, scope, status, last_heartbeat_at, created_at, finished_at, last_error)
				VALUES (?, ?, ?, 'running', ?, ?, NULL, NULL)
			`)
			.run(input.id, input.taskId, input.scope, now, now);
		return this.getWorker(input.id)!;
	}

	getWorker(id: string): WorkerRecord | null {
		const row = this.#db.prepare("SELECT * FROM workers WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		return row ? this.#mapWorker(row) : null;
	}

	listWorkers(limit = 50): WorkerRecord[] {
		const rows = this.#db
			.prepare("SELECT * FROM workers ORDER BY created_at DESC LIMIT ?")
			.all(Math.min(Math.max(limit, 1), 200)) as Record<string, unknown>[];
		return rows.map((r) => this.#mapWorker(r));
	}

	heartbeatWorker(id: string): void {
		this.#db
			.prepare("UPDATE workers SET last_heartbeat_at = ? WHERE id = ?")
			.run(new Date().toISOString(), id);
	}

	finishWorker(id: string, status: WorkerStatus, lastError?: string | null): void {
		const now = new Date().toISOString();
		this.#db
			.prepare("UPDATE workers SET status = ?, finished_at = ?, last_error = ?, last_heartbeat_at = ? WHERE id = ?")
			.run(status, now, lastError ?? null, now, id);
	}

	#mapWorker(r: Record<string, unknown>): WorkerRecord {
		return {
			id: String(r.id),
			taskId: String(r.task_id),
			scope: String(r.scope),
			status: String(r.status) as WorkerStatus,
			lastHeartbeatAt: String(r.last_heartbeat_at),
			createdAt: String(r.created_at),
			finishedAt: r.finished_at === null ? null : String(r.finished_at),
			lastError: r.last_error === null ? null : String(r.last_error),
		};
	}

	// ---- Timers ----
	createTimer(input: {
		id: string;
		name: string;
		kind: TimerKind;
		schedule: string;
		prompt: string;
		channel: Channel;
		nextRunAt: string;
	}): TimerRecord {
		const now = new Date().toISOString();
		this.#db
			.prepare(`
				INSERT INTO timers (id, name, kind, schedule, prompt, channel, next_run_at, last_run_at, enabled, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1, ?)
			`)
			.run(input.id, input.name, input.kind, input.schedule, input.prompt, input.channel, input.nextRunAt, now);
		return this.getTimer(input.id)!;
	}

	getTimer(id: string): TimerRecord | null {
		const row = this.#db.prepare("SELECT * FROM timers WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		return row ? this.#mapTimer(row) : null;
	}

	listTimers(): TimerRecord[] {
		const rows = this.#db.prepare("SELECT * FROM timers ORDER BY created_at DESC").all() as Record<string, unknown>[];
		return rows.map((r) => this.#mapTimer(r));
	}

	listDueTimers(nowIso: string): TimerRecord[] {
		const rows = this.#db
			.prepare("SELECT * FROM timers WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at ASC")
			.all(nowIso) as Record<string, unknown>[];
		return rows.map((r) => this.#mapTimer(r));
	}

	updateTimerRun(id: string, lastRunAt: string, nextRunAt: string, enabled: boolean): void {
		this.#db
			.prepare("UPDATE timers SET last_run_at = ?, next_run_at = ?, enabled = ? WHERE id = ?")
			.run(lastRunAt, nextRunAt, enabled ? 1 : 0, id);
	}

	deleteTimer(id: string): boolean {
		const res = this.#db.prepare("DELETE FROM timers WHERE id = ?").run(id);
		return Number(res.changes) > 0;
	}

	#mapTimer(r: Record<string, unknown>): TimerRecord {
		return {
			id: String(r.id),
			name: String(r.name),
			kind: String(r.kind) as TimerKind,
			schedule: String(r.schedule),
			prompt: String(r.prompt),
			channel: String(r.channel) as Channel,
			nextRunAt: String(r.next_run_at),
			lastRunAt: r.last_run_at === null ? null : String(r.last_run_at),
			enabled: Number(r.enabled) === 1,
			createdAt: String(r.created_at),
		};
	}

	// ---- Uploads ----
	addUpload(ref: AttachmentRef): void {
		this.#db
			.prepare("INSERT INTO uploads (id, filename, mime_type, size_bytes, path, created_at) VALUES (?, ?, ?, ?, ?, ?)")
			.run(ref.id, ref.filename, ref.mimeType, ref.sizeBytes, ref.path, new Date().toISOString());
	}

	getUpload(id: string): AttachmentRef | null {
		const r = this.#db.prepare("SELECT * FROM uploads WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		if (!r) return null;
		return {
			id: String(r.id),
			filename: String(r.filename),
			mimeType: String(r.mime_type),
			sizeBytes: Number(r.size_bytes),
			path: String(r.path),
			downloadUrl: `/api/uploads/${String(r.id)}`,
		};
	}

	// ---- Mail dedupe ----
	hasSeenMail(messageId: string): boolean {
		const row = this.#db.prepare("SELECT 1 FROM mail_seen WHERE message_id = ?").get(messageId);
		return row !== undefined;
	}

	markMailSeen(messageId: string, threadId?: string | null): void {
		this.#db
			.prepare("INSERT OR IGNORE INTO mail_seen (message_id, thread_id, processed_at) VALUES (?, ?, ?)")
			.run(messageId, threadId ?? null, new Date().toISOString());
	}
}

function safeJsonArray<T>(raw: unknown): T[] {
	if (typeof raw !== "string") return [];
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? (parsed as T[]) : [];
	} catch {
		return [];
	}
}
