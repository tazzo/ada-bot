---
type: C4 Component
title: SQLite Store
status: stable
groma:
  id: db
  parent: start
  code:
    - scanner: typescript
      file: src/db.ts
      symbol: Store
  technology: node:sqlite
  icon: database
description: Durable persistence for chats, work rows, timers, and compactions.
---
