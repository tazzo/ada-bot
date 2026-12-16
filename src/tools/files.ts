import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export function resolveSafeDataPath(dataDir: string, requestedPath: string, defaultBase?: string): string {
	const root = resolve(dataDir);
	const target = isAbsolute(requestedPath)
		? resolve(requestedPath)
		: resolve(defaultBase ?? join(root, "workspace"), requestedPath);
	if (target !== root && !target.startsWith(`${root}/`)) {
		throw new Error(`Access denied: path '${requestedPath}' is outside '${root}'`);
	}
	return target;
}

export function readSafeFile(dataDir: string, requestedPath: string, defaultBase?: string, maxChars = 32_000): string {
	const full = resolveSafeDataPath(dataDir, requestedPath, defaultBase);
	if (!existsSync(full)) {
		throw new Error(`File not found: ${requestedPath}`);
	}
	const content = readFileSync(full, "utf8");
	if (content.length > maxChars) {
		return `${content.slice(0, maxChars)}\n... (truncated at ${maxChars} chars; total ${content.length} chars)`;
	}
	return content;
}

export function writeSafeFile(dataDir: string, requestedPath: string, content: string, defaultBase?: string): { path: string; bytes: number } {
	const full = resolveSafeDataPath(dataDir, requestedPath, defaultBase);
	mkdirSync(dirname(full), { recursive: true });
	writeFileSync(full, content, "utf8");
	return { path: full, bytes: Buffer.byteLength(content, "utf8") };
}

export function listSafeDir(dataDir: string, requestedPath = ".", defaultBase?: string): string[] {
	const full = resolveSafeDataPath(dataDir, requestedPath, defaultBase);
	if (!existsSync(full)) return [];
	const st = statSync(full);
	if (!st.isDirectory()) return [full];
	return readdirSync(full, { withFileTypes: true })
		.map((d) => (d.isDirectory() ? `${d.name}/` : d.name))
		.sort();
}
