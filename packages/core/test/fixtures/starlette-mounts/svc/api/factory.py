from fastapi import FastAPI


def build_reports_app() -> FastAPI:
    reports = FastAPI()

    @reports.get("/daily")
    async def daily():
        ...

    return reports
