from django.core.management.base import BaseCommand

from apps.sync.retention import compact_all


class Command(BaseCommand):
    help = "Purge expired tombstones and idempotency records (see docs/sync-protocol.md)."

    def handle(self, *args, **options):
        self.stdout.write(str(compact_all()))
