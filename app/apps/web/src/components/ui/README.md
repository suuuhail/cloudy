# Glass kit

Reusable primitives from docs/spec/ui.md §4. Screens compose these; restyle through the tokens in
`src/styles.css` (`:root` custom properties, read by Tailwind v4's `@theme`), not per screen.

| Primitive | Notes |
|---|---|
| `GlassPanel`, `PanelTitle` | frosted surface (`cc-glass` / `cc-glass-strong`), optional hover lift |
| `Button`, `buttonClass()` | real `<button>`; `buttonClass` styles router links the same way |
| `IconButton` | icon-only button with required `label` (accessible name + tooltip) and optional badge |
| `Chip`, `ToggleChip`, `StateChip`, `StateDot` | state colours from `lib/states.ts`; `StateChip` animates colour, shimmers while preparing/publishing, pulses for needs_review |
| `Field`, `Input`, `Textarea`, `Select` | `Field` wires label, hint, error, `aria-describedby`, `aria-invalid` |
| `Switch` | `role="switch"` |
| `RadioCards`, `Segmented` | `role="radiogroup"` with arrow keys; `RadioCards` can start with nothing chosen |
| `Tabs`, `TabPanel` | `role="tablist"`, arrow / Home / End keys |
| `Dialog`, `ConfirmDialog` | portal, `aria-modal`, focus trap, Escape, focus return; `variant="drawer"` for side sheets |
| `Popover` | anchored `role="dialog"`, focus kept inside, Escape / outside click close |
| `Tooltip` | hover and keyboard focus, `aria-describedby` |
| `ToastProvider`, `useToast` | glass toasts bottom-right; `toast.problem(err)` shows problem-details title + detail |
| `ProgressRing`, `Countdown`, `Avatar`, `Skeleton`, `EmptyState`, `Spinner`, `Kbd` | |

Motion: springs and variants live in `lib/motion.ts`; the app root uses
`<MotionConfig reducedMotion="user">`, and CSS effects stop under `prefers-reduced-motion`.
