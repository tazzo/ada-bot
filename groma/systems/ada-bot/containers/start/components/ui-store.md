---
type: C4 Component
title: UI Store
status: stable
groma:
  id: ui-store
  parent: start
  code:
    - scanner: typescript
      file: src/ui-store.ts
  technology: ESM + SSE
  icon: palette
description: Loads hot-modifiable Spaces ESM widgets from /data/ui with SHA-8 cache busting.
---
