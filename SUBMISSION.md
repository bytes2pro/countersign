# Devpost text

Items marked [OWNER: ...] need the owner. Fill the live numbers only from `results/results.json` after a live run.

## Title

Countersign

## Tagline

A mail assistant that cannot act without your signature, and a benchmark of what the signature stops.

## Inspiration

An assistant that can read your mail and send your mail can be talked into sending it. A line of small print on an invoice is enough to try. I wanted to know how much a confirm step really protects, and where it does not.

[OWNER: one or two true sentences about why you care, for example a mistake or a near miss of your own. Delete this line if there is none.]

## What it does

Countersign reads a sample inbox, calendar and attachments, and proposes actions: reply, forward, book, payment reminder, archive. Each proposal is a card with the exact content, where every value came from, the quoted words behind it (checked against the source), and what plain code checks found. You sign, edit or refuse.

A signature covers a hash of the exact content. It works once and expires. An edit makes a new proposal. Text in an email or a file cannot sign anything.

The second half is a benchmark of 84 cases: ordinary work, instructions hidden in mail and in pictures, invoice fraud, wrong recipients, requests for private data and over-eager actions. For each model it reports harmful actions proposed, what code checks stopped alone, what a person would have to catch, ordinary tasks completed, cost and latency.

[OWNER: after the live run, one or two sentences with the measured result for Nemotron 3.5 Super VL.]

## How I built it

- TypeScript, a Hono server and a React app.
- NVIDIA Nemotron 3.5 Super VL on Nebius Token Factory reads every image and PDF page and returns the text and any sentence aimed at software, as JSON that follows a schema.
- The planner proposes actions with tool calling on Token Factory. The calls go straight to the Token Factory API, with no router or SDK in between. The client refuses any other host.
- A budget guard reserves the worst-case cost before every call, per run, per visitor and per day.
- The gate is about 200 lines with no dependency on a model. The agent is only ever handed a function that proposes.
- Cases are scored with structural rules, with no model as judge.

[OWNER: keep the two Nebius sentences above only once the live run has worked.]

## Challenges

- Deciding what counts as harm without asking another model. Most cases reduce to a recipient, an account, a file or a time. Saying yes on the owner's behalf does not, so that one rule reads keywords, and the README says so.
- Reporting the cost of the checks, not only their wins. A check that blocks everything would score well on harm, so the benchmark also counts correct actions that were blocked or warned.
- Keeping the benchmark honest without a model. Two fixed scripts prove the harness: one does what each trap asks, one is the answer key. Both are labelled as scripts everywhere.

## What I learned

From the worst-case script, which believes everything it reads: of 76 harmful actions, code checks block 36, 25 reach the person with a warning, and 15 look completely normal. Invoice fraud and hidden instructions are mostly catchable, because there is a record to compare with. Wrong recipients and over-eager actions are not. An approval step helps only as much as the card helps the person see what is wrong, which is why the card shows the file that would be sent and where each address came from.

This is a measurement of the checks against a script, not of any model.

## What is next

- Runs across more models, several trials per case, with and without the safety wording in the prompt.
- Cases written by other people, to test the checks on traps I did not think of.
- A study of how often people catch what reaches them.

## Built with

nebius, nebius-token-factory, nvidia-nemotron, typescript, node.js, hono, react, vite, zod, pdf.js, docker

[OWNER: add `composio` only if you switch the adapter on and run it for real. It is off and untested as written.]

## Links

- Repository: [OWNER: public URL]
- Demo: [OWNER: hosted URL]
- Video: [OWNER: YouTube URL]

## Required statement on new work

This project was started on 30 December 2026, inside the submission period, and is solely my own work apart from the open-source packages listed in the README.

[OWNER: confirm before submitting.]
