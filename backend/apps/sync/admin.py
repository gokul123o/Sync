from django.contrib import admin

from .models import DeviceCursor, IdempotencyRecord, SyncChange, SyncState

for model in (SyncState, SyncChange, DeviceCursor, IdempotencyRecord):
    admin.site.register(model)
