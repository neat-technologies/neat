"""API users router."""

from fastapi import APIRouter, Depends

from mork.auth import authenticate_api_key

router = APIRouter(prefix="/users", dependencies=[Depends(authenticate_api_key)])


@router.get("")
@router.get("/")
async def read_users():
    ...


@router.get("/{user_id}")
async def read_user(user_id):
    ...


@router.patch("/{user_id}/status/{service_name}")
async def update_user_status(user_id, service_name):
    ...
