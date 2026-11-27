# LifeSync design system: "Quiet Utility"

One identity on Android and Windows: warm ivory and forest green, terracotta only where attention is needed, type and
whitespace doing the work that boxes and gradients usually do. No data, sync or notification logic is part of the
design layer; screens only read what the existing hooks return.

## Tokens

| Token | Light | Dark | Use |
|---|---|---|---|
| `bg` | `#F7F6F2` | `#151B18` | page background |
| `card` / `--panel` | `#FFFFFF` | `#1E2722` | grouped surfaces, inputs |
| `text` | `#202923` | `#F0F3EF` | primary text |
| `muted` | `#5E6862` | `#A6B0A8` | secondary text, metadata |
| `primary` | `#315C49` | `#A8C9AD` | actions, selected state |
| `highlight` | `#DCE8DC` | `#26382E` | selected day, current item, empty-state disc |
| `accent` | `#C87960` | `#D98F76` | decorative only (the "next event" edge, the now-line) |
| `danger` / `warn` / `ok` | `#A5402D` / `#80540F` / `#2C6A49` | `#EBA28F` / `#E3C27A` / `#A8D8B5` | overdue, caution, done |
| `border`, `divider` | `#DAD8CE`, `#E5E4DC` | `#33423A`, `#2A3530` | hairlines |
| `control` | `#7F8780` | `#6B7A71` | boundary of an input or checkbox ring (>= 3:1) |

Kind tints (round badge on a row; at most four hues, all low chroma): reminder/daily alert = sage, meeting = slate
blue, birthday = terracotta, medication = ochre, alarm = charcoal.

Contrast was computed, not eyeballed: every text pair is >= 4.5:1 in both themes, control boundaries >= 3:1
(`node` script used during the redesign; the values above are the ones it checked).

Type: platform font for text, platform serif (Android `serif`, Windows Iowan Old Style / Palatino / Georgia) for the
date and name only, so dates read like a printed planner. Scale: display 44/38, title 24, body 16, meta 13, small
caps section label 12 with tracking. Times use tabular figures so columns line up. Radii 8/12/16, hairline borders,
no shadows except the menu and toast.

Files: `apps/mobile/src/ui/theme.ts` (tokens), `apps/desktop/src/styles.css` (same values as CSS variables, follows
`prefers-color-scheme`).

## Components

| Concept | Android (`apps/mobile/src/ui`) | Windows (`apps/desktop/src/ui`) |
|---|---|---|
| Buttons (primary, secondary, ghost, danger), icon button | `components.tsx` `Button`, `IconButton` | `components.tsx` `Button`, `IconButton` |
| Field with focus ring and inline error | `Field` | `Field`, `TextArea` |
| Agenda row (time + kind bar, or kind badge; round complete control; snooze/skip menu) | `ItemRow.tsx` `ItemRow`, `RowGroup` | `components.tsx` `ItemCard` |
| Kind badge | `KindBadge` | `KindBadge` |
| Status label with text and dot | `Pill` | `Pill` |
| Banner (edge + icon + text) | `Banner` | `Banner` |
| Empty state, skeleton, loading | `Empty`, `Skeleton`, `Loading` | `Empty`, `Skeleton`, `Loading` |
| Segmented control, chips, section label | `Segmented`, `Chip`, `SectionLabel` | `Segmented`, `Chip`, `SectionLabel` |
| Bottom sheet / menu | `OptionSheet` | `SnoozeMenu` |
| Collapsible section | `Disclosure` in `app/reminder/edit.tsx` | `Disclosure` |
| Toast with Undo | `app/_layout.tsx` `ToastHost` | `App.tsx` `ToastHost` |
| Icons | Lucide through `ICONS`/`Icon` | Lucide through `~/ui/Icon.tsx` |

Shared logic (no UI): `apps/mobile/src/domain/agenda.ts` (calendar grid, week/month maths in a zone, day grouping,
labels) is imported by both apps and unit-tested in `apps/mobile/__tests__/agenda.test.ts`.

## Screens

Android: Home (greeting, next event, overdue, today, coming up, quick access), Calendar (day / week / month with the
agenda under the selected date), Reminders (Today / Upcoming / Overdue / Done with search and category chips), More
(birthdays, meetings, daily alerts, alarms, medication, history, sync, notifications, settings), create/edit with
Repeat and More options collapsed, medication doses (Taken / Skip / Snooze) and history (Taken, Skipped, Snoozed,
Missed each with its own icon and word), branded sign-in and registration. A "+" button sits inside the bottom bar so
it never covers content.

Windows: stable sidebar (Home, Calendar, Reminders, Birthdays, Meetings, Medication, Alarms, Daily alerts, then
history, sync, notifications, settings) with a live sync line, top bar (search, date, sync, account), Home (next
event, overdue, today's schedule, upcoming, month preview, quick actions), Calendar (month grid with agenda, week and
day time grids with a now-line and side-by-side overlaps), Reminders list, flat schedule lists for the specialised
kinds, the same collapsed create/edit form, branded sign-in. Keyboard: Ctrl+N new, `/` search, arrows and Page
Up/Down in the calendar, Esc closes menus.

## Interaction rules

* Completing, skipping or snoozing is one tap; complete and skip show a toast with **Undo** (about 6-7 s).
* Destructive actions confirm (delete a schedule, sign out, erase data).
* Status is never colour alone: overdue, done, snoozed, skipped, missed, off, waiting to sync are always words, and
  medication outcomes also have distinct icons.
* Icon-only controls carry an accessible label; Android touch targets are 44-48 dp; every Windows control has a
  visible focus ring; animations are limited to a skeleton pulse and one chevron turn and are disabled under
  `prefers-reduced-motion` (Android skeleton checks the OS setting).

## Known limitations

* Repeating reminders appear in the calendar and lists only within the cached window (about 30 days ahead); the
  calendar says so when you page beyond it. This is the Phase 3 design (the backend is the only recurrence engine).
* The desktop CSS uses fixed pixel sizes for small text, so OS text scaling enlarges body text but not every label.
* The week and day views place an item by its start time only; a duration is known for meetings, other items use a
  30-minute block.
* No in-app theme switch (both apps follow the system, as before).
