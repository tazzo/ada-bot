export type Channel = "web" | "mail" | "supervisor" | "timer" | "system";
export type LogLevel = "debug" | "info" | "warn" | "error";
export type WorkStatus = "queued" | "running" | "waiting" | "done" | "failed";
export type WorkerStatus = "running" | "idle" | "done" | "failed" | "killed";
export type TimerKind = "once" | "interval" | "daily" | "weekly";
export type ProviderName = "opencode-go" | "openrouter";

export interface ModelConfig {
	provider: ProviderName;
	modelId: string;
	temperature?: number;
	maxTokens?: number;
}

export interface ContextBudgetConfig {
	orchestratorSoftTokens: number;
	orchestratorHardTokens: number;
	workerSoftRatio: number;
	workerHardRatio: number;
}

export interface OrchestratorContextState {
	summary: string;
	compactedUpToId: number;
	compactionsCount: number;
	lastPromptTokens: number;
	updatedAt: string;
}

export interface AppConfig {
	model: ModelConfig;
	fallbackModel?: ModelConfig | null;
	maxConcurrentWorkers: number;
	bellIntervalMs: number;
	workerStallMs: number;
	mailPollMs: number;
	context: ContextBudgetConfig;
}

export interface AttachmentRef {
	id: string;
	filename: string;
	mimeType: string;
	sizeBytes: number;
	path: string;
	downloadUrl: string;
}

export interface DeliverableRef {
	id: string;
	filename: string;
	path: string;
	mimeType: string;
	sizeBytes: number;
	downloadUrl: string;
	createdAt: string;
}

export interface ChatMessageRecord {
	id: number;
	channel: Channel;
	role: "user" | "assistant" | "system";
	sender: string;
	text: string;
	taskId: string | null;
	workerId: string | null;
	attachments: AttachmentRef[];
	deliverables: DeliverableRef[];
	traceId: string | null;
	createdAt: string;
}

export interface WorkItemRecord {
	id: string;
	title: string;
	description: string;
	scope: string;
	status: WorkStatus;
	channel: Channel;
	replyTo: string | null;
	workerId: string | null;
	deliverables: DeliverableRef[];
	summary: string | null;
	attempts: number;
	createdAt: string;
	updatedAt: string;
	completedAt: string | null;
}

export interface WorkerRecord {
	id: string;
	taskId: string;
	scope: string;
	status: WorkerStatus;
	lastHeartbeatAt: string;
	createdAt: string;
	finishedAt: string | null;
	lastError: string | null;
}

export interface TimerRecord {
	id: string;
	name: string;
	kind: TimerKind;
	schedule: string;
	prompt: string;
	channel: Channel;
	nextRunAt: string;
	lastRunAt: string | null;
	enabled: boolean;
	createdAt: string;
}

export interface SecretStatus {
	name: string;
	available: boolean;
	source: "docker-secret" | "env-file" | "env" | "missing";
}

export interface LogEntry {
	ts: string;
	level: LogLevel;
	component: string;
	event: string;
	traceId?: string;
	taskId?: string;
	workerId?: string;
	channel?: string;
	durationMs?: number;
	meta?: Record<string, unknown>;
}

export interface UiSpaceLink {
	slug: string;
	title: string;
	icon?: string;
	description?: string;
}

export interface UiSidebarManifest {
	version: number;
	updatedAt: string;
	spaces: UiSpaceLink[];
}

export interface UiSpaceBlock {
	type: "markdown" | "stats" | "table" | "links" | "widget";
	title?: string;
	content?: string;
	items?: Array<{ label: string; value: string; hint?: string }>;
	columns?: string[];
	rows?: string[][];
	links?: Array<{ label: string; href: string }>;
	widgetModule?: string;
	props?: Record<string, unknown>;
}

export interface UiSpaceManifest {
	slug: string;
	title: string;
	subtitle?: string;
	icon?: string;
	updatedAt: string;
	blocks: UiSpaceBlock[];
}
