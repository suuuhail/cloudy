# 0004: A single owner with many channels

- Status: Accepted. [ADR 0009](0009-invited-users.md) (proposed 2026-11-15) replaces it once the owner accepts it.
- Date: 2026-11-12
- Deciders: owner. Drafted with Claude for the owner's review.

## Context

The first version of the plan opened Cloudy to the owner's friends: invite-only sign-up, a workspace per person, an admin console, per-user quotas, and shared platform apps that would have needed Google verification. The owner then decided against it: Cloudy is for the owner alone.

## Decision

1. **One account.** The first account created is the owner. Sign-up then closes, as the code already enforces.
2. **Many channels.** The owner connects any number of accounts per platform (several YouTube channels, several Instagram accounts) under Channels.
3. **The owner's own platform apps.** One Google Cloud project and one Meta app, as today.
4. **Dropped:** invites, other users' workspaces, the admin console, per-user quotas, the cross-tenant test matrix, account export and deletion flows.

## Consequences

- With one workspace there is no other tenant, which removes the main cost of losing row-level security on MariaDB (ADR 0003).
- The `workspace_id` columns and filters stay in the code. Removing them would be work and risk for no gain, and they keep the door open.
- **Google verification becomes optional.** Moving the consent screen to "In production" ends the 7-day token expiry. An unverified app shows a warning only when the owner connects a channel.
- A public sign-up page for an install with no owner yet is a risk, so the hosted app requires a one-time setup key to create the owner.
- Two-factor sign-in matters more, because the one account controls every channel.

## Alternatives considered

- **Invite-only multi-user.** Rejected by the owner.
