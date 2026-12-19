---
type: C4 Component
title: Browser Web UI
status: stable
groma:
  id: app
  parent: ada-bot
  code:
    - scanner: javascript
      file: public/app.js
  technology: Browser ESM
  icon: browser
description: Vanilla JS + ESM frontend rendering chat, Spaces sidebar, and live work status.
---

## Relationships

| Source | Target | Description | Technology |
| --- | --- | --- | --- |
| [public/app.js](../../../../public/app.js) | [src/http.ts](../../../../src/http.ts) | Streams chat replies, Spaces updates, and work status | Fetch + SSE |
