# Decision records

One file per decision: dated, in plain language, written or reviewed by the owner. A new decision gets the next number. A decision that changes an earlier one says which.

| # | Decision | Status |
|---|---|---|
| [0001](0001-independent-clean-room-rebuild.md) | Independent clean-room rebuild (carried over from CloudClipp; applies here unchanged) | Accepted |
| [0002](0002-hostinger-business-hosting.md) | Run on Hostinger Business web hosting, with the engine driven by cron | Accepted; cron design proposed until the hosting test |
| [0003](0003-mariadb-instead-of-postgres.md) | MariaDB instead of Postgres | Accepted |
| [0004](0004-single-owner.md) | A single owner with many channels | Accepted; replaced by 0009 once that is accepted |
| [0005](0005-hostinger-runtime.md) | How Cloudy runs on Hostinger | Proposed |
| [0006](0006-instagram-unified-login.md) | Instagram through Meta's Unified login (changes the Instagram spec to v2) | Accepted |
| [0007](0007-bundled-video-tools.md) | Bundled ffmpeg and ffprobe for video checks and fixes (closes plan decision D4) | Proposed |
| [0008](0008-outbound-proxy.md) | An outbound proxy for platform requests, so posts leave from another country | Proposed |
| [0009](0009-invited-users.md) | Invited users, each with their own workspace, connecting through the owner's platform apps (replaces 0004) | Proposed |
| [0010](0010-clip-submissions-helper.md) | Clip submissions to Content Rewards through a helper on the owner's PC | Superseded by 0013; never built |
| [0011](0011-api-keys.md) | API keys for the user's own programs, with scopes, and a `clientRef` guard against duplicate posts | Proposed |
| [0012](0012-campaigns-section-and-pc-runs.md) | A Campaigns section (details, channels, an Active switch) for approved users, and PC runs started from Cloudy | Proposed |
| [0013](0013-content-rewards-submissions-in-cloudy.md) | Content Rewards submissions run inside Cloudy, from cron with a Chrome of its own, in fixed steps without AI (replaces 0010) | Proposed |
| [0014](0014-take-back-youtube-scheduled-posts.md) | Unschedule and Cancel take back a YouTube post that YouTube already holds for its time (deletes the private video; needs the `youtube.force-ssl` scope) | Proposed |
| [0015](0015-facebook-pages.md) | Facebook Pages as a channel: text, photo and reel posts through a pasted token on the owner's Meta app | Proposed |
| [0016](0016-content-rewards-window-fallbacks.md) | More than one way to find each part of the Content Rewards submit window; a window Cloudy does not recognise is tried again (up to 4 tries) before a person is asked (changes 0013 §3) | Proposed |
| [0017](0017-facebook-content-rewards-submissions.md) | Facebook posts are submitted to Content Rewards too, when the campaign sets Facebook to "Cloudy posts it" (replaces 0015 §7, changes 0013 §2) | Proposed |
| [0018](0018-free-files-of-finished-posts.md) | Free the files of finished posts: remove a video's bytes once every post that had it is finished, keeping the posts' records, by hand or automatically after the days kept | Proposed |
| [0019](0019-campaign-clean-up-and-retention.md) | Clean a campaign up (cancel all its posts not yet posted; remove its files, scheduled ones included), choose how many days files stay (default 30), and thin out post records 30 days after a post finished (changes 0018 §5) | Proposed |
| [0020](0020-network-outage-never-disconnects.md) | A network outage (proxy down, no connection) never makes a channel need reconnecting: only refreshes the platform answered count; the channel shows degraded and heals itself (changes engine.md §11.3, §11.4) | Proposed |
| [0021](0021-chrome-runs-while-a-post-waits-for-its-recheck.md) | Chrome may run while a post only waits for its recheck (publishing, its attempt unknown): nothing is sent meanwhile (changes 0013 §6) | Proposed |
| [0023](0023-temporary-guests.md) | Temporary guests: a visitor tries Cloudy for 24 hours in a private workspace with three pretend channels, off by default; the Sandbox moves into MariaDB so it works on Hostinger (changes 0009 §1.3, §5 and 0013 §6) | Proposed |

Number 0022 is taken by a record that is not on GitHub yet.

CloudClipp's records 0002 (Postgres only) and 0003 (first-run scope) are not copied: 0002 is replaced here by 0003, and the first-run scope is described in `docs/spec/first-run.md`.
