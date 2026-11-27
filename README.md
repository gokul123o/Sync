# LifeSync

Cross-platform personal reminders (Android + Windows) and peer-to-peer file sharing.

| Phase | What exists | Verified how |
|---|---|---|
| 1 | Django backend, JWT auth, devices, two-way sync (outbox, cursor, tombstones) | pytest |
| 2 | Recurrence/occurrence engine, snooze, reschedule, overdue | pytest |
| 3 | Android app (Expo/React Native, SQLite, offline queue, local notifications) | jest + e2e against the real backend; **no device/emulator run** (docs/mobile-testing.md) |
| 4 | Windows app (Tauri 2, SQLite, Credential Manager, scheduled toasts, tray, autostart) | vitest + e2e against the real backend + cargo tests; installers built; **real toast delivery not verified on this PC** (docs/windows-testing.md) |
| 5 | Birthdays, meetings, daily alerts, alarms, medication + adherence history on both apps | [docs/phase-5-features.md](docs/phase-5-features.md): automated tests only, no device run |
| **FT** | **Direct Device-to-Device P2P File Transfer** (Android <-> Windows, LSFT v1 framing, 64KB chunk streaming, SHA-256 verify, UDP beacon discovery) | [docs/file-transfer-architecture.md](docs/file-transfer-architecture.md), [docs/file-transfer-protocol.md](docs/file-transfer-protocol.md), [docs/file-transfer-testing.md](docs/file-transfer-testing.md): cargo integration tests, jest, vitest, pytest |

Phase 6 (hardening/release) has **not** been done: no production deployment, store publishing or CI/CD exist.

- Django 6.1 + DRF, PostgreSQL, Redis, Channels (WebSocket hints), Celery (tombstone compaction), JWT with rotation/revocation.
- Recurring reminders as RFC 5545-style rules with virtual occurrences + persisted exceptions (complete/skip/snooze/edit one occurrence), time-zone and DST-correct.
- Incremental sync with a gap-free per-user cursor, idempotent batch push, tombstones, optimistic concurrency with safe auto-merge.
- **Direct P2P File Sharing**: Stream large files (>2GB) directly between devices over local Wi-Fi with bounded memory (<20MB), temporary staging, byte offset resumption, and mandatory SHA-256 verification.

## Quick start
```bash
cp .env.example .env
docker compose up --build
docker compose exec web python manage.py seed_dev
```
Open http://localhost:8000/api/docs/ . Without Docker see [docs/local-development.md](docs/local-development.md).

## Tests
```bash
# Backend Tests
cd backend && pip install -r requirements-dev.txt
pytest -q                                     # SQLite
TEST_DATABASE_URL=postgresql://... pytest -q  # + PostgreSQL concurrency tests
ruff check . && ruff format --check . && mypy .

# Desktop Tests & Rust P2P Transfer Tests
cargo test --test file_transfer_test --manifest-path apps/desktop/src-tauri/Cargo.toml
npm test --prefix apps/desktop
npm run typecheck --prefix apps/desktop

# Mobile Tests & Native Transfer Coordinator
npm test --prefix apps/mobile
npm run typecheck --prefix apps/mobile
```

## Docs
| | |
|---|---|
| [docs/file-transfer-architecture.md](docs/file-transfer-architecture.md) | **Direct P2P File Transfer**: System architecture, security, state machine |
| [docs/file-transfer-protocol.md](docs/file-transfer-protocol.md) | **LSFT v1 & LSFD v1**: Binary framing, 64KB chunks, UDP beacons, opcodes |
| [docs/file-transfer-testing.md](docs/file-transfer-testing.md) | **Testing & Hardening**: Verification matrix, physical device setup, firewall |
| [docs/file-sharing-api.md](docs/file-sharing-api.md) | Backend file sharing signaling API reference |
| [docs/architecture.md](docs/architecture.md) | components, data model, design decisions |
| [docs/sync-protocol.md](docs/sync-protocol.md) | **client contract**: outbox, push/pull, conflicts, tombstones, WebSocket |
| [docs/api.md](docs/api.md) | endpoint reference (+ live OpenAPI at `/api/docs/`) |
| [docs/security.md](docs/security.md) | auth, isolation, privacy, configuration, email setup |
| [docs/local-development.md](docs/local-development.md) | run, test, troubleshoot |
| [docs/phase-1-plan.md](docs/phase-1-plan.md), [docs/phase-2-plan.md](docs/phase-2-plan.md) | steps, decisions, verification commands |
| [docs/recurrence-and-timezones.md](docs/recurrence-and-timezones.md) | RRULE subset, month-end/DST/zone policy, occurrence identity, overdue rules |
| [docs/reminder-states.md](docs/reminder-states.md) | state-transition tables for reminders and occurrences |
| [docs/migration-notes.md](docs/migration-notes.md) | Phase 1 -> 2 schema/API/sync compatibility |
| [docs/phase-5-features.md](docs/phase-5-features.md), [docs/phase-5-plan.md](docs/phase-5-plan.md), [docs/phase-5-manual-tests.md](docs/phase-5-manual-tests.md) | Phase 5 design, semantics, limits, test evidence, manual checklist |
| [docs/windows-app.md](docs/windows-app.md), [docs/windows-notifications.md](docs/windows-notifications.md), [docs/windows-testing.md](docs/windows-testing.md) | Windows app architecture, notification behaviour/limits, tests |
| [docs/design-system.md](docs/design-system.md) | design tokens, shared components, screens, interaction and accessibility rules |
| [docs/android-app.md](docs/android-app.md), [docs/android-notifications.md](docs/android-notifications.md), [docs/mobile-testing.md](docs/mobile-testing.md), [docs/phase-3-plan.md](docs/phase-3-plan.md) | Android app architecture, notification design/limits, mobile tests, plan |
