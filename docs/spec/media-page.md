# Media page

*Added 2026-11-25 at the owner's request; v2 2026-12-03 with ADR 0018 (free the files of finished posts) and ADR 0019 (campaign clean-up, days kept). Clean room: built only from these docs (see `CLAUDE.md`).*

## Why

Every upload stays on the server (`DATA_DIR/media`) with the fixed copies Cloudy made of it for posting, and counts against the user's storage (ADR 0009 §3). Until now the only way to delete one was `DELETE /api/media/:id`, which no screen called, while Settings and the "storage full" message told users to "delete media you no longer need". This page is that place.

`DELETE /api/media/:id` (first-run.md §8, media/index.ts) still decides deletes, and refuses:

- a file a post that is not finished still has (409 `asset_in_use`);
- a file a finished post had (409 `asset_in_history`): the row is kept for that post's record.

Since v2 such a file can be **freed** instead (ADR 0018): its bytes and fixed copies go, the row stays (`asset.freed_at`) so its posts keep their record and live link. A freed file is never used again: its content answers 410, an upload of the same file makes a new asset, a post cannot be given it, and "Publish now" on a missed post that had it answers 409 `media_freed`.

## Routes

`GET /api/media` → `listMediaResponseSchema` (packages/shared/src/api/media.ts). Session, or an API key with `read`.

- `items`: the workspace's uploads, newest first, at most 2,000 (`MEDIA_LIST_LIMIT`). Each has its name, kind, size facts (width, height, duration), its own bytes, its fixed copies (count and bytes), how many posts have it, the campaigns of those posts (`campaignIds`), `freedAt`, `freeRequested` (a campaign clean-up marked it; it goes when its posts finish), and `use`:
  - `unused`: no piece and no part points at it. Delete is allowed.
  - `in_use`: a delivery that is not in a terminal state reaches it through its piece or one of its parts.
  - `kept`: something points at it, but every such delivery is finished. Free is allowed.
  - `freed`: its bytes were removed; the row is its posts' record.
- `total`: count of all uploads and the bytes of those not freed, including any past the limit; `more` says whether older uploads were left out.
- `storage`: the same meter as the storage cap (uploads plus fixed copies, freed ones counting 0) and the cap in MB (`null`: none).
- `campaigns`: every campaign a listed upload's posts carry, removed ones included (`removed: true`).
- `retention`: `{ keepDays }`, the workspace's setting (below).

`POST /api/media/:id/free` → 204 (ADR 0018); 409 `asset_in_use`; 404. A freed file is freed again without error. Session, or a key with `media`.

`PUT /api/media/settings` `{ keepDays }` (0 to 365; 0: never) → the same. Session only.

`POST /api/campaigns/:id/remove-files` and `GET /api/campaigns/:id/clean-up`: see campaigns.md rule 10.

Every statement carries the workspace; nothing of another workspace is listed, counted or labelled.

## Screen (`/media`, in the menu after Channels, for every user)

- **Storage on the server:** used, against the cap or "no limit", with a meter when there is a cap; totals: can delete, in posts not sent yet, kept for past posts, and removed (record kept); one line saying what can be removed and why some files stay.
- **Remove files automatically** (ADR 0019 §3): a switch (on, or **Never**) and a number of days, 1 to 365, **30** for every workspace until the user changes it. Once a day Cloudy frees a file whose posts are all finished that many days after the last of them finished (the delivery's last change), and deletes an upload no post uses that many days after it was uploaded. Files of posts not sent yet always stay.
- **Your uploads:** a list with a thumbnail (loaded only when its row is near the screen; it opens the file in a new tab; a freed file shows a plain placeholder), name, size facts, upload time, a label for `use`, the campaigns of its posts, and the size with fixed copies ("was …" once freed). Filter by campaign (every campaign, or one, removed ones included); show "Can delete" (the default when there is any), "Past posts" or "All"; order "Newest" or "Largest".
- **Delete** on each unused file, behind a confirm that names the file and the space it frees.
- **Remove** on each file of past posts (`kept`), behind a confirm: its posts keep their record and link but cannot be posted again from Cloudy.
- **Delete all unused** in the header (no campaign chosen), behind a confirm with the total. It sends one `DELETE /api/media/:id` per file, in turn, so each keeps the delete's own rules.
- **Remove this campaign's files** in the header when a campaign is chosen (campaigns.md rule 10), behind a confirm with the counts from `GET /api/campaigns/:id/clean-up`: how many posts not yet posted are cancelled (scheduled and drafts), how many files go and how much space, and how many stay because a post of another campaign still waits on them. The answer says what was cancelled, taken back or refused, and which files go later.
- After any of these the list, the user's storage (Settings) and the owner's Users page refresh.

## Not built

Deleting fixed copies alone, choosing many files by hand, and freeing the files of one channel only.
