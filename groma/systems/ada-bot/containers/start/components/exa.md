---
type: C4 Component
title: Exa Tool
status: stable
groma:
  id: exa
  parent: start
  code:
    - scanner: typescript
      file: src/tools/exa.ts
  technology: TypeScript
  icon: search
description: Web search tool wrapper using Exa API key from SecretVault.
---

## Relationships

| Source | Target | Description | Technology |
| --- | --- | --- | --- |
| [src/tools/exa.ts](../../../../../../src/tools/exa.ts) | [Exa Search](../../../../../externals/exa-search.md "exa-search") | Queries Exa Search API | HTTPS JSON |
