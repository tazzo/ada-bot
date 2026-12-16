import type { ConfigStore } from "./config.ts";
import type { Store } from "./db.ts";
import type { StructuredLogger } from "./logger.ts";
import type { TimerRecord } from "./types.ts";
import type { WorkerRunner } from "./worker-runner.ts";

export interface TimerFireHandler {
	(timer: TimerRecord): Promise<void>;
}

export class DeliveryBell {
	readonly #store: Store;
	readonly #workers: WorkerRunner;
	readonly #config: ConfigStore;
	readonly #logger: StructuredLogger;
	readonly #onTimerFire: TimerFireHandler;
	#interval: ReturnType<typeof setInterval> | null = null;
	#ticking = false;

	constructor(deps: {
		store: Store;
		workers: WorkerRunner;
		config: ConfigStore;
		logger: StructuredLogger;
		onTimerFire: TimerFireHandler;
	}) {
		this.#store = deps.store;
		this.#workers = deps.workers;
		this.#config = deps.config;
		this.#logger = deps.logger;
		this.#onTimerFire = deps.onTimerFire;
	}

	start(): void {
		if (this.#interval) return;
		const everyMs = this.#config.get().bellIntervalMs;
		this.#interval = setInterval(() => {
			void this.tick();
		}, everyMs);
		this.#logger.info("bell", "bell.started", { meta: { everyMs } });
	}

	stop(): void {
		if (this.#interval) {
			clearInterval(this.#interval);
			this.#interval = null;
		}
	}

	async tick(nowMs = Date.now()): Promise<{ respawned: number; firedTimers: number }> {
		if (this.#ticking) return { respawned: 0, firedTimers: 0 };
		this.#ticking = true;
		let respawned = 0;
		let firedTimers = 0;

		try {
			const cfg = this.#config.get();
			const openItems = this.#store.listOpenWorkItems();

			for (const item of openItems) {
				if (item.attempts >= 3 && !this.#workers.isWorkerAlive(item.workerId)) {
					this.#store.updateWorkItem(item.id, {
						status: "failed",
						summary: "Exceeded maximum recovery attempts (3).",
						completedAt: new Date(nowMs).toISOString(),
					});
					this.#logger.error("bell", "bell.task_exhausted", { taskId: item.id, meta: { attempts: item.attempts } });
					continue;
				}

				if (item.status === "queued") {
					if (this.#workers.canSpawnMore()) {
						const newWorkerId = this.#workers.spawn(item, { reason: "bell-queued" });
						respawned += 1;
						this.#logger.info("bell", "bell.spawned_queued", {
							taskId: item.id,
							workerId: newWorkerId,
						});
					}
					continue;
				}

				if (item.status === "running") {
					const alive = this.#workers.isWorkerAlive(item.workerId);
					if (!alive) {
						if (this.#workers.canSpawnMore()) {
							const newWorkerId = this.#workers.spawn(item, { reason: "bell-respawn-dead-worker" });
							respawned += 1;
							this.#logger.warn("bell", "bell.respawned_dead_worker", {
								taskId: item.id,
								workerId: newWorkerId,
								meta: { previousWorkerId: item.workerId, attempts: item.attempts + 1 },
							});
						}
						continue;
					}

					// Check stall heartbeat
					const workerRow = item.workerId ? this.#store.getWorker(item.workerId) : null;
					if (workerRow) {
						const lastBeat = Date.parse(workerRow.lastHeartbeatAt);
						if (Number.isFinite(lastBeat) && nowMs - lastBeat > cfg.workerStallMs) {
							this.#logger.warn("bell", "bell.worker_stalled", {
								taskId: item.id,
								workerId: item.workerId ?? undefined,
								meta: { stallMs: nowMs - lastBeat },
							});
							if (item.workerId) {
								this.#workers.killWorker(item.workerId, "stalled-timeout");
							}
							if (this.#workers.canSpawnMore()) {
								const newWorkerId = this.#workers.spawn(item, { reason: "bell-respawn-stalled" });
								respawned += 1;
								this.#logger.warn("bell", "bell.respawned_stalled_worker", {
									taskId: item.id,
									workerId: newWorkerId,
								});
							}
						}
					}
				}
			}

			// Operator timers
			const nowIso = new Date(nowMs).toISOString();
			const due = this.#store.listDueTimers(nowIso);
			for (const timer of due) {
				const next = computeNextRun(timer, nowMs);
				this.#store.updateTimerRun(timer.id, nowIso, next.nextRunAt, next.enabled);
				firedTimers += 1;
				this.#logger.info("timer", "timer.fired", {
					channel: "timer",
					meta: { timerId: timer.id, name: timer.name, kind: timer.kind, nextEnabled: next.enabled },
				});
				try {
					await this.#onTimerFire(timer);
				} catch (err) {
					this.#logger.error("timer", "timer.fire_error", {
						channel: "timer",
						meta: { timerId: timer.id, error: err instanceof Error ? err.message : String(err) },
					});
				}
			}
		} finally {
			this.#ticking = false;
		}
		return { respawned, firedTimers };
	}
}

export function computeNextRun(timer: Pick<TimerRecord, "kind" | "schedule">, nowMs: number): { nextRunAt: string; enabled: boolean } {
	if (timer.kind === "once") {
		return { nextRunAt: new Date(nowMs).toISOString(), enabled: false };
	}
	if (timer.kind === "interval") {
		const ms = parseDurationMs(timer.schedule) ?? 60_000;
		return { nextRunAt: new Date(nowMs + ms).toISOString(), enabled: true };
	}
	if (timer.kind === "daily") {
		const next = new Date(nowMs + 24 * 60 * 60 * 1000);
		return { nextRunAt: next.toISOString(), enabled: true };
	}
	// weekly
	const next = new Date(nowMs + 7 * 24 * 60 * 60 * 1000);
	return { nextRunAt: next.toISOString(), enabled: true };
}

export function parseDurationMs(raw: string): number | null {
	const m = raw.trim().match(/^(\d+)\s*(ms|s|sec|secs|m|min|mins|h|hr|hrs|d|days?)?$/i);
	if (!m) return null;
	const n = Number(m[1]);
	const unit = (m[2] ?? "s").toLowerCase();
	if (unit === "ms") return n;
	if (unit.startsWith("s")) return n * 1000;
	if (unit.startsWith("m")) return n * 60 * 1000;
	if (unit.startsWith("h")) return n * 60 * 60 * 1000;
	if (unit.startsWith("d")) return n * 24 * 60 * 60 * 1000;
	return null;
}
