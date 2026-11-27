from drf_spectacular.utils import extend_schema
from rest_framework.generics import GenericAPIView
from rest_framework.request import Request
from rest_framework.response import Response

from .models import UserPreferences
from .serializers import PreferencesSerializer


class PreferencesView(GenericAPIView):
    serializer_class = PreferencesSerializer

    def _get(self, request: Request) -> UserPreferences:
        prefs, _ = UserPreferences.objects.get_or_create(user=request.user)
        return prefs

    @extend_schema(responses=PreferencesSerializer)
    def get(self, request: Request) -> Response:
        return Response(PreferencesSerializer(self._get(request)).data)

    @extend_schema(request=PreferencesSerializer, responses=PreferencesSerializer)
    def patch(self, request: Request) -> Response:
        ser = PreferencesSerializer(self._get(request), data=request.data, partial=True)
        ser.is_valid(raise_exception=True)
        ser.save()
        return Response(ser.data)
