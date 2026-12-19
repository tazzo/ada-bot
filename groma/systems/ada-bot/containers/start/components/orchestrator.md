---
type: C4 Component
title: Orchestrator
status: stable
groma:
  id: orchestrator
  parent: start
  code:
    - scanner: typescript
      file: src/orchestrator.ts
  technology: TypeScript
  icon: ai
description: Handles user messages, context compaction, tool dispatch, and worker scope routing.
---

## Relationships

| Source | Target | Description | Technology |
| --- | --- | --- | --- |
| [src/orchestrator.ts](../../../../../../src/orchestrator.ts) | [src/worker-runner.ts](../../../../../../src/worker-runner.ts) | Spawns and routes scoped background workers | Async tasks |
| [src/orchestrator.ts](../../../../../../src/orchestrator.ts) | [src/llm.ts](../../../../../../src/llm.ts) | Runs orchestrator LLM turns | HTTPS |
| [src/orchestrator.ts](../../../../../../src/orchestrator.ts) | [src/db.ts](../../../../../../src/db.ts) | Persists messages, work items, and timers | node:sqlite |
