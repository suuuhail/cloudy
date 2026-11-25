# Media page

*Added 2026-11-25 at the owner's request. Clean room: built only from these docs (see `CLAUDE.md`).*

## Why

Every upload stays on the server (`DATA_DIR/media`) with the fixed copies Cloudy made of it for posting, and counts against the user's storage (ADR 0009 §3). Until now the only way to delete one was `DELETE /api/media/:id`, which no screen called, while Settings and the "storage full" message told users to "delete media you no longer need". This page is that place.

It adds no new deletion rule. `DELETE /api/media/:id` (first-run.md §8, media/index.ts) still decides, and refuses:

- a file a post that is not finished still has (409 `asset_in_use`);
- a file a finished post had (409 `asset_in_history`): it is kept for that post's history.

So the page can free only files no post has. Removing the files of past posts needs a retention rule first (PLAN.md's daily job lists "purge files 30 days after their last delivery"; not built, and a decision for the owner).

## Route

`GET /api/media` → `listMediaResponseSchema` (packages/shared/src/api/media.ts). Session, or an API key with `read`.

- `items`: the workspace's uploads, newest first, at most 2,000 (`MEDIA_LIST_LIMIT`). Each has its name, kind, size facts (width, height, duration), its own bytes, its fixed copies (count and bytes), how many posts have it, and `use`:
  - `unused`: no piece and no part points at it. Delete is allowed.
  - `in_use`: a delivery that is not in a terminal state reaches it through its piece or one of its parts.
  - `kept`: something points at it, but every such delivery is finished.
- `total`: count and bytes of all uploads, including any past the limit; `more` says whether older uploads were left out.
- `storage`: the same meter as the storage cap (uploads plus fixed copies) and the cap in MB (`null`: none).

Every statement carries the workspace; nothing of another workspace is listed, counted or labelled.

## Screen (`/media`, in the menu after Channels, for every user)

- **Storage on the server:** used, against the cap or "no limit", with a meter when there is a cap; three totals: can delete, in posts not sent yet, kept for past posts; one line saying why some files cannot be deleted.
- **Your uploads:** a list with a thumbnail (loaded only when its row is near the screen; it opens the file in a new tab), name, size facts, upload time, a label for `use`, and the size with fixed copies. Show "Can delete" (the default when there is any) or "All"; order "Newest" or "Largest".
- **Delete** on each unused file, behind a confirm that names the file and the space it frees.
- **Delete all unused** in the header, behind a confirm with the total. It sends one `DELETE /api/media/:id` per file, in turn, so each keeps the delete's own rules; a file a post took meanwhile is refused and reported, the rest are deleted.
- After a delete the list, the user's storage (Settings) and the owner's Users page refresh.

## Not built

Deleting fixed copies alone, deleting files of past posts, automatic retention, and choosing many files by hand.
