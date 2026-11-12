# Platform rules: LinkedIn (member posts)

*Status: v1, 2026-11-12. Sources, all read on 2026-11-12: LinkedIn's developer documentation on Microsoft Learn (authorization code flow, Sign In with LinkedIn using OpenID Connect, getting access, Posts API and its schema, MultiImage API, Images API, Videos API, little text format, versioning, rate limits, error handling, programmatic refresh tokens, UGC Post API legacy page) and LinkedIn Help ("Post and share updates", "Video sharing troubleshooting"). Nothing here comes from another scheduler. Items marked **(verify)** are not stated outright in those pages and must be confirmed with a real account before relying on them.*

## 1. What is supported

Posts on the owner's **own personal profile**:

| Post type | Media | Notes |
|---|---|---|
| `text` | none | Text only |
| `image` | 1 image | Optional alt text |
| `images` | 2 to 20 images | Optional alt text per image |
| `video` | 1 video | Optional title |

- **Visibility:** `PUBLIC` (default) or `CONNECTIONS`.
- **Publish mode:** at the due time. LinkedIn has no scheduling parameter for these posts.
- **Not supported:**
  - company pages (they need LinkedIn's Community Management API, which is only granted to a registered organisation);
  - link preview cards (the Posts API does not scrape URLs; a link in the text stays a plain link);
  - documents, polls, mentions, first comments;
  - deleting, metrics and reading a post back (§4).

## 2. Connection: OAuth with the owner's own LinkedIn app

The owner creates an app in the LinkedIn Developer Portal and adds two self-serve products: **Share on LinkedIn** (grants `w_member_social`) and **Sign In with LinkedIn using OpenID Connect** (grants `openid`, `profile`). They add the redirect URL and paste the client ID and secret into **Settings → Platform apps → LinkedIn**. The steps are in `app/docs/guides/connect-linkedin.md`.

**Redirect URL:** `{APP_URL}/api/connect/linkedin/callback`. LinkedIn's page says a redirect URL must be an absolute `https` URL and that query parameters are ignored when matching. **(verify)** whether `http://localhost` is accepted for local development; the hosted app is `https`.

**Authorize:** `GET https://www.linkedin.com/oauth/v2/authorization` with:
- `response_type=code`;
- `client_id`;
- `redirect_uri`;
- `scope=openid profile w_member_social` (space-delimited). `email` is not requested;
- `state` (128-bit, stored server-side as a hash, bound to the session, 10-minute expiry).

LinkedIn does not document PKCE for this flow, so none is sent. The client secret protects the code exchange.

**Callback:** `code` and `state` on success. On failure `error`, `error_description` and `state`; `error` is `user_cancelled_login` or `user_cancelled_authorize` when the person backs out. The authorization code lasts 30 minutes.

**Token:** `POST https://www.linkedin.com/oauth/v2/accessToken`, form-encoded: `grant_type=authorization_code`, `code`, `client_id`, `client_secret`, `redirect_uri`. The answer carries `access_token`, `expires_in` (seconds) and `scope`. The granted scope must include `w_member_social`.

**Identity:** `GET https://api.linkedin.com/v2/userinfo` with the bearer token returns `sub`, `name`, `picture`. Store:
- `external_id = sub`;
- display name and avatar;
- the author URN `urn:li:person:{sub}` **(verify: the Post schema says to build `urn:li:person:{id}` and the Share on LinkedIn page points to OpenID Connect for the id; neither page states that `sub` is that id)**.

Signing in again with the same LinkedIn account reconnects the same channel (same `sub`).

## 3. Token lifetime

- An access token lasts **60 days**.
- **There is no automatic renewal.** LinkedIn gives refresh tokens only to approved Marketing Developer Platform partners, not to self-serve apps. Cloudy does not use one even if it is returned.
- Manifest policy: `refresh: none`, `lifetimeSeconds: 5,184,000`, warnings 14 and 3 days before expiry.
- What the owner sees: the channel card counts down and turns to *expiring* in the last 14 days, then *needs reconnect*. A post due after the expiry is flagged by the pre-due checks (engine.md §5) before it is due.
- Reconnecting is the same sign-in again. Scheduled posts keep working because the channel id does not change.

## 4. Publishing flow and engine mapping

All calls go to the versioned REST API, `https://api.linkedin.com/rest/…`, with the headers `Authorization: Bearer …`, `Linkedin-Version: {YYYYMM}` and `X-Restli-Protocol-Version: 2.0.0`. The version comes from `LINKEDIN_API_VERSION` (default `202610`, the latest listed on 2026-11-12).

### Prepare (repeatable)

Prepare uploads the media and records what it created per part in `prepared_ref`, so a repeat reuses finished uploads.

- **Text:** nothing to upload. Prepare only checks that a valid token is available.
- **Each image:**
  1. `POST /rest/images?action=initializeUpload` with `{ "initializeUploadRequest": { "owner": "urn:li:person:{sub}" } }`. The answer gives `value.uploadUrl` and `value.image` (`urn:li:image:…`).
  2. `PUT {uploadUrl}` with the bytes and the `Authorization` header. Success is a 2xx.
- **The video:**
  1. `POST /rest/videos?action=initializeUpload` with `owner`, `fileSizeBytes`, `uploadCaptions: false`, `uploadThumbnail: false`. The answer gives `value.video` (`urn:li:video:…`), `value.uploadToken` and `value.uploadInstructions[]`, each with `uploadUrl`, `firstByte`, `lastByte` (parts of about 4 MB).
  2. `PUT` each part's byte range to its `uploadUrl` with `Content-Type: application/octet-stream` and **no** `Authorization` header. Keep the `ETag` response header of each part.
  3. `POST /rest/videos?action=finalizeUpload` with `{ "finalizeUploadRequest": { "video", "uploadToken", "uploadedPartIds": [ETags in part order] } }`. Success is 200.
  4. One status read, `GET /rest/videos/{urn}`. If it answers with `PROCESSING_FAILED`, the delivery is blocked with the reason. Any other answer, including a refusal, is ignored: LinkedIn says tokens holding only `w_member_social` are write-only for images, and does not say for videos **(verify)**.
- **Upload URLs** must be `https` on `linkedin.com` or a subdomain of it. Anything else is refused, because the image upload carries the access token.
- **Outcomes:** success → `ready`; a transport error or 5xx → transient (prepare runs again); a refused file → `blocked` with the rule; a 401 → the channel needs reconnecting.
- **Prepare lead:** 0 for text, 2 minutes with images, 15 minutes for video.
- **Expiry:** LinkedIn does not say how long an uploaded but unused image or video stays valid. Prepared media is treated as valid for 24 hours **(verify)**.

### Commit (the single irreversible call)

`POST /rest/posts` with:

```json
{
  "author": "urn:li:person:{sub}",
  "commentary": "…",
  "visibility": "PUBLIC",
  "distribution": { "feedDistribution": "MAIN_FEED", "targetEntities": [], "thirdPartyDistributionChannels": [] },
  "lifecycleState": "PUBLISHED",
  "isReshareDisabledByAuthor": false
}
```

plus `content`:
- one image: `{ "media": { "id": "urn:li:image:…", "altText": "…" } }`;
- several images: `{ "multiImage": { "images": [ { "id": "urn:li:image:…", "altText": "…" } ] } }`;
- video: `{ "media": { "id": "urn:li:video:…", "title": "…" } }`.

Success is **201** with the post URN in the `x-restli-id` response header (`urn:li:share:…` or `urn:li:ugcPost:…`). That URN is the platform id.

| Answer | Outcome |
|---|---|
| 201 with `x-restli-id` | `accepted` (id and permalink) |
| 201 without `x-restli-id` | `unknown` |
| Timeout or connection reset after sending, 5xx | `unknown` |
| Could not connect | `not_sent` |
| A parsable 4xx | `rejected`, by the table in §7 |

**Permalink:** `https://www.linkedin.com/feed/update/{urn}/`. LinkedIn documents this form for `urn:li:ugcPost:` URNs; the same form is used for `urn:li:share:` **(verify)**.

### Unknown outcomes: `none`

LinkedIn documents no idempotency key and no client-chosen id for posts. Reading a member's posts needs `r_member_social`, which is restricted to approved users. So the strategy is **`none`**: an unknown outcome goes to `needs_review` with the evidence, and the owner says whether the post is live (engine.md §10).

LinkedIn's legacy page documents that a repeat of identical content within about 10 minutes is refused with 422 "Content is a duplicate of {urn}". Cloudy does **not** rely on that to decide an unknown outcome. If the owner chooses "It's not there, publish now" and LinkedIn answers that way, the refusal is shown with the URN, so the owner can mark the post live instead.

### After publishing: unverifiable

There is no read-back, so `verification = unverifiable`. A video post can be accepted while LinkedIn is still processing the video (`lifecycleState: PUBLISH_REQUESTED`); Cloudy cannot see whether that processing later fails.

## 5. Text

- `commentary` is **required on every post**, including image and video posts. Empty text is blocked at compose time.
- **Limit: 3,000 characters**, counted on the text as written.
- `commentary` uses LinkedIn's "little text format". These characters are reserved and are escaped with a backslash before sending: `| { } @ [ ] ( ) < > # \ * _ ~`.
- **Hashtags** (`#word`) are sent as the documented template `{hashtag|\#|word}` so they stay hashtags.
- Mentions are not supported: an `@name` is sent as plain text.

## 6. Limits (manifest data)

| Item | Value | Source |
|---|---|---|
| Text | 1 to 3,000 characters | LinkedIn Help; UGC Post API page |
| Images per post | 1, or 2 to 20 | MultiImage API |
| Image formats | JPG, PNG, GIF (GIF up to 250 frames) | Images API |
| Image size | fewer than 36,152,320 pixels | Images API |
| Alt text | up to 4,086 characters; under 120 recommended | Images API |
| Video format | MP4 | Videos API |
| Video file size | 75 KB to 500 MB | Videos API (its upload field allows 5 GB; the stricter figure is used) |
| Video length | 3 seconds to 30 minutes; warning above 15 minutes | Videos API; LinkedIn Help gives 15 minutes for member uploads |
| Video frame rate | 10 to 60 fps | LinkedIn Help |
| Video title | up to 200 characters (our own cap; LinkedIn states none) | — |

Files outside these rules are flagged at compose time. Images in other formats and videos in other containers are *fixable* (converted to JPEG, or to MP4) where the server can convert; otherwise they block.

## 7. Rate limits

- LinkedIn counts calls per 24 hours and resets at **midnight UTC**: per member (150 a day for Share on LinkedIn) and per app (100,000 a day).
- A throttled call answers **429**.
- Manifest bucket: `channel / publish / calendar / 30 per UTC day`. A text post costs 1 call, an image post 2, a video post about 4, so 30 posts stay inside the member allowance. A post with many images costs one call per image; if LinkedIn throttles, the delivery waits until the reset (and is `missed` if that is past its lateness).

## 8. Error mapping (`errors.ts` rows)

LinkedIn REST errors are JSON: `{ "status", "code"?, "message", "serviceErrorCode"? }`. OAuth errors are `{ "error", "error_description" }`.

| Match | Kind | Meaning |
|---|---|---|
| OAuth `invalid_redirect_uri` | `validation(redirectUri)` | Redirect URL not registered, or the code expired |
| OAuth `invalid_client`, `invalid_client_id`, `unauthorized_client` | `permission_missing` | Wrong client ID or secret |
| OAuth `invalid_request`, `invalid_grant` | `validation` | The sign-in code was refused or reused |
| 401 | `auth_expired` | Token expired or revoked; with no renewal this ends in *needs reconnect* |
| 403 | `permission_missing` | The app or the sign-in lacks `w_member_social` |
| 400 `FIELD_LENGTH_TOO_LONG` | `validation(text)` | Text too long |
| 400 `MEDIA_ASSET_PROCESSING_FAILED` | `media_rejected` | LinkedIn could not process the file |
| 400 `MEDIA_ASSET_WAITING_UPLOAD`, `EXPIRED_UPLOAD_URL` | `transient` | Upload not finished or expired: prepare again |
| 404 | `validation` | A referenced image, video or post does not exist |
| 409 | `transient` | LinkedIn says to retry |
| 422, message "duplicate" | `policy_blocked` | LinkedIn already has this content |
| 422 | `validation` | Refused content |
| 426 | `validation` | The pinned API version was retired: set `LINKEDIN_API_VERSION` |
| 429 | `rate_limited(retry_at)` | `Retry-After` if given, otherwise the next midnight UTC |
| 5xx | `transient` | During commit the caller turns this into `unknown` |

An unmapped 4xx is a permanent `validation` error that shows the raw code (engine.md §9).

## 9. Operational notes

- **API version.** LinkedIn supports each monthly version for at least a year, then answers 426. `LINKEDIN_API_VERSION` must be raised before that. `202610` should be good until late 2027; the doctor and `GET /api/connectors` show the value in use.
- **Reconnect every 60 days** per LinkedIn account.
- **Several LinkedIn accounts:** sign in once per account; each becomes its own channel. All share the one LinkedIn app.

## 10. To confirm with a real account

1. `urn:li:person:{sub}` is accepted as `author` and as the upload `owner`.
2. Whether `http://localhost…` is accepted as a redirect URL.
3. The permalink form for `urn:li:share:` URNs.
4. Whether the video status read works with `w_member_social`, and whether a video must finish processing before the post is created.
5. Whether `CONNECTIONS` visibility is accepted for member posts through the Posts API.
6. Whether upload calls to `dms-uploads` count against the daily member limit.
7. How long an uploaded, unused image or video stays valid.
