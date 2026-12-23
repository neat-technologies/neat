from fastapi import FastAPI

from api import items

app = FastAPI()
app.include_router(items.router, prefix="/v1")
app.include_router(items.router, prefix="/v2")
