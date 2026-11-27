# Platform rules: Facebook Pages

*Status: **v1, 2026-11-27, proposed** with [ADR 0015](../../adr/0015-facebook-pages.md), written by an AI session at the owner's request from Meta's developer documentation (read 2026-11-27, listed at the end). Items marked **(verify)** are not stated on Meta's pages, or Meta's pages disagree; the first real posts confirm them, and if Meta's docs or a real call differ, they win and this file gets updated. §9 lists them.*

## 1. What v1 supports

- **Facebook Pages only.** Meta's API publishes as a Page; nothing here posts to a personal profile.
- **Post types:**
  - `text`: a Page post with words only (`POST /{page-id}/feed`);
  - `image`: one photo with a caption (`POST /{page-id}/photos`);
  - `reel`: one vertical video, 3 to 90 seconds (Reels Publishing API).
- **Not in v1:** link previews with their own settings, several photos in one post, long (non-reel) videos, stories, scheduling on Facebook's side, collaborators, location tags, first comments, "made with AI" labels.

## 2. Connection: a pasted token

The Page belongs to a Facebook account that has a role on the owner's Meta app (the same app as Instagram). The app stays in **Development mode**. Meta: "Apps in Development Mode can request any Permission from any app User who has a Role on the app." Whether publishing to the person's own Page then works with no App Review is implied but not stated (**verify** with the first post).

**Owner setup** (step by step in `app/docs/guides/connect-facebook.md`):
1. In the Meta app, add the Page permissions (the dashboard's use case for managing a Page). Cloudy needs `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, and `pages_read_user_content` (to find a post after an unclear answer, §4).
2. In **Graph API Explorer**, pick the app, choose **User Token**, add the four permissions, and generate the token (Meta asks which Pages the app may use: tick the Page).
3. Make it long-lived: in the **Access Token Debugger**, extend the token (**verify** the button name; Meta's pages describe the `fb_exchange_token` call, which needs the app secret, and point to the debugger). Meta: "A long-lived token generally lasts about 60 days."
4. Paste the long-lived **user** token into Cloudy.

**What Cloudy does with it:**
- `GET /me/accounts?fields=id,name,access_token,tasks`: the Pages the person can work on, each with its Page token. Meta: "This returns a list of Pages you have a role on, including the Page category, your permissions on each Page, and the Page access token."
  - No Page: refuse: "This token has no Facebook Page. Tick your Page when you generate the token in Graph API Explorer."
  - One Page: use it. Several: the person picks one; connecting another Page is the same paste again.
  - A Page whose `tasks` list lacks `CREATE_CONTENT` is refused ("Your Facebook account cannot post on this Page. It needs a role that can create content."). Meta: the token must come from someone "who can perform the `CREATE_CONTENT` task on the Page".
- **A pasted Page token** also works: when `/me/accounts` is refused with code 100, Cloudy reads `GET /me?fields=id,name,category`; Meta: `/me` "maps to either the /User or /Page node identified by the token", and only a Page has a `category`.
- **Cloudy stores the Page token only**, never the user token. Meta: "Long-lived Page access token do not have an expiration date"; a Page token made from a short-lived user token lasts hours.
- **Expiry:** `GET /debug_token?input_token={page token}&access_token={page token}` (Meta: "The tokens must be from the same app"). `expires_at` 0 means it does not expire. A token that runs out within a day is refused: "This token runs out within hours. Extend it to a long-lived token first (Access Token Debugger), then paste it again." When Meta does not answer this call, the expiry is recorded as unknown and the channel works as long as Meta accepts the token (**verify** that a Page token may inspect itself).
- The channel card: the Page name, and its picture from `GET /{page-id}/picture?redirect=0` (`data.url`) when Meta gives it (**verify**; a refusal leaves no picture).
- `external_id` = the Page ID.

**Token renewal:** none. A Page token from a long-lived user token does not expire by time. Meta invalidates tokens on "security related events", a password change (error 190 / 460), or when the person loses the Page role (190 / 492). Every such case is `auth_revoked`: the channel asks for a new token (Reconnect = paste again). When the expiry is known, warn at 14 and 3 days.

## 3. Graph host and version

All calls go to `https://graph.facebook.com/{version}`, with the version of `INSTAGRAM_GRAPH_VERSION` (one Meta Graph pin for both; Meta's examples use v27.0). The Reels upload goes to `https://rupload.facebook.com/video-upload/{version}/{video-id}`. The token travels as the `access_token` parameter, and as `Authorization: OAuth {token}` on the upload host.

## 4. Publishing flow and engine mapping

**Idempotency:** strategy `container` for reels (the video ID exists before the irreversible call, and its status says whether it was published), secondary `lookup` for text and photo posts (Meta documents no idempotency key for `/feed` or `/photos`).

| Engine step | text | image | reel |
|---|---|---|---|
| **prepare** | nothing to send; stores the Page ID | nothing to send; stores the Page ID | `POST /{page-id}/video_reels` with `upload_phase=start` → `video_id`. Then `POST rupload.facebook.com/video-upload/{version}/{video_id}` with the header `file_url: {signed media link}` (Meta downloads the file; Meta: "urls requiring authentication are not currently supported", and files on hosts that block `facebookexternalhit/1.1` in robots.txt are refused). Then read `GET /{video_id}?fields=status` every 15 s, up to 4 min, until `uploading_phase.status` is `completed` (Meta's example also writes `complete`: both are read). Stores `video_id`, `created_at`, fingerprint. |
| **commit** (the irreversible call) | `POST /{page-id}/feed` with `message` → `{ id }` | `POST /{page-id}/photos` with `url` (signed media link), `caption`, `alt_text_custom` when set → `{ id, post_id }`; the post ID is the platform ID | `POST /{page-id}/video_reels` with `upload_phase=finish`, `video_id`, `video_state=PUBLISHED`, `description`, `title` when set → `{ success: true }`; the video ID is the platform ID |
| **permalink** | `https://www.facebook.com/{post_id}` (Meta: "The URL, or permalink, for a Page post is https://www.facebook.com/page_post_id") | same | `permalink_url` of the video, read by verify (**verify**: the field is not on Meta's video reference page) |
| **reconcile** | lookup: `GET /{page-id}/feed?fields=id,message,created_time,permalink_url&limit=10`, the newest posts; match the normalised text and `created_time ≥ dispatched_at − 2 min`, never a post already recorded for another delivery. Read at +60 s and +5 min (engine.md §10); only the +5 min read may say absent | lookup, as text: a photo post's `message` is its caption (**verify**) | `GET /{video_id}?fields=status`. `publishing_phase.publish_status = published`, or `publishing_phase.status` `in_progress` / `completed` → **found**. `publishing_phase.status = error` → **rejected** with Meta's message. `video_status = expired` → **absent**, prepare again. `video_status` `error` / `upload_failed` → **rejected**. Publishing not started → wait for the +5 min read, then **absent** (the same video ID can be finished again). The video is gone, or any other answer → **unknowable** (a person decides). |
| **verify** (+2 min, +24 h) | `GET /{post_id}?fields=id,permalink_url` → live; 404 / "does not exist" → missing | same | `GET /{video_id}?fields=id,permalink_url,status`: published → live; processing or publishing in progress → processing; `error` → missing with Meta's message; 404 → missing |
| **probe** | `GET /{page-id}?fields=id,name`; no live quota call | | |

**Prepare lead:** text 0, image 0, reel 20 min (like an Instagram reel). The prepared reel is reused for 24 hours (Meta states no lifetime for an unfinished upload; **verify**); after that it is prepared again. An upload left unfinished is never published.

**The engine.md §10 rule holds:** after an unclear answer to the commit call, nothing is sent again until reconcile says absent.

**Not used:** Facebook's own scheduling (`video_state=SCHEDULED`, `scheduled_publish_time`). Posts go out at their due time, like Instagram.

## 5. Limits (manifest data)

| Item | Limit |
|---|---|
| Text (post text, photo caption, reel description) | Meta states no limit. **Cloudy's own cap: 2,200 characters**, the same as Instagram, so one caption fits both. A text post needs some text (Meta: "Either `link` or `message` must be supplied"). |
| Reel title | Optional; Meta states no limit. Cloudy's own cap: 255 characters. |
| Photo | Meta: "File type: .jpeg, .bmp, .png, .gif, .tiff"; "Files can not exceed 10MB." Cloudy sends JPEG, PNG or GIF; WebP and HEIC are converted to JPEG. |
| Photo alt text | `alt_text_custom` ("Accessible alternative description for an image"); no limit stated; Cloudy's own cap 1,000 characters. |
| Reel video | Meta: ".mp4 (recommended)"; H.264 or H.265; AAC audio, 48 kHz; 24 to 60 fps; "1080 x 1920 pixels (recommended). Minimum is 540 x 960 pixels"; aspect ratio 9 x 16 recommended, refused outside 16x9 to 9x16 (error 1363040); **3 to 90 seconds**. No file size limit stated. |
| Publishing | Meta: "Reels API is limited to 30 API-published posts within a 24-hour moving period." Cloudy budgets **30 posts per Page per rolling 24 h** for all post types. Page-token calls also count against "4800 * Number of Engaged Users" calls per 24 h (error 80001). |

Fix policy: MOV or another container → convert to MP4; codecs other than H.264/H.265 → convert to H.264; HDR → convert to SDR; above 60 fps → convert. Below 24 fps, below 540 × 960, outside 16:9 to 9:16, or outside 3–90 s → **blocking** (shown before the due time).

## 6. Error mapping (errors.ts rows)

Error body: `{ "error": { "message", "type", "code", "error_subcode", "error_user_msg", "fbtrace_id" } }` (Meta's error-handling guide).

| Match | Kind | User message |
|---|---|---|
| code 190 / sub-code 492 | `auth_revoked` | "Your Facebook account no longer has a role on this Page. Reconnect with an account that manages it." |
| code 190, or OAuthException with 401 | `auth_revoked` | "Facebook access expired or was revoked. Paste a new token." |
| code 368 | `policy_blocked` | "Facebook has temporarily blocked this Page from posting for a policy reason." |
| code 506 | `validation` (field text) | "Facebook refused a duplicate post. Change the text and try again." |
| code 4, 17, 32, 613, 80001, or HTTP 429 | `rate_limited` (Retry-After, else 15 min) | "Facebook rate limit; retrying automatically." |
| code 10, 200–299 | `permission_missing` | "The Meta app is missing a Page permission (pages_manage_posts)." |
| code or sub-code 1363040 / 1363127 / 1363128 / 1363129 | `media_rejected` (aspect / resolution / duration / frame rate) | the rule, plus Meta's text |
| code 6000 | `media_rejected` | "Facebook could not process the video file." |
| code 100 | `validation` | "Facebook refused the request." plus Meta's text |
| code 1 or 2, any 5xx | `transient`; after the commit call: `unknown` → reconcile | "Facebook is having trouble; retrying." |

Meta documents no reel-specific sub-codes; the four reel codes are matched as codes and as sub-codes (**verify**).

## 7. Operational notes

- Meta downloads photos and reels from Cloudy's signed media link (`APP_URL/m/…`, or the relay of ADR 0008 §7), like Instagram. The T−30 min check HEADs the link and blocks while it is unreachable.
- Meta: "The API will now reject files hosted on sites that restrict access via robots.txt": Cloudy's media links must stay fetchable by `facebookexternalhit/1.1`. Checked 2026-11-27: `https://cloudy.vernatix.com/robots.txt` answers 404 (no rules). A robots.txt that blocks crawlers must never be added to Cloudy or to the media relay (ADR 0008 §7).
- The person who made the token must keep a role on the Page that can create content.
- Pin the Graph version with `INSTAGRAM_GRAPH_VERSION`; the doctor shows it.

## 8. Privacy

Tokens are stored by the vault and never logged or shown. The user token pasted at connect time is used for the connect calls only and is not stored.

## 9. To confirm with the first real token and posts

1. Development mode with no App Review publishes to the owner's own Page.
2. The Access Token Debugger's extend button, and that the Page token from the extended user token reports `expires_at` 0.
3. `debug_token` accepts a Page token inspecting itself.
4. `GET /{page-id}/picture?redirect=0` answers with `data.url`.
5. A photo post's `message` on `/feed` is its caption; `/feed` reading works with `pages_read_user_content`.
6. `permalink_url` on a published reel's video, and its form (full or relative link).
7. The finish call's answer (`success`, maybe `post_id`), and how long an unfinished upload stays usable.
8. The `status` values in real answers (`completed` or `complete`).
9. Whether the four reel errors arrive as codes or sub-codes.
10. That Cloudy's text cap (2,200) is under Meta's real limit for each post type.

## Sources (read 2026-11-27)

- Pages API overview: https://developers.facebook.com/docs/pages-api/overview
- Pages API getting started: https://developers.facebook.com/docs/pages-api/getting-started
- Page posts: https://developers.facebook.com/docs/pages-api/posts
- Page feed reference: https://developers.facebook.com/docs/graph-api/reference/page/feed/
- Page photos reference: https://developers.facebook.com/docs/graph-api/reference/page/photos/
- Page published posts: https://developers.facebook.com/docs/graph-api/reference/page/published_posts/
- User accounts: https://developers.facebook.com/docs/graph-api/reference/user/accounts
- Reels publishing guide: https://developers.facebook.com/docs/video-api/guides/reels-publishing
- Page video_reels reference: https://developers.facebook.com/docs/graph-api/reference/page/video_reels/
- Video reference: https://developers.facebook.com/docs/graph-api/reference/video/
- Access tokens: https://developers.facebook.com/docs/facebook-login/guides/access-tokens
- Long-lived tokens: https://developers.facebook.com/docs/facebook-login/guides/access-tokens/get-long-lived
- Debugging tokens: https://developers.facebook.com/docs/facebook-login/access-tokens/debugging-and-error-handling
- Graph API Explorer: https://developers.facebook.com/docs/graph-api/guides/explorer
- Error handling: https://developers.facebook.com/docs/graph-api/guides/error-handling
- Rate limits: https://developers.facebook.com/docs/graph-api/overview/rate-limiting/
