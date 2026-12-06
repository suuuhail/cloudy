# ADR 0021: Chrome may run while a post only waits for its recheck

- **Date:** 2026-12-06
- **Status:** Proposed. Drafted by an AI session at the owner's request ("Yes, allow it", answering: "Should Chrome be allowed to run while a post is only waiting for that recheck and nothing is actually being sent? That changes ADR 0013 §6."). The owner has not yet reviewed the whole record. No engine code changes.
- **Changes:** [ADR 0013](0013-content-rewards-submissions-in-cloudy.md) §6 (first point), `docs/spec/clip-submissions.md` "A run" step 3 (v4.2), `CLAUDE.md` (the clip-submissions rule).

## Context

ADR 0013 §6 says Chrome never starts while any post is being uploaded or published: an attempt in flight, or a delivery in `publishing`. Chrome uses the whole CPU of the plan for about a minute per run, so posting comes first.

The fix of 2026-12-05 (upload folder 28) made "an attempt in flight" mean an attempt whose request is on its way (outcome `dispatching`, `docs/spec/engine.md` §9). An `unknown` attempt, whose request got no answer, no longer holds Chrome back. Before that fix, one such attempt, left on a post cancelled during the proxy outage of 2026-12-04, stopped every submission from 2026-12-04 on.

One case was left. When a publish request gets no answer, the delivery stays `publishing` while the engine rechecks whether the post went out (reconcile, engine.md §10). During that wait:

- the engine sends nothing for the post: an open attempt blocks its part (I5), and the next part waits for this one;
- the recheck only asks the platform: YouTube the upload session's status or the channel's uploads, Instagram the container's status or the newest posts, a Facebook Page the video's status or its newest posts. It never uploads or sends the post again. A LinkedIn post cannot be rechecked and goes to `needs_review` at once, which never held Chrome back.

In the outage of 2026-12-04 that wait lasted about 38 minutes, and a platform that asks Cloudy to wait can make it many hours. A submission's window is 30 minutes. So every user's submissions due during the wait would be missed, while nothing was being sent.

## Decision

1. **A post that only waits for its recheck does not hold Chrome back.** That is a delivery in `publishing` with an `unknown` attempt on one of its own parts.
2. **Everything else in ADR 0013 §6 stays.** These still hold Chrome back:
   - a delivery in `publishing` with no `unknown` attempt: getting its request ready, between two parts, or after the recheck found nothing and before the resend;
   - any attempt `dispatching`: a request on its way, the resend after a recheck included.
3. **An attempt the engine counts as stopped is counted as stopped here too.** The engine's sweeper turns an attempt that is still `dispatching` after twice its deadline into `unknown`, because its worker is taken to be gone. Nothing of it is on its way by then: every request is sent with a hard deadline and cut off when it passes (engine.md §8 step 5). This check follows the engine and does not count it.
4. **Nothing in the engine changes.** The check stays in `src/submissions/`, outside `engine/`. It only reads, and only "publishing" or "sending" and the oldest time leave it, never which post or whose.

## Consequences

- During an outage, a post waiting for its recheck no longer stops every user's submissions. Only a post really being uploaded or sent does.
- A recheck may run while Chrome is busy, so it may be slower. A recheck that gets no answer is tried again by the engine, as before; it never sends the post.
- Chrome still checks only before it starts (ADR 0013 §6). A run that started during the wait can still be going when the recheck finds nothing and the post is sent again: for about its 4 minutes, a little longer if a try is under way (it finishes first), and never past 7 minutes, when the submit job is stopped by force.
- The rule relies on every platform Cloudy posts to rechecking by asking. The code does not look at how a platform rechecks: any `unknown` attempt counts as waiting. The test-only sandbox connector can recheck by sending again with the same key (`native_key`); on an install with the sandbox switched on, such a resend would not hold Chrome back. A unit test (`test/unit/recheck-only-asks.test.ts`) fails if a real platform's connector ever rechecks that way, or chooses its recheck per channel, so this rule is looked at again then.
- The submit job's log says since when posting held Chrome back. For a post publishing, that is now the later of its move into `publishing` and the end of its last recheck, so the wait is not counted as holding Chrome back (and the warning after 30 minutes is not set off by it).
- Tests: `test/integration/clip-submissions.test.ts` (a post only waiting does not count, another post publishing and the resend do, and since when counts from the end of the recheck), `test/integration/submit-run.test.ts` (with such a post waiting, the submission goes in) and `test/unit/recheck-only-asks.test.ts`.
