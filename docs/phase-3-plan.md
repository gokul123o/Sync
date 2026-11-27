# Phase 3 plan: Android app, notifications, offline sync

## Verified baseline (before changes)
Backend Phase 1+2 suite: 301 passed (SQLite) / 313 passed (PostgreSQL). `apps/` did not exist. Tooling on the machine: Node 24, npm 12, JDK 17; **no Android SDK, no adb, no device, no Expo account**.

## Decisions
| Topic | Decision |
|---|---|
| Expo SDK | 54 (RN 0.81, React 19.1). Newest on npm is 57, not needed; every Expo package version comes from `expo install`. |
| Occurrences | Never expanded on the phone. Cached from `GET /reminders/occurrences/` and updated by pulled `occurrence` overrides (backend is the only recurrence engine). Offline: one-time reminders fully work; series created/edited offline wait for the next sync. |
| Source of truth for UI | SQLite. TanStack Query only wraps local reads. |
| Offline model | Outbox with deterministic idempotency, chaining via `depends_on`, optimistic local state = server snapshot + pending ops. |
| Notifications | `expo-notifications` DATE triggers, deterministic identifier `occ:<occurrenceId>`, reconcile against the OS list, horizon 14 days / cap 60. |
| Actions | Open the app (guaranteed handler), idempotent via deterministic op ids. |
| Exact alarms | `SCHEDULE_EXACT_ALARM` declared, optional; tiny read-only native module to show state + open settings. |
| Minimal backend changes | `overdue_at` added to occurrences (additive, needed for correct offline overdue/all-day logic); sub-second timestamps truncated to whole seconds (bug found by the mobile e2e suite). |

## Steps
1. Scaffold Expo app + pinned deps; config plugin/permissions.  2. Typed API client, SecureStore session with single-flight refresh.  3. SQLite schema/migrations/repo.
4. Outbox + sync engine (push/pull/ack/410 recovery/occurrence cache).  5. Planner + reconciler + OS port + action handler.  6. Screens.
7. Unit/integration tests (real SQLite) and e2e tests (real backend).  8. Lint/type/format, `expo prebuild`.  9. Docs and honest verification report.

## Result
See the final report and [mobile-testing.md](mobile-testing.md) for what was and was not verified (no APK build, no on-device checks in this environment).
