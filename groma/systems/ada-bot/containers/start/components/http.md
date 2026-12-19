---
type: C4 Component
title: HTTP & SSE Server
status: stable
groma:
  id: http
  parent: start
  code:
    - scanner: typescript
      file: src/http.ts
  technology: node:http + SSE
  icon: gateway
description: Serves static Web UI, REST endpoints (/health, /work, /logs), and SSE live events.
---

## Relationships

| Source | Target | Description | Technology |
| --- | --- | --- | --- |
| [src/http.ts](../../../../../../src/http.ts) | [src/orchestrator.ts](../../../../../../src/orchestrator.ts) | Routes Web UI messages to the orchestrator | In-process |
