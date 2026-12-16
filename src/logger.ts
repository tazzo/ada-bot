import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SecretVault } from "./secrets.ts";
import type { LogEntry, LogLevel } from "./types.ts";

export interface LogQuery {
	level?: LogLevel;
	component?: string;
	taskId?: string;
	workerId?: string;
	since?: string;
	q?: string;
	limit?: number;
}

const MAX_LOG_BYTES = 10 * 1024 * 1024; // 10 MiB rotation
const MAX_ROTATIONS = 5;

export class StructuredLogger {
	readonly logPath: string;
	readonly #secrets: SecretVault;
	readonly #echoStdout: boolean;

	constructor(dataDir: string, secrets: SecretVault, echoStdout = true) {
		this.logPath = join(dataDir, "logs", "engine.ndjson");
		this.#secrets = secrets;
		this.#echoStdout = echoStdout;
		mkdirSync(dirname(this.logPath), { recursive: true });
	}

	log(
		level: LogLevel,
		component: string,
		event: string,
		fields: Omit<LogEntry, "ts" | "level" | "component" | "event"> = {},
	): void {
		const entry: LogEntry = {
			ts: new Date().toISOString(),
			level,
			component,
			event,
			...fields,
		};
		const line = this.#secrets.redact(JSON.stringify(entry));
		try {
			this.#rotateIfNeeded();
			appendFileSync(this.logPath, `${line}\n`, "utf8");
		} catch {
			// Never crash the engine if disk logging fails transiently
		}
		if (this.#echoStdout) {
			const stream = level === "error" || level === "warn" ? process.stderr : process.stdout;
			stream.write(`${line}\n`);
		}
	}

	debug(component: string, event: string, fields?: Omit<LogEntry, "ts" | "level" | "component" | "event">): void {
		this.log("debug", component, event, fields);
	}

	info(component: string, event: string, fields?: Omit<LogEntry, "ts" | "level" | "component" | "event">): void {
		this.log("info", component, event, fields);
	}

	warn(component: string, event: string, fields?: Omit<LogEntry, "ts" | "level" | "component" | "event">): void {
		this.log("warn", component, event, fields);
	}

	error(component: string, event: string, fields?: Omit<LogEntry, "ts" | "level" | "component" | "event">): void {
		this.log("error", component, event, fields);
	}

	#rotateIfNeeded(): void {
		if (!existsSync(this.logPath)) return;
		const st = statSync(this.logPath);
		if (st.size < MAX_LOG_BYTES) return;
		for (let i = MAX_ROTATIONS - 1; i >= 1; i--) {
			const src = `${this.logPath}.${i}`;
			const dst = `${this.logPath}.${i + 1}`;
			if (existsSync(src)) {
				if (i + 1 > MAX_ROTATIONS) unlinkSync(src);
				else renameSync(src, dst);
			}
		}
		renameSync(this.logPath, `${this.logPath}.1`);
	}

	query(params: LogQuery = {}): LogEntry[] {
		if (!existsSync(this.logPath)) return [];
		const raw = readFileSync(this.logPath, "utf8");
		const lines = raw.split("\n").filter((l) => l.trim().length > 0);
		const sinceMs = params.since ? Date.parse(params.since) : Number.NaN;
		const qLower = params.q?.trim().toLowerCase() ?? "";
		const limit = Math.min(Math.max(Number(params.limit ?? 200), 1), 1000);

		const matched: LogEntry[] = [];
		for (let i = lines.length - 1; i >= 0 && matched.length < limit; i--) {
			try {
				const parsed = JSON.parse(lines[i]) as LogEntry;
				if (params.level && parsed.level !== params.level) continue;
				if (params.component && parsed.component !== params.component) continue;
				if (params.taskId && parsed.taskId !== params.taskId) continue;
				if (params.workerId && parsed.workerId !== params.workerId) continue;
				if (Number.isFinite(sinceMs) && Date.parse(parsed.ts) < sinceMs) continue;
				if (qLower && !lines[i].toLowerCase().includes(qLower)) continue;
				matched.push(parsed);
			} catch {
				// Skip malformed line
			}
		}
		return matched.reverse();
	}
}
