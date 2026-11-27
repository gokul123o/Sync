from rest_framework import serializers

from .models import FileTransfer, SharedFile


class SharedFileInputSerializer(serializers.Serializer):
    name = serializers.CharField(max_length=255)
    size = serializers.IntegerField(min_value=0)
    expected_sha256 = serializers.CharField(min_length=64, max_length=64)
    mime_type = serializers.CharField(max_length=128, required=False, default="application/octet-stream")


class SharedFileSerializer(serializers.ModelSerializer):
    class Meta:
        model = SharedFile
        fields = [
            "id",
            "original_filename",
            "sanitized_filename",
            "mime_type",
            "file_size",
            "expected_sha256",
            "actual_sha256",
            "status",
            "created_at",
        ]


class TransferCreateInputSerializer(serializers.Serializer):
    receiver_device_id = serializers.UUIDField()
    candidate_endpoints = serializers.ListField(
        child=serializers.CharField(max_length=64), required=False, default=list
    )
    files = SharedFileInputSerializer(many=True)
    idempotency_key = serializers.CharField(max_length=128, required=False, default="", allow_blank=True)

    def validate_files(self, value):
        if not value:
            raise serializers.ValidationError("At least one file must be provided.")
        return value


class FileTransferSerializer(serializers.ModelSerializer):
    sender_device_name = serializers.CharField(source="sender_device.name", read_only=True)
    receiver_device_name = serializers.CharField(source="receiver_device.name", read_only=True)
    files = SharedFileSerializer(many=True, read_only=True)

    class Meta:
        model = FileTransfer
        fields = [
            "id",
            "sender_device_id",
            "sender_device_name",
            "receiver_device_id",
            "receiver_device_name",
            "status",
            "total_bytes",
            "file_count",
            "session_token",
            "candidate_endpoints",
            "failure_reason",
            "expires_at",
            "created_at",
            "updated_at",
            "completed_at",
            "files",
        ]


class TransferAcceptInputSerializer(serializers.Serializer):
    candidate_endpoints = serializers.ListField(
        child=serializers.CharField(max_length=64), required=False, default=list
    )
    port = serializers.IntegerField(default=52431, required=False, min_value=1, max_value=65535)


class TransferRejectInputSerializer(serializers.Serializer):
    reason = serializers.CharField(required=False, default="User declined the transfer.", allow_blank=True)


class TransferCancelInputSerializer(serializers.Serializer):
    reason = serializers.CharField(required=False, default="User cancelled the transfer.", allow_blank=True)


class VerifiedFileInputSerializer(serializers.Serializer):
    file_id = serializers.UUIDField()
    actual_sha256 = serializers.CharField(min_length=64, max_length=64)


class TransferCompleteInputSerializer(serializers.Serializer):
    files = VerifiedFileInputSerializer(many=True)

    def validate_files(self, value):
        if not value:
            raise serializers.ValidationError("Verification evidence required for files.")
        return value
