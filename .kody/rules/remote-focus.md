---
title: Keep TV remote navigation predictable
severity_min: medium
scope: file
path:
  - src/ui/**/*.ts
---

Report a change that makes an ordinary directional move start a network request, loses the focused rail position on return, or lets one Select press activate a control twice.
Allow documented focus requests for server filters, season and episode detail dwell, edge paging, featured card enrichment and opt-in marquee translation.
Allow custom Enter handling and text input when they consume the press once.
A .browse-row without a stable section key can shift saved rail positions when a conditional strip appears.
Give the exact key sequence, changed handler and observed consequence supported by the code.
Ignore styling, old issues and hypothetical failures.
