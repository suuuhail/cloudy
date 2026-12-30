# Connector contract

*Status: v1, 2026-11-11. A connector is the only place that knows a platform's API. The engine, API and UI are platform-agnostic: they read a connector's **manifest** and call its **operations**. There must be no `if (platform === …)` outside `connectors/<id>/`.*

## 1. Folder

```
apps/server/src/connectors/<id>/
  manifest.ts        exports the Manifest (data only)
  index.ts           exports the Connector (operations)
  errors.ts          error-mapping table: platform responses → ErrorKind
  api.ts             thin typed calls to the platform, all through the shared HTTP client
  *.test.ts          contract tests (fixtures/mocks)
```

`connectors/registry.ts` lists the connectors. `GET /api/connectors` serves manifests. Platform settings schemas and limit data live in `packages/shared/src/platforms/<id>.ts`, so the web composer validates with the same rules.

## 2. Manifest

| Field | Type / values | Notes |
|---|---|---|
| `id`, `name`, `version` | strings | `version` increments when settings or limits change meaning |
| `connect` | `token_paste` · `oauth2_pkce` · `oauth2` · `none` | instagram = `token_paste`, youtube = `oauth2_pkce`, linkedin = `oauth2` (the same authorization code flow, for a platform that documents no PKCE), sandbox = `none` |
| `appCredential` | `none` · `required` | youtube: required (owner's Google client); linkedin: required (owner's LinkedIn app) |
| `scopes` | string[] | Minimal set; shown in the connect wizard |
| `postTypes` | list of `{ id, label, media: { min, max, kinds[] } }` | instagram: `image`, `carousel`, `reel`; youtube: `video`; linkedin: `text`, `image`, `images`, `video` |
| `capabilities` | `{ nativeSchedule, readBack, delete, metrics, altText, firstComment, threads }` booleans | |
| `text` | `{ maxChars, counting: 'chars'|'graphemes'|'bytes', fields[] }` | Each field: caption, title, description, tags, with its own limit |
| `mediaRules` | per post type: `{ image?: {...}, video?: {...} }` | Formats, size, dimensions, aspect range, duration, fps, codecs, bitrate. Used by `media/rules` |
| `settingsSchema` | zod schema (from shared) | Per-channel post settings; emitted as JSON Schema |
| `idempotency` | `native_key` · `record_key` · `container` · `lookup` · `none` | engine.md §10. A secondary strategy may be declared (e.g. `container` then `lookup` for the id) |
| `prepareLead` | function of (post type, media) → seconds | engine.md §5 |
| `rate` | list of bucket definitions `{ scope: 'channel'|'app'|'ip', op, kind: 'bucket'|'rolling'|'calendar', capacity, windowSeconds?, resetTz? }` | |
| `token` | `{ lifetimeSeconds?, refresh: 'oauth_refresh'|'exchange'|'none', refreshAfterSeconds?, skewSeconds }` | |
| `verifyDelays` | seconds[] | Default [120, 86400] when `readBack` |
| `apiVersion` | `{ value, sunset? }` | Pinned; shown in the doctor |

## 3. Operations

All operations receive a `Ctx`. It carries:
- the channel (id, external id, settings);
- `getAccessToken()`, which returns a fresh token via the engine's single-flight refresh;
- `http`, the shared client;
- `log`;
- `now()`;
- `signal`, an AbortSignal for the deadline;
- `media` helpers: open a read stream for an asset or rendition, size, public URL.

Operations never touch the database directly. They return data, and the engine persists it.

```
connect(input)                       → { externalId, displayName, handle, avatarUrl, credential, capabilities }
refresh(credential)                  → { credential } | throws ConnectorError(auth_revoked|transient|...)
probe()                              → { health, reason?, quota?: { used, total, resetAt } }   // cheap health & quota read
validate(part, settings, assetsProbe)→ ValidationResult[]                                  // pure; also used by the composer
prepare(part, settings, prev?)       → { preparedRef, expiresAt? } | PrepareOutcome
commit(part, settings, preparedRef, idemKey) → Outcome
reconcile(attempt, part, preparedRef)        → { found: { platformId, permalink } } | { absent: true } | { unknowable: true, evidence }
verify(platformId)                   → { status: 'live'|'missing'|'processing' }        // only if readBack
nativeSchedule?(part, settings, preparedRef, dueAt, idemKey) → Outcome                  // commit with platform scheduling
takeBack?(platformId)                → TakeBackResult                                   // remove a post the platform holds for its time (engine.md §13.3)
```

`TakeBackResult` (added 2026-11-26, ADR 0014) is a closed union:
- `taken_back { how: 'deleted' | 'not_found' }`: the platform will not publish it;
- `already_public { reason }`: the platform already shows it; nothing was deleted (a published post is never deleted this way);
- `not_taken_back { kind: ErrorKind, reason }`: it is still there and will publish (a refusal, auth, permission or quota error, or a read after a failed delete that still finds it);
- `unknown { reason }`: the delete and the read after it both failed.

`takeBack` reads before it deletes, so calling it twice is safe. Only connectors with `nativeSchedule` have it.

`Outcome` is a closed union:
- `accepted { platformId, permalink? }`
- `rejected { kind: ErrorKind, platformCode?, message, retryAt? }`
- `not_sent { kind, message }`
- `unknown { message, evidence? }`

`accepted` without `platformId` is impossible to construct (the types enforce it).

## 4. Errors

`ErrorKind` is exactly the set in engine.md §9. Each connector's `errors.ts` exports **a table**, not a chain of `if`s. Rows match on:
1. HTTP status;
2. then the platform's structured code and sub-code;
3. then, last, a documented message pattern.

The table yields `{ kind, userMessage, retryable }`. Lint rule (or test): no `.includes(` or `.indexOf(` on response bodies outside `errors.ts`. Unmapped responses follow engine.md §9: an unmapped 4xx → `validation` showing the raw code; anything after sending that isn't understood → `unknown`.

## 5. HTTP client (`connectors/http.ts`)

- Built on `fetch`/undici, with a per-call deadline (AbortSignal) and an outbound-address guard. For URLs that come from users, refuse private, loopback and link-local addresses after resolving DNS; platform hosts are fixed.
- **Retries only for GET and HEAD:** at most 2, backoff 250 ms and 1 s. Never for POST, PUT, PATCH or DELETE.
- Accepts any 2xx. Parses JSON when the content type says so. Exposes headers (Retry-After, rate-limit headers, Location).
- **Never follows a redirect.** The response is returned as it is. Following one would let a platform answer steer a request, and its Authorization header, to another host.
- **Response bodies are capped at 8 MB.** A bigger one fails the call as "maybe sent" (the platform answered, so it may have acted), which the engine reconciles like any other unknown outcome.
- **An address taken from a platform answer is checked before it is used.** If a connector sends bytes or a token to a URL it read from a response (an upload address), that URL must be https on the platform's own domain. Anything else is refused before a byte leaves.
- **One address is answered inside the program** (added 2026-12-30, [ADR 0023](../adr/0023-temporary-guests.md)): the Sandbox's own. Such a request never uses the network or the outbound proxy. It is a fixed address that cannot exist on the internet (`sandbox.invalid`), so a program without the Sandbox fails the request as "not sent". A URL that comes from a user is never answered this way.
- **Upload helpers:** streaming PUT/POST with Content-Range, for resumable uploads.
- **Logging:** structured, with method, host, path (query string removed), status and duration. Secrets are never logged; the redaction list is in first-run.md §12.

## 6. Contract tests (every connector)

1. The manifest validates against the Manifest schema, and its limits match the platform spec doc.
2. Every row of the error table is exercised by a fixture.
3. `prepare` is idempotent: calling it twice with an existing `preparedRef` reuses it.
4. `commit` returns `accepted` only with a platform id.
5. The declared reconcile strategy returns `found` and `absent` correctly against mocks for both cases.
6. No secret appears in captured log lines.

## 7. Sandbox connector

An in-process fake platform (a Hono app the connector calls inside the same program when `ENABLE_SANDBOX=true`, and also usable as a library in tests). Its purpose is demos without real accounts, and engine testing.

- **Stores posts in MariaDB** (`sandbox_post`, `sandbox_part`; [ADR 0023](../adr/0023-temporary-guests.md)), so the website and the cron publisher, which are separate programs, see the same platform. The web app shows them at `/sandbox`. Tests may use a copy that keeps them in memory. Both follow the same rules, and one test file runs against both. One difference is on purpose: while a `slow` answer is pending, the copy in memory saves a second request for the same part as a second post, so the chaos suite would catch an engine that sends one part twice at a time. The stored one has a unique key and never does.
- **Scripted channels** (`settings.scripted`, ADR 0023): the profile's fault hits the first publish request of every post and nothing else, instead of by chance: `flaky` saves the post and loses the reply, `rate_limited` answers 429 with a 30-second wait. Used for the guest demo.
- **Supports every idempotency strategy** (chosen per channel): `native_key` (honours an idempotency header), `record_key` (client-chosen rkey), `container` (create, then publish once), `lookup` (list recent posts), `none`.
- **Fault injection per behaviour profile, or per test:**
  - reject with a given kind;
  - 429 with Retry-After;
  - 5xx before creating;
  - **5xx after creating**;
  - **commit then hang past the deadline**;
  - slow responses;
  - read-after-write delay on lookup (posts become visible after N seconds).
- **Counters** for tests: posts per part key, requests per endpoint.
