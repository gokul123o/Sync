from rest_framework.throttling import AnonRateThrottle


class AuthRateThrottle(AnonRateThrottle):
    """Per-IP limit for credential endpoints (login, register, refresh)."""

    scope = "auth"


class PasswordResetRateThrottle(AnonRateThrottle):
    scope = "password_reset"
