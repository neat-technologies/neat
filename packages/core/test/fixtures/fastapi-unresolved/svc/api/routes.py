from fastapi import APIRouter

orders = APIRouter(prefix="/orders")
admin = APIRouter(prefix="/admin")
reports = APIRouter(prefix="/reports")


@orders.get("/{order_id}")
def get_order(order_id: int):
    return {}


@admin.get("/stats")
def stats():
    return {}


@reports.get("/daily")
def daily():
    return {}
