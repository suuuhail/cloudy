# Features

One folder per screen area from docs/spec/ui.md §3. Routes are registered in `src/router.tsx`.

| Folder | Screen |
|---|---|
| `shell/` | app shell: rail (bottom bar under 768 px), top bar with Launch, time zone chip, notifications, shortcuts |
| `auth/` | sign up (first user only) / sign in |
| `dashboard/` | mission control HUD, launch queue, needs attention, channel health |
| `compose/` | composer: channel chips, TipTap editor, per-channel tabs with schema-driven settings forms, media tray with pre-flight matrix, schedule bar, previews, issues, local autosave |
| `calendar/` | week (15-minute snap) and month views, drag to reschedule (optimistic with rollback) |
| `deliveries/` | list and detail with the quest-log timeline (polls every 3 s while not terminal) |
| `channels/` | channel cards and the connect wizard (token paste, OAuth with app credential, Sandbox) |
| `settings/` | workspace, platform apps (write-only secret), media publishing test, doctor |
| `sandbox/` | Sandbox feed with duplicate counters |

Platform-specific UI (labels, form hints, preview style, schedule notes, connect checklist) lives as
data in `src/lib/connector-ui.ts`, so screens never branch on a platform name. Settings forms are
generated from the shared zod settings schemas (`compose/schema-form.ts`).

Server data goes through TanStack Query options in `src/lib/queries.ts` and the typed client in
`src/lib/api.ts`.
