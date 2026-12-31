# UI specification (M1)

*Status: v1, 2026-11-11. The owner will refine visuals later. Build a clean, consistent system they can restyle by changing tokens, not components.*

## 1. Direction: "white glass mission control"

The UI should feel like a modern game HUD in daylight: bright white surfaces, frosted-glass panels floating over a soft colourful backdrop, punchy accent gradients, and tactile motion. The game feel comes from **visuals and motion only**, with **no XP, levels, streaks or badges** (owner's decision).

**Tokens.** CSS custom properties on `:root`, consumed through the Tailwind v4 `@theme`:
- **Background:** near-white `#F7F8FC`, with a fixed, slowly drifting "aurora" of 3 blurred blobs (violet `#8B5CF6`, cyan `#22D3EE`, pink `#F472B6`) at 15–25% opacity behind everything. The animation pauses when `prefers-reduced-motion` is set.
- **Glass panel:**
  - fill `rgba(255,255,255,0.55)`, `backdrop-filter: blur(18px) saturate(160%)`;
  - border `1px solid rgba(255,255,255,0.7)`, plus an inner top highlight;
  - shadow `0 8px 32px rgba(31,38,135,0.08)`;
  - radius 20 px (cards), 14 px (controls).
- **Text:** ink `#0F172A`, secondary `#475569`, muted `#94A3B8`. Body text must reach a 4.5:1 contrast ratio over glass: put text on panels with fill ≥ 0.55 and never directly on the aurora.
- **Accent:** gradient violet → cyan (`#7C3AED → #06B6D4`) for primary actions, the focus ring and progress.
- **State colours** (same everywhere: chips, calendar dots, timeline):

| State | Colour |
|---|---|
| draft | slate |
| scheduled / ready | indigo |
| preparing / publishing | cyan (animated shimmer) |
| published | emerald |
| partially_published | amber |
| retry_wait / paused / blocked | amber |
| needs_review | orange (pulsing dot) |
| failed / missed | rose |
| cancelled | gray |

- **Type:** "Plus Jakarta Sans Variable" for UI, "JetBrains Mono" for ids and timestamps (via @fontsource). Numeric HUD figures use tabular numbers.
- **Icons:** lucide-react, 1.75 stroke.
- **Motion** (the `motion` library):
  - springy entrances (stiffness ~300, damping ~24);
  - cards lift 2 px with a stronger shadow on hover;
  - buttons compress on press (scale 0.97);
  - state changes animate the chip colour and slide the timeline;
  - the "Launch" button shows a short gradient sweep and particle burst when a post is scheduled;
  - `prefers-reduced-motion` turns all of this into fades.
- **Accessibility:**
  - visible focus ring (2 px accent gradient outline) on every interactive element;
  - real `<button>`/`<a>` elements; dialogs and menus with proper roles and focus trapping;
  - everything reachable by keyboard.

## 2. App shell

- **Left rail** (glass, collapsible to icons): Dashboard, Compose, Calendar, Deliveries, Channels, Settings, plus the Sandbox feed when enabled.
- **Top bar** (glass):
  - workspace name;
  - timezone chip, e.g. "Europe/London";
  - a **"Launch post"** primary button (opens Compose);
  - notifications bell with unread count (popover list).
- **Keyboard shortcuts:** `n` new post, `g d` / `g c` / `g k` go to dashboard / calendar / channels, `?` shows the shortcut sheet.
- **Toasts** (glass, bottom-right) for actions; errors show the problem-details `title` and `detail`.
- **Responsive:** the rail becomes a bottom bar under 768 px, and the composer stacks vertically.
- **For a guest** ([ADR 0023](../adr/0023-temporary-guests.md)):
  - a banner above every screen: "Guest demo. Nothing here reaches a real platform." and the time left ("23 h left");
  - the menu holds only Dashboard, Compose, Calendar, Deliveries, Sandbox feed and **End demo**;
  - nothing a guest cannot use is shown: no Channels, Media, Campaigns, Submissions, Users or Settings, and no link to them;
  - when the demo has ended, the sign-in page opens with "Your guest demo has ended and its posts were deleted. You can start a new one."

## 3. Screens

### 3.1 Sign up / sign in
- A centred glass card over the aurora: logo wordmark "CloudClipp", email, password, primary button.
- Signup appears only when the install has no owner; otherwise the screen shows sign-in.
- **Guest login** (ADR 0023), only when it is on: under the sign-in form an "or" divider, the button **Try it as a guest**, and "No account needed. Posts go to pretend channels, and everything you make is deleted after 24 hours." While it is off, none of this is on the page.

### 3.2 Dashboard ("Mission control")
- **HUD row of four stat tiles:**
  - "Up next": the countdown to the next due post, ticking live;
  - "Live today": the count of posts published today;
  - "Needs you": blocked + needs_review + missed + partially_published, shown in orange if > 0;
  - "Channels healthy": e.g. 3/3, with a ring.
- **Launch queue:** the next 10 deliveries as glass cards, each showing the channel avatar, platform icon, a caption snippet, a media thumbnail, a countdown and a state chip.
- **Needs attention panel:** each item has a one-click action ("Fix media", "Reconnect", "Resolve").
- **Channel health strip:** each channel's avatar with a health ring, plus its token expiry and the quota left today (Instagram 24 h publishes; YouTube uploads today).

### 3.3 Compose (the core screen)
- **Layout:** two columns. The left column is the editor; the right column holds previews and checks.
- **Channel picker:** avatar chips at the top; select one or more.
- **Shared editor:**
  - a TipTap editor storing JSON, with plain-text output for M1;
  - live counters per selected channel (e.g. "IG 1,980/2,200"; "YT title 42/100"), turning amber at 90% and rose when over the limit.
- **Per-channel tabs** ("Customise for…"): a text override, and the settings form generated from the connector's settings schema:
  - Instagram: post type (image / carousel / reel), alt text per image, share-to-feed and cover for reels;
  - YouTube: title, description, tags, category, privacy, made-for-kids (a required radio with no default), publish mode.
- **Media dropzone:**
  - drag and drop, or click; upload with progress;
  - thumbnails, reorderable for carousels;
  - each asset shows a **pre-flight matrix**: rows are channels, cells are pass / fixable / blocking with the reason on hover, plus a "Fix for Instagram" button that creates a rendition and shows progress.
- **Schedule bar:**
  - "Post now" / "Schedule" / "Save draft";
  - date and time picker in the workspace timezone, with the zone shown;
  - for YouTube public + schedule: "Uploads early and YouTube publishes it at the exact time" (native scheduling hint).
- **Previews:** simplified Instagram and YouTube cards (avatar, handle, media, caption with "…more" truncation at the platform's cutoff). Rendered from data as React elements, never injected HTML.
- **Issues panel:** lists every problem across channels, and clicking one jumps to the field. "Launch" stays disabled while any blocking issue remains.
- **Autosave:** drafts autosave to local storage every 2 s and are restored on reopen; a server draft is saved on "Save draft".
- **For a guest** (ADR 0023): text only, so no media dropzone, campaign or platform settings. "Post now" is preselected, so a visitor sees a result within a minute, and the "Launched" dialog leads to the Sandbox feed. The text limit (2,000 characters) and a time after the demo ends show in the Issues panel before the server refuses them.

### 3.4 Calendar
- **Views:** week (default; 24 h rows, 15-minute snap) and month (day cells with dots and a "+N").
- **Delivery chips:** channel avatar, time, state colour.
- **Drag to reschedule:**
  - keeps the time of day when moved across days in month view, and snaps to 15 minutes in week view;
  - uses an optimistic update with rollback and a toast on failure;
  - is disabled for in-flight or terminal states.
- **Now line:** a gradient line for the current time.
- **Filters:** channel, state.

### 3.5 Deliveries (list) and delivery detail
- **List:** a filterable table with state chip, channel, due time, caption snippet and verification icon.
- **Detail** (a page or side sheet):
  - **header:** state chip, channel, due time, plus action buttons valid for the current state (from the transition table in `packages/shared`): Publish now, Reschedule, Cancel, Unschedule, Resolve (live / not posted), Resume, Skip remaining;
  - **quest-log timeline:** state changes and attempts in order, each with time, actor, reason, outcome, platform code and a permalink when live, animated as entries appear (polling every 3 s while non-terminal);
  - **parts** with their permalinks, plus the verification status;
  - a "Platform scheduled" note for YouTube native scheduling.
- **For a guest** (ADR 0023): no campaign or submission columns; only Publish now, Reschedule and Cancel; a published post links to the Sandbox feed (its own address does not exist); and **Delete post**, which nobody else has.

### 3.6 Channels
- **Grid of channel cards:** avatar, name/handle, health ring and reason, token expiry countdown, quota left, plus Reconnect / Check now / Remove.
- **"Connect a channel" wizard** (glass modal with steps):
  - **Instagram:** (1) "Before you start" checklist linking to `docs/guides/connect-instagram.md` (rendered in-app as a help drawer); (2) paste the token; (3) confirmation showing @username, account type and the expiry estimate.
  - **YouTube:** if no app credential exists, prompt for it first (inline form), then a "Continue with Google" button that starts the OAuth flow. On return, show success confetti (subtle) and the channel card.
  - **Sandbox:** pick a behaviour profile (reliable / flaky / slow / rate-limited / chaos) and an idempotency strategy, with a short explanation of each.

### 3.7 Settings
- **Workspace:** name, timezone, max lateness.
- **Platform apps:** YouTube client ID/secret (the secret is write-only, displayed as "•••• saved"), with copy buttons for the two redirect URIs.
- **Media publishing:** shows `MEDIA_PUBLIC_URL`, with a "Test public access" button and a link to the tunnel guide.
- **System:** doctor results as a checklist (pass / warn / fail), and a reminder to back up the encryption key.

### 3.8 Sandbox feed (when the Sandbox is on)
A mock social feed of posts "published" to Sandbox channels, so the owner or a guest can watch posts land. Each post shows its channel, text and time, and three numbers (ADR 0023): **Posts sent** (how many the pretend platform holds), **Checks after a lost reply** and **Duplicates** (proof that there are none). "Told to wait" appears when the platform asked Cloudy to wait first.

## 4. Front-end engineering rules

- **Data access:** TanStack Query for all server data, through one typed `api` client built on the zod schemas from `packages/shared`. Errors are normalised to problem details; there is never a pending-forever promise.
- **Server control:** route-level loading and error boundaries. Mutations that change schedules are optimistic, with rollback.
- **Times:** date-fns + date-fns-tz. Show times in the workspace timezone and label the zone near every date control.
- **Components:** small, reusable primitives in `components/ui/`: GlassPanel, Button, IconButton, Chip/StateChip, Input, Textarea, Select, Switch, RadioCards, Tabs, Dialog, Popover, Tooltip, Toast, ProgressRing, Countdown, Avatar, Skeleton, EmptyState. Screens compose primitives; no one-off styling inside screens beyond layout.
- **No raw HTML injection anywhere.** Rich text is stored as JSON and rendered as React nodes.
