<!-- Follow CONTRIBUTING.md: lead with a plain-language summary focused on the shipped behavior. -->

## Problem

Closes #NNN
<!-- Keep one "Closes #NNN" line per issue this change fully resolves, so GitHub closes it
when the PR merges into main. Remove this line when the PR only partly addresses an issue. -->
Related issue: #NNN
<!-- Name the accompanying issue that stays open (epic, sub-issue, or partly addressed issue),
or write "N/A" when Closes #NNN above already links it. Always make the Problem summary below
stand on its own. -->

A short plain-language summary: what goes wrong, who it affects, and what this
change does about it. Details come after.

## Approach

Summarize the architectural or behavioral change, why this approach was chosen,
and which surfaces and repositories it affects. Mention an alternative only when
a reviewer would ask about it.

## Apple TV parity

silo-apple commit: `<sha>`

| Apple TV state, action or screen | Apple TV source | Auger | Picture |
| --- | --- | --- | --- |
| | `View.swift:10-20` | Match | |

<!-- Required for user-facing changes to app/ or src/. Otherwise delete this section.
List every state, action and screen of the feature, not only the ones you built.
Auger: "Match", or the approved row in docs/parity-decisions.md, such as D1.
Source: "None" only with an approved row. Picture: a link showing both TVs in the same
state, or "Not visible: <reason>". CI checks this table, not whether it is true. -->

## Release Notes

<!-- This section becomes this PR's entry in the GitHub Release notes (enforced by CI for
feat, fix, perf, revert, and breaking PRs). Write for people using Auger on a Samsung TV:
plain language, no internal symbols, no Apple TV / tvOS / silo-apple / "match Apple" phrasing,
and no #123 issue or PR numbers. Explain what changed, why it matters, and where to find it
or what to do next; for
bundled PRs, cover every user-visible change. Group every bullet under an explicit subheading:
### Breaking Changes, ### New (brand-new feature), ### Improved (enhancement to an existing
feature), ### Security, or ### Fixed (bug fix), with optional ### Highlights. Write "None"
only for an internal-only fix or non-user-facing PR. -->

## Validation

Give one summary line per check category and its outcome (for example: automated
tests, signed `.wgt`, simulator, Apple TV comparison, real TV). Name any
required check that was skipped or failed, and include a short output excerpt
only when it explains a failure.
<!-- Keep private domains, hostnames, IPs, local paths, credentials, personal data,
and private media details out of the body and attachments. -->

## Risks

State migration, compatibility, security, operational, or release impact, or
write "None identified".

## Checklist

- [ ] I read and can explain the complete diff.
- [ ] This pull request addresses one concern.
