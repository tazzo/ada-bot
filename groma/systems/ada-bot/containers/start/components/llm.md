---
type: C4 Component
title: LLM Client
status: stable
groma:
  id: llm
  parent: start
  code:
    - scanner: typescript
      file: src/llm.ts
  technology: HTTPS fetch
  icon: model
description: Unified streaming/non-streaming client for OpenCode Go and OpenRouter.
---

## Relationships

| Source | Target | Description | Technology |
| --- | --- | --- | --- |
| [src/llm.ts](../../../../../../src/llm.ts) | [LLM Providers](../../../../../externals/llm-providers.md "llm-providers") | Dispatches inference requests to OpenCode Go / OpenRouter | HTTPS JSON |
