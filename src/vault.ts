import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { StructuredLogger } from "./logger.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const SKELETON_FILES: Record<string, string> = {
	"AGENTS.md": `# Local Task Vault — Operating Instructions

This is \`ada-bot\`'s local persistent Task Vault (\`/data/vault/\`, no Git required).

## Rules
1. Follow all rules in \`Tech/Rules/golden-rules.md\` and any operator-added rules in \`Tech/Rules/\`.
2. Every directory under \`Tech/\` MUST contain a \`META.md\` file (\`# Directory Name\` + concise description).
3. Use relative Markdown links inside the vault.
4. After adding or modifying vault files or folders, run \`./indexer.sh\` and \`./check-links.sh\` inside \`/data/vault/\`.
5. Never write secrets, API keys, or tokens into any vault file.
`,
	"META.md": `# Task Vault
Local operational knowledge base, rules, project notes, and reusable skills for ada-bot.
`,
	"Tech/META.md": `# Tech
Technical documentation, rules, memory, project notes, and reusable agent skills.
`,
	"Tech/Rules/META.md": `# Rules
Mandatory policies, operator preferences, and standing constraints applied to every task.
`,
	"Tech/Rules/golden-rules.md": `# Golden Rules

- Never print, log, or write secrets, API keys, or credentials into files or chat messages.
- Keep technical files, code, and documentation clean and well-structured.
- Always update \`META.md\` when creating a new directory under \`Tech/\` and run \`./indexer.sh\` + \`./check-links.sh\`.
`,
	"Tech/Memory/META.md": `# Memory
Operational continuity: current state, open items, summary, and daily logs.
`,
	"Tech/Memory/STATE.md": `# Current State

- Vault initialized cleanly.
`,
	"Tech/Memory/OPEN.md": `# Open Items

- None yet.
`,
	"Tech/Memory/SUMMARY.md": `# Summary

- Initial local Task Vault created by ada-bot.
`,
	"Tech/Memory/logs/META.md": `# Daily Logs
Chronological daily notes recorded by ada-bot and workers.
`,
	"Tech/Projects/META.md": `# Projects
Project-specific notes, reports, and working context.
`,
	"Tech/Docs/META.md": `# Docs
Durable technical reference documents and runbooks.
`,
	"Tech/Tools/META.md": `# Tools
Reusable helper documentation and agent skills.
`,
	"Tech/Tools/skills/META.md": `# Skills
Reusable Markdown skill playbooks authored or installed for recurring workflows.
`,
};

export class TaskVault {
	readonly vaultDir: string;
	readonly #logger: StructuredLogger;

	constructor(dataDir: string, logger: StructuredLogger) {
		this.vaultDir = join(dataDir, "vault");
		this.#logger = logger;
		this.ensureInitialized();
	}

	ensureInitialized(): void {
		let createdAny = false;
		mkdirSync(this.vaultDir, { recursive: true });

		for (const [relPath, content] of Object.entries(SKELETON_FILES)) {
			const full = join(this.vaultDir, relPath);
			if (!existsSync(full)) {
				mkdirSync(dirname(full), { recursive: true });
				writeFileSync(full, content, "utf8");
				createdAny = true;
			}
		}

		for (const scriptName of ["indexer.sh", "check-links.sh"]) {
			const dst = join(this.vaultDir, scriptName);
			const src = join(REPO_ROOT, "templates", "vault", scriptName);
			if (!existsSync(dst) && existsSync(src)) {
				copyFileSync(src, dst);
				chmodSync(dst, 0o755);
				createdAny = true;
			}
		}

		if (createdAny || !existsSync(join(this.vaultDir, "index.md"))) {
			const res = this.reindex();
			this.#logger.info("vault", "vault.initialized", {
				meta: { vaultDir: this.vaultDir, indexOk: res.indexOk, linksOk: res.linksOk },
			});
		}
	}

	writeDoc(relPath: string, content: string, append = false): { path: string; indexOk: boolean; linksOk: boolean; output: string } {
		const cleanRel = relPath.replace(/^\/+/, "");
		const full = resolve(this.vaultDir, cleanRel);
		if (!full.startsWith(this.vaultDir)) {
			throw new Error("Vault path must remain inside /data/vault");
		}
		mkdirSync(dirname(full), { recursive: true });

		// Ensure every parent directory under Tech/ has a META.md so indexer.sh stays at 0 anomalies
		let cur = dirname(full);
		while (cur.startsWith(this.vaultDir) && cur !== this.vaultDir) {
			const metaPath = join(cur, "META.md");
			if (!existsSync(metaPath)) {
				const dirName = cur.split("/").pop() ?? "Directory";
				writeFileSync(metaPath, `# ${dirName}\nNotes and artifacts for ${dirName}.\n`, "utf8");
			}
			cur = dirname(cur);
		}

		if (append && existsSync(full)) {
			const prev = readFileSync(full, "utf8");
			const sep = prev.endsWith("\n") ? "\n" : "\n\n";
			writeFileSync(full, `${prev}${sep}${content.trimEnd()}\n`, "utf8");
		} else {
			writeFileSync(full, `${content.trimEnd()}\n`, "utf8");
		}

		const res = this.reindex();
		this.#logger.info("vault", "vault.updated", {
			meta: { relPath: cleanRel, append, indexOk: res.indexOk, linksOk: res.linksOk },
		});
		return { path: cleanRel, ...res };
	}

	reindex(): { indexOk: boolean; linksOk: boolean; output: string } {
		let indexOk = false;
		let linksOk = false;
		const notes: string[] = [];

		const indexer = join(this.vaultDir, "indexer.sh");
		if (existsSync(indexer)) {
			try {
				execFileSync("bash", [indexer], { cwd: this.vaultDir, timeout: 15_000, stdio: "pipe" });
				indexOk = true;
				notes.push("indexer.sh: OK");
			} catch (err) {
				notes.push(`indexer.sh: FAILED (${err instanceof Error ? err.message : String(err)})`);
			}
		}

		const linkChecker = join(this.vaultDir, "check-links.sh");
		if (existsSync(linkChecker)) {
			try {
				execFileSync("bash", [linkChecker], { cwd: this.vaultDir, timeout: 15_000, stdio: "pipe" });
				linksOk = true;
				notes.push("check-links.sh: OK (0 errors)");
			} catch (err) {
				notes.push(`check-links.sh: FAILED (${err instanceof Error ? err.message : String(err)})`);
			}
		}

		return { indexOk, linksOk, output: notes.join("; ") };
	}

	/** Read focused vault rules and context to inject into orchestrator & worker prompts. */
	readContext(maxChars = 6000): string {
		const parts: string[] = [];
		const agentsPath = join(this.vaultDir, "AGENTS.md");
		if (existsSync(agentsPath)) {
			parts.push(`### AGENTS.md\n${readFileSync(agentsPath, "utf8").trim()}`);
		}

		const rulesDir = join(this.vaultDir, "Tech", "Rules");
		if (existsSync(rulesDir)) {
			for (const file of readdirSync(rulesDir).sort()) {
				if (!file.endsWith(".md") || file === "META.md") continue;
				const body = readFileSync(join(rulesDir, file), "utf8").trim();
				parts.push(`### Tech/Rules/${file}\n${body}`);
			}
		}

		const skillsDir = join(this.vaultDir, "Tech", "Tools", "skills");
		if (existsSync(skillsDir)) {
			const skillFiles = readdirSync(skillsDir).filter((f) => f !== "META.md");
			if (skillFiles.length > 0) {
				parts.push(`### Available Vault Skills\n${skillFiles.map((s) => `- Tech/Tools/skills/${s}`).join("\n")}`);
			}
		}

		const combined = parts.join("\n\n");
		return combined.length > maxChars ? `${combined.slice(0, maxChars)}\n...(truncated)` : combined;
	}

	stats(): { totalMarkdownFiles: number; rulesCount: number; projectsCount: number; skillsCount: number } {
		const countMd = (dir: string): number => {
			if (!existsSync(dir)) return 0;
			let total = 0;
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				if (entry.isDirectory()) total += countMd(join(dir, entry.name));
				else if (entry.name.endsWith(".md") && entry.name !== "META.md") total += 1;
			}
			return total;
		};
		return {
			totalMarkdownFiles: countMd(this.vaultDir),
			rulesCount: countMd(join(this.vaultDir, "Tech", "Rules")),
			projectsCount: countMd(join(this.vaultDir, "Tech", "Projects")),
			skillsCount: countMd(join(this.vaultDir, "Tech", "Tools", "skills")),
		};
	}
}
