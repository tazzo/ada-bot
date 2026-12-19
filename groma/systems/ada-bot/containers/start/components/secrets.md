---
type: C4 Component
title: Secret Vault
status: stable
groma:
  id: secrets
  parent: start
  code:
    - scanner: typescript
      file: src/secrets.ts
      symbol: SecretVault
  technology: In-memory vault
  icon: lock
description: Reads /run/secrets/* before privilege drop and redacts secrets from logs.
---

## Relationships

| Source | Target | Description | Technology |
| --- | --- | --- | --- |
| [src/secrets.ts](../../../../../../src/secrets.ts) | [Docker Secrets](../../../../../externals/docker-secrets.md "docker-secrets") | Reads /run/secrets/* once on boot | fs read |
