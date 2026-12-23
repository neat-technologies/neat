from typing import Any

from fastapi import APIRouter

from app.api.deps import SessionDep
from app.models import UserPublic

router = APIRouter(tags=["private"], prefix="/private")


@router.post("/users/", response_model=UserPublic)
def create_user(user_in: Any, session: SessionDep) -> Any:
    """
    Create a new user.
    """
    ...
