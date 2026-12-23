from fastapi import FastAPI

app = FastAPI(title="app")


@app.get("/api/v1/utils/health-check/")
async def health_check() -> bool:
    return True
