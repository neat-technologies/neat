FROM python:3.14

WORKDIR /app/backend/

COPY ./backend/pyproject.toml /app/backend/
COPY ./backend/app /app/backend/app

CMD ["fastapi", "run", "--workers", "4"]
