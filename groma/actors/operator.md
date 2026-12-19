---
type: C4 Actor
title: Operator
description: Human operator interacting via Web UI or email
status: stable
groma:
  id: operator
---

Roberto uses the Tailscale Web UI or email to assign tasks, inspect work status, and review deliverables.

## Relationships

| Source | Target | Description | Technology |
| --- | --- | --- | --- |
| [Operator](operator.md "operator") | [src/http.ts](../../src/http.ts) | Sends chat prompts and monitors Spaces UI | HTTPS / SSE |
| [Operator](operator.md "operator") | [src/channels/mail.ts](../../src/channels/mail.ts) | Sends and receives task emails | Email |
