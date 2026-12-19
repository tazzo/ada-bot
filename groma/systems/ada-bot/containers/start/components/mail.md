---
type: C4 Component
title: Mail Channel
status: stable
groma:
  id: mail
  parent: start
  code:
    - scanner: typescript
      file: src/channels/mail.ts
  technology: AgentMail API
  icon: mail
description: Polls AgentMail inbox and dispatches outbound replies.
---

## Relationships

| Source | Target | Description | Technology |
| --- | --- | --- | --- |
| [src/channels/mail.ts](../../../../../../src/channels/mail.ts) | [src/orchestrator.ts](../../../../../../src/orchestrator.ts) | Delivers inbound emails as messages | In-process |
| [src/channels/mail.ts](../../../../../../src/channels/mail.ts) | [AgentMail](../../../../../externals/agentmail.md "agentmail") | Polls inbox and dispatches replies | HTTPS JSON |
