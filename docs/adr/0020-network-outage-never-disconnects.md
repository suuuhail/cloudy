# ADR 0020: A network outage never makes a channel need reconnecting

- **Date:** 2026-12-05
- **Status:** Proposed. Drafted by an AI session at the owner's request ("Yes, write it", answering: "write that spec change and the engine fix, so a network outage never forces you to reconnect channels by hand"). Engine code: the owner reviews it line by line before it is deployed.
- **Changes:** `docs/spec/engine.md` §11.3 (first point) and §11.4 (the rule for repeated failures, and a new point on refreshes the platform never answered).

## Context

On 2026-12-04 at about 17:30 UTC (23:00 IST), the US proxy server in Dallas ([ADR 0008](0008-outbound-proxy.md)) went offline completely: no answer to ping, SSH, port 80 or port 443. `OUTBOUND_PROXY_URL` was still set, and Cloudy never sends around a proxy that is set (fail-closed). So every call to Google failed with `EPROXY_UNREACHABLE` before anything left the server.

The engine spec said a channel becomes `needs_reconnect` after "repeated failures past the token's expiry". A YouTube access token lasts about an hour. About an hour into the outage, all four YouTube channels had failed twice past expiry and became `needs_reconnect`, even though Google had never answered once and every refresh token was still good. Then:

- the proactive refresh skips `needs_reconnect` channels, so they could not heal by themselves when the network came back;
- **Reconnect** failed too, because the sign-in also has to reach Google through the same proxy;
- every YouTube post was blocked with "Reconnect …", and the owner was told to do something that could not work.

Instagram channels were not affected in the same way: their tokens last 60 days.

## Decision

1. **Only an answer counts.** A refresh failure counts toward `needs_reconnect` only when the platform answered:
   - a definite refusal (`invalid_grant`, permission removed), as before, marks it at once;
   - any other answered error (a 5xx, an unreadable answer) is remembered, and a second answered failure past the token's expiry marks it, as before.
2. **A refresh the platform never answered never counts.** "Never answered" means the error is a transport failure: no connection, DNS, the outbound proxy down or refusing, or a deadline with nothing back. Connectors already keep that failure as the cause of their `transient` error, so the engine can tell. Such a failure:
   - is not remembered as a failed refresh, so it cannot turn a later answered failure into "repeated";
   - is tried again after the usual retry delay (10 minutes).
3. **The channel says so, and heals itself.**
   - Once the access token has run out and a refresh still gets no answer, the channel's health becomes `degraded`, with the reason (for example "Could not reach Google (EPROXY_UNREACHABLE); retrying."), and `channel.unhealthy` is sent once.
   - The first refresh that works makes the channel `healthy` again and sends `channel.recovered`. The engine already did this for `degraded`.
   - **Check now** on the channel card does it at once.
4. **Nothing else changes.**
   - `degraded` does not pause deliveries. Their own calls fail as transient and follow the usual retries, blocks and lateness, so the owner still hears about each post at risk before it is due.
   - The proxy still fails closed.
   - The same rule applies to refreshes started from the app (Settings, Check now, the API): a failure with no answer is not remembered either.

## Consequences

- An outage of any length (proxy, DNS, Google itself unreachable) no longer leaves the owner with channels to reconnect by hand. When the network is back, channels recover within 10 minutes, or at once with **Check now**.
- A channel whose sign-in really was withdrawn during an outage is still caught: the first refresh Google answers says `invalid_grant`, and the channel becomes `needs_reconnect` as before.
- If the platform answers with errors that are not refusals (for example a long 5xx run), the old rule still applies: two answered failures past expiry mean reconnecting.
- Channels already marked `needs_reconnect` by the outage of 2026-12-04 are not changed by this release. **Check now** heals them once the network works (a successful refresh from the app already clears `needs_reconnect`).
- No migration. The record of a failed refresh stays in `credential.last_refresh_error`, now written only for answered failures.

## Alternatives considered

- **Leave the channel `healthy` during an outage.** Rejected: the channel card would say all is well while nothing can reach the platform.
- **Mark `needs_reconnect` as before and heal it automatically later.** Rejected: it tells the owner to reconnect when reconnecting cannot work, and it pauses deliveries for a network problem.
- **A new health value (for example "unreachable").** Rejected: `degraded` already exists, is shown in amber, and is already cleared by a successful refresh. A new value would need a migration and changes in the app.
