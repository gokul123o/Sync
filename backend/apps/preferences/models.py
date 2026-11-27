from django.conf import settings
from django.db import models
from django.db.models import Q


class UserPreferences(models.Model):
    """Per-user settings. Not part of the sync protocol in Phase 1 (fetched on demand)."""

    user = models.OneToOneField(
        settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="preferences"
    )
    timezone = models.CharField(max_length=64, default="UTC")
    locale = models.CharField(max_length=16, default="en")
    week_starts_on = models.PositiveSmallIntegerField(default=1, help_text="0=Monday .. 6=Sunday")
    default_priority = models.SmallIntegerField(default=1)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.CheckConstraint(condition=Q(week_starts_on__lte=6), name="prefs_week_start_range"),
            models.CheckConstraint(
                condition=Q(default_priority__gte=0, default_priority__lte=3), name="prefs_priority_range"
            ),
        ]
