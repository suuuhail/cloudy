# Campaigns

*Status: v1, 2026-11-12. Owner: founder. Written from first principles for Cloudy; it contains nothing from any other scheduler.*

## Purpose

A **campaign** is a name the owner puts on a post, so that reports and tools (including the owner's own AI) can tell which campaign a video or Short belonged to.

**A campaign never affects publishing.** It is not sent to any platform. Choosing, changing or clearing it never changes what is published, when, or the state of a delivery.

## Rules

1. **The owner manages the list by hand:** add a name, remove a name. There is no automatic creation.
2. **Every post has one campaign or none.** "None" is the default.
3. **Names** are 1 to 80 characters after trimming and collapsing spaces. Two names that differ only by letter case are the same campaign.
4. **Removing a campaign** takes it out of the selector. Posts that already carry it **keep the label**, shown as removed, so history stays readable.
   - A removed campaign that no post uses is deleted outright.
   - Adding a removed name again brings the same campaign back, with the new spelling.
5. **A removed campaign cannot be newly chosen.** A post that already carries it may keep it when edited.
6. **The campaign can be set at any time**, including after the post is published, because it is only a label.
7. A workspace may hold up to 200 campaigns in the selector.

## Engine guarantees it must not touch

- Setting a campaign does not bump `content_version`, does not move a `ready` delivery back to `scheduled`, and is allowed while a part is being committed (it is outside engine.md I7, which covers content, target and due time).
- The engine never reads the campaign.

## Where it appears

| Place | Behaviour |
|---|---|
| Compose → **Launch** panel | "Campaign" selector, default "None", with **Manage** to add and remove names |
| Deliveries list and detail | The campaign name as a label; on the detail page it can be changed |
| API | `campaign: { id, name, removed } \| null` on a piece and on every delivery summary |

## API

| Method and path | Body | Result |
|---|---|---|
| `GET /api/campaigns` | | `{ items: [{ id, name, createdAt }] }`, selectable campaigns, by name |
| `POST /api/campaigns` | `{ name }` | 201 `{ campaign }`; 409 `campaign_exists` if the name is already in the list |
| `DELETE /api/campaigns/:id` | | 204; removes it from the selector (rule 4) |
| `PUT /api/pieces/:id/campaign` | `{ campaignId \| null }` | `{ campaign }`; label only, allowed in every delivery state |
| `POST /api/pieces`, `PATCH /api/pieces/:id` | optional `campaignId` | as before, plus the campaign |

Errors: 404 for an unknown piece or campaign; 422 `campaign_not_found` or `campaign_removed` when a post asks for a campaign that cannot be chosen.

## Data

- `campaign (workspace_id, id, name, name_key, archived_at, …)`, one row per name in a workspace (`name_key` is the lower-cased name).
- `piece.campaign_id`, nullable, with a composite `(workspace_id, campaign_id)` foreign key.
- Row-level security and the workspace rules apply as for every tenant table.

## Tests

- Add, list, remove; duplicate names in any letter case; restoring a removed name.
- Create and edit a post with a campaign; clear it; refuse an unknown or removed campaign.
- Setting a campaign leaves `content_version`, the delivery state and the delivery version unchanged.
- A campaign in one workspace is invisible to, and unusable from, another.
