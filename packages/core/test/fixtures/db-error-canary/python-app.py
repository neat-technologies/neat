# Capture app for #2384: each route trips a Postgres error with a bound canary value.
import asyncpg, psycopg, psycopg2
from fastapi import FastAPI
from sqlalchemy import create_engine, text

DSN = "postgresql://postgres@127.0.0.1:55440/shop"
CANARY = "canary-7f3a@example.com"
app = FastAPI()
engine = create_engine("postgresql+psycopg://postgres@127.0.0.1:55440/shop")

def psycopg_cast():
    with psycopg.connect(DSN) as c:
        c.execute("SELECT %s::int", (CANARY,))

def psycopg_unique():
    with psycopg.connect(DSN, autocommit=True) as c:
        c.execute("INSERT INTO users (email) VALUES (%s) ON CONFLICT DO NOTHING", (CANARY,))
        c.execute("INSERT INTO users (email) VALUES (%s)", (CANARY,))

def psycopg2_cast():
    c = psycopg2.connect(DSN)
    try:
        c.cursor().execute("SELECT %s::int", (CANARY,))
    finally:
        c.close()

def sqlalchemy_cast():
    with engine.connect() as c:
        c.execute(text("SELECT CAST(:v AS int)"), {"v": CANARY})

def sqlalchemy_unique():
    with engine.begin() as c:
        c.execute(text("INSERT INTO users (email) VALUES (:e) ON CONFLICT DO NOTHING"), {"e": CANARY})
    with engine.begin() as c:
        c.execute(text("INSERT INTO users (email) VALUES (:e)"), {"e": CANARY})

async def asyncpg_server():
    c = await asyncpg.connect(DSN)
    try:
        await c.fetch("SELECT $1::text::int", CANARY)
    finally:
        await c.close()

async def asyncpg_client():
    c = await asyncpg.connect(DSN)
    try:
        await c.fetch("SELECT $1::int", CANARY)
    finally:
        await c.close()

SYNC = {"psycopg": psycopg_cast, "psycopg-unique": psycopg_unique, "psycopg2": psycopg2_cast, "sqlalchemy": sqlalchemy_cast, "sqlalchemy-unique": sqlalchemy_unique}
ASYNC = {"asyncpg-server": asyncpg_server, "asyncpg-client": asyncpg_client}

@app.get("/caught/{drv}")
async def caught(drv: str):
    try:
        if drv in SYNC: SYNC[drv]()
        else: await ASYNC[drv]()
    except Exception as e:
        return {"caught": type(e).__module__ + "." + type(e).__qualname__}
    return {"ok": True}

@app.get("/uncaught/{drv}")
async def uncaught(drv: str):
    if drv in SYNC: SYNC[drv]()
    else: await ASYNC[drv]()
    return {"ok": True}
