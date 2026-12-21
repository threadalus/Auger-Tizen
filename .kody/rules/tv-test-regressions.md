---
title: Preserve TV regression assertions
severity_min: medium
scope: file
path:
  - test/**/*.test.ts
---

Only report a changed test that replaces a specific safeguard with a weaker assertion or makes the checked outcome automatic.
Look for the exact focus target after remote input, cancellation on navigation, profile authority, paging boundaries or request counts.
For example, a check for any focused element can pass when focus returns to the wrong rail.
Name the previous guarantee and a concrete broken behaviour the new assertion accepts.
Allow equivalent coverage moved to another test, changed product requirements and deterministic fake clocks.
Ignore requests for extra tests, coverage counts, naming and style.
