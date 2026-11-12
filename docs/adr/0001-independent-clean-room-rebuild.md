# 0001: Build CloudClipp as an independent clean-room implementation

- Status: Accepted
- Date: 2026-11-11
- Deciders: founder

## Context

CloudClipp is meant to be a clear upgrade over Postiz, an open-source social media scheduler licensed under **AGPL-3.0** with no additional terms. Contributors to Postiz assign broad relicensing rights to its company, and no commercial licence is offered.

Under AGPL-3.0:
- a modified version run as a network service must offer its complete corresponding source to every user;
- the whole derived program must stay AGPL;
- the deriving party can never close or relicense it.

Copyright protects code expression, structure and identifiers. It does not protect ideas, features, platform API facts or architectural concepts. An AI coding agent that writes code while Postiz source is in its context is not working in a clean room.

A full analysis of Postiz (architecture, verified weaknesses, platform constraints) was done in an analyst session on 2026-11-10/11. Its outputs that quote Postiz code, paths or identifiers are kept outside this repository.

## Decision

1. CloudClipp is written from scratch. **No Postiz code, schema, file layout, identifiers, UI text or comments are copied, translated or paraphrased.**
2. The Postiz reference and the analysis dossier live at `C:\Users\user\Downloads\postiz-reference`, outside the project. `.claude/settings.json` denies Claude sessions in this project any read, edit or shell access to that path.
3. **Builder sessions work only from** `docs/PLAN.md`, the plain-language specs in `docs/spec/`, ADRs, official platform documentation and library documentation (see `CLAUDE.md`).
4. Only an analyst session may consult the reference, and it may only produce plain-language behaviour specs.
5. `tools/clean-room/check.sh` fails CI when distinctive Postiz identifiers appear outside `docs/`.
6. **Before public launch:**
   - run a code-similarity report (e.g. JPlag) against Postiz and keep the report;
   - get a lawyer to sign off if any builder session is found to have been exposed to Postiz code.
7. Design decisions are recorded as dated ADRs, written or reviewed by a human, to document independent authorship and strengthen copyright in code that is largely AI-assisted.

## Consequences

- We own the copyright and keep every licensing option open: closed, source-available, our own AGPL core with a CLA, or dual licensing. ADR 0003 will decide this by week 10.
- Building is slower than forking. We cannot reuse Postiz's 35 connectors and must implement each from official docs.
- Contributors and AI sessions must respect the boundary, which the deny rule, the identifier check and the CLAUDE.md rules enforce.
- Importing user data from Postiz goes only through its public API.

## Alternatives considered

- **Fork Postiz under AGPL.** Fastest start. But we would have to publish all source permanently, could never relicense or close it, and competitors (including Postiz) could reuse every improvement. Also rejected because the codebase has no tests, applies schema changes by pushing at boot, and needs a nine-container footprint, and those are the very things we want to fix.
- **Fork the pre-AGPL (Apache-2.0) version.** About 22 months stale, and it predates most connector fixes. It would still carry the old architecture and naming.
- **Negotiate a commercial licence with the Postiz company.** None is offered publicly, and terms would be uncertain. It would also still tie us to the codebase we want to replace.
