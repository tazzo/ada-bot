---
type: C4 System
title: Docker Secrets
description: Read-only /run/secrets/* secret files
status: stable
groma:
  id: docker-secrets
  technology: tmpfs /run/secrets
---

Docker-mounted secret files loaded into memory at startup before privilege drop.
