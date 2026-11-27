# Phase 1 plan: backend and two-way sync engine

Status of each step is recorded in the completion report (see README / final report). Steps in order:

| # | Step | Verification |
|---|---|---|
| 0 | Inspect repo/tooling: empty repo, Python 3.13 only; Docker, PostgreSQL, Redis **not installed** locally | `git status`, tool probes |
| 1 | Pinned deps; venv; compatibility check | `pip install -r requirements-dev.txt && pip check` |
| 2 | Project skeleton, settings (fail-closed prod), ASGI, Celery | `python manage.py check`; start with `DJANGO_DEBUG=false` and no secrets must fail |
| 3 | Accounts + JWT (rotation, blacklist, device binding), password reset, throttling | `pytest tests/test_auth.py` |
| 4 | Devices | `pytest tests/test_devices.py` |
| 5 | Reminder model + REST + services (transactional with change log) | `pytest tests/test_reminders.py` |
| 6 | Sync: change log/lock, idempotency, push, pull, ack/status, retention | `pytest tests/test_sync.py` |
| 7 | Channels consumer, JWT middleware, notifications | `pytest tests/test_websocket.py` |
| 8 | PostgreSQL-only concurrency tests | `TEST_DATABASE_URL=... pytest tests/test_concurrency_pg.py` |
| 9 | Preferences, health, seed command | `pytest tests/test_health.py tests/test_preferences.py` |
| 10 | Docker/compose/.env/CI | `docker compose config`; CI workflow |
| 11 | Quality gates | `ruff check .`, `ruff format --check .`, `mypy .`, `makemigrations --check`, `spectacular --validate --fail-on-warn` |
| 12 | Docs | this directory |

## All verification commands (from `backend/`)

```bash
pip install -r requirements-dev.txt && pip check
ruff check . && ruff format --check .
mypy .
python manage.py makemigrations --check --dry-run
pytest -q                                              # SQLite; pg-marked tests are skipped
TEST_DATABASE_URL=postgresql://lifesync:lifesync@localhost:5432/lifesync pytest -q   # full suite incl. concurrency
python manage.py spectacular --file schema.yml --validate --fail-on-warn
```

`DJANGO_SETTINGS_MODULE` is `config.settings_test` for pytest (configured in `pyproject.toml`), and for mypy/ruff use env `DJANGO_SETTINGS_MODULE=config.settings_test`
when invoking `mypy`.
