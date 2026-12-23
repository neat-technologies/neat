from opentelemetry import trace
from sqlalchemy import create_engine, String, select, text
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, Session
class Base(DeclarativeBase): pass
class User(Base):
    __tablename__ = 'users'
    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(50))
engine = create_engine('postgresql+psycopg://postgres:pw@127.0.0.1:55499/shop')
Base.metadata.drop_all(engine)
Base.metadata.create_all(engine)
tracer = trace.get_tracer('dbspan-app')
with tracer.start_as_current_span('GET /users/{id}', kind=trace.SpanKind.SERVER):
    with Session(engine) as s:
        s.add(User(name='a')); s.commit()
        s.execute(select(User).where(User.id == 1)).all()
        s.execute(select(User).where(User.id == 1)).all()
        s.execute(text('SELECT count(*) FROM users')).all()
        s.execute(text('SELECT count(*) FROM users')).all()
        s.execute(text("SELECT name FROM users WHERE name = :n"), {'n': 'a'}).all()
# raw psycopg, no ORM, for the driver-alone shape
import psycopg
with tracer.start_as_current_span('GET /raw', kind=trace.SpanKind.SERVER):
    with psycopg.connect('postgresql://postgres:pw@127.0.0.1:55499/shop') as c:
        c.execute('SELECT count(*) FROM users').fetchall()
