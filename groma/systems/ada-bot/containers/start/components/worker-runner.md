---
type: C4 Component
title: Worker Runner
status: stable
groma:
  id: worker-runner
  parent: start
  code:
    - scanner: typescript
      file: src/worker-runner.ts
  technology: TypeScript
  icon: worker
description: Runs isolated async background worker turns with workspace tools.
---

## Relationships

| Source | Target | Description | Technology |
| --- | --- | --- | --- |
| [src/worker-runner.ts](../../../../../../src/worker-runner.ts) | [src/llm.ts](../../../../../../src/llm.ts) | Runs worker tool-calling turns | HTTPS |
| [src/worker-runner.ts](../../../../../../src/worker-runner.ts) | [src/tools/files.ts](../../../../../../src/tools/files.ts) | Reads and edits scoped workspace files | fs |
| [src/worker-runner.ts](../../../../../../src/worker-runner.ts) | [src/tools/shell.ts](../../../../../../src/tools/shell.ts) | Executes worker commands with scrubbed secrets | spawn |
| [src/worker-runner.ts](../../../../../../src/worker-runner.ts) | [src/tools/exa.ts](../../../../../../src/tools/exa.ts) | Runs web searches for tasks | In-process |
