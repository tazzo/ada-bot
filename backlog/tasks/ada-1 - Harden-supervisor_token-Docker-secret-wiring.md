---
id: ADA-1
title: Harden supervisor_token Docker secret wiring
status: To Do
assignee:
  - '@TazPod'
created_date: '2026-12-19T09:32:46Z'
labels:
  - security
dependencies: []
references:
  - secrets
  - src/http.ts
priority: medium
type: task
ordinal: 1000
workflow_history:
  - at: '2026-12-19T09:32:46Z'
    status: To Do
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Verify whether /health reports supervisor_token as missing intentionally or if ada_bot_stack should mount a dedicated secret.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Confirm supervisor endpoint auth model in src/http.ts and src/secrets.ts
- [ ] #2 Document decision or mount supervisor_token cleanly via ansible/roles/ada_bot_stack
<!-- AC:END -->
