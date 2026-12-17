import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DeliveryBell } from "./bell.ts";
import { parseDurationMs } from "./bell.ts";
import type { MailChannel } from "./channels/mail.ts";
import { KNOWN_MODELS, modelContextWindow, type ConfigStore } from "./config.ts";
import type { Store } from "./db.ts";
import type { StructuredLogger } from "./logger.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { SecretVault } from "./secrets.ts";
import type { ExaClient } from "./tools/exa.ts";
import type { AttachmentRef, Channel, LogLevel, ProviderName, TimerKind } from "./types.ts";
import type { UiStore } from "./ui-store.ts";
import type { TaskVault } from "./vault.ts";
import type { WorkerRunner } from "./worker-runner.ts";

const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "public");
const MAX_BODY_BYTES = 25 * 1024 * 1024; // 25 MiB

const STATIC_MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".pdf": "application/pdf",
	".csv": "text/csv; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
	".ico": "image/x-icon",
};

export interface HttpServerDeps {
	dataDir: string;
	startedAt: string;
	startedAtMs: number;
	store: Store;
	config: ConfigStore;
	secrets: SecretVault;
	logger: StructuredLogger;
	vault: TaskVault;
	ui: UiStore;
	exa: ExaClient;
	mail: MailChannel;
	orchestrator: Orchestrator;
	workers: WorkerRunner;
	bell: DeliveryBell;
}

export function createHttpServer(deps: HttpServerDeps): Server {
	const sseClients = new Set<ServerResponse>();
	const broadcast = (event: string, data: unknown): void => {
		const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
		for (const res of sseClients) {
			try {
				res.write(payload);
			} catch {
				sseClients.delete(res);
			}
		}
	};

	deps.orchestrator.onEvent(broadcast);
	deps.ui.onChange(broadcast);

	const uploadsDir = join(deps.dataDir, "uploads");
	const uiAssetsDir = join(deps.dataDir, "ui", "assets");
	mkdirSync(uploadsDir, { recursive: true });
	mkdirSync(uiAssetsDir, { recursive: true });

	return createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
		const pathname = url.pathname;
		const method = req.method ?? "GET";

		try {
			// ---- Static Web UI (no login/password) ----
			if (method === "GET" && pathname === "/") {
				return serveStatic(res, join(PUBLIC_DIR, "index.html"));
			}
			if (method === "GET" && pathname.startsWith("/assets/")) {
				const rel = pathname.slice("/assets/".length);
				const full = resolve(PUBLIC_DIR, rel);
				if (!full.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: "Forbidden" });
				return serveStatic(res, full);
			}
			if (method === "GET" && pathname.startsWith("/ui-modules/")) {
				const rel = pathname.slice("/ui-modules/".length);
				const full = deps.ui.resolveWidgetPath(rel);
				if (!full || !existsSync(full)) return sendJson(res, 404, { error: "Widget module not found" });
				res.writeHead(200, {
					"content-type": "text/javascript; charset=utf-8",
					"cache-control": "no-cache",
				});
				res.end(readFileSync(full));
				return;
			}
			if (method === "GET" && pathname.startsWith("/ui-assets/")) {
				const rel = decodeURIComponent(pathname.slice("/ui-assets/".length)).replace(/^\/+/, "");
				const full = resolve(uiAssetsDir, rel);
				if (!full.startsWith(uiAssetsDir)) return sendJson(res, 403, { error: "Forbidden" });
				return serveStatic(res, full);
			}

			// ---- SSE Live Stream ----
			if (method === "GET" && pathname === "/api/events") {
				res.writeHead(200, {
					"content-type": "text/event-stream",
					"cache-control": "no-cache",
					connection: "keep-alive",
				});
				res.write(`event: hello\ndata: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);
				sseClients.add(res);
				req.on("close", () => sseClients.delete(res));
				return;
			}

			// ---- Health ----
			if (method === "GET" && pathname === "/health") {
				const cfg = deps.config.get();
				const orchCtx = deps.store.getOrchestratorContext();
				const modelMax = modelContextWindow(cfg.model.provider, cfg.model.modelId);
				return sendJson(res, 200, {
					status: "ok",
					pid: process.pid,
					uid: process.getuid ? process.getuid() : null,
					startedAt: deps.startedAt,
					uptimeSeconds: Math.floor((Date.now() - deps.startedAtMs) / 1000),
					model: cfg.model,
					context: {
						modelContextWindow: modelMax,
						orchestrator: {
							lastPromptTokens: orchCtx.lastPromptTokens,
							softTokens: cfg.context.orchestratorSoftTokens,
							hardTokens: cfg.context.orchestratorHardTokens,
							compactedUpToId: orchCtx.compactedUpToId,
							compactionsCount: orchCtx.compactionsCount,
						},
						worker: {
							softTokens: Math.round(modelMax * cfg.context.workerSoftRatio),
							hardTokens: Math.round(modelMax * cfg.context.workerHardRatio),
							softRatio: cfg.context.workerSoftRatio,
							hardRatio: cfg.context.workerHardRatio,
						},
					},
					secrets: deps.secrets.inventory(),
					integrations: {
						opencode: deps.secrets.has("opencode_api_key"),
						openrouter: deps.secrets.has("openrouter_api_key"),
						exa: deps.exa.isConfigured(),
						agentmail: deps.mail.status(),
					},
					work: deps.store.workCounts(),
					activeWorkers: deps.workers.activeWorkers().length,
					timers: {
						total: deps.store.listTimers().length,
						active: deps.store.listTimers().filter((t) => t.enabled).length,
					},
					vault: deps.vault.stats(),
				});
			}

			// ---- Logs ----
			if (method === "GET" && pathname === "/logs") {
				const level = url.searchParams.get("level") as LogLevel | null;
				const entries = deps.logger.query({
					level: level ?? undefined,
					component: url.searchParams.get("component") ?? undefined,
					taskId: url.searchParams.get("taskId") ?? undefined,
					workerId: url.searchParams.get("workerId") ?? undefined,
					since: url.searchParams.get("since") ?? undefined,
					q: url.searchParams.get("q") ?? undefined,
					limit: url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : 200,
				});
				return sendJson(res, 200, { count: entries.length, entries });
			}

			// ---- Work Ledger & Workers ----
			if (method === "GET" && pathname === "/work") {
				const limit = url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : 50;
				return sendJson(res, 200, {
					counts: deps.store.workCounts(),
					items: deps.store.listWorkItems(limit),
					workers: deps.store.listWorkers(limit),
					activeWorkers: deps.workers.activeWorkers().map((w) => ({
						workerId: w.workerId,
						taskId: w.taskId,
						scope: w.scope,
						pendingAmendments: w.pendingAmendments.length,
						startedAt: new Date(w.startedAt).toISOString(),
					})),
				});
			}

			const killMatch = pathname.match(/^\/work\/([^/]+)\/kill-worker$/);
			if (method === "POST" && killMatch) {
				const taskId = decodeURIComponent(killMatch[1]);
				const item = deps.store.getWorkItem(taskId);
				if (!item || !item.workerId) return sendJson(res, 404, { error: "Active worker not found for task" });
				const killed = deps.workers.killWorker(item.workerId, "manual-kill-for-recovery");
				return sendJson(res, 200, { ok: killed, taskId, workerId: item.workerId });
			}

			if (method === "POST" && pathname === "/bell/tick") {
				const result = await deps.bell.tick();
				return sendJson(res, 200, { ok: true, ...result });
			}

			// ---- Supervisor API (/agents/ada/messages & /agents/ada/entries) ----
			if (method === "POST" && pathname === "/agents/ada/messages") {
				const body = await readJsonBody(req);
				const text = String(body.text ?? body.message ?? "").trim();
				if (!text) return sendJson(res, 400, { error: "Field 'text' is required" });
				const from = String(body.from ?? "supervisor");
				const channel: Channel = from === "web" ? "web" : from === "mail" ? "mail" : "supervisor";
				const attachments = resolveAttachments(deps.store, body.attachmentIds);
				const reply = await deps.orchestrator.handleMessage({
					channel,
					sender: from,
					text,
					attachments,
				});
				return sendJson(res, 200, {
					ok: true,
					traceId: reply.traceId,
					messageId: reply.assistantMessage.id,
					reply: reply.assistantMessage.text,
					workItemId: reply.workItemId,
					workerId: reply.workerId,
					routedToExistingWorker: reply.routedToExistingWorker,
				});
			}

			if (method === "GET" && pathname === "/agents/ada/entries") {
				const limit = url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : 50;
				const channel = url.searchParams.get("channel") ?? undefined;
				const entries = deps.store.listMessages({ limit, channel });
				return sendJson(res, 200, { count: entries.length, entries });
			}

			// ---- Web Chat API ----
			if (method === "GET" && pathname === "/api/messages") {
				const limit = url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : 100;
				return sendJson(res, 200, { messages: deps.store.listMessages({ limit }) });
			}

			if (method === "POST" && pathname === "/api/chat") {
				const body = await readJsonBody(req);
				const text = String(body.text ?? "").trim();
				if (!text) return sendJson(res, 400, { error: "Field 'text' is required" });
				const attachments = resolveAttachments(deps.store, body.attachmentIds);
				const reply = await deps.orchestrator.handleMessage({
					channel: "web",
					sender: "operator",
					text,
					attachments,
				});
				return sendJson(res, 200, {
					ok: true,
					traceId: reply.traceId,
					userMessage: reply.userMessage,
					assistantMessage: reply.assistantMessage,
					workItemId: reply.workItemId,
					workerId: reply.workerId,
					routedToExistingWorker: reply.routedToExistingWorker,
				});
			}

			// ---- File Upload & Download ----
			if (method === "POST" && pathname === "/api/upload") {
				const uploaded = await handleFileUpload(req, uploadsDir);
				deps.store.addUpload(uploaded);
				deps.logger.info("upload", "upload.saved", {
					channel: "web",
					meta: { id: uploaded.id, filename: uploaded.filename, sizeBytes: uploaded.sizeBytes },
				});
				return sendJson(res, 200, { ok: true, file: uploaded });
			}

			const uploadDlMatch = pathname.match(/^\/api\/uploads\/([^/]+)$/);
			if (method === "GET" && uploadDlMatch) {
				const ref = deps.store.getUpload(decodeURIComponent(uploadDlMatch[1]));
				if (!ref || !existsSync(ref.path)) return sendJson(res, 404, { error: "Upload not found" });
				res.writeHead(200, {
					"content-type": ref.mimeType,
					"content-disposition": `inline; filename="${safeHeaderName(ref.filename)}"`,
				});
				res.end(readFileSync(ref.path));
				return;
			}

			const delivMatch = pathname.match(/^\/api\/deliverables\/([^/]+)\/([^/]+)$/);
			if (method === "GET" && delivMatch) {
				const taskId = decodeURIComponent(delivMatch[1]);
				const delivId = decodeURIComponent(delivMatch[2]);
				const item = deps.store.getWorkItem(taskId);
				const deliv = item?.deliverables.find((d) => d.id === delivId);
				if (!deliv || !existsSync(deliv.path)) return sendJson(res, 404, { error: "Deliverable not found" });
				res.writeHead(200, {
					"content-type": deliv.mimeType,
					"content-disposition": `attachment; filename="${safeHeaderName(deliv.filename)}"`,
				});
				res.end(readFileSync(deliv.path));
				return;
			}

			// ---- Hot UI Spaces API ----
			if (method === "GET" && pathname === "/api/ui/sidebar") {
				return sendJson(res, 200, deps.ui.getSidebar());
			}

			const spaceMatch = pathname.match(/^\/api\/ui\/spaces\/([^/]+)$/);
			if (method === "GET" && spaceMatch) {
				const space = deps.ui.getSpace(decodeURIComponent(spaceMatch[1]));
				if (!space) return sendJson(res, 404, { error: "Space not found" });
				return sendJson(res, 200, space);
			}

			// ---- Vault Stats ----
			if (method === "GET" && pathname === "/api/vault/stats") {
				return sendJson(res, 200, deps.vault.stats());
			}

			// ---- Config & Model ----
			if (method === "GET" && pathname === "/api/config") {
				return sendJson(res, 200, { config: deps.config.get(), knownModels: KNOWN_MODELS });
			}
			if (method === "PATCH" && pathname === "/api/config") {
				const body = await readJsonBody(req);
				const cur = deps.config.get();
				const provider = (body.provider ? String(body.provider) : cur.model.provider) as ProviderName;
				const modelId = body.modelId ? String(body.modelId) : cur.model.modelId;
				const updated = deps.config.update({
					model: { ...cur.model, provider, modelId },
				});
				deps.logger.info("config", "config.updated_via_http", { meta: { provider, modelId } });
				return sendJson(res, 200, { ok: true, config: updated });
			}

			// ---- Timers ----
			if (method === "GET" && pathname === "/api/timers") {
				return sendJson(res, 200, { timers: deps.store.listTimers() });
			}
			if (method === "POST" && pathname === "/api/timers") {
				const body = await readJsonBody(req);
				const kind = (String(body.kind ?? "once") as TimerKind) || "once";
				const schedule = String(body.schedule ?? "60s");
				const dur = parseDurationMs(schedule);
				const parsedIso = Date.parse(schedule);
				const nextRunAt =
					dur !== null
						? new Date(Date.now() + dur).toISOString()
						: Number.isFinite(parsedIso)
							? new Date(parsedIso).toISOString()
							: new Date(Date.now() + 60_000).toISOString();
				const timer = deps.store.createTimer({
					id: `tmr-${randomUUID().slice(0, 8)}`,
					name: String(body.name ?? "Reminder"),
					kind,
					schedule,
					prompt: String(body.prompt ?? "Timer fired"),
					channel: (String(body.channel ?? "web") as Channel) || "web",
					nextRunAt,
				});
				deps.logger.info("timer", "timer.created_via_http", { meta: { timerId: timer.id, nextRunAt } });
				return sendJson(res, 200, { ok: true, timer });
			}

			// ---- Mail manual poll trigger (useful for tests) ----
			if (method === "POST" && pathname === "/api/mail/poll") {
				const result = await deps.mail.pollOnce(async (m) => {
					const reply = await deps.orchestrator.handleMessage({
						channel: "mail",
						sender: m.from,
						text: `Subject: ${m.subject}\n\n${m.text}`,
						replyTo: m.from,
					});
					return reply.workItemId ? undefined : reply.assistantMessage.text;
				});
				return sendJson(res, 200, { ok: true, ...result });
			}

			return sendJson(res, 404, { error: "Not found" });
		} catch (err) {
			const msg = deps.secrets.redact(err instanceof Error ? err.message : String(err));
			deps.logger.error("http", "http.unhandled_error", {
				meta: { method, pathname, error: msg, stack: err instanceof Error ? err.stack?.slice(0, 500) : undefined },
			});
			return sendJson(res, 500, { error: msg });
		}
	});
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
	const body = JSON.stringify(payload);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(body),
	});
	res.end(body);
}

function serveStatic(res: ServerResponse, filePath: string): void {
	if (!existsSync(filePath) || !statSync(filePath).isFile()) {
		return sendJson(res, 404, { error: "Asset not found" });
	}
	const ext = extname(filePath).toLowerCase();
	const body = readFileSync(filePath);
	res.writeHead(200, {
		"content-type": STATIC_MIME[ext] ?? "application/octet-stream",
		"content-length": body.length,
		"cache-control": "no-cache",
	});
	res.end(body);
}

async function readRawBody(req: IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > MAX_BODY_BYTES) {
			throw new Error(`Request body exceeds ${MAX_BODY_BYTES} bytes`);
		}
		chunks.push(buf);
	}
	return Buffer.concat(chunks);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
	const raw = await readRawBody(req);
	if (raw.length === 0) return {};
	return JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
}

function resolveAttachments(store: Store, rawIds: unknown): AttachmentRef[] {
	if (!Array.isArray(rawIds)) return [];
	const out: AttachmentRef[] = [];
	for (const id of rawIds) {
		const ref = store.getUpload(String(id));
		if (ref) out.push(ref);
	}
	return out;
}

async function handleFileUpload(req: IncomingMessage, uploadsDir: string): Promise<AttachmentRef> {
	const contentType = req.headers["content-type"] ?? "application/octet-stream";
	const raw = await readRawBody(req);
	const id = `upl-${randomUUID().slice(0, 8)}`;

	let filename = "upload.bin";
	let mimeType = "application/octet-stream";
	let data: Buffer;

	if (contentType.includes("application/json")) {
		const parsed = JSON.parse(raw.toString("utf8")) as {
			filename?: string;
			mimeType?: string;
			contentBase64?: string;
			content?: string;
		};
		filename = sanitizeFilename(parsed.filename ?? "upload.txt");
		mimeType = parsed.mimeType ?? guessMime(filename);
		data = parsed.contentBase64
			? Buffer.from(parsed.contentBase64, "base64")
			: Buffer.from(parsed.content ?? "", "utf8");
	} else if (contentType.includes("multipart/form-data")) {
		const boundaryMatch = contentType.match(/boundary=([^\s;]+)/i);
		if (!boundaryMatch) throw new Error("Missing multipart boundary");
		const parsed = parseMultipartFile(raw, boundaryMatch[1].replace(/^"|"$/g, ""));
		filename = sanitizeFilename(parsed.filename);
		mimeType = parsed.mimeType || guessMime(filename);
		data = parsed.data;
	} else {
		filename = sanitizeFilename(String(req.headers["x-filename"] ?? "upload.bin"));
		mimeType = contentType.split(";")[0].trim() || guessMime(filename);
		data = raw;
	}

	const destPath = join(uploadsDir, `${id}-${filename}`);
	writeFileSync(destPath, data);
	return {
		id,
		filename,
		mimeType,
		sizeBytes: data.length,
		path: destPath,
		downloadUrl: `/api/uploads/${id}`,
	};
}

function parseMultipartFile(body: Buffer, boundary: string): { filename: string; mimeType: string; data: Buffer } {
	const delim = Buffer.from(`--${boundary}`);
	const first = body.indexOf(delim);
	if (first < 0) throw new Error("Invalid multipart payload");
	let pos = first + delim.length;
	while (pos < body.length) {
		if (body[pos] === 0x2d && body[pos + 1] === 0x2d) break; // --
		if (body[pos] === 0x0d && body[pos + 1] === 0x0a) pos += 2;
		const headerEnd = body.indexOf(Buffer.from("\r\n\r\n"), pos);
		if (headerEnd < 0) break;
		const headerText = body.subarray(pos, headerEnd).toString("utf8");
		const dataStart = headerEnd + 4;
		const nextDelim = body.indexOf(delim, dataStart);
		if (nextDelim < 0) break;
		// Strip trailing \r\n before boundary
		const dataEnd = body[nextDelim - 2] === 0x0d && body[nextDelim - 1] === 0x0a ? nextDelim - 2 : nextDelim;
		const fnMatch = headerText.match(/filename="([^"]+)"/i);
		if (fnMatch) {
			const ctMatch = headerText.match(/content-type:\s*([^\r\n]+)/i);
			return {
				filename: fnMatch[1],
				mimeType: ctMatch ? ctMatch[1].trim() : "application/octet-stream",
				data: body.subarray(dataStart, dataEnd),
			};
		}
		pos = nextDelim + delim.length;
	}
	throw new Error("No file part found in multipart upload");
}

function sanitizeFilename(raw: string): string {
	const base = basename(raw).replace(/[^a-zA-Z0-9._-]/g, "_");
	return base.length > 0 ? base : "upload.bin";
}

function safeHeaderName(raw: string): string {
	return raw.replace(/["\\\r\n]/g, "_");
}

function guessMime(filename: string): string {
	const ext = extname(filename).toLowerCase();
	if (ext === ".csv") return "text/csv; charset=utf-8";
	if (ext === ".md") return "text/markdown; charset=utf-8";
	if (ext === ".txt") return "text/plain; charset=utf-8";
	if (ext === ".json") return "application/json; charset=utf-8";
	if (ext === ".pdf") return "application/pdf";
	return STATIC_MIME[ext] ?? "application/octet-stream";
}
