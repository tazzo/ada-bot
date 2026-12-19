---
type: C4 Component
title: Delivery Bell
status: stable
groma:
  id: bell
  parent: start
  code:
    - scanner: typescript
      file: src/bell.ts
  technology: TypeScript
  icon: timer
description: Polls SQLite work rows, respawns stalled workers, and fires scheduled timers.
---

## Relationships

| Source | Target | Description | Technology |
| --- | --- | --- | --- |
| [src/bell.ts](../../../../../../src/bell.ts) | [src/orchestrator.ts](../../../../../../src/orchestrator.ts) | Fires scheduled timers into orchestrator | In-process |
