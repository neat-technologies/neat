"""Main module for Mork API."""

from fastapi import FastAPI

from mork.api.health import router as health_router
from mork.api.v1 import app as v1

app = FastAPI(title="Mork")

# Health checks
app.include_router(health_router)

# Mount v1 API
app.mount("/v1", v1)
