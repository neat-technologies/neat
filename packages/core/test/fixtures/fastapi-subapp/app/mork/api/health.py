"""API health router."""

from fastapi import APIRouter, status

router = APIRouter()


@router.get("/__lbheartbeat__")
async def lbheartbeat() -> None:
    """Load balancer heartbeat."""
    return


@router.get("/__heartbeat__", status_code=status.HTTP_200_OK)
async def heartbeat():
    """Main application health check endpoint."""
    ...
