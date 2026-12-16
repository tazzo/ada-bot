import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { StructuredLogger } from "./logger.ts";
import type { UiSidebarManifest, UiSpaceLink, UiSpaceManifest } from "./types.ts";

export class UiStore {
	readonly uiDir: string;
	readonly spacesDir: string;
	readonly widgetsDir: string;
	readonly sidebarPath: string;
	readonly #logger: StructuredLogger;
	readonly #listeners = new Set<(event: string, payload: unknown) => void>();

	constructor(dataDir: string, logger: StructuredLogger) {
		this.uiDir = join(dataDir, "ui");
		this.spacesDir = join(this.uiDir, "spaces");
		this.widgetsDir = join(this.uiDir, "widgets");
		this.sidebarPath = join(this.uiDir, "sidebar.json");
		this.#logger = logger;
		this.#ensureDefaults();
	}

	onChange(listener: (event: string, payload: unknown) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#emit(event: string, payload: unknown): void {
		for (const fn of this.#listeners) {
			try {
				fn(event, payload);
			} catch {
				// Ignore listener error
			}
		}
	}

	#ensureDefaults(): void {
		mkdirSync(this.spacesDir, { recursive: true });
		mkdirSync(this.widgetsDir, { recursive: true });
		if (!existsSync(this.sidebarPath)) {
			const manifest: UiSidebarManifest = {
				version: 1,
				updatedAt: new Date().toISOString(),
				spaces: [],
			};
			writeFileSync(this.sidebarPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
		}
	}

	getSidebar(): UiSidebarManifest {
		this.#ensureDefaults();
		try {
			return JSON.parse(readFileSync(this.sidebarPath, "utf8")) as UiSidebarManifest;
		} catch {
			return { version: 1, updatedAt: new Date().toISOString(), spaces: [] };
		}
	}

	getSpace(slug: string): UiSpaceManifest | null {
		const safeSlug = sanitizeSlug(slug);
		const file = join(this.spacesDir, `${safeSlug}.json`);
		if (!existsSync(file)) return null;
		const manifest = JSON.parse(readFileSync(file, "utf8")) as UiSpaceManifest;
		// Append content-hash cache-busting query (?v=<sha8>) to any local widgetModule
		const blocks = (manifest.blocks ?? []).map((b) => {
			if (b.type === "widget" && b.widgetModule) {
				const clean = b.widgetModule.split("?")[0].replace(/^\/ui-modules\//, "");
				const widgetFile = this.resolveWidgetPath(clean);
				if (widgetFile && existsSync(widgetFile)) {
					const hash = createHash("sha256").update(readFileSync(widgetFile)).digest("hex").slice(0, 8);
					return { ...b, widgetModule: `/ui-modules/${clean}?v=${hash}` };
				}
			}
			return b;
		});
		return { ...manifest, blocks };
	}

	upsertSpace(input: {
		slug: string;
		title: string;
		subtitle?: string;
		icon?: string;
		description?: string;
		blocks: UiSpaceManifest["blocks"];
		widgetFilename?: string;
		widgetCode?: string;
	}): UiSpaceManifest {
		const slug = sanitizeSlug(input.slug);
		const now = new Date().toISOString();

		if (input.widgetFilename && input.widgetCode) {
			const safeWidget = input.widgetFilename.replace(/[^a-zA-Z0-9._-]/g, "");
			const widgetName = safeWidget.endsWith(".js") ? safeWidget : `${safeWidget}.js`;
			writeFileSync(join(this.widgetsDir, widgetName), input.widgetCode, "utf8");
		}

		const manifest: UiSpaceManifest = {
			slug,
			title: input.title,
			subtitle: input.subtitle,
			icon: input.icon ?? "◆",
			updatedAt: now,
			blocks: input.blocks,
		};
		writeFileSync(join(this.spacesDir, `${slug}.json`), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

		const sidebar = this.getSidebar();
		const link: UiSpaceLink = {
			slug,
			title: input.title,
			icon: input.icon ?? "◆",
			description: input.description ?? input.subtitle,
		};
		const idx = sidebar.spaces.findIndex((s) => s.slug === slug);
		if (idx >= 0) sidebar.spaces[idx] = link;
		else sidebar.spaces.push(link);
		sidebar.version = (sidebar.version ?? 0) + 1;
		sidebar.updatedAt = now;
		writeFileSync(this.sidebarPath, `${JSON.stringify(sidebar, null, 2)}\n`, "utf8");

		this.#logger.info("ui", "ui.space_upserted", {
			meta: { slug, title: input.title, blocks: input.blocks.length, hasWidget: Boolean(input.widgetCode) },
		});
		this.#emit("ui.updated", { slug, sidebar });
		return this.getSpace(slug)!;
	}

	deleteSpace(slug: string): boolean {
		const safeSlug = sanitizeSlug(slug);
		const file = join(this.spacesDir, `${safeSlug}.json`);
		let removed = false;
		if (existsSync(file)) {
			unlinkSync(file);
			removed = true;
		}
		const sidebar = this.getSidebar();
		const before = sidebar.spaces.length;
		sidebar.spaces = sidebar.spaces.filter((s) => s.slug !== safeSlug);
		if (sidebar.spaces.length !== before) {
			sidebar.version = (sidebar.version ?? 0) + 1;
			sidebar.updatedAt = new Date().toISOString();
			writeFileSync(this.sidebarPath, `${JSON.stringify(sidebar, null, 2)}\n`, "utf8");
			removed = true;
		}
		if (removed) {
			this.#logger.info("ui", "ui.space_deleted", { meta: { slug: safeSlug } });
			this.#emit("ui.updated", { slug: safeSlug, sidebar });
		}
		return removed;
	}

	resolveWidgetPath(filename: string): string | null {
		const clean = filename.replace(/^\/+/, "");
		const full = resolve(this.widgetsDir, clean);
		if (!full.startsWith(this.widgetsDir)) return null;
		return full;
	}
}

export function sanitizeSlug(raw: string): string {
	const slug = raw
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (!slug) throw new Error("Space slug must contain alphanumeric characters");
	return slug;
}
