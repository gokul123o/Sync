from celery import shared_task

from .retention import compact_all


@shared_task
def compact_tombstones() -> dict[str, int]:
    return compact_all()
