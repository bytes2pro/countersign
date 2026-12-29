# Submission checklist: Nebius AI Builder Hackathon

Submission period 18 December 2026 to 11 March 2027 (12:00 PT). Winners about 27 April 2027.

**Read the official rules in a browser before submitting.** The rules and resources pages refuse scripted requests, so this list comes from research notes dated 29 December 2026 and from search extracts of the rules page. Pages: https://nebiusaibuilderhackathon.devpost.com/rules and `/resources`.

## Eligibility and project

| Requirement | State |
| --- | --- |
| Owner eligible (India listed), solo entry allowed | needs owner: confirm on the rules page |
| Project new or significantly updated inside the period, and explained | done: first commit 30 December 2026; statement in SUBMISSION.md |
| Sole ownership, third-party code disclosed | done: README "Built on" |
| One overall prize and at most one bonus prize per project | needs owner: pick Best Use of NVIDIA |

## Technology

| Requirement | State |
| --- | --- |
| Uses Nebius Token Factory or Nebius AI Cloud | code done; needs owner: key and first live run |
| Hosted inference calls Token Factory directly, not through a router | done: `src/agent/nebius.ts`, host check, test |
| Best Use of NVIDIA: meaningful use of Nemotron 3.5 Super VL | code done (document reader and planner); needs a live run |
| Composio bonus | adapter present, off, never run. Do not claim it |
| Tavily bonus | not used |

## Repository

| Requirement | State |
| --- | --- |
| Public GitHub, GitLab or Bitbucket URL | needs owner: publish |
| OSI licence file at the root | done: Apache-2.0 |
| Licence visible in the About section | needs owner: check after publishing |
| All source, assets and run instructions, README | done |
| Commit email is public once pushed | needs owner: check `git log` before pushing |

## Demo and video

| Requirement | State |
| --- | --- |
| Hosted URL or test build (a repository with run instructions may be enough for a local project) | needs owner: deploy the Dockerfile |
| Hosted demo stays up through judging (research notes say to 9 April 2027) | needs owner: confirm the date |
| Video under 3 minutes, public on YouTube | needs owner: record from VIDEO.md |
| Video shows it working and explains in audio how Nebius is used | script done |
| No third-party trademarks or copyrighted music in the video | needs owner: model names appear as plain text on the results page |

## Form

| Requirement | State |
| --- | --- |
| Text description | draft done in SUBMISSION.md; needs owner: [OWNER] lines |
| Answers to the feedback questions on Nebius products and partner technology | needs owner |
| Partner tools ticked | needs owner |

## Accounts

| Step | State |
| --- | --- |
| Devpost registration | needs owner |
| Nebius Builder Program sign-up ($25 Token Factory and $25 AI Cloud credit; allow 2 business days) | needs owner |
| Token Factory billing: the docs say a bank card is required (participants have reported RuPay being refused; unverified) | needs owner |

## Judging

The research notes list four equal criteria: technological implementation, presentation and documentation, potential impact, quality of the idea. A search extract of the rules page named only the first three. Check which is current.

## Before submitting

- [ ] Live smoke test, then full runs; commit the new `results/results.json`
- [ ] Fill the live results table in README.md and the [OWNER] lines
- [ ] `pnpm check`
- [ ] Re-read the winners of the earlier Nebius x NVIDIA hackathon (announced about 25 January)
- [ ] Check `GET https://api.tokenfactory.nebius.com/v1/models` still lists the four model ids
