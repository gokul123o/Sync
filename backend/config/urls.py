from django.contrib import admin
from django.urls import include, path
from drf_spectacular.views import SpectacularAPIView, SpectacularSwaggerView

urlpatterns = [
    path("admin/", admin.site.urls),
    path("health/", include("apps.health.urls")),
    path("api/v1/auth/", include("apps.accounts.urls")),
    path("api/v1/devices/", include("apps.devices.urls")),
    path("api/v1/reminders/", include("apps.reminders.urls")),
    path("api/v1/adherence/", include("apps.reminders.adherence_urls")),
    path("api/v1/sync/", include("apps.sync.urls")),
    path("api/v1/preferences/", include("apps.preferences.urls")),
    path("api/v1/files/", include("apps.file_sharing.urls")),
    path("api/v1/diagnostics/", include("apps.health.diagnostics_urls")),
    path("api/schema/", SpectacularAPIView.as_view(), name="schema"),
    path("api/docs/", SpectacularSwaggerView.as_view(url_name="schema"), name="docs"),
]
