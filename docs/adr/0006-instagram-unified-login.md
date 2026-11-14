# ADR 0006: Instagram through Meta's Unified login

- **Date:** 2026-11-14
- **Status:** Accepted by the owner on 2026-11-14. Drafted by an AI session from Meta's developer documentation.
- **Changes:** the Instagram rules in `docs/spec/platforms/instagram.md` (v1 → v2) and the Instagram parts of `docs/PLAN.md` §5 and Phase 4.

## Why

Cloudy's Instagram connector was built on Meta's **Instagram API with Instagram Login**: calls to
`graph.instagram.com`, the `instagram_business_*` permissions, and a 60-day token that Cloudy
refreshes itself.

On 2026-11-14 the owner tried to set this up. Under **Use cases → Instagram API → Customize**, Meta's
dashboard offered only **API setup with Unified login** and **API setup with Facebook login**, for
the existing app and for a newly created one. The Instagram Login tab that the connector needs was
not offered. Unified login showed: "Business portfolio selection is mandatory".

Meta's documentation calls Unified login "the recommended setup for new integrations" and says new
Instagram API features are released only for it. Its tokens and permission names differ from
Instagram Login's, so the current connector cannot use them.

## Decision

1. **Cloudy's Instagram connector moves to the Instagram API with Unified login.** Calls go to
   `graph.facebook.com`, with the permissions `instagram_basic` and `instagram_content_publish`.
   The Instagram Login code path is replaced, not kept alongside.
2. **Connecting stays a pasted token** for now. The Meta app stays in Development mode, each of the
   owner's Instagram professional accounts is added as an Instagram Tester, and the owner generates
   a token for each under **Generate access tokens** and pastes it into Cloudy.
3. **The owner creates a Meta business portfolio to own the Meta app.** Unified login requires it.
   Business verification is not needed while only accounts with a role on the app are used (Meta's
   business verification page says so).
4. **No automatic token refresh in this version.** Unified login tokens are system-user tokens that
   belong to the business portfolio; their lifetime is chosen in the login configuration. The owner
   picks the longest lifetime offered. Cloudy tracks the expiry, warns before it, and asks for a new
   token when it ends or is revoked. Meta's token-management API for renewing these tokens needs an
   extra permission (`business_management`) and is left for later.
5. **Publishing calls stay the same shape** (create a container, wait for it, publish it, read the
   daily limit); only the host, the version, the account ID source and the permission names change.
   The engine and its rules (`docs/spec/engine.md`) are unchanged.
6. **The sign-in button (Phase 4)** becomes Meta's Facebook Login for Business, which Unified login is
   built on, instead of Instagram Login OAuth.

## Consequences

- The connector, its error table, its fake-platform stand-in and its contract-kit tests change. Per
  the engineering rules, the change needs the connector contract kit and the chaos suite to pass and
  the owner's line-by-line review before it is deployed.
- `INSTAGRAM_GRAPH_VERSION` is reviewed: Meta's reference pages show v27.0 as the latest version,
  and the pinned value is v25.0.
- The Instagram guide (`app/docs/guides/connect-instagram.md`) is rewritten for the business
  portfolio and Unified login steps once a first real token has been tested.
- The settings screen and connect wizard text that names the old setup is updated with the code.
- Any Instagram channel connected with an old token has to be reconnected with a new one.
- Some facts can only be confirmed with a real token. They are marked **(verify)** in the spec and
  listed in its §9.

## Not decided here

- Renewing tokens automatically through Meta's token-management API.
- Resumable video upload. Cloudy handles Shorts and Reels under about 70 MB, which Meta downloads
  from Cloudy's signed link as today.
- Going public: App Review, Advanced Access and business verification.
