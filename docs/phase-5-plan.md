# Phase 5 plan and baseline

## Audit before changes (what actually existed)

| Area | Found | Baseline run |
|---|---|---|
| Backend (Phases 1-2) | reminders, recurrence/occurrence engine, push/pull/ack, WebSocket hints | `pytest`: 303 passed, 12 skipped |
| Android app (Phase 3) | shared TS core, SQLite outbox, planner/reconciler, expo notifications | `jest`: 100 passed |
| Windows app (Phase 4) | Tauri 2 shell, shared core, WinRT toasts, tray/autostart | vitest 46 passed; cargo 13 passed (+3 OS tests) |
| Phase 5 features | **none** (no birthday/meeting/daily/alarm/medication code anywhere) | n/a |
| Not available | Docker daemon, Android device/emulator, a PC with working toast delivery | n/a |

## Decisions

1. Reuse `Reminder` (+ `kind`, `details`, `enabled`) instead of five tables: revisions, tombstones, occurrence
   overrides, idempotency, conflicts and the planner are inherited rather than duplicated.
2. Medication history is the only new entity (`adherence`, append-only) because it must outlive its schedule and
   must never be edited; it still uses the same push/pull protocol (create-only).
3. Occurrences remain virtual and server-computed; clients read `kind/details/enabled` live from the series row
   (so an edit applies without refreshing the occurrence cache).
4. One planner for both platforms: advance warnings are extra identifiers (`+m15`, `+d7`), not another scheduler.
5. Medication = one series per time of day (the engine supports one time per series); grouped by `group_id`.
6. Meeting links: https only, validated three times (server, shared client, Rust).
7. Daily alerts/alarms use a fixed explicit zone (no "follow the device" mode).

## Order of work and verification per step

1. Backend model + validation + adherence + sync (`pytest tests/test_phase5.py`: 74 tests).
2. Shared client core: migration v2, repo, planner, response handler, services, adherence service (`jest`: 152).
3. Android screens (`tsc`, `eslint`, `prettier`, `expo export` bundle).
4. Windows: toast actions, activation URLs, `open_external`, pages (`vitest` 51, `cargo test`, `vite build`).
5. Cross-platform: `apps/desktop/tests/e2e/phase5.e2e.test.ts` against the real backend (12 tests).
6. Documentation.

## Not done / deferred

Device tests, real toast delivery, installer run, Postgres run of the new tests, Android APK rebuild, CI,
production deployment (Phase 6).
