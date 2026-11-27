# Local development

## Option A - Docker Compose (recommended)
```bash
cp .env.example .env            # Windows PowerShell: Copy-Item .env.example .env
docker compose up --build       # db, redis, migrate (runs once), web on :8000, worker, beat
docker compose exec web python manage.py seed_dev          # fictional user + sample reminders
docker compose exec web python manage.py createsuperuser   # optional admin
```
API: http://localhost:8000/api/docs/ . Health: http://localhost:8000/health/ready/ . Admin: /admin/.

## Option B - native (needs your own PostgreSQL 15+ and Redis)
```bash
cd backend
python -m venv ../.venv && ../.venv/Scripts/activate     # Linux/macOS: source ../.venv/bin/activate
pip install -r requirements-dev.txt
export DJANGO_DEBUG=true DATABASE_URL=postgresql://lifesync:lifesync@localhost:5432/lifesync REDIS_URL=redis://localhost:6379/0
python manage.py migrate
python manage.py seed_dev            # demo@example.com (password printed; DEBUG only)
daphne -b 127.0.0.1 -p 8000 config.asgi:application   # HTTP + WebSocket
# optional: celery -A config worker -l info   and   celery -A config beat -l info
```
`python manage.py runserver` also works for HTTP (Daphne is the first installed app so it takes over `runserver`).

## Try it
```bash
curl -s localhost:8000/api/v1/auth/login/ -H 'content-type: application/json' \
  -d '{"email":"demo@example.com","password":"<printed by seed_dev>","device_name":"curl","platform":"other"}'
# use .access as Bearer, .device.id as device_id
curl -s "localhost:8000/api/v1/sync/pull/?cursor=0&device_id=<id>" -H "Authorization: Bearer <access>"
```
WebSocket test: `websocat -H "Authorization: Bearer <access>" ws://localhost:8000/ws/sync/`.

## Tests
```bash
cd backend
pytest -q                                   # SQLite + in-memory channel layer; 7 pg tests skipped
export TEST_DATABASE_URL=postgresql://lifesync:lifesync@localhost:5432/lifesync
pytest -q                                   # PostgreSQL: also runs tests/test_concurrency_pg.py
```
The DB user needs `CREATEDB` (pytest-django creates `test_<name>`). Tests never touch Redis (in-memory channel layer, locmem cache);
Redis-backed behaviour is exercised only by running the real stack.

Quality: `ruff check . && ruff format --check . && mypy .`. Regenerate migrations after model edits: `python manage.py makemigrations`.

**Windows + Docker Postgres:** use `127.0.0.1`, not `localhost`, in `DATABASE_URL`/`TEST_DATABASE_URL` (IPv6 fallback adds ~10 s per connection).
Start only the data stores with `docker compose up -d db redis`.

Phase 2 tests: `tests/test_recurrence.py` (pure engine, no DB), `test_phase2_reminders.py`, `test_occurrences.py`, `test_phase2_sync.py`, and the occurrence cases in `test_concurrency_pg.py`.
Time-dependent tests freeze `django.utils.timezone.now` via the `frozen_now` fixture (2030-01-20T12:00Z).

## Inspecting the API
Swagger UI `/api/docs/`; raw schema `/api/schema/`; admin `/admin/` (superuser); `GET /api/v1/diagnostics/` as staff.

## Troubleshooting
| Symptom | Cause / fix |
|---|---|
| `ImproperlyConfigured: DJANGO_SECRET_KEY is required...` | Running with `DJANGO_DEBUG` unset/false. Set `DJANGO_DEBUG=true` for dev or supply all prod variables. |
| `connection refused` on 5432/6379 | Start the services (`docker compose up db redis`) or fix `DATABASE_URL`/`REDIS_URL`. |
| `/health/ready/` returns 503 | Response lists which check failed (`database` / `channel_layer`). |
| WebSocket closes immediately (403) | Missing/expired token, revoked device, or Origin not in `ALLOWED_HOSTS`. Tokens in the query string are not accepted. |
| `429 throttled` while testing | Raise `THROTTLE_AUTH` etc. in `.env`; the cache is Redis, so `FLUSHDB` clears counters. |
| `428 precondition_required` on PATCH | Send `If-Match: "<revision>"` or `base_revision` in the body. |
| Pull returns `410 cursor_expired` | Expected after compaction for long-offline devices: reset cursor to 0 (see sync-protocol section 5). |
| `permission denied to create database` in tests | Grant `CREATEDB` to the test DB user. |
| Windows: `docker` not found | Install Docker Desktop, or use Option B with a local PostgreSQL/Redis (Redis via WSL/Memurai). |
