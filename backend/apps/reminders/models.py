import uuid

from django.conf import settings
from django.db import models
from django.db.models import Q

from .kinds import Kind

# Namespace for deterministic occurrence ids: uuid5(OCCURRENCE_NAMESPACE, f"{series_id}:{original_local_iso}")
OCCURRENCE_NAMESPACE = uuid.UUID("6c1f1b0e-5a0e-4c6e-9f55-2f4c3a8d9b11")


class Priority(models.IntegerChoices):
    LOW = 0, "Low"
    NORMAL = 1, "Normal"
    HIGH = 2, "High"
    URGENT = 3, "Urgent"


class Status(models.TextChoices):
    """Derived from `is_completed` (single source of truth). Deletion is `deleted_at`."""

    ACTIVE = "active", "Active"
    COMPLETED = "completed", "Completed"


class ReminderQuerySet(models.QuerySet["Reminder"]):
    def for_owner(self, user: object) -> "ReminderQuerySet":
        """Every data-access path starts here: ownership comes from the authenticated user only."""
        return self.filter(owner=user)

    def alive(self) -> "ReminderQuerySet":
        return self.filter(deleted_at__isnull=True)


class Reminder(models.Model):
    """A reminder, or - when `recurrence` is set - the master of a recurring series.

    `due_at` is a UTC instant; `timezone` keeps the intended local zone. For all-day reminders
    `due_at` is the instant of local midnight in `timezone` (the local *date* is the truth).
    For a series, `due_at` is the first occurrence (DTSTART). Occurrences are computed, not stored;
    only exceptions live in `OccurrenceOverride`.
    `revision` is server-managed (starts at 1, +1 per mutation) and is the concurrency token.
    Soft-deleted rows stay as tombstones until compaction (see apps.sync.retention).
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    owner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="reminders")
    title = models.CharField(max_length=200)
    description = models.TextField(blank=True, default="")
    category = models.CharField(max_length=50, blank=True, default="")
    due_at = models.DateTimeField()
    timezone = models.CharField(max_length=64)
    all_day = models.BooleanField(default=False)
    priority = models.SmallIntegerField(choices=Priority.choices, default=Priority.NORMAL)
    is_completed = models.BooleanField(default=False)
    completed_at = models.DateTimeField(null=True, blank=True)
    snoozed_until = models.DateTimeField(null=True, blank=True)
    recurrence = models.JSONField(null=True, blank=True)
    # Phase 5: specialised reminders. `kind` is immutable after creation; `details` is validated per
    # kind (apps.reminders.kinds); `enabled=False` keeps the data but silences every notification.
    kind = models.CharField(max_length=16, choices=Kind.choices, default=Kind.REMINDER)
    details = models.JSONField(default=dict, blank=True)
    enabled = models.BooleanField(default=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    revision = models.PositiveBigIntegerField(default=1)
    deleted_at = models.DateTimeField(null=True, blank=True)

    objects = ReminderQuerySet.as_manager()

    class Meta:
        indexes = [
            # list/filter by due date for one owner, live rows only
            models.Index(
                fields=["owner", "due_at"],
                condition=Q(deleted_at__isnull=True),
                name="rem_owner_due_live_idx",
            ),
            # tombstone compaction scans
            models.Index(
                fields=["deleted_at"], condition=Q(deleted_at__isnull=False), name="rem_tombstone_idx"
            ),
            # category filter
            models.Index(
                fields=["owner", "category"], condition=Q(deleted_at__isnull=True), name="rem_owner_cat_idx"
            ),
            # snoozed one-time reminders (feed window / overdue)
            models.Index(
                fields=["owner", "snoozed_until"],
                condition=Q(deleted_at__isnull=True, snoozed_until__isnull=False),
                name="rem_owner_snooze_idx",
            ),
            # series lookup for occurrence expansion
            models.Index(
                fields=["owner"],
                condition=Q(deleted_at__isnull=True, recurrence__isnull=False),
                name="rem_owner_series_idx",
            ),
            # completed list ordering
            models.Index(
                fields=["owner", "completed_at"],
                condition=Q(deleted_at__isnull=True, is_completed=True),
                name="rem_owner_done_idx",
            ),
        ]
        constraints = [
            models.CheckConstraint(
                condition=Q(is_completed=False, completed_at__isnull=True)
                | Q(is_completed=True, completed_at__isnull=False),
                name="rem_completion_consistent",
            ),
            models.CheckConstraint(condition=Q(priority__gte=0, priority__lte=3), name="rem_priority_range"),
            models.CheckConstraint(condition=Q(revision__gte=1), name="rem_revision_positive"),
            models.CheckConstraint(condition=~Q(title=""), name="rem_title_not_blank"),
            # A completed reminder is not snoozed. ("A series is never completed" is enforced in services,
            # not SQL, so legacy Phase 1 rows cannot block the migration.)
            models.CheckConstraint(
                condition=Q(is_completed=False) | Q(snoozed_until__isnull=True),
                name="rem_completed_not_snoozed",
            ),
            models.CheckConstraint(condition=Q(kind__in=Kind.values), name="rem_kind_valid"),
        ]

    @property
    def status(self) -> str:
        return Status.COMPLETED if self.is_completed else Status.ACTIVE

    @property
    def series_id(self) -> uuid.UUID | None:
        return self.id if self.recurrence else None

    def __str__(self) -> str:
        return str(self.id)


class AdherenceStatus(models.TextChoices):
    TAKEN = "taken", "Taken"
    SKIPPED = "skipped", "Skipped"
    SNOOZED = "snoozed", "Snoozed"
    MISSED = "missed", "Missed"


class AdherenceEvent(models.Model):
    """One immutable fact about one scheduled medication dose ("Pending" = no event yet).

    Append-only: rows are never updated or deleted by clients, and they deliberately do NOT cascade
    from the medication schedule - deleting or editing a schedule never erases history. The name is
    snapshotted for that reason. `occurred_at` is when the user acted (client clock, kept as sent),
    `created_at` when the server stored it, `origin_device` which device recorded it.
    Taken/Skipped/Missed are unique per dose, so a retry or a second device cannot duplicate them.
    """

    id = models.UUIDField(primary_key=True, editable=False)
    owner = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="adherence_events"
    )
    medication_id = models.UUIDField(help_text="The medication schedule (Reminder) id; not a foreign key.")
    medication_name = models.CharField(max_length=200)
    occurrence_id = models.UUIDField(help_text="uuid5(series:original_start), as for occurrences.")
    original_start = models.CharField(max_length=19, help_text="Series-local start, YYYY-MM-DDTHH:MM:SS")
    scheduled_at = models.DateTimeField()
    status = models.CharField(max_length=8, choices=AdherenceStatus.choices)
    occurred_at = models.DateTimeField()
    snoozed_until = models.DateTimeField(null=True, blank=True)
    origin_device = models.ForeignKey(
        "devices.RegisteredDevice", null=True, blank=True, on_delete=models.SET_NULL, related_name="+"
    )
    created_at = models.DateTimeField(auto_now_add=True)
    revision = models.PositiveBigIntegerField(default=1)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["owner", "occurrence_id", "status"],
                condition=Q(status__in=["taken", "skipped", "missed"]),
                name="adh_dose_status_unique",
            ),
            models.CheckConstraint(
                condition=(Q(status="snoozed", snoozed_until__isnull=False))
                | (~Q(status="snoozed") & Q(snoozed_until__isnull=True)),
                name="adh_snooze_consistent",
            ),
            models.CheckConstraint(condition=Q(status__in=AdherenceStatus.values), name="adh_status_valid"),
        ]
        indexes = [
            models.Index(fields=["owner", "scheduled_at"], name="adh_owner_sched_idx"),
            models.Index(fields=["owner", "medication_id", "scheduled_at"], name="adh_owner_med_idx"),
            models.Index(fields=["owner", "occurrence_id"], name="adh_owner_occ_idx"),
        ]


class OccurrenceStatus(models.TextChoices):
    ACTIVE = "active", "Active"
    COMPLETED = "completed", "Completed"
    SKIPPED = "skipped", "Skipped"


class OccurrenceOverride(models.Model):
    """Persisted exception for ONE occurrence of a recurring series.

    Occurrences themselves are virtual. A row exists only once something was done to an occurrence
    (completed, skipped, snoozed, edited). Identity: `id = uuid5(OCCURRENCE_NAMESPACE,
    "<series_id>:<original_local>")` so it is stable under edits to the series' other fields and is
    unique per logical occurrence (also enforced by UNIQUE(series, original_local)).
    Rows are never deleted by clients (a "reset" is an update back to defaults), so offline clients
    always converge; they are purged only with their series' tombstone.
    """

    id = models.UUIDField(primary_key=True, editable=False)
    owner = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="occurrence_overrides"
    )
    series = models.ForeignKey(Reminder, on_delete=models.CASCADE, related_name="overrides")
    original_local = models.CharField(
        max_length=19, help_text="Rule-generated local start, YYYY-MM-DDTHH:MM:SS"
    )
    status = models.CharField(
        max_length=10, choices=OccurrenceStatus.choices, default=OccurrenceStatus.ACTIVE
    )
    completed_at = models.DateTimeField(null=True, blank=True)
    snoozed_until = models.DateTimeField(null=True, blank=True)
    # Per-occurrence edits; NULL = inherit from the series.
    title = models.CharField(max_length=200, null=True, blank=True)
    description = models.TextField(null=True, blank=True)
    priority = models.SmallIntegerField(null=True, blank=True)
    due_at = models.DateTimeField(null=True, blank=True, help_text="Rescheduled instant for this occurrence")
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    revision = models.PositiveBigIntegerField(default=1)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["series", "original_local"], name="occ_series_local_unique"),
            models.CheckConstraint(
                condition=Q(status="completed", completed_at__isnull=False)
                | (~Q(status="completed") & Q(completed_at__isnull=True)),
                name="occ_completion_consistent",
            ),
            models.CheckConstraint(
                condition=Q(status="active") | Q(snoozed_until__isnull=True),
                name="occ_only_active_snoozed",
            ),
            models.CheckConstraint(condition=Q(revision__gte=1), name="occ_revision_positive"),
            models.CheckConstraint(
                condition=Q(priority__isnull=True) | Q(priority__gte=0, priority__lte=3),
                name="occ_priority_range",
            ),
        ]
        indexes = [
            models.Index(
                fields=["owner", "due_at"], condition=Q(due_at__isnull=False), name="occ_owner_due_idx"
            ),
            models.Index(
                fields=["owner", "snoozed_until"],
                condition=Q(snoozed_until__isnull=False),
                name="occ_owner_snooze_idx",
            ),
            models.Index(
                fields=["owner", "completed_at"], condition=Q(status="completed"), name="occ_owner_done_idx"
            ),
            models.Index(fields=["series", "original_local"], name="occ_series_orig_idx"),
        ]
