# Platform rules: Instagram (Instagram API with Unified login)

*Status: **v2, 2026-11-14**, accepted by the owner with [ADR 0006](../../adr/0006-instagram-unified-login.md). **§4a (location) added 2026-11-16 at the owner's request, and revised the same day (presets with Houston, Texas, places by name, Instagram location links); proposed until the owner accepts it. §4b (audio on Reels) added 2026-11-20 at the owner's request; proposed until the owner accepts it.** It replaces v1 (2026-11-11), which used the Instagram API with Instagram Login on `graph.instagram.com`. Sources: Meta's Instagram Platform documentation, read 2026-11-14 (listed at the end). Items marked **(verify)** are not stated on Meta's pages or need a real token to confirm; if the docs or a real call differ, they win and this file gets updated. §8 lists what changes from v1.*

## 1. What M1 supports

- **Account types:** Instagram **professional** accounts (Business or Creator) only. Meta: the test account must be "An Instagram professional account for testing. Test users aren't supported."
- **No Facebook Page needed.** Meta's overview lists a Page as not required for Unified login.
- **Post types:**
  - `image`: a single JPEG;
  - `carousel`: 2 to 10 items, images and/or videos (**verify**: Meta's page lists up to 20 items; use the number the docs state);
  - `reel`: one video, with the optional `share_to_feed` and cover.
- **Location** on image, reel and carousel posts (§4a, added 2026-11-16).
- **Audio** on reels: a track from Instagram's own audio library, searched from the post editor (§4b, added 2026-11-20).
- **Not in M1:** stories, user tags, collaborators, product tags, first comment, music on image or carousel posts, partnership-ad labels.

## 2. Connection: pasted token (owner's own Meta app, owned by a business portfolio)

**Owner setup** (the step-by-step version goes in `app/docs/guides/connect-instagram.md` once tested):
1. Create a Meta **business portfolio** and make it the owner of the Meta app. Meta: "The app must be owned by a business portfolio. The **API setup with Unified login** tab only appears for apps owned by a business portfolio." The app can be connected under **App settings → Basic**, or from the prompt in the Unified login tab.
2. **Business verification is not needed.** Meta: "If your app will only be used by app users who have a role on the app itself you do not need to complete verification." (Seen 2026-11-14: a newly created, unverified portfolio was accepted as the app's owner and the configuration could be created.)
3. In **Use cases → Instagram API → Customize → API setup with Unified login**, create a **configuration**. Meta's default configuration requests `instagram_basic`, `instagram_manage_messages`, `instagram_manage_comments`, `instagram_content_publish`, `ads_management` and `ads_read`. Cloudy needs only `instagram_basic` and `instagram_content_publish`; remove the rest under **Edit permissions** if Meta allows it (**verify**: Meta's page calls `instagram_manage_messages` required).
4. Choose the token **expiration** in the configuration. Meta: "You choose the expiration when you create the configuration, and the configuration preview in the App Dashboard shows it." Pick the longest option offered. (Seen 2026-11-14: Meta offered **Never**, and the owner chose it.)
5. Under **Generate access tokens**, select **Add account**, invite the Instagram account as an **Instagram Tester**, and accept the invite on instagram.com (**Settings → Website permissions → Apps and websites → Tester Invites**).
6. Select **Generate token**, complete the login, and copy the token. Meta: "It's shown only once."

The Meta app stays in **Development mode**. Meta: Standard Access "is enough to test with people who have a role on your app". Publishing to the owner's own accounts with Standard Access and no App Review is implied by Meta's pages but not stated outright (**verify** with the first real post).

**Validation call** when the token is pasted:
- `GET https://graph.facebook.com/{version}/me/assigned_instagram_accounts?fields=id,username` lists the Instagram accounts the token can use. Meta's get-started page uses this to get the account ID (`<IG_ID>`).
  - One account: use it. Several: refuse ("This token covers several Instagram accounts (…). Generate a token for one account at a time."). A dashboard test token is generated per account; picking one is added only if a real token ever covers several (**verify**).
  - None: refuse: "This token has no Instagram account. Generate it again under Generate access tokens."
- `GET /{ig_id}?fields=id,username,name,profile_picture_url` for the channel card (**verify** field names on this host).
- Store `ig_id` as `external_id`.
- A personal (non-professional) account: Meta returns "(#10) Access is denied because the instagram account type is not business or creator." Refuse: "Switch this account to a professional account."

**Permissions needed:** `instagram_basic`, `instagram_content_publish`.

## 3. Token lifetime and renewal

- **Type:** Meta: "Your app receives a Business Integration System User Access Token. The App Dashboard shows this as **System-user access token (SUAT)**. This access token belongs to your client's business portfolio, not to the person who logged in." Whether the **Generate token** test token is this same type is not stated (**verify**).
- **Lifetime:** set by the configuration (§2 step 4). There is no default on Meta's pages.
- **How Cloudy learns the expiry:** the connect wizard asks the owner for the lifetime shown in the configuration preview: **Never expires**, or a number of days (1 to 3,650). `expires_at = connect time + days`, or empty for a token that does not expire. A token-inspection call can replace the question later if Meta documents one for this token type (**verify**).
- **No automatic refresh in M1.** The v1 refresh call (`graph.instagram.com/refresh_access_token`) does not apply. Meta's token-management API for these tokens needs `business_management` and is out of scope ([ADR 0006](../../adr/0006-instagram-unified-login.md)).
- **Warnings:** when `expires_at` is known, warn at 14 days and 3 days before it, and flag any delivery due after it before it is due. Reconnecting means pasting a new token.
- **Revoked:** an expired or revoked token (error code 190) means `auth_revoked`: the channel needs a new token. Meta also says a token stops working when the app is removed from the business portfolio or the Instagram account is moved, and: "When an access token stops working, stop retrying and ask your client to connect again."

## 4. Publishing flow and engine mapping

All calls go to `https://graph.facebook.com/{INSTAGRAM_GRAPH_VERSION}`. Meta's reference shows **v27.0** as the latest version; v1 pinned v25.0 (**verify** that the pinned version is still supported, and raise it). Media is passed as **public HTTPS URLs** (`MEDIA_PUBLIC_URL + /m/:token`; on Hostinger that is `APP_URL/m/…`, or `MEDIA_RELAY_URL/m/…` when a relay is set: ADR 0008 §7). Meta: "the media must be hosted on a publicly accessible server at the time of the attempt", and URLs should contain only US-ASCII characters. Cloudy's signed links already do.

The parameter names are the same as in v1 (`image_url`, `video_url`, `media_type`, `caption`, `is_carousel_item`, `children`, `share_to_feed`, `cover_url`, `thumb_offset`).

| Engine step | Calls |
|---|---|
| **prepare** | *Image:* `POST /{ig_id}/media` with `image_url`, `caption`, `alt_text` (**verify** `alt_text` on this host) → container id. *Reel:* `POST /{ig_id}/media` with `media_type=REELS`, `video_url`, `caption`, `share_to_feed`, `cover_url` or `thumb_offset` (ms). *Carousel:* one child container per item (`is_carousel_item=true`; images use `image_url`; videos use `media_type=VIDEO` + `video_url`), then `POST /{ig_id}/media` with `media_type=CAROUSEL`, `children` (comma-separated ids), `caption`. Then poll `GET /{container_id}?fields=status_code,status`. Meta recommends "once per minute, for no more than 5 minutes": poll every 60 s for up to 5 min per prepare run; if still `IN_PROGRESS`, end the run as `transient` and prepare again later (the container id is kept). Store all container ids, plus `created_at`, in `prepared_ref`; `prepared_expires_at = created_at + 24 h` (Meta: "Containers expire after 24 hours"). |
| **commit** | `POST /{ig_id}/media_publish` with `creation_id={container_id}` → `{ id }` = media id. Then `GET /{media_id}?fields=id,permalink,timestamp` for the permalink (if this read fails, still `accepted` with the id; verify fills the permalink later). |
| **reconcile** (strategy `container`, then `lookup` for the id) | `GET /{container_id}?fields=status_code`. `PUBLISHED` → found; get the media id via `GET /{ig_id}/media?fields=id,caption,timestamp,permalink&limit=10`, matching a caption fingerprint and `timestamp ≥ dispatched_at − 2 min`. `FINISHED` (not published) → **absent**; publishing the same container again is safe because a container publishes at most once. `EXPIRED` → absent, and re-prepare. `ERROR` → rejected with the container's `status` text. |
| **verify** | `GET /{media_id}?fields=id,permalink,media_product_type` at +2 min and +24 h. A 404 or "does not exist" means `vanished`. Meta: a reel's `media_type` reads back as `VIDEO`; use `media_product_type` to tell reels apart. |
| **probe / quota** | `GET /{ig_id}/content_publishing_limit?fields=config,quota_usage` (**verify** the response format; Meta's page does not show it). Feed the rolling bucket with live values; budget **50 per 24 h** when unknown. |

**Prepare lead:** image 5 min; carousel 10 min; reel 20 min. Containers must be published within 24 h.

**Not used:** resumable video upload (`upload_type=resumable`, `rupload.facebook.com`). Cloudy's files are Shorts and Reels under about 70 MB, which Meta downloads from the signed link.

## 4a. Location (added 2026-11-16, proposed; picking revised the same day)

The owner asked for a location option on Instagram posts and chose **search by name** as the way to pick one. In use, typing a name did not work and a pasted location number was not understood, so the owner asked that the box accept the place itself, with **Houston, Texas** (where the owner posts from) as a preset.

**What Meta documents** (IG User media reference, Pages Search, the Page reference and the two Page features, read 2026-11-16):
- `POST /{ig_id}/media` takes `location_id`: "The ID of a Page associated with a location that you want to tag the image or video with."
- It appears in the image, reel and carousel examples. Meta: "Not supported on images or videos in carousels", so it goes on the carousel container only, never on its items. Stories are out of scope anyway.
- "Attempting to create a container using a Page that has no location data will fail with coded exception INSTAGRAM_PLATFORM_API__INVALID_LOCATION_ID." The numeric code is not stated, and Meta's error-codes page does not list it (**verify**).
- Finding the ID: "Use the Pages Search API to search for Pages whose names match a search string", and keep the Pages that have location data.
- Pages Search takes a user token with the app secret, or an app token with the **Page Public Metadata Access** or **Page Public Content Access** feature. Both features need App Review and business verification. System-user tokens (§3) are not mentioned. Reading a published Page the app does not manage (`GET /{page-id}`) needs one of the two features as well. So for Cloudy's development-mode app, **expect Meta to refuse both**, and the box must work without them.
- `GET /search?type=place` is deprecated (Meta: in all versions since Nov. 2, 2020).
- No documented call turns a place's name, or Instagram's page of a place, into a Page ID without those features. Meta does not say whether the number in `instagram.com/explore/locations/{number}/` is the Page ID. Seen 2026-11-16 for Houston, Texas: Facebook's place page "Things to do in Houston, Texas" and Instagram's "Houston, Texas" location page carry the same number, 115963528414384.
- No IG Media field reads a published post's location back.

**Setting.** Each Instagram variant has an optional `location`: `{ id, name, address? }`. `id` is the numeric Facebook Page ID; `name` and `address` are only for showing. It is allowed on all three post types. It is sent as `location_id` on the image container, the reel container, or the carousel container (not the items). It is part of the container fingerprint, so changing it prepares a new container. A post without a location is prepared exactly as before.

**Presets.** Places the box offers without typing (`INSTAGRAM_PLACE_PRESETS` in `packages/shared`). Adding one is a code change: the owner names the place and gives its Instagram location link.

| Name | Page ID | Checked |
|---|---|---|
| Houston, Texas (also found as "Houston TX", "HTX") | 115963528414384 | 2026-11-16: Facebook's place page and Instagram's location page, same number. That Instagram accepts it as `location_id` is confirmed by the first real post (**verify**) |

**Places used before.** The places on the workspace's own earlier Instagram posts (the `location` of their variants: the newest 50 posts with a location, each place once), newest first. Nothing else stores them, so deleting the posts forgets them. Each user sees only their own workspace's places.

**Picking a place** (one box in the post editor: "Type a place, or paste its Instagram location link"). `GET /api/channels/:id/places?q=`; every Meta call uses the channel's own token.
- **Before typing:** quick picks, the presets then the places used before (at most 8). One click sets the location. No Meta call.
- **Typing a name:** presets and places used before match at once (each typed word starts a word of the name, the address or another spelling: "hou tx", "HTX"). After a pause the server adds Meta's Pages Search (`GET /pages/search?q={text}&fields=id,name,location,link`, only results with a `location`). When Meta refuses or fails, that is a note under the box, never an error, and the presets still answer: "Meta doesn't let Cloudy search new places by name for this account. Open the place on Instagram, copy its link, and paste it here." Enter picks the first place.
- **Pasting** a Page ID, a facebook.com Page link (`profile.php?id=…`, `/Name-123`, `/p/Name-123`, `/pages/Name/123`, `/places/Things-to-do-in-Name/123`, or a username), or Instagram's page of a place (`instagram.com/explore/locations/{number}/{words}/`):
  - a preset or a place used before is recognised by its number and keeps its name, with no Meta call;
  - otherwise `GET /{page_id_or_name}?fields=id,name,location,link`. A Page without location data is refused: "That Facebook Page has no location, so Instagram cannot use it.";
  - when Meta will not show the Page (or does not answer), a number is accepted **unchecked**, and the user names the place before it is used. The words of the link ("houston-texas" → "Houston Texas") are offered as the name to check;
  - a Page username Meta will not show is refused, asking for the Instagram location link or the number. A revoked token is an error;
  - links that cannot be a place (an Instagram post, a Facebook share link, a group or a person) say what to paste instead.
- An unchecked place is checked by Instagram when the post is prepared (§4 prepare lead: 5 to 20 minutes before it is due).

**Errors.** INVALID_LOCATION_ID during prepare: `validation`, field `location`, "Instagram refused this location. Choose another place." The text match is the documented one; a numeric code row replaces it once seen (**verify**).

**Privacy.** The search text and results are not logged or stored; only the chosen `{ id, name, address }` is saved with the post.

## 4b. Audio on Reels (added 2026-11-20, proposed)

The owner asked to add audio to Instagram posts, searchable from the post editor (the Launch pad). Meta added an **Instagram Audio API** on 2026-06-01 ("Applies to all versions"), so Cloudy uses Instagram's own audio library: nothing is mixed into the video file, and Instagram shows the track on the Reel like one picked in the app.

**What Meta documents** (Audio API page, changelog entry of 2026-06-01, IG User media reference; read 2026-11-20):
- The Audio API is "available with both the Instagram API with Facebook Login and the Instagram API with Unified Login". It is not supported on the Instagram API with Instagram Login. Cloudy uses Unified login (ADR 0006). The page asks for a "User access token"; whether the token Cloudy holds (§3) is accepted is not stated (**verify**).
- Permissions: `instagram_basic` and `instagram_content_publish`, the two Cloudy already has. No new permission is named. App Review and rate limits are not stated (**verify**).
- **Search:** `GET /ig_audio?audio_type={music|original_sound}&user_id={ig_id}&search_query={text}`. Without `search_query`, "trending original sounds or music are returned by default". Paging parameters are not stated; Cloudy reads the first page only.
- **The answer is `{ "audio": [ … ] }`** (Meta's sample, read again 2026-11-24), not Graph's usual `{ "data": [ … ] }`. Cloudy reads `audio`, and also `data` or a bare list in case Meta changes it; an empty object is no tracks. The body is read as JSON whatever its content type. Any other answer is "unreadable": the note asks to try again, and the log gets only the answer's outline (its keys and their kinds), never titles, the search text or the token. (Corrected 2026-11-24: Cloudy first read only `data`, so every search said "Instagram returned an unreadable audio list".)
- Each result has `audio_id`, `title`, `duration_in_ms`, and for music `display_artist` and a cover (`cover_artwork_thumbnail_uri`; the metadata call names it `cover_artwork_thumbnail_url`), for original sounds `ig_username` and `profile_picture_url`. `download_url` is a preview link that expires after about 1.5 days and may be null. The selection "may vary from what appears in the native app": the API returns audio authorized for third-party use.
- **Attach:** `POST /{ig_id}/media` with `media_type=REELS` takes `audio_configuration`, a JSON object: `audio_id` (required), `audio_volume` and `video_volume` (whole numbers 1 to 100, default 100; `video_volume` is the reel's own sound). No start offset is documented, so Cloudy offers none. The audio page's samples use v22.0 and the v27.0 media reference does not list `audio_configuration` (**verify** on the pinned version with the first real reel).
- `audio_name` is a different parameter: it renames the reel's own sound once. Cloudy does not send it.
- Changelog 2026-07-30: `media_url` is left out for videos with licensed audio. Cloudy never reads `media_url` (it reads the id, permalink, caption, time and type), so nothing changes.

**Setting.** Each Instagram variant has an optional `audio`: `{ id, type, title, artist?, audioVolume, videoVolume }`. `type` is `music` or `original_sound`; `title` and `artist` are for showing only; both volumes are whole numbers 1 to 100, default 100. Only reels use it: it is sent as `audio_configuration` (`{"audio_id","audio_volume","video_volume"}`) on the reel container, and ignored on image and carousel posts (the editor shows the box for reels only). For reels it is part of the container fingerprint, so changing the track or a volume prepares a new container. A reel without audio is prepared exactly as before.

**Picking a track** (an "Audio" box under the reel settings). `GET /api/channels/:id/audio?type=music|original_sound&q=`, with the channel's own token.
- Two tabs, **Music** and **Original sounds**. Before typing: what Meta returns as trending. Typing searches after a pause.
- Each result shows its cover, title, artist (or @username), length, and a play button for the preview when Meta gives one. One click picks the track.
- The picked track shows two sliders, **Music volume** and **Original sound volume** (1 = almost silent; Meta does not allow 0), and a Remove button.
- When Meta refuses or fails the search, that is a note under the box, never an error: busy ("Try again in a moment"), a revoked token (its own message), or a refusal ("Instagram did not allow an audio search for this account: …").

**Errors.** A refusal of the chosen audio when the reel is prepared follows §6 (no audio-specific error code is documented yet; **verify**). Prepare runs 20 minutes before the reel is due (§4), so a refused track is reported before the due time.

**Privacy.** The search text and results are not logged or stored; only the chosen `{ id, type, title, artist?, audioVolume, videoVolume }` is saved with the post. Preview links and covers are shown by the browser straight from Meta and are not stored.

## 5. Limits (manifest data)

| Item | Limit |
|---|---|
| Caption | 2,200 characters; at most 30 hashtags; at most 20 @mentions (**verify** unchanged on this host) |
| Alt text (images) | 1,000 characters (**verify** field availability on the version used) |
| Image | JPEG only (others are fixable → convert); max 8 MB; aspect ratio between 4:5 (0.8) and 1.91:1; width 320–1440 px (larger is fixable → downscale) |
| Reel video | MP4 or MOV; H.264 or HEVC video, AAC audio (≤ 48 kHz); ≤ 60 fps; max 1920 px wide; duration 3 s – 15 min; ≤ 300 MB (**verify** current maximum); recommended 9:16. VBR ≤ 25 Mbps |
| Carousel | 2 – 10 items (**verify**: 20 per newer docs); each item follows the image or video rules; one caption for the whole post |
| Publishing | Rolling 24 h quota from `content_publishing_limit`. Meta's content-publishing page says 100 posts per 24 h in its rate-limit section and 50 in its carousel section; budget 50 when the live value is unknown (**verify**) |
| Containers | Meta: "An Instagram account can only create 400 containers within a rolling 24 hour period" |

Fix policy for M1 (unchanged from v1):
- non-JPEG image → convert to JPEG;
- image outside the allowed aspect range → `fixable` (pad to the nearest allowed ratio) or `blocking` if the user declines;
- HEVC/HDR video → `fixable` (transcode to H.264 SDR);
- video longer than 15 min → `blocking`.

## 6. Error mapping (errors.ts rows)

Error body: `{ "error": { "message", "type", "code", "error_subcode", "fbtrace_id" } }`. The codes below carry over from v1; check them against Meta's error-codes reference for this host before implementing (**verify**).

| Match | Kind | User message |
|---|---|---|
| code 190 (any subcode), or OAuthException with 401 | `auth_revoked` | "Instagram access expired or was revoked. Paste a new token." |
| code 10 with "account type is not business or creator" | `validation` | "Switch this account to a professional account." |
| code 10, or 200–299 (permission) | `permission_missing` | "The Meta app is missing a permission (instagram_content_publish)." |
| code 4, 17, 32 or 613 (rate limiting) | `rate_limited` (retry at Retry-After, else 15 min) | "Instagram rate limit; retrying automatically." |
| code 9, or a publishing-limit sub-code (**verify** sub-code) | `quota_exhausted` (reset from `content_publishing_limit`) | "Daily Instagram publishing limit reached." |
| code 100 with a media sub-code (2207xxx, **verify** the list), or container `status_code=ERROR` | `media_rejected` | Platform `status` / message text |
| code 100, other | `validation` | Platform message |
| code 1 or 2 (unknown/temporary), HTTP 5xx **before** a creation call | `transient` | "Instagram is having trouble; retrying." |
| any 5xx, timeout or reset **on `media_publish`** | `unknown` → reconcile | |

## 7. Operational notes

- Meta must reach the media link. On Hostinger it is `APP_URL/m/…`; on a PC it needs the tunnel in `app/docs/guides/public-media-tunnel.md`. The T-30 min precheck does a HEAD request against the public URL and **blocks** the delivery while it is unreachable.
- The app in Development mode only works for accounts with a role on the app. This is expected for M1.
- The business portfolio must keep owning the app. Removing the app from it, or moving the Instagram account, stops the token.
- Pin `INSTAGRAM_GRAPH_VERSION`. Meta deprecates versions about two years after release; the doctor shows the pinned value.

## 8. What changes from v1 (for the implementer)

| Area | v1 (Instagram Login) | v2 (Unified login) |
|---|---|---|
| Host | `graph.instagram.com` | `graph.facebook.com` |
| Permissions | `instagram_business_basic`, `instagram_business_content_publish` | `instagram_basic`, `instagram_content_publish` |
| Account ID | `GET /me?fields=user_id,…` | `GET /me/assigned_instagram_accounts?fields=id,username` |
| Account type check | `account_type` field | error (#10) "not business or creator" |
| Token | Instagram user token, 60 days | System-user token, lifetime set in the configuration |
| Refresh | `refresh_access_token` every ~10 days | none in M1; owner pastes a new token |
| Container polling | every 15 s, up to 10 min | every 60 s, up to 5 min per prepare run |
| Version pin | v25.0 | review; Meta shows v27.0 as latest |
| Reel read-back | `media_type` | `media_product_type` |

Also to update with the code: the error messages naming the old permission, the connect wizard and settings text, the guide, the fake-platform stand-in, and the connector contract-kit fixtures.

## 9. To confirm with the first real token

1. The **Generate token** test token's type, and whether its lifetime follows the configuration's expiry. (Confirmed 2026-11-14: the configuration offers **Never**; the owner chose it.)
2. Whether Meta documents a call that reports a token's expiry for this token type.
3. Whether one test token covers several Instagram accounts.
4. That publishing to the owner's own account works with Standard Access and no App Review.
5. Whether the unused default permissions (`instagram_manage_messages` and the rest) can be removed.
6. The `content_publishing_limit` response format, and whether the quota is 50 or 100.
7. The field names for the channel card on `graph.facebook.com`, and whether `alt_text` is accepted.
8. The publishing error codes and sub-codes on this host.
9. That the pinned version works, or which version to pin.
10. Whether this token may use Pages Search and read a Page (§4a; Meta's pages, read 2026-11-16, point to no), the numeric code of INVALID_LOCATION_ID, and that the Houston, Texas preset (115963528414384) is accepted as `location_id`.
11. That this token may use the Audio API (§4b): `GET /ig_audio` answers, and a reel container with `audio_configuration` is accepted on the pinned version; the error a refused track gives.

## Sources (read 2026-11-14)

- Instagram Platform overview: https://developers.facebook.com/documentation/instagram-platform/overview
- Instagram API with Unified login: https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login
- Unified login, get started: https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/get-started
- Unified login, authentication: https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/authentication
- Unified login, permissions: https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/permissions
- Unified login, eligibility and troubleshooting: https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/eligibility-and-troubleshooting
- Content publishing: https://developers.facebook.com/documentation/instagram-platform/content-publishing
- IG User media reference: https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/media (read again 2026-11-16 for §4a)
- Pages Search API (read 2026-11-16): https://developers.facebook.com/docs/pages-api/search-pages
- Page Public Metadata Access and Page Public Content Access (read 2026-11-16): https://developers.facebook.com/docs/features-reference/page-public-metadata-access and https://developers.facebook.com/docs/features-reference/page-public-content-access
- Page reference (read 2026-11-16): https://developers.facebook.com/docs/graph-api/reference/page
- Instagram Platform error codes (read 2026-11-16): https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/error-codes
- Business verification: https://developers.facebook.com/documentation/development/release/business-verification
- Changelog: https://developers.facebook.com/documentation/instagram-platform/changelog (read again 2026-11-20 for §4b: entries of 2026-06-01 and 2026-07-30)
- Audio API (read 2026-11-20): https://developers.facebook.com/docs/instagram-platform/content-publishing/audio-api
