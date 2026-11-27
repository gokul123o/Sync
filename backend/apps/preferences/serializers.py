from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from rest_framework import serializers

from .models import UserPreferences


class PreferencesSerializer(serializers.ModelSerializer):
    week_starts_on = serializers.IntegerField(min_value=0, max_value=6)
    default_priority = serializers.IntegerField(min_value=0, max_value=3)

    class Meta:
        model = UserPreferences
        fields = ["timezone", "locale", "week_starts_on", "default_priority", "updated_at"]
        read_only_fields = ["updated_at"]

    def validate_timezone(self, value: str) -> str:
        try:
            ZoneInfo(value)
        except (ZoneInfoNotFoundError, ValueError, OSError):
            raise serializers.ValidationError("Unknown IANA time-zone identifier.") from None
        return value
