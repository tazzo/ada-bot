---
type: C4 Component
title: Structured Logger
status: stable
groma:
  id: logger
  parent: start
  code:
    - scanner: typescript
      file: src/logger.ts
  technology: NDJSON
  icon: log
description: Writes secret-redacted NDJSON engine logs to /data/logs/engine.ndjson.
---
