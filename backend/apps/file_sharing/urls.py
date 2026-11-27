from django.urls import path

from . import views

urlpatterns = [
    path("transfers/", views.TransferListCreateView.as_view(), name="transfer-list-create"),
    path("transfers/<uuid:transfer_id>/", views.TransferDetailView.as_view(), name="transfer-detail"),
    path("transfers/<uuid:transfer_id>/accept/", views.TransferAcceptView.as_view(), name="transfer-accept"),
    path("transfers/<uuid:transfer_id>/reject/", views.TransferRejectView.as_view(), name="transfer-reject"),
    path("transfers/<uuid:transfer_id>/cancel/", views.TransferCancelView.as_view(), name="transfer-cancel"),
    path(
        "transfers/<uuid:transfer_id>/complete/",
        views.TransferCompleteView.as_view(),
        name="transfer-complete",
    ),
]
