# Platform rules: Instagram (Instagram API with Instagram Login)

*Status: v1, 2026-11-11. Sources: Meta developer documentation for the Instagram Platform (content publishing, Instagram API with Instagram Login, access tokens) and research recorded in PLAN.md Appendix A. Items marked **(verify)** must be confirmed against the current official docs when implementing; if the docs differ, the docs win and this file gets updated.*

## 1. What M1 supports

- **Account types:** Instagram **professional** accounts (Business or Creator) only. Personal accounts cannot publish through the API.
- **Post types:**
  - `image`: a single JPEG;
  - `carousel`: 2 to 10 items, images and/or videos (**verify**: Meta's page lists up to 20 items; use the number the docs state);
  - `reel`: one video, with the optional `share_to_feed` and cover.
- **Not in M1:** stories, user tags, location, collaborators, product tags, first comment, music.

## 2. Connection: manual token (owner's own Meta app)

The owner creates a Meta app with the Instagram product ("API setup with Instagram login"), adds their professional account as an **Instagram Tester**, accepts the invite in Instagram, and generates an access token in the App Dashboard. The step-by-step version is in `docs/guides/connect-instagram.md`.

The token is **long-lived (about 60 days)**. CloudClipp receives it pasted in the connect wizard.

**Validation call:** `GET https://graph.instagram.com/{version}/me?fields=user_id,username,name,account_type,profile_picture_url`
- `user_id` is the Instagram professional account id used for publishing. Store it as `external_id`.
- If `account_type` is not `BUSINESS` or `MEDIA_CREATOR`, refuse: "Switch this account to a professional account."

**Scopes needed** (granted to the app in the dashboard): `instagram_business_basic`, `instagram_business_content_publish`.

## 3. Token refresh

- `GET https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token={token}` returns `{ access_token, token_type, expires_in }`.
- The token must be at least 24 hours old and still valid. A refreshed token is valid for another 60 days.
- **Policy:** `refresh_after = connect + 24 h`, then refresh whenever fewer than 50 days remain (that is, about every 10 days). Warn at 14 days and 3 days before `expires_at`. An expired token, or error code 190, means `auth_revoked`: the channel needs reconnecting with a new token from the dashboard.

## 4. Publishing flow and engine mapping

All calls go to `https://graph.instagram.com/{INSTAGRAM_GRAPH_VERSION}`. Media is passed as **public HTTPS URLs**: `MEDIA_PUBLIC_URL + /m/:token`. Instagram's servers download it, so the URL must be reachable from the internet.

| Engine step | Calls |
|---|---|
| **prepare** | *Image:* `POST /{ig_id}/media` with `image_url`, `caption`, `alt_text` → container id. *Reel:* `POST /{ig_id}/media` with `media_type=REELS`, `video_url`, `caption`, `share_to_feed`, `cover_url` or `thumb_offset` (ms). *Carousel:* one child container per item (`is_carousel_item=true`; images use `image_url`; videos use `media_type=VIDEO` + `video_url`), then `POST /{ig_id}/media` with `media_type=CAROUSEL`, `children` (comma-separated ids), `caption`. Then poll `GET /{container_id}?fields=status_code,status` every 15 s (up to 10 min for video) until `FINISHED`. Store all container ids, plus `created_at`, in `prepared_ref`; `prepared_expires_at = created_at + 24 h` (containers expire after 24 h). |
| **commit** | `POST /{ig_id}/media_publish` with `creation_id={container_id}` → `{ id }` = media id. Then `GET /{media_id}?fields=id,permalink,timestamp` for the permalink (if this read fails, still `accepted` with the id; verify fills the permalink later). |
| **reconcile** (strategy `container`, then `lookup` for the id) | `GET /{container_id}?fields=status_code`. `PUBLISHED` → found; get the media id via `GET /{ig_id}/media?fields=id,caption,timestamp,permalink&limit=10`, matching a caption fingerprint and `timestamp ≥ dispatched_at − 2 min`. `FINISHED` (not published) → **absent**; publishing the same container again is safe because a container publishes at most once. `EXPIRED` → absent, and re-prepare. `ERROR` → rejected with the container's `status` text. |
| **verify** | `GET /{media_id}?fields=id,permalink` at +2 min and +24 h. A 404 or "does not exist" means `vanished`. |
| **probe / quota** | `GET /{ig_id}/content_publishing_limit?fields=config,quota_usage` returns `quota_total` and `quota_duration` (86,400 s) plus usage. Feed the rolling bucket with live values; budget **50 per 24 h** when unknown. |

**Prepare lead:** image 5 min; carousel 10 min; reel 20 min. Containers must be published within 24 h.

## 5. Limits (manifest data)

| Item | Limit |
|---|---|
| Caption | 2,200 characters; at most 30 hashtags; at most 20 @mentions |
| Alt text (images) | 1,000 characters (**verify** field availability on the version used) |
| Image | JPEG only (others are fixable → convert); max 8 MB; aspect ratio between 4:5 (0.8) and 1.91:1; width 320–1440 px (larger is fixable → downscale) |
| Reel video | MP4 or MOV; H.264 or HEVC video, AAC audio (≤ 48 kHz); ≤ 60 fps; max 1920 px wide; duration 3 s – 15 min; ≤ 300 MB (**verify** current maximum); recommended 9:16. VBR ≤ 25 Mbps |
| Carousel | 2 – 10 items (**verify**: 20 per newer docs); each item follows the image or video rules; one caption for the whole post |
| Publishing | Rolling 24 h quota from `content_publishing_limit` (default budget 50) |

Fix policy for M1:
- non-JPEG image → convert to JPEG;
- image outside the allowed aspect range → `fixable` (pad to the nearest allowed ratio) or `blocking` if the user declines;
- HEVC/HDR video → `fixable` (transcode to H.264 SDR);
- video longer than 15 min → `blocking`.

## 6. Error mapping (errors.ts rows)

Error body: `{ "error": { "message", "type", "code", "error_subcode", "fbtrace_id" } }`.

| Match | Kind | User message |
|---|---|---|
| code 190 (any subcode), or OAuthException with 401 | `auth_revoked` | "Instagram access expired or was revoked. Paste a new token." |
| code 10, or 200–299 (permission) | `permission_missing` | "The Meta app is missing a permission (instagram_business_content_publish)." |
| code 4, 17, 32 or 613 (rate limiting) | `rate_limited` (retry at Retry-After, else 15 min) | "Instagram rate limit; retrying automatically." |
| code 9, or a publishing-limit sub-code (**verify** sub-code) | `quota_exhausted` (reset from `content_publishing_limit`) | "Daily Instagram publishing limit reached." |
| code 100 with a media sub-code (2207xxx, **verify** the list), or container `status_code=ERROR` | `media_rejected` | Platform `status` / message text |
| code 100, other | `validation` | Platform message |
| code 1 or 2 (unknown/temporary), HTTP 5xx **before** a creation call | `transient` | "Instagram is having trouble; retrying." |
| any 5xx, timeout or reset **on `media_publish`** | `unknown` → reconcile | |

## 7. Operational notes

- Instagram must reach `MEDIA_PUBLIC_URL`. If the tunnel is down when a container is created, container creation fails with a fetch error. The T-30 min precheck does a HEAD request against the public URL and **blocks** the delivery while it is unreachable.
- The app in development mode only works for accounts with a role on the app. This is expected for M1.
- Pin `INSTAGRAM_GRAPH_VERSION`. Meta deprecates versions about two years after release; the doctor shows the pinned value.
