"""Local-only settings for running the API WITHOUT Docker/PostgreSQL/Redis
(SQLite file, in-process channel layer and cache).

DEV ONLY: single process, not for production. Use `DJANGO_SETTINGS_MODULE=config.settings_local`.
"""

import os

os.environ.setdefault("DJANGO_DEBUG", "true")
os.environ.setdefault("DATABASE_URL", "sqlite:///db.sqlite3")

from .settings import *  # noqa: E402,F401,F403

CHANNEL_LAYERS = {"default": {"BACKEND": "channels.layers.InMemoryChannelLayer"}}
CACHES = {"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}}
CELERY_TASK_ALWAYS_EAGER = True
