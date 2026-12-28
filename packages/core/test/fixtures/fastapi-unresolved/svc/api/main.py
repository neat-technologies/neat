import os

from fastapi import FastAPI

from api.config import settings
from api.routes import admin, orders, reports

VERSION = 2

app = FastAPI()
app.include_router(orders, prefix=os.getenv("API_PREFIX", "/api"))
app.include_router(admin, prefix=settings.ADMIN_PREFIX)
app.include_router(reports, prefix=f"/v{VERSION}")
