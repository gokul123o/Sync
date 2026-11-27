from django.urls import path

from . import occurrence_views as ov
from . import views

urlpatterns = [
    path("", views.ReminderListCreateView.as_view(), name="reminder-list"),
    path("occurrences/", ov.OccurrenceFeedView.as_view(), name="occurrence-feed"),
    path("<uuid:reminder_id>/", views.ReminderDetailView.as_view(), name="reminder-detail"),
    path("<uuid:reminder_id>/complete/", views.ReminderCompleteView.as_view(), name="reminder-complete"),
    path("<uuid:reminder_id>/reopen/", views.ReminderReopenView.as_view(), name="reminder-reopen"),
    path("<uuid:reminder_id>/snooze/", views.ReminderSnoozeView.as_view(), name="reminder-snooze"),
    path(
        "<uuid:reminder_id>/reschedule/", views.ReminderRescheduleView.as_view(), name="reminder-reschedule"
    ),
    path("<uuid:reminder_id>/occurrences/", ov.SeriesOccurrenceFeedView.as_view(), name="series-occurrences"),
    path(
        "<uuid:reminder_id>/occurrences/<str:key>/",
        ov.OccurrenceDetailView.as_view(),
        name="occurrence-detail",
    ),
    path(
        "<uuid:reminder_id>/occurrences/<str:key>/complete/",
        ov.OccurrenceCompleteView.as_view(),
        name="occurrence-complete",
    ),
    path(
        "<uuid:reminder_id>/occurrences/<str:key>/skip/",
        ov.OccurrenceSkipView.as_view(),
        name="occurrence-skip",
    ),
    path(
        "<uuid:reminder_id>/occurrences/<str:key>/reopen/",
        ov.OccurrenceReopenView.as_view(),
        name="occurrence-reopen",
    ),
    path(
        "<uuid:reminder_id>/occurrences/<str:key>/snooze/",
        ov.OccurrenceSnoozeView.as_view(),
        name="occurrence-snooze",
    ),
]
