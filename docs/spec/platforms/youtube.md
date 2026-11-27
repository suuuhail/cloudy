# Platform rules: YouTube (Data API v3)

*Status: v1, 2026-11-11. Sources: Google developer documentation for the YouTube Data API v3 (videos.insert, resumable uploads, quota costs, revision history) and Google OAuth 2.0 for web server apps, plus research recorded in PLAN.md Appendix A. Items marked **(verify)** must be confirmed against current docs when implementing.*

## 1. What M1 supports

- **Video upload** to the connected channel, with:
  - title, description, tags, category;
  - privacy (`public`, `unlisted`, `private`);
  - made-for-kids declaration;
  - publish mode: *now* or *scheduled*.
- **Shorts:** no API flag exists. A video of 3 minutes or less that is vertical or square becomes a Short. The composer labels such videos "Will appear as a Short" and warns above 2:55.
- **Not in M1:** custom thumbnails (`thumbnails.set` needs a phone-verified channel and costs 50 units), playlists, captions, live streams.

## 2. Connection: OAuth with the owner's own Google client

The owner creates a Google Cloud project, enables the **YouTube Data API v3**, configures the OAuth consent screen, and creates an OAuth client of type **Web application**. They add these redirect URIs:
- `http://localhost:5173/api/connect/youtube/callback` (dev)
- `http://localhost:8787/api/connect/youtube/callback` (built app)

They then paste the client ID and secret into **Settings → Platform apps → YouTube**. The full steps are in `docs/guides/connect-youtube.md`.

**Authorize:** `https://accounts.google.com/o/oauth2/v2/auth` with:
- `client_id`;
- `redirect_uri = {APP_URL}/api/connect/youtube/callback`;
- `response_type=code`;
- `scope=https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.force-ssl`. `youtube.force-ssl` (added 2026-11-26, ADR 0014) is only for taking back a scheduled video (§3.1): `youtube.upload` and `youtube.readonly` cannot delete a video. A channel connected without it still uploads; its take-backs fail with "Reconnect this YouTube channel";
- `access_type=offline`, `prompt=consent`, `include_granted_scopes=true`;
- `state` (128-bit, stored server-side, bound to the session, 10-minute expiry);
- `code_challenge` (S256) with `code_challenge_method=S256`.

**Token:** `POST https://oauth2.googleapis.com/token` with:
- for the first exchange: `grant_type=authorization_code`, `code`, `redirect_uri`, `client_id`, `client_secret`, `code_verifier`;
- for refresh: `grant_type=refresh_token`.

The access token lasts about 1 hour. The refresh token is long-lived, except in **Testing** publishing status, where refresh tokens expire after **7 days**. The doctor and the channel card show a warning: "Move your Google app to In production to avoid weekly reconnects".

**Channel:** `GET https://www.googleapis.com/youtube/v3/channels?part=snippet,contentDetails&mine=true` (1 quota unit). Store:
- `external_id = items[0].id`;
- title and avatar;
- `contentDetails.relatedPlaylists.uploads` (for reconcile).

A missing refresh token on reconnect means consent was not forced. Always send `prompt=consent`.

## 3. Publishing flow and engine mapping

The irreversible step is the **completion of the upload**, when the video resource is created. Starting a resumable session creates nothing.

**Scheduled + public → native scheduling** (engine.md §5):
1. At `prepare_at` (lead = 60 min, plus 1 min per 100 MB), the engine runs the commit protocol through `nativeSchedule`.
2. The upload uses `status.privacyStatus = "private"` and `status.publishAt = due_at` (ISO 8601 UTC). `publishAt` must be in the future, and the video must stay private until it publishes.
3. The delivery records `platform_scheduled = true` and waits in `ready`.
4. At `due_at` + 120 s, verify checks `status.privacyStatus == "public"`. If so → `published`; otherwise → `needs_review`.

**Publish now, or scheduled + unlisted/private:** commit at `due_at` with the chosen `privacyStatus` and no `publishAt`. The prepare step only validates and refreshes the token.

### 3.1 Taking back a natively scheduled video (added 2026-11-26, ADR 0014)

engine.md §13.3. Unschedule or Cancel on a delivery that YouTube holds for its time (step 3 above) runs `takeBack(videoId)`:
1. **Read:** `GET https://www.googleapis.com/youtube/v3/videos?part=status&id={id}` (1 unit). No item → `taken_back (not_found)`. `status.privacyStatus` is not `private` → `already_public`: never deleted.
2. **Delete:** `DELETE https://www.googleapis.com/youtube/v3/videos?id={id}` with no body (50 units). **204** → `taken_back (deleted)`; **404 `videoNotFound`** → `taken_back (not_found)`; 401, 403 and quota errors → `not_taken_back` with the kind from §6 (403 `forbidden` / `insufficientPermissions`: "Reconnect this YouTube channel and allow Cloudy to manage your videos, then try again").
3. **After a timeout, a reset or a 5xx on the delete:** read again as in step 1. No item → `taken_back`; still there → `not_taken_back (transient)`; the read fails too → `unknown`.

Needs the `youtube.force-ssl` scope (§2). Sources: the official `videos.delete` and `videos.list` reference pages and the quota cost table (read 2026-11-26).

**Upload protocol (resumable):**
1. **Start the session:** `POST https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status`.
   - Headers: `Authorization: Bearer …`, `Content-Type: application/json; charset=UTF-8`, `X-Upload-Content-Length: {bytes}`, `X-Upload-Content-Type: video/mp4`.
   - Body: `{ snippet: { title, description, tags, categoryId }, status: { privacyStatus, publishAt?, selfDeclaredMadeForKids, embeddable: true, license: "youtube" } }`.
   - Response 200 with a `Location` header (the session URI). **Store the session URI in `prepared_ref` before any bytes are sent.**
   - **The session URI must be an https address on `googleapis.com`** (added 2026-11-12, security review). It receives the access token and the whole video, so any other address is refused: nothing is saved, nothing is sent to it, and the outcome is `not_sent`. The same check runs before every chunk and status probe, so a saved reference that was tampered with is refused too.
2. **Send bytes:** `PUT {session}` in chunks of 8 MiB (a multiple of 256 KiB, except the last), with `Content-Length` and `Content-Range: bytes {start}-{end}/{total}`. A 308 with a `Range: bytes=0-{n}` header means continue from `n+1`. A 200 or 201 with the video resource JSON means **accepted** (`platformId = id`, `permalink = https://youtu.be/{id}`).
3. **Interrupted or unknown** (timeout, 5xx, reset during the final chunk): status probe `PUT {session}` with `Content-Length: 0` and `Content-Range: bytes */{total}`.
   - 200/201 → **found** (video id from the body);
   - 308 → **absent**: resume the upload from the reported range. This is not a new video, so it is safe;
   - 404/410 → session expired; fall through to the lookup.
4. **Lookup** (secondary strategy): `GET https://www.googleapis.com/youtube/v3/playlistItems?part=snippet,contentDetails&playlistId={uploads}&maxResults=10` (1 unit). Match the title and `publishedAt ≥ dispatched_at − 2 min` (**verify** that private and scheduled uploads appear in the owner's uploads playlist; if not, use `search.list?forMine=true&type=video&order=date`, which costs 100 units, as a last resort). Two absent reads, at +60 s and +5 min, mean absent. Otherwise → `needs_review`.

**Verify:** `GET https://www.googleapis.com/youtube/v3/videos?part=status,processingDetails&id={id}` (1 unit).
- `status.uploadStatus` is one of `uploaded`, `processed`, `failed`, `rejected`, `deleted`.
- `rejected` or `deleted` → `vanished`, with `rejectionReason` or `failureReason` shown.
- `failed` → `vanished`, with the failure reason.

## 4. Quota (rate buckets)

- **Uploads:** since 2026-06-01, `videos.insert` has its own bucket of **100 uploads per day per Google Cloud project**. This is a calendar window that resets at midnight Pacific Time (**verify**). Bucket `app:{app_credential}:upload`, capacity 100.
- **Other calls:** a shared 10,000 units per day per project (`channels.list` and `playlistItems.list` cost 1 unit each, `videos.list` 1, `search.list` 100, `videos.delete` 50). Bucket `app:{app_credential}:units`. A take-back (§3.1) takes no tokens from it, like the verify reads.
- **Since 2026-11-02**, videos uploaded from unverified API projects are no longer forced private (**verify** with a real upload; earlier policy locked them private).

## 5. Limits (manifest data)

| Item | Limit |
|---|---|
| Title | 1–100 characters; must not contain `<` or `>` |
| Description | ≤ 5,000 bytes (UTF-8); must not contain `<` or `>` |
| Tags | total ≤ 500 characters, counting each tag's length plus 2 for tags containing spaces (quotes) and commas between tags |
| Category | `categoryId` string; default `22` (People & Blogs) |
| Video | Accepted containers include MP4, MOV, WebM; recommended H.264 + AAC, ≤ 60 fps; max file 256 GB or 12 h (whichever is less); unverified channels may be limited to 15 minutes (**verify**: show a warning above 15 min) |
| Shorts | ≤ 3 min and vertical/square; warn above 2:55 |
| `publishAt` | Future time; requires `privacyStatus=private` |
| `selfDeclaredMadeForKids` | **Required** choice in the composer (no default; COPPA) |

Fix policy for M1: HDR or HEVC → `pass` (YouTube accepts them). Video with no audio track → `pass`. Container not accepted (e.g. AVI or MKV with unusual codecs) → `fixable` (transcode to MP4).

## 6. Error mapping (errors.ts rows)

Error body: `{ "error": { "code", "message", "errors": [ { "reason", "domain", "message" } ] } }`.

| Match | Kind | User message |
|---|---|---|
| 401, or reason `authError` / `invalidCredentials` | `auth_expired` (refresh once), then `auth_revoked` | "YouTube sign-in expired. Reconnect the channel." |
| Token endpoint `invalid_grant` | `auth_revoked` | "Google revoked access (or the 7-day Testing limit passed). Reconnect, and move the app to In production." |
| 403 reason `quotaExceeded` / `dailyLimitExceeded` | `quota_exhausted` (reset next Pacific midnight) | "YouTube API daily quota used up." |
| 403 reason `uploadLimitExceeded` | `quota_exhausted` | "This channel hit YouTube's upload limit." |
| 403 reason `rateLimitExceeded` / `userRateLimitExceeded`, or 429 | `rate_limited` | |
| 403 reason `forbidden` / `insufficientPermissions` | `permission_missing` | "Missing youtube.upload permission. Reconnect." |
| 400 reasons `invalidTitle`, `invalidDescription`, `invalidTags`, `invalidCategoryId`, `invalidPublishAt`, `invalidVideoMetadata`, `mediaBodyRequired` | `validation` (field from the reason) | Platform message |
| 5xx or timeout **while starting the session** (no bytes sent) | `transient` (the session wasn't created, so nothing is irreversible) | |
| 5xx, timeout or reset **during or after the final chunk** | `unknown` → reconcile via the status probe | |

## 7. Operational notes

- **Each owner's own Google project has its own 100-uploads-a-day bucket.** Show remaining uploads on the channel card.
- **Refresh rules:** refresh single-flight. Store a new refresh token if Google returns one (it rarely rotates). Never discard the old one if the response omits it.
