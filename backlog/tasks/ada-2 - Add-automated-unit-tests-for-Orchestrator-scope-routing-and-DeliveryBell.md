---
id: ADA-2
title: Add automated unit tests for Orchestrator scope routing and DeliveryBell
status: To Do
assignee:
  - '@TazPod'
created_date: '2026-12-19T09:32:46Z'
labels:
  - tests
dependencies: []
references:
  - orchestrator
  - bell
  - worker-runner
priority: medium
type: feature
ordinal: 2000
workflow_history:
  - at: '2026-12-19T09:32:46Z'
    status: To Do
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Cover follow-up routing to active workers and DeliveryBell respawn behavior under node --test.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Add tests/*.test.ts covering Orchestrator scope routing and DeliveryBell respawn
- [ ] #2 npm test and npm run check pass cleanly
<!-- AC:END -->
