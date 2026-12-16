const state = {
	activeView: "chat",
	activeSpaceSlug: null,
	pendingAttachments: [],
	messages: [],
	thinkingSince: null,
	activeWorkers: [],
};

const el = {
	sidebar: document.getElementById("sidebar"),
	sidebarBackdrop: document.getElementById("sidebar-backdrop"),
	menuToggle: document.getElementById("menu-toggle"),
	statusPill: document.getElementById("status-pill"),
	mobileStatusPill: document.getElementById("mobile-status-pill"),
	spacesNav: document.getElementById("spaces-nav"),
	chatStream: document.getElementById("chat-stream"),
	activityBar: document.getElementById("activity-bar"),
	chatForm: document.getElementById("chat-form"),
	chatInput: document.getElementById("chat-input"),
	fileInput: document.getElementById("file-input"),
	pendingFiles: document.getElementById("pending-files"),
	workList: document.getElementById("work-list"),
	refreshWork: document.getElementById("refresh-work"),
	modelSelect: document.getElementById("model-select"),
	saveModelBtn: document.getElementById("save-model-btn"),
	modelFeedback: document.getElementById("model-feedback"),
	secretsList: document.getElementById("secrets-list"),
	spaceContainer: document.getElementById("space-container"),
};

function setDrawerOpen(open) {
	el.sidebar?.classList.toggle("open", open);
	el.sidebarBackdrop?.classList.toggle("open", open);
	el.menuToggle?.setAttribute("aria-expanded", open ? "true" : "false");
}

el.menuToggle?.addEventListener("click", () => {
	const isOpen = el.sidebar?.classList.contains("open");
	setDrawerOpen(!isOpen);
});
el.sidebarBackdrop?.addEventListener("click", () => setDrawerOpen(false));
document.addEventListener("keydown", (e) => {
	if (e.key === "Escape") setDrawerOpen(false);
});

function switchView(viewName, spaceSlug = null) {
	setDrawerOpen(false);
	state.activeView = viewName;
	state.activeSpaceSlug = spaceSlug;
	document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
	document.querySelectorAll(".nav-item").forEach((n) => n.classList.remove("active"));

	const target = document.getElementById(`view-${viewName}`);
	if (target) target.classList.add("active");

	if (viewName === "space" && spaceSlug) {
		const btn = document.querySelector(`.nav-item[data-space="${spaceSlug}"]`);
		if (btn) btn.classList.add("active");
		void renderSpace(spaceSlug);
	} else {
		const btn = document.querySelector(`.nav-item[data-view="${viewName}"]`);
		if (btn) btn.classList.add("active");
	}
	if (viewName === "work") void loadWork();
	if (viewName === "settings") void loadSettings();
}

document.querySelectorAll(".nav-item[data-view]").forEach((btn) => {
	btn.addEventListener("click", () => switchView(btn.dataset.view));
});

el.refreshWork.addEventListener("click", () => void loadWork());

async function loadHealth() {
	try {
		const res = await fetch("/health");
		const data = await res.json();
		const label = `${data.model.modelId} · up ${data.uptimeSeconds}s`;
		el.statusPill.textContent = label;
		if (el.mobileStatusPill) el.mobileStatusPill.textContent = label;
	} catch {
		el.statusPill.textContent = "offline";
		if (el.mobileStatusPill) el.mobileStatusPill.textContent = "offline";
	}
}

async function loadSidebar() {
	try {
		const res = await fetch("/api/ui/sidebar");
		const data = await res.json();
		const spaces = data.spaces ?? [];
		el.spacesNav.innerHTML = "";
		if (spaces.length === 0) {
			el.spacesNav.innerHTML = `<div class="nav-empty">Ask Ada to create a Space</div>`;
			return;
		}
		for (const s of spaces) {
			const btn = document.createElement("button");
			btn.className = "nav-item";
			btn.dataset.space = s.slug;
			if (state.activeView === "space" && state.activeSpaceSlug === s.slug) {
				btn.classList.add("active");
			}
			btn.innerHTML = `<span>${escapeHtml(s.icon || "◆")}</span> ${escapeHtml(s.title)}`;
			btn.addEventListener("click", () => switchView("space", s.slug));
			el.spacesNav.appendChild(btn);
		}
	} catch (err) {
		el.spacesNav.innerHTML = `<div class="nav-empty">Sidebar error</div>`;
	}
}

async function renderSpace(slug) {
	el.spaceContainer.innerHTML = `<div class="hint">Loading space...</div>`;
	try {
		const res = await fetch(`/api/ui/spaces/${encodeURIComponent(slug)}`);
		if (!res.ok) throw new Error(`Space '${slug}' not found (HTTP ${res.status})`);
		const space = await res.json();
		el.spaceContainer.innerHTML = "";

		const header = document.createElement("div");
		header.innerHTML = `<h2>${escapeHtml(space.icon || "◆")} ${escapeHtml(space.title)}</h2>${
			space.subtitle ? `<div class="hint">${escapeHtml(space.subtitle)}</div>` : ""
		}`;
		el.spaceContainer.appendChild(header);

		for (const block of space.blocks ?? []) {
			const card = document.createElement("div");
			card.className = "card";
			try {
				if (block.title) {
					const h3 = document.createElement("h3");
					h3.textContent = block.title;
					card.appendChild(h3);
				}
				if (block.type === "markdown") {
					const pre = document.createElement("div");
					pre.style.whiteSpace = "pre-wrap";
					pre.textContent = block.content ?? "";
					card.appendChild(pre);
				} else if (block.type === "stats") {
					const grid = document.createElement("div");
					grid.className = "space-stats";
					for (const item of block.items ?? []) {
						const box = document.createElement("div");
						box.className = "stat-box";
						box.innerHTML = `<div class="hint">${escapeHtml(item.label)}</div><div class="stat-value">${escapeHtml(item.value)}</div>${
							item.hint ? `<div class="hint">${escapeHtml(item.hint)}</div>` : ""
						}`;
						grid.appendChild(box);
					}
					card.appendChild(grid);
				} else if (block.type === "table") {
					const tbl = document.createElement("table");
					const thead = document.createElement("thead");
					thead.innerHTML = `<tr>${(block.columns ?? []).map((c) => `<th>${escapeHtml(c)}</th>`).join("")}</tr>`;
					const tbody = document.createElement("tbody");
					tbody.innerHTML = (block.rows ?? [])
						.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(String(c))}</td>`).join("")}</tr>`)
						.join("");
					tbl.append(thead, tbody);
					card.appendChild(tbl);
				} else if (block.type === "links") {
					const wrap = document.createElement("div");
					wrap.className = "msg-links";
					for (const l of block.links ?? []) {
						const a = document.createElement("a");
						a.className = "chip";
						a.href = l.href;
						a.target = "_blank";
						a.textContent = l.label;
						wrap.appendChild(a);
					}
					card.appendChild(wrap);
				} else if (block.type === "widget" && block.widgetModule) {
					// Error-isolated dynamic ESM widget loading (zero build / zero restart)
					const host = document.createElement("div");
					card.appendChild(host);
					try {
						const mod = await import(block.widgetModule);
						if (typeof mod.default !== "function") {
							throw new Error("Widget module must export a default function(container, ctx)");
						}
						await mod.default(host, { props: block.props ?? {}, fetch: window.fetch.bind(window) });
					} catch (widgetErr) {
						host.innerHTML = `<div class="error-card"><strong>Widget Error (isolated):</strong> ${escapeHtml(
							widgetErr?.message || String(widgetErr),
						)}</div>`;
					}
				}
			} catch (blockErr) {
				card.innerHTML = `<div class="error-card"><strong>Block Error (isolated):</strong> ${escapeHtml(
					blockErr?.message || String(blockErr),
				)}</div>`;
			}
			el.spaceContainer.appendChild(card);
		}
	} catch (err) {
		el.spaceContainer.innerHTML = `<div class="error-card"><strong>Space Error (isolated):</strong> ${escapeHtml(
			err?.message || String(err),
		)}</div>`;
	}
}

function renderMessages() {
	el.chatStream.innerHTML = "";
	for (const m of state.messages) {
		const div = document.createElement("div");
		div.className = `msg ${m.role}`;
		const meta = document.createElement("div");
		meta.className = "msg-meta";
		meta.textContent = `${m.sender} · ${m.channel} · ${new Date(m.createdAt).toLocaleTimeString()}`;
		div.appendChild(meta);

		const body = document.createElement("div");
		body.textContent = m.text;
		div.appendChild(body);

		const links = [...(m.attachments ?? []), ...(m.deliverables ?? [])];
		if (links.length > 0) {
			const wrap = document.createElement("div");
			wrap.className = "msg-links";
			for (const f of links) {
				const a = document.createElement("a");
				a.className = "chip";
				a.href = f.downloadUrl;
				a.target = "_blank";
				a.textContent = `📄 ${f.filename}`;
				wrap.appendChild(a);
			}
			div.appendChild(wrap);
		}
		el.chatStream.appendChild(div);
	}
	el.chatStream.scrollTop = el.chatStream.scrollHeight;
}

async function loadMessages() {
	const res = await fetch("/api/messages?limit=100");
	const data = await res.json();
	state.messages = data.messages ?? [];
	renderMessages();
}

el.fileInput.addEventListener("change", async () => {
	const file = el.fileInput.files?.[0];
	if (!file) return;
	const fd = new FormData();
	fd.append("file", file);
	const res = await fetch("/api/upload", { method: "POST", body: fd });
	const data = await res.json();
	if (data.ok && data.file) {
		state.pendingAttachments.push(data.file);
		renderPendingFiles();
	}
	el.fileInput.value = "";
});

function renderPendingFiles() {
	el.pendingFiles.innerHTML = "";
	for (const f of state.pendingAttachments) {
		const span = document.createElement("span");
		span.className = "chip";
		span.textContent = `📎 ${f.filename} (${f.sizeBytes} B)`;
		el.pendingFiles.appendChild(span);
	}
}

el.chatInput.addEventListener("keydown", (e) => {
	if (e.key !== "Enter" || e.isComposing) return;
	if (e.shiftKey) return; // Native newline on Shift+Enter
	if (e.altKey) {
		e.preventDefault();
		const start = el.chatInput.selectionStart ?? el.chatInput.value.length;
		const end = el.chatInput.selectionEnd ?? el.chatInput.value.length;
		el.chatInput.setRangeText("\n", start, end, "end");
		return;
	}
	e.preventDefault();
	el.chatForm.requestSubmit();
});

function formatElapsed(sinceMs) {
	const secs = Math.max(0, Math.floor((Date.now() - sinceMs) / 1000));
	if (secs < 60) return `${secs}s`;
	const m = Math.floor(secs / 60);
	const s = secs % 60;
	return `${m}m ${s}s`;
}

function renderActivityBar() {
	if (!el.activityBar) return;
	const parts = [];
	if (state.thinkingSince !== null) {
		parts.push(
			`<span class="activity-pill thinking"><span class="pulse-dot"></span>Ada is thinking… ${formatElapsed(state.thinkingSince)}</span>`,
		);
	}
	for (const w of state.activeWorkers) {
		const startedMs = Date.parse(w.startedAt) || Date.now();
		parts.push(
			`<span class="activity-pill"><span class="pulse-dot"></span>Worker <strong>${escapeHtml(w.scope)}</strong> (${escapeHtml(w.workerId)}) · ${formatElapsed(startedMs)}</span>`,
		);
	}
	if (parts.length === 0) {
		el.activityBar.classList.add("hidden");
		el.activityBar.innerHTML = "";
	} else {
		el.activityBar.classList.remove("hidden");
		el.activityBar.innerHTML = parts.join("");
	}
}

async function refreshActiveWorkers() {
	try {
		const res = await fetch("/work?limit=10");
		const data = await res.json();
		state.activeWorkers = data.activeWorkers ?? [];
		renderActivityBar();
	} catch {
		// ignore transient poll error
	}
}

el.chatForm.addEventListener("submit", async (e) => {
	e.preventDefault();
	const text = el.chatInput.value.trim();
	if (!text) return;
	const attachmentIds = state.pendingAttachments.map((f) => f.id);
	el.chatInput.value = "";
	state.pendingAttachments = [];
	renderPendingFiles();

	state.thinkingSince = Date.now();
	renderActivityBar();
	try {
		await fetch("/api/chat", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text, attachmentIds }),
		});
	} finally {
		state.thinkingSince = null;
		renderActivityBar();
		void refreshActiveWorkers();
	}
});

async function loadWork() {
	const res = await fetch("/work");
	const data = await res.json();
	el.workList.innerHTML = "";
	for (const item of data.items ?? []) {
		const card = document.createElement("div");
		card.className = "card";
		const delivs = (item.deliverables ?? [])
			.map((d) => `<a class="chip" href="${d.downloadUrl}" target="_blank">⬇ ${escapeHtml(d.filename)}</a>`)
			.join("");
		card.innerHTML = `
			<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
				<strong>${escapeHtml(item.title)}</strong>
				<span class="badge ${escapeHtml(item.status)}">${escapeHtml(item.status)}</span>
			</div>
			<div class="hint">id=${escapeHtml(item.id)} · scope=${escapeHtml(item.scope)} · worker=${escapeHtml(item.workerId || "-")}</div>
			<p style="font-size:13px;white-space:pre-wrap;">${escapeHtml((item.summary || item.description).slice(0, 300))}</p>
			<div class="msg-links">${delivs}</div>
		`;
		el.workList.appendChild(card);
	}
}

async function loadSettings() {
	const [cfgRes, healthRes] = await Promise.all([fetch("/api/config"), fetch("/health")]);
	const cfgData = await cfgRes.json();
	const healthData = await healthRes.json();

	el.modelSelect.innerHTML = "";
	for (const m of cfgData.knownModels ?? []) {
		const opt = document.createElement("option");
		opt.value = `${m.provider}|${m.modelId}`;
		opt.textContent = m.label;
		if (m.provider === cfgData.config.model.provider && m.modelId === cfgData.config.model.modelId) {
			opt.selected = true;
		}
		el.modelSelect.appendChild(opt);
	}

	el.secretsList.innerHTML = "";
	for (const s of healthData.secrets ?? []) {
		const box = document.createElement("div");
		box.className = "stat-box";
		box.innerHTML = `<div><strong>${escapeHtml(s.name)}</strong></div><div class="hint">${
			s.available ? `✅ mounted (${escapeHtml(s.source)})` : "⚪ not mounted"
		}</div>`;
		el.secretsList.appendChild(box);
	}
}

el.saveModelBtn.addEventListener("click", async () => {
	const [provider, modelId] = el.modelSelect.value.split("|");
	const res = await fetch("/api/config", {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ provider, modelId }),
	});
	if (res.ok) {
		el.modelFeedback.textContent = `Saved: ${provider}/${modelId}`;
		void loadHealth();
	}
});

function connectEvents() {
	const es = new EventSource("/api/events");
	es.addEventListener("message.created", (ev) => {
		const msg = JSON.parse(ev.data);
		if (!state.messages.some((m) => m.id === msg.id)) {
			state.messages.push(msg);
			renderMessages();
		}
	});
	es.addEventListener("ui.updated", () => {
		void loadSidebar();
		if (state.activeView === "space" && state.activeSpaceSlug) {
			void renderSpace(state.activeSpaceSlug);
		}
	});
	es.addEventListener("work.updated", () => {
		void refreshActiveWorkers();
		if (state.activeView === "work") void loadWork();
	});
}

function escapeHtml(s) {
	return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

void loadHealth();
void loadSidebar();
void loadMessages();
void refreshActiveWorkers();
connectEvents();
setInterval(() => void loadHealth(), 15_000);
setInterval(() => renderActivityBar(), 1_000);
setInterval(() => void refreshActiveWorkers(), 5_000);
