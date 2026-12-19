---
type: Groma Flow
title: Message to Background Worker
description: How a Web UI message triggers durable background execution.
groma:
  id: message-to-background-worker
---

End-to-end path from Operator chat prompt through HTTP server, Orchestrator persistence, async WorkerRunner execution, and DeliveryBell monitoring.

## Steps

| From | To | Action |
| --- | --- | --- |
| [Operator](../actors/operator.md "operator") | [HTTP & SSE Server](../systems/ada-bot/containers/start/components/http.md "http") | Submits chat prompt |
| [HTTP & SSE Server](../systems/ada-bot/containers/start/components/http.md "http") | [Orchestrator](../systems/ada-bot/containers/start/components/orchestrator.md "orchestrator") | Dispatches incoming message |
| [Orchestrator](../systems/ada-bot/containers/start/components/orchestrator.md "orchestrator") | [SQLite Store](../systems/ada-bot/containers/start/components/db.md "db") | Persists chat and work row |
| [Orchestrator](../systems/ada-bot/containers/start/components/orchestrator.md "orchestrator") | [Worker Runner](../systems/ada-bot/containers/start/components/worker-runner.md "worker-runner") | Starts scoped background worker |
| [Worker Runner](../systems/ada-bot/containers/start/components/worker-runner.md "worker-runner") | [LLM Client](../systems/ada-bot/containers/start/components/llm.md "llm") | Executes reasoning and tool calls |
| [Delivery Bell](../systems/ada-bot/containers/start/components/bell.md "bell") | [Orchestrator](../systems/ada-bot/containers/start/components/orchestrator.md "orchestrator") | Monitors completion and fires timers |
