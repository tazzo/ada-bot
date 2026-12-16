import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { SecretVault } from "../secrets.ts";

export interface ShellResult {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	durationMs: number;
}

const MAX_OUTPUT_CHARS = 16_000;

export async function runSandboxedShell(input: {
	command: string;
	cwd: string;
	dataDir: string;
	secrets: SecretVault;
	timeoutMs?: number;
}): Promise<ShellResult> {
	const timeoutMs = Math.min(Math.max(input.timeoutMs ?? 60_000, 1_000), 300_000);
	mkdirSync(input.cwd, { recursive: true });
	mkdirSync(join(input.dataDir, "home"), { recursive: true });
	mkdirSync(join(input.dataDir, "tmp"), { recursive: true });

	const started = performance.now();
	const env = input.secrets.sanitizedChildEnv(input.dataDir);

	return await new Promise<ShellResult>((resolve) => {
		const child = spawn("bash", ["-lc", input.command], {
			cwd: input.cwd,
			env,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});

		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let settled = false;

		const finish = (code: number | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({
				exitCode: code,
				stdout: input.secrets.redact(stdout.slice(0, MAX_OUTPUT_CHARS)),
				stderr: input.secrets.redact(stderr.slice(0, MAX_OUTPUT_CHARS)),
				timedOut,
				durationMs: Math.round(performance.now() - started),
			});
		};

		const timer = setTimeout(() => {
			timedOut = true;
			try {
				if (child.pid) process.kill(-child.pid, "SIGKILL");
				else child.kill("SIGKILL");
			} catch {
				try {
					child.kill("SIGKILL");
				} catch {
					// already exited
				}
			}
			setTimeout(() => finish(124), 500).unref();
		}, timeoutMs);

		child.stdout.on("data", (chunk: Buffer) => {
			if (stdout.length < MAX_OUTPUT_CHARS) {
				stdout += chunk.toString("utf8");
			}
		});

		child.stderr.on("data", (chunk: Buffer) => {
			if (stderr.length < MAX_OUTPUT_CHARS) {
				stderr += chunk.toString("utf8");
			}
		});

		child.on("close", (code) => finish(code));
		child.on("error", (err) => {
			stderr += err.message;
			finish(1);
		});
	});
}
