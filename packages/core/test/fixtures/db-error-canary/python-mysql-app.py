# MySQL capture for #2384: each route trips a MySQL 9.7 error with a bound canary value.
import MySQLdb, pymysql
from fastapi import FastAPI

CANARY = "canary-7f3a@example.com"
KW = dict(host="127.0.0.1", port=55450, user="root", database="shop")
app = FastAPI()

def run(connect, sql, args):
    c = connect()
    try:
        cur = c.cursor()
        cur.execute("INSERT IGNORE INTO users (email) VALUES (%s)", (CANARY,))
        c.commit()
        cur.execute(sql, args)
        c.commit()
    finally:
        c.close()

CASES = {
    "pymysql-int": lambda: run(lambda: pymysql.connect(**KW), "INSERT INTO users (email, age) VALUES (%s, %s)", ("x@example.org", CANARY)),
    "pymysql-dup": lambda: run(lambda: pymysql.connect(**KW), "INSERT INTO users (email) VALUES (%s)", (CANARY,)),
    "mysqlclient-int": lambda: run(lambda: MySQLdb.connect(host=KW["host"], port=KW["port"], user="root", db="shop"), "INSERT INTO users (email, age) VALUES (%s, %s)", ("y@example.org", CANARY)),
    "mysqlclient-dup": lambda: run(lambda: MySQLdb.connect(host=KW["host"], port=KW["port"], user="root", db="shop"), "INSERT INTO users (email) VALUES (%s)", (CANARY,)),
}

@app.get("/caught/{case}")
def caught(case: str):
    try:
        CASES[case]()
    except Exception as e:
        return {"caught": type(e).__module__ + "." + type(e).__qualname__}
    return {"ok": True}

@app.get("/uncaught/{case}")
def uncaught(case: str):
    CASES[case]()
    return {"ok": True}
