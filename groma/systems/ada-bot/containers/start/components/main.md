---
type: C4 Component
title: Entrypoint
status: stable
groma:
  id: main
  parent: start
  code:
    - scanner: typescript
      file: src/main.ts
  technology: Node 24
  icon: power
description: Loads secrets into memory, initializes /data subdirectories, drops to UID 1001, and wires subsystems.
---

## Relationships

| Source | Target | Description | Technology |
| --- | --- | --- | --- |
| [src/main.ts](../../../../../../src/main.ts) | [src/secrets.ts](../../../../../../src/secrets.ts) | Loads secrets into memory before UID 1001 drop | In-process |
