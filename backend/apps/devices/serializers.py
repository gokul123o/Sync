from rest_framework import serializers

from .models import Platform, RegisteredDevice


class DeviceSerializer(serializers.ModelSerializer):
    is_active = serializers.BooleanField(read_only=True)

    class Meta:
        model = RegisteredDevice
        fields = ["id", "name", "platform", "last_seen_at", "created_at", "revoked_at", "is_active"]
        read_only_fields = ["id", "last_seen_at", "created_at", "revoked_at", "is_active"]


class DeviceInputSerializer(serializers.Serializer):
    name = serializers.CharField(max_length=100)
    platform = serializers.ChoiceField(choices=Platform.choices)
