from django.urls import path

from . import adherence_views as av

urlpatterns = [
    path("", av.AdherenceListView.as_view(), name="adherence-list"),
    path("doses/", av.AdherenceDosesView.as_view(), name="adherence-doses"),
]
