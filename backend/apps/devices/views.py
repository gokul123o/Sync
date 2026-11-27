from drf_spectacular.utils import extend_schema
from rest_framework import status
from rest_framework.generics import GenericAPIView
from rest_framework.request import Request
from rest_framework.response import Response

from . import services
from .models import RegisteredDevice
from .serializers import DeviceInputSerializer, DeviceSerializer


class DeviceListCreateView(GenericAPIView):
    serializer_class = DeviceInputSerializer

    @extend_schema(responses=DeviceSerializer(many=True))
    def get(self, request: Request) -> Response:
        qs = RegisteredDevice.objects.filter(owner=request.user).order_by("created_at")
        return Response(DeviceSerializer(qs, many=True).data)

    @extend_schema(request=DeviceInputSerializer, responses={201: DeviceSerializer})
    def post(self, request: Request) -> Response:
        ser = DeviceInputSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        device = services.register_device(request.user, **ser.validated_data)
        return Response(DeviceSerializer(device).data, status=status.HTTP_201_CREATED)


class DeviceDetailView(GenericAPIView):
    serializer_class = DeviceSerializer

    def get_object(self) -> RegisteredDevice:
        from django.shortcuts import get_object_or_404

        return get_object_or_404(RegisteredDevice, id=self.kwargs["device_id"], owner=self.request.user)

    @extend_schema(responses=DeviceSerializer)
    def get(self, request: Request, device_id: str) -> Response:
        return Response(DeviceSerializer(self.get_object()).data)

    @extend_schema(responses={204: None})
    def delete(self, request: Request, device_id: str) -> Response:
        """Revoke the device (soft). Its tokens stop working and its sockets are closed."""
        services.revoke_device(self.get_object())
        return Response(status=status.HTTP_204_NO_CONTENT)
