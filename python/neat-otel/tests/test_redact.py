"""Database error text is redacted before export (otel-ingest.md, #2393).

The stack fixtures are the shapes captured from psycopg2 2.9.13 and SQLAlchemy
2.1.10 under opentelemetry-instrument against Postgres 18, with the paths and
the bound value replaced by synthetic ones."""

import logging
import random
import sys
import time
import types

import pytest
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor, SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import SpanKind, Status, StatusCode

import neat_otel
from neat_otel import _redact
from neat_otel._redact import MARKER, DbErrorMessages, install, is_db_error_type, redact_stack

VALUE = "CANARYzq7x91-user@example.com"

PSYCOPG2_STACK = f"""Traceback (most recent call last):
  File "/venv/site-packages/opentelemetry/trace/__init__.py", line 634, in use_span
    yield span
  File "/venv/site-packages/opentelemetry/instrumentation/dbapi/__init__.py", line 905, in traced_execution
    return query_method(*args, **kwargs)
psycopg2.errors.InvalidTextRepresentation: invalid input syntax for type integer: "{VALUE}"
LINE 1: SELECT '{VALUE}'::int
               ^

"""

SQLALCHEMY_STACK = f"""Traceback (most recent call last):
  File "/venv/site-packages/sqlalchemy/engine/base.py", line 1977, in _exec_single_context
    self.dialect.do_execute(
    ~~~~~~~~~~~~~~~~~~~~~~~^
        cursor, str_statement, effective_parameters, context
        ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
    )
    ^
  File "/venv/site-packages/psycopg/cursor.py", line 117, in execute
    raise ex.with_traceback(None)
psycopg.errors.InvalidTextRepresentation: invalid input syntax for type integer: "{VALUE}"
CONTEXT:  unnamed portal parameter $1 = '...'

The above exception was the direct cause of the following exception:

Traceback (most recent call last):
  File "/app/views.py", line 13, in uncaught
    run(v)
  File "/venv/site-packages/sqlalchemy/engine/base.py", line 1714, in _execute_clauseelement
    ret = self._execute_context(
        dialect,
    ...<9 lines>...
        param_dict=param_dict,
    )
sqlalchemy.exc.DataError: (psycopg.errors.InvalidTextRepresentation) invalid input syntax for type integer: "{VALUE}"
CONTEXT:  unnamed portal parameter $1 = '...'
[SQL: SELECT CAST(%(v)s AS int)]
[parameters: {{'v': '{VALUE}', 'other': 'second-bound-value'}}]
(Background on this error at: https://sqlalche.me/e/21/9h9h)
"""


def _frames(stack):
    return [line for line, frame in _redact._classify(stack) if frame]


def test_types_from_the_data():
    for t in (
        "psycopg.errors.InvalidTextRepresentation",
        "psycopg2.errors.UniqueViolation",
        "asyncpg.exceptions.DataError",
        "pymysql.err.DataError",
        "MySQLdb.OperationalError",
        "django.db.utils.DataError",
        "sqlalchemy.exc.DataError",
        "sqlalchemy.exc.IntegrityError",
        "22P02",
    ):
        assert is_db_error_type(t), t
    for t in ("ValueError", "builtins.KeyError", "psycopg.OperationalError", "EPIPE", "app.errors.DataError", "", None):
        assert not is_db_error_type(t), t


def test_psycopg2_stack_keeps_frames_and_loses_every_echo():
    out = redact_stack(PSYCOPG2_STACK, "psycopg2.errors.InvalidTextRepresentation")
    assert VALUE not in out
    assert _frames(out) == _frames(PSYCOPG2_STACK)
    assert "psycopg2.errors.InvalidTextRepresentation: " + MARKER in out.split("\n")
    assert "LINE 1" not in out and "               ^" not in out


def test_sqlalchemy_chained_stack_loses_sql_and_every_parameter():
    out = redact_stack(SQLALCHEMY_STACK, "sqlalchemy.exc.DataError")
    assert VALUE not in out and "second-bound-value" not in out and "[SQL:" not in out
    assert _frames(out) == _frames(SQLALCHEMY_STACK)
    lines = out.split("\n")
    assert "psycopg.errors.InvalidTextRepresentation: " + MARKER in lines
    assert "sqlalchemy.exc.DataError: " + MARKER in lines
    assert "The above exception was the direct cause of the following exception:" in lines
    # idempotent
    assert redact_stack(out, "sqlalchemy.exc.DataError") == out


def test_an_unknown_line_shape_fails_closed():
    out = redact_stack("weird header " + VALUE + "\n  File \"/a.py\", line 1, in f\n    f()\n", "x")
    assert VALUE not in out and '  File "/a.py", line 1, in f' in out


# ── through a real provider ────────────────────────────────────────────────


def _err_class(module, name="InvalidTextRepresentation"):
    cls = type(name, (Exception,), {})
    cls.__module__ = module
    return cls


def _provider(processor_cls=SimpleSpanProcessor):
    """The exporter's processor first, NEAT after: the order opentelemetry-instrument leaves."""
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(processor_cls(exporter))
    fan = install(provider)
    provider.add_span_processor(neat_otel.NeatCallSiteSpanProcessor())
    return provider, exporter, fan


def _fail(span, exc):
    span.record_exception(exc)
    span.set_status(Status(StatusCode.ERROR, f"{type(exc).__name__}: {exc}"))


def _db_error():
    return _err_class("psycopg.errors")(f'invalid input syntax for type integer: "{VALUE}"')


def _run_request(tracer, catch_in_server):
    with tracer.start_as_current_span("GET /items", kind=SpanKind.SERVER) as server:
        try:
            with tracer.start_as_current_span(
                "SELECT", kind=SpanKind.CLIENT, attributes={"db.system": "postgresql"}, record_exception=False
            ) as db:
                try:
                    raise _db_error()
                except Exception as exc:
                    _fail(db, exc)
                    raise
        except Exception as e:
            if not catch_in_server:
                _fail(server, e)


@pytest.mark.parametrize("processor_cls", [SimpleSpanProcessor, BatchSpanProcessor])
def test_exported_copy_is_redacted_whatever_the_processor(processor_cls):
    provider, exporter, fan = _provider(processor_cls)
    _run_request(provider.get_tracer("t"), catch_in_server=False)
    provider.force_flush()
    spans = exporter.get_finished_spans()
    assert len(spans) == 2
    for s in spans:
        assert VALUE not in s.to_json()
        ev = s.events[0]
        assert ev.attributes["exception.type"] == "psycopg.errors.InvalidTextRepresentation"
        assert ev.attributes["exception.message"] == MARKER
        assert s.status.status_code == StatusCode.ERROR and s.status.description == MARKER
        assert 'File "' in ev.attributes["exception.stacktrace"]
    # NEAT's call-site processor still ran: it joined behind the exporter.
    server = [s for s in spans if s.kind == SpanKind.SERVER][0]
    assert server.attributes["code.function.name"] == "_run_request"
    assert len(fan.memory) == 0  # the trace's entry went when its root ended


def test_a_processor_added_later_gets_the_copy_too():
    provider, exporter, _ = _provider()
    late = InMemorySpanExporter()
    provider.add_span_processor(SimpleSpanProcessor(late))
    _run_request(provider.get_tracer("t"), catch_in_server=False)
    assert len(late.get_finished_spans()) == 2
    assert all(VALUE not in s.to_json() for s in late.get_finished_spans())


def test_a_wrapped_message_in_the_same_trace_goes_by_memory():
    provider, exporter, _ = _provider()
    tracer = provider.get_tracer("t")
    with tracer.start_as_current_span("job") as root:
        try:
            with tracer.start_as_current_span("SELECT", kind=SpanKind.CLIENT, attributes={"db.system": "postgresql"}) as db:
                exc = ValueError(f'invalid input syntax for type integer: "{VALUE}"')  # a type that says nothing
                _fail(db, exc)
                raise exc
        except ValueError as e:
            _fail(root, RuntimeError(f"lookup failed: {e}"))
    spans = exporter.get_finished_spans()
    assert all(VALUE not in s.to_json() for s in spans)
    assert spans[1].events[0].attributes["exception.type"] == "RuntimeError"


def test_an_unrelated_error_is_left_alone():
    provider, exporter, _ = _provider()
    with provider.get_tracer("t").start_as_current_span("GET /", kind=SpanKind.SERVER) as s:
        _fail(s, KeyError("missing-key-name"))
    s = exporter.get_finished_spans()[0]
    assert s.events[0].attributes["exception.message"] == "'missing-key-name'"
    assert s.status.description == "KeyError: 'missing-key-name'"


def test_the_sqlalchemy_client_span_status_goes_without_an_event():
    provider, exporter, _ = _provider()
    attrs = {"db.system": "postgresql"}
    with provider.get_tracer("t").start_as_current_span("SELECT postgres", kind=SpanKind.CLIENT, attributes=attrs) as s:
        s.set_status(Status(StatusCode.ERROR, f'(psycopg.errors.InvalidTextRepresentation) "{VALUE}"'))
    assert exporter.get_finished_spans()[0].status.description == MARKER


def test_a_network_error_on_a_db_client_span_keeps_its_text():
    provider, exporter, _ = _provider()
    exc = ConnectionRefusedError(61, "Connect call failed ('127.0.0.1', 5432)")
    with provider.get_tracer("t").start_as_current_span("connect", kind=SpanKind.CLIENT, attributes={"db.system": "postgresql"}) as s:
        s.record_exception(exc)
        s.set_status(Status(StatusCode.ERROR, str(exc)))
    s = exporter.get_finished_spans()[0]
    assert s.events[0].attributes["exception.message"] == str(exc)
    assert s.status.description == str(exc)


def test_the_switch_keeps_the_text(monkeypatch):
    monkeypatch.setenv("NEAT_OTEL_STRIP_DB_ERRORS", "0")
    provider, exporter, fan = _provider()
    assert fan is None
    _run_request(provider.get_tracer("t"), catch_in_server=True)
    assert any(VALUE in s.to_json() for s in exporter.get_finished_spans())


def test_install_is_idempotent():
    provider, _, fan = _provider()
    assert install(provider) is fan
    assert provider._active_span_processor._span_processors == (fan,)


def test_fails_closed_when_the_processor_list_is_out_of_reach(caplog):
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    provider._active_span_processor._span_processors = list(provider._active_span_processor._span_processors)
    _redact._WARNED.discard("fail-closed")
    with caplog.at_level(logging.WARNING, logger="neat_otel"):
        assert install(provider) is None
    assert "nothing is exported" in caplog.text
    _run_request(provider.get_tracer("t"), catch_in_server=False)
    assert exporter.get_finished_spans() == ()


def test_register_installs_it_on_the_global_provider_even_with_callsite_off(monkeypatch):
    import importlib

    monkeypatch.setenv("NEAT_CALLSITE_DISABLED", "1")
    importlib.reload(neat_otel)
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    # The provider opentelemetry-instrument would have made global.
    monkeypatch.setattr(trace, "get_tracer_provider", lambda: provider)
    neat_otel.neat_post_instrument()
    _run_request(provider.get_tracer("app"), catch_in_server=False)
    assert exporter.get_finished_spans()
    assert all(VALUE not in s.to_json() for s in exporter.get_finished_spans())


def test_memory_is_bounded():
    clock = [0.0]
    m = DbErrorMessages(trace_cap=2, per_trace=2, ttl=60, now=lambda: clock[0])
    m.remember(1, ["a" * 20, "b" * 20, "c" * 20])
    assert m.known(1) == ["a" * 20, "b" * 20]
    m.remember(2, ["x" * 20])
    m.remember(3, ["y" * 20])
    assert m.known(1) == [] and len(m) == 2
    clock[0] = 61
    assert m.known(2) == []
    m.started(4, 10)
    m.started(4, 11)
    m.remember(4, ["z" * 20])
    m.ended(4, 11)
    assert m.known(4) == ["z" * 20]
    m.ended(4, 10)
    assert m.known(4) == []


def test_a_long_message_is_found_as_in_finds_it():
    rnd = random.Random(1)
    found = 0
    for _ in range(20_000):
        text = "".join(rnd.choice("ab") for _ in range(rnd.randint(0, 40)))
        part = "".join(rnd.choice("ab") for _ in range(rnd.randint(1, 8)))
        assert _redact._contains_long(text, part) == (part in text)
        found += part in text
    assert 1_000 < found < 19_000


def test_the_time_to_find_a_long_message_stays_in_line_with_its_length():
    for piece in ("a", "ab", "made up "):
        for length in (8_000, 32_000, 128_000):
            quarter = (piece * length)[: length // 4]
            text = quarter * 4
            took = []
            for _ in range(3):
                started = time.perf_counter()
                _redact._contains_any(text, [quarter + "!" + quarter])
                took.append(time.perf_counter() - started)
            assert min(took) < 0.1 + length / 400_000


def test_a_status_is_read_against_a_bounded_number_of_messages():
    messages = [f"made up message {i}" for i in range(_redact._MAX_RELATED)]
    status = "some other text, longer than any of them"
    assert not _redact._related(status, messages)
    assert _redact._related(status + messages[-1], messages)
    # One more than is read: the status is treated as tied to them.
    assert _redact._related(status, messages + ["made up message, one more"])


def test_the_time_to_read_a_status_stays_in_line_with_its_length():
    for length in (8_000, 32_000, 128_000):
        messages = [f"made up message {i}" for i in range(length // 40)]
        for status in ("made up message " * (length // 16), "a" * length):
            took = []
            for _ in range(3):
                started = time.perf_counter()
                _redact._related(status, messages)
                took.append(time.perf_counter() - started)
            assert min(took) < 0.1 + length / 400_000
