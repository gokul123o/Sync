from django.urls import path

from . import views

urlpatterns = [
    path("push/", views.PushView.as_view(), name="sync-push"),
    path("pull/", views.PullView.as_view(), name="sync-pull"),
    path("status/", views.StatusView.as_view(), name="sync-status"),
    path("ack/", views.AckView.as_view(), name="sync-ack"),
]
