# Security notes

## Authentication
- JWT (HS256, `SIMPLE_JWT`): access 15 min, refresh 30 days (env-tunable). **Refresh rotation + blacklist-after-rotation**
  (`rest_framework_simplejwt.token_blacklist`): a replayed old refresh token is rejected.
- Logout blacklists the presented refresh token. Password change/reset blacklists **all** the user's refresh tokens.
- Device binding: tokens issued with a device carry a `device_id` claim. `DeviceAwareJWTAuthentication`, the refresh serializer and the
  WebSocket middleware reject tokens whose device was revoked or no longer belongs to the user.
  Access tokens that are already issued die on the next request after revocation (one indexed query per request).
- Passwords: Django hashers (PBKDF2 default), validators (length >= 10, common, numeric, similarity).
  Login errors are generic. Registration reveals "email already exists" (accepted trade-off; it is rate limited).
  Password reset never reveals whether an email exists and uses single-use, 1-hour tokens.

## Authorization and isolation
- Every query goes through `Reminder.objects.for_owner(request.user)` / `owner=request.user`; ownership is never read from the
  request body. Foreign IDs yield `404` (indistinguishable from nonexistent), including devices.
- Sync log, cursors, idempotency keys are per user. WebSocket groups are derived server-side from the authenticated user.
- `Reminder` ID collisions across users on create return `entity_exists` without disclosing anything about the other entity.
- Tested in `tests/test_reminders.py::test_user_isolation`, `tests/test_sync.py::test_6_*`, `tests/test_websocket.py`.

## Data minimisation
- `RegisteredDevice` stores only a user-chosen name, platform, timestamps. No hardware identifiers.
- `SyncChange` and WebSocket frames contain ids, revision numbers and field **names**, never reminder text.
- Deleted reminders keep `title` (needed by the DB constraint/clients) but have `description` and `recurrence` scrubbed.
- Logs are `key=value` lines with user/entity UUIDs and revisions only; request bodies are not logged.

## Rate limiting
DRF throttles backed by the Django cache (Redis in production): per-IP on credential endpoints, per-user elsewhere.
Behind a proxy set `NUM_PROXIES` so the client IP is taken from `X-Forwarded-For` correctly.

## WebSocket
Header or `bearer` subprotocol auth only (no tokens in URLs/logs). `AllowedHostsOriginValidator` blocks cross-origin browsers. Token expiry closes the socket (`4401`).

## Configuration fails closed
With `DJANGO_DEBUG` unset/false the process **refuses to start** without: `DJANGO_SECRET_KEY` (>= 32 chars, not the dev key),
`DJANGO_ALLOWED_HOSTS`, `DATABASE_URL`, `REDIS_URL`. It also turns on SSL redirect, secure cookies and HSTS.
`seed_dev` refuses to run unless `DJANGO_DEBUG=true`. `.env` is git-ignored; `.env.example` has placeholders only.
Rotating `DJANGO_SECRET_KEY` invalidates all JWTs.

## Password-reset email provider
Local default: `EMAIL_BACKEND=django.core.mail.backends.console.EmailBackend` (mail printed to the server log; no provider needed).
Production example (any SMTP provider):

```
EMAIL_BACKEND=django.core.mail.backends.smtp.EmailBackend
EMAIL_HOST=smtp.<provider>.com   EMAIL_PORT=587   EMAIL_USE_TLS=true
EMAIL_HOST_USER=<smtp user>      EMAIL_HOST_PASSWORD=<from your secret store>
DEFAULT_FROM_EMAIL="LifeSync <no-reply@yourdomain>"
PASSWORD_RESET_URL_TEMPLATE=lifesync://reset-password?uid={uid}&token={token}   # or an https:// link
```
Use SPF/DKIM on the sending domain. Note: Django 6.1 deprecates the individual `EMAIL_*` settings in favour of `MAILERS`
(removal in Django 2028); migrate when Phase 2 touches email. Tests print `RemovedInDjango2028Warning` for this.

## Known gaps (not Phase 1)
No MFA, no email verification on registration, no account deletion/export endpoint, no per-IP lockout beyond throttling,
no refresh-token reuse "family kill" (a reused rotated token is simply rejected), JWT signing key shared with `SECRET_KEY`.
