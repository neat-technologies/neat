"""API tasks router."""

from fastapi import APIRouter, Depends, Response, status

from mork.auth import authenticate_api_key

router = APIRouter(prefix="/tasks", dependencies=[Depends(authenticate_api_key)])


@router.post("", status_code=status.HTTP_202_ACCEPTED)
@router.post("/", status_code=status.HTTP_202_ACCEPTED)
async def create_task(response: Response):
    """Create a new task."""
    ...


@router.get("/{task_id}/status")
async def get_task_status(task_id: str):
    """Get the task status for `task_id`."""
    ...
