import { createHash } from "node:crypto";
import type { ConfigStore } from "../config.ts";
import type { Store } from "../db.ts";
import type { StructuredLogger } from "../logger.ts";
import type { SecretVault } from "../secrets.ts";

const AGENTMAIL_BASE = "https://api.agentmail.to/v0";

export interface AgentMailMessage {
	message_id: string;
	thread_id?: string;
	from?: string;
	to?: string[];
	subject?: string;
	text?: string;
	extracted_text?: string;
	labels?: string[];
	timestamp?: string;
}

export interface MailInboundHandler {
	(msg: { from: string; subject: string; text: string; messageId: string; threadId?: string }): Promise<string | void>;
}

export class MailChannel {
	readonly #secrets: SecretVault;
	readonly #store: Store;
	readonly #config: ConfigStore;
	readonly #logger: StructuredLogger;
	readonly #inboxId: string;
	readonly #operatorEmail: string;
	#timer: ReturnType<typeof setInterval> | null = null;
	#polling = false;
	#lastPollAt: string | null = null;
	#handledCount = 0;

	constructor(deps: {
		secrets: SecretVault;
		store: Store;
		config: ConfigStore;
		logger: StructuredLogger;
		inboxId?: string;
		operatorEmail?: string;
	}) {
		this.#secrets = deps.secrets;
		this.#store = deps.store;
		this.#config = deps.config;
		this.#logger = deps.logger;
		this.#inboxId = (deps.inboxId ?? process.env.AGENTMAIL_INBOX_ID ?? "").trim();
		this.#operatorEmail = (deps.operatorEmail ?? process.env.ADA_MAIL_OPERATOR ?? "").trim().toLowerCase();
	}

	isConfigured(): boolean {
		return this.#secrets.has("agentmail_api_key") && this.#inboxId.length > 0 && this.#operatorEmail.length > 0;
	}

	status(): { enabled: boolean; inboxId: string | null; operator: string | null; lastPollAt: string | null; handled: number } {
		return {
			enabled: this.isConfigured(),
			inboxId: this.#inboxId || null,
			operator: this.#operatorEmail || null,
			lastPollAt: this.#lastPollAt,
			handled: this.#handledCount,
		};
	}

	start(onInbound: MailInboundHandler): void {
		if (this.#timer) return;
		const pollMs = this.#config.get().mailPollMs;
		this.#timer = setInterval(() => {
			if (!this.isConfigured()) return;
			void this.pollOnce(onInbound);
		}, pollMs);
		if (this.isConfigured()) {
			this.#logger.info("mail", "mail.poller_started", {
				meta: { inboxId: this.#inboxId, operator: this.#operatorEmail, pollMs },
			});
			void this.pollOnce(onInbound);
		} else {
			this.#logger.info("mail", "mail.disabled", {
				meta: {
					hasSecret: this.#secrets.has("agentmail_api_key"),
					hasInbox: this.#inboxId.length > 0,
					hasOperator: this.#operatorEmail.length > 0,
				},
			});
		}
	}

	stop(): void {
		if (this.#timer) {
			clearInterval(this.#timer);
			this.#timer = null;
		}
	}

	async pollOnce(onInbound: MailInboundHandler): Promise<{ checked: number; handled: number }> {
		if (!this.isConfigured() || this.#polling) return { checked: 0, handled: 0 };
		this.#polling = true;
		const started = performance.now();
		try {
			const apiKey = this.#secrets.get("agentmail_api_key")!;
			const url = `${AGENTMAIL_BASE}/inboxes/${encodeURIComponent(this.#inboxId)}/messages?limit=15`;
			const res = await fetch(url, {
				headers: { authorization: `Bearer ${apiKey}` },
				signal: AbortSignal.timeout(20_000),
			});
			this.#lastPollAt = new Date().toISOString();
			if (!res.ok) {
				const raw = (await res.text()).slice(0, 300);
				this.#logger.warn("mail", "mail.poll_error", {
					durationMs: Math.round(performance.now() - started),
					meta: { status: res.status, error: raw },
				});
				return { checked: 0, handled: 0 };
			}
			const data = (await res.json()) as { messages?: AgentMailMessage[] };
			const messages = data.messages ?? [];
			let handled = 0;

			for (const msg of [...messages].reverse()) {
				if (!msg.message_id || this.#store.hasSeenMail(msg.message_id)) continue;
				const fromBare = bareEmail(msg.from ?? "");
				const isSent = (msg.labels ?? []).includes("sent") || fromBare === this.#inboxId.toLowerCase();
				if (isSent) {
					this.#store.markMailSeen(msg.message_id, msg.thread_id);
					continue;
				}
				if (fromBare !== this.#operatorEmail) {
					this.#store.markMailSeen(msg.message_id, msg.thread_id);
					this.#logger.warn("mail", "mail.ignored_sender", {
						meta: { from: fromBare, messageId: msg.message_id },
					});
					continue;
				}

				this.#store.markMailSeen(msg.message_id, msg.thread_id);
				const text = (msg.extracted_text || msg.text || "").trim();
				const subject = (msg.subject ?? "(no subject)").trim();
				this.#logger.info("mail", "mail.inbound", {
					channel: "mail",
					meta: { from: fromBare, subject, messageId: msg.message_id, threadId: msg.thread_id },
				});

				handled += 1;
				this.#handledCount += 1;
				try {
					const reply = await onInbound({
						from: fromBare,
						subject,
						text,
						messageId: msg.message_id,
						threadId: msg.thread_id,
					});
					if (reply && reply.trim().length > 0) {
						await this.send({
							to: fromBare,
							subject: subject.toLowerCase().startsWith("re:") ? subject : `Re: ${subject}`,
							text: reply,
							inReplyTo: msg.message_id,
						});
					}
				} catch (err) {
					this.#logger.error("mail", "mail.handler_error", {
						channel: "mail",
						meta: { messageId: msg.message_id, error: err instanceof Error ? err.message : String(err) },
					});
				}
			}

			this.#logger.debug("mail", "mail.poll_ok", {
				durationMs: Math.round(performance.now() - started),
				meta: { checked: messages.length, handled },
			});
			return { checked: messages.length, handled };
		} catch (err) {
			this.#logger.error("mail", "mail.poll_exception", {
				durationMs: Math.round(performance.now() - started),
				meta: { error: err instanceof Error ? err.message : String(err) },
			});
			return { checked: 0, handled: 0 };
		} finally {
			this.#polling = false;
		}
	}

	async send(input: {
		to?: string;
		subject: string;
		text: string;
		inReplyTo?: string;
		traceId?: string;
	}): Promise<{ messageId: string; to: string; status: number }> {
		if (!this.isConfigured()) {
			throw new Error("AgentMail is not configured (requires agentmail_api_key, AGENTMAIL_INBOX_ID, ADA_MAIL_OPERATOR).");
		}
		const apiKey = this.#secrets.get("agentmail_api_key")!;
		const to = (input.to ?? this.#operatorEmail).trim();
		const started = performance.now();
		const idempKey = `adabot-${createHash("sha256")
			.update(`${Date.now()}\n${to}\n${input.subject}\n${input.text}`)
			.digest("hex")
			.slice(0, 32)}`;

		const payload: Record<string, unknown> = {
			to: [to],
			subject: input.subject,
			text: input.text,
		};
		if (input.inReplyTo) {
			payload.in_reply_to = input.inReplyTo;
		}

		const res = await fetch(`${AGENTMAIL_BASE}/inboxes/${encodeURIComponent(this.#inboxId)}/messages/send`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${apiKey}`,
				"content-type": "application/json",
				"idempotency-key": idempKey,
			},
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(25_000),
		});
		const raw = await res.text();
		const durationMs = Math.round(performance.now() - started);
		if (!res.ok) {
			this.#logger.error("mail", "mail.send_failed", {
				traceId: input.traceId,
				channel: "mail",
				durationMs,
				meta: { to, subject: input.subject, status: res.status, error: raw.slice(0, 300) },
			});
			throw new Error(`AgentMail send HTTP ${res.status}: ${raw.slice(0, 300)}`);
		}
		const parsed = raw ? (JSON.parse(raw) as { message_id?: string }) : {};
		const messageId = parsed.message_id ?? "unknown";
		this.#logger.info("mail", "mail.sent", {
			traceId: input.traceId,
			channel: "mail",
			durationMs,
			meta: { to, subject: input.subject, status: res.status, messageId },
		});
		return { messageId, to, status: res.status };
	}
}

export function bareEmail(raw: string): string {
	const match = raw.match(/<([^>]+)>/);
	return (match ? match[1] : raw).trim().toLowerCase();
}
