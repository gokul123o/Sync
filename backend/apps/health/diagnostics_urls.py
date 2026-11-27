from django.urls import path

from .views import DiagnosticsView

urlpatterns = [path("", DiagnosticsView.as_view(), name="diagnostics")]
