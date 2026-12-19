---
type: C4 Component
title: Shell Tool
status: stable
groma:
  id: shell
  parent: start
  code:
    - scanner: typescript
      file: src/tools/shell.ts
  technology: child_process
  icon: terminal
description: Executes worker shell commands with scrubbed secret environment variables.
---
