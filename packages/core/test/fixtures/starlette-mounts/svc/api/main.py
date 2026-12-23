from fastapi import FastAPI
from fastapi.routing import Mount
from fastapi.staticfiles import StaticFiles
from piccolo_admin.endpoints import create_admin

from api.admin_api import admin_app
from api.factory import build_reports_app
from api.routes import router

ADMIN = create_admin(tables=[])

routes = [
    Mount("/admin/", ADMIN),
    Mount("/internal/", app=admin_app),
    Mount("/tiles", app=StaticFiles(directory="tiles"), name="tiles"),
]

app = FastAPI(routes=routes)
app.include_router(router)
app.mount("/static", StaticFiles(directory="static"), name="static")
app.mount("/reports", build_reports_app())
