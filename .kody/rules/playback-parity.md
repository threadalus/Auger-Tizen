---
title: Keep shared playback choices consistent across Tizen entry points
severity_min: high
scope: pull-request
---

For a change to a shared playback option or episode label, compare the affected ways to start playback, such as Details, On Deck, a series page and Up Next.
Report only a demonstrated discrepancy for the same item, profile and settings.
A label gated by labelsByAirDate must not silently become unconditional in one entry point.
An air date used for the Up Next date or runtime label is independent.
Respect documented Samsung exceptions in @file:docs/parity-decisions.md when comparing paths.
Do not infer a missing Apple TV change from an untouched file or demand changes to a separate repository.
Name both paths, the changed line and the visible difference.
If either side lacks evidence, stay silent.
