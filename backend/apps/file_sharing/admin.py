from django.contrib import admin

from .models import FileTransfer, SharedFile


class SharedFileInline(admin.TabularInline):
    model = SharedFile
    extra = 0
    readonly_fields = [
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


@admin.register(FileTransfer)
class FileTransferAdmin(admin.ModelAdmin):
    list_display = [
        "id",
        "owner",
        "sender_device",
        "receiver_device",
        "status",
        "file_count",
        "total_bytes",
        "created_at",
    ]
    list_filter = ["status", "created_at"]
    search_fields = ["id", "owner__email", "session_token"]
    readonly_fields = [
        "id",
        "owner",
        "sender_device",
        "receiver_device",
        "session_token",
        "candidate_endpoints",
        "created_at",
        "updated_at",
        "completed_at",
    ]
    inlines = [SharedFileInline]
