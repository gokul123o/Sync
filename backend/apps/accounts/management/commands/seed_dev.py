from datetime import timedelta

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError
from django.utils import timezone

from apps.accounts.models import User
from apps.reminders.services import create_reminder

DEV_PASSWORD = "dev-only-Passw0rd-lifesync"  # noqa: S105 - fictional local data only


class Command(BaseCommand):
    help = "Create a fictional development user and sample reminders. Refuses to run when DEBUG is off."

    def handle(self, *args, **options):
        if not settings.DEBUG:
            raise CommandError("seed_dev only runs with DJANGO_DEBUG=true.")
        user, created = User.objects.get_or_create(
            email="demo@example.com", defaults={"display_name": "Demo User"}
        )
        if created:
            user.set_password(DEV_PASSWORD)
            user.save()
            now = timezone.now()
            for days, title in enumerate(["Water the plants", "Call the dentist", "Plan weekend trip"], 1):
                create_reminder(
                    user, {"title": title, "due_at": now + timedelta(days=days), "timezone": "UTC"}
                )
        self.stdout.write(f"Dev user: demo@example.com / {DEV_PASSWORD}")
