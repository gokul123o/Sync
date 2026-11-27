from django.contrib import admin

from .models import Reminder


@admin.register(Reminder)
class ReminderAdmin(admin.ModelAdmin):
    list_display = ("id", "owner", "revision", "is_completed", "deleted_at")
    readonly_fields = ("id", "revision", "created_at", "updated_at")
