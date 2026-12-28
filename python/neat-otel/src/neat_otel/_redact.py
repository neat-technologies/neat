"""Database error text redaction before export (otel-ingest.md, #2393).

A database server that rejects a bound value echoes it in its error message
(``invalid input syntax for type integer: "<value>"``), and the
instrumentations copy that message into the span's status, the ``exception``
event's message and its stack text, on the database CLIENT span and again on
the framework's SERVER span when the app doesn't catch it. Only the text goes:
the error class (``exception.type``), every stack frame (the code locus,
ADR-216) and every attribute stay.

The same rule as the Node preload (packages/otel-node/src/privacy.ts) and
ingest (packages/types/src/redact/db-error.ts, #2384). The types that mark a
database error are data, ``db_error_types.json``.

Where it runs: ``opentelemetry-instrument`` adds the exporter's processor
before NEAT's hook runs, and a span handed to ``on_end`` is read-only, so a
processor appended after the exporter can't change what it exports. Instead
:func:`install` takes every processor on the global provider into one
:class:`NeatRedactingSpanProcessor`, which hands each of them a redacted copy
of the span at ``on_end``. Order-independent, and the same for a batch or a
simple processor.

Nothing here raises into the host app.
"""

from __future__ import annotations

import copy
import json
import logging
import os
import re
import sys
import threading
import time
from collections import OrderedDict
from typing import Any, Dict, Iterable, List, Optional, Sequence, Set, Tuple

_log = logging.getLogger("neat_otel")

MARKER = "database error text redacted (NEAT_OTEL_STRIP_DB_ERRORS=0 keeps it)"
# Text already redacted, here or by ingest, whose marker this one extends.
_REDACTED_PREFIX = "database error text redacted"

_DATA_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "db_error_types.json")


def _load_data() -> Tuple[Tuple[str, ...], Set[str], List["re.Pattern[str]"]]:
    with open(_DATA_FILE, encoding="utf-8") as f:
        data = json.load(f)
    modules = tuple(m["prefix"] for m in data.get("modules", []))
    classes = {c["name"] for c in data.get("classes", [])}
    codes = [re.compile(c["pattern"]) for c in data.get("codes", [])]
    return modules, classes, codes


try:
    _MODULES, _CLASSES, _CODES = _load_data()
    _DATA_OK = True
except Exception:  # pragma: no cover - a broken install; install() fails closed
    _MODULES, _CLASSES, _CODES = (), set(), []
    _DATA_OK = False


def enabled() -> bool:
    """``NEAT_OTEL_STRIP_DB_ERRORS=0`` (or false, off, no) keeps the text."""
    v = os.environ.get("NEAT_OTEL_STRIP_DB_ERRORS", "").strip().lower()
    return v not in ("0", "false", "off", "no")


def is_db_error_type(t: Any) -> bool:
    if not isinstance(t, str) or not t:
        return False
    return t in _CLASSES or t.startswith(_MODULES) or any(r.fullmatch(t) for r in _CODES)


def _is_redacted(text: str) -> bool:
    return text.startswith(_REDACTED_PREFIX)


# Python's own connection errors. Their message is the operating system's
# (``[Errno 61] Connect call failed ('127.0.0.1', 5432)``), names the peer and
# carries no bound value. A driver's own connection error is the driver's text.
_NETWORK_TYPES = {
    "ConnectionError",
    "ConnectionRefusedError",
    "ConnectionResetError",
    "ConnectionAbortedError",
    "BrokenPipeError",
    "TimeoutError",
    "socket.gaierror",
    "socket.herror",
    "socket.timeout",
}
_OS_MESSAGE = re.compile(r"^\[Errno -?\d+\] ")


def _is_network_error(t: Any, message: Any) -> bool:
    if t not in _NETWORK_TYPES:
        return False
    return message is None or message == "" or message == "timed out" or (
        isinstance(message, str) and bool(_OS_MESSAGE.match(message))
    )


# ── Stack text ─────────────────────────────────────────────────────────────
# Every line of a Python traceback that is not a frame is message text. Frames:
# ``Traceback (most recent call last):``, ``File "...", line N, in f`` and the
# source and caret lines indented under it, the chained-traceback separators,
# blank lines. Anything else (the exception line and its continuation lines:
# psycopg2's ``LINE 1:`` echo and caret, ``CONTEXT:``, ``DETAIL:``,
# SQLAlchemy's ``[SQL: ...]`` and ``[parameters: ...]``) goes, a run of them
# becoming one line. Unknown shapes fail closed: they read as message text.
_PY_TRACEBACK = re.compile(r"^Traceback \(most recent call last\):\s*$")
_PY_FILE = re.compile(r'^(\s+)File "[^"]+", line \d+')
_PY_SEPARATOR = re.compile(
    r"^(?:The above exception was the direct cause of the following exception:"
    r"|During handling of the above exception, another exception occurred:)\s*$"
)
_LEADING_NAME = re.compile(r"^([A-Za-z_][\w.]*)(?::|$)")
_ERROR_NAME = re.compile(r"(?:Error|Exception|Warning|Fault)$")


def _classify(stack: str) -> List[Tuple[str, bool]]:
    out: List[Tuple[str, bool]] = []
    frame_indent = -1
    for line in stack.split("\n"):
        m = _PY_FILE.match(line)
        if m:
            frame_indent = len(m.group(1))
            out.append((line, True))
            continue
        stripped = line.strip()
        indent = len(line) - len(line.lstrip())
        if frame_indent >= 0 and stripped and indent > frame_indent:
            out.append((line, True))
            continue
        frame_indent = -1
        frame = (
            not stripped
            or bool(_PY_TRACEBACK.match(line))
            or bool(_PY_SEPARATOR.match(line))
        )
        out.append((line, frame))
    return out


def stack_message_text(stack: str) -> str:
    return "\n".join(line for line, frame in _classify(stack) if not frame)


def _run_header(first: str, t: Any) -> str:
    m = _LEADING_NAME.match(first)
    name = m.group(1) if m else None
    if name and (
        name == t
        or (isinstance(t, str) and (t.endswith("." + name) or name.endswith("." + t)))
        or is_db_error_type(name)
        or _ERROR_NAME.search(name)
    ):
        return name + ": " + MARKER
    return MARKER


def redact_stack(stack: str, t: Any) -> str:
    out: List[str] = []
    run: List[str] = []

    def flush() -> None:
        if not run:
            return
        first = run[0]
        rest = _LEADING_NAME.sub("", first, count=1).lstrip()
        if len(run) == 1 and _is_redacted(rest):
            out.append(first)
        else:
            out.append(_run_header(first, t))
        del run[:]

    for line, frame in _classify(stack):
        if frame:
            flush()
            out.append(line)
        else:
            run.append(line)
    flush()
    return "\n".join(out)


# ── Spans ──────────────────────────────────────────────────────────────────

MIN_REMEMBERED = 12

# Past this length a message is found with `_contains_long`, on a Python whose
# own `in` doesn't read the text once.
_LONG_MESSAGE = 256
_IN_READS_ONCE = sys.version_info >= (3, 10)


def _contains_long(text: str, part: str) -> bool:
    """`part in text`, reading `text` once (Knuth-Morris-Pratt)."""
    if len(part) > len(text):
        return False
    # For each prefix of `part`, how much of it is also its own suffix.
    back = [0] * len(part)
    k = 0
    for i in range(1, len(part)):
        while k and part[i] != part[k]:
            k = back[k - 1]
        if part[i] == part[k]:
            k += 1
        back[i] = k
    k = 0
    for c in text:
        while k and c != part[k]:
            k = back[k - 1]
        if c == part[k]:
            k += 1
            if k == len(part):
                return True
    return False


def _contains(text: str, part: str) -> bool:
    if _IN_READS_ONCE or len(part) <= _LONG_MESSAGE:
        return part in text
    return _contains_long(text, part)


def _contains_any(text: str, known: Sequence[str]) -> bool:
    return any(len(m) >= MIN_REMEMBERED and _contains(text, m) for m in known)


# The most database error messages one status message is read against: as many
# events as the SDK keeps on a span. Past it the status goes unread, so the time
# stays in line with its length.
_MAX_RELATED = 128


def _related(status: str, messages: Iterable[str]) -> bool:
    distinct = set(messages)
    if status in distinct:
        return True
    read = [m for m in distinct if MIN_REMEMBERED <= len(m) <= len(status)]
    if len(read) > _MAX_RELATED or any(_contains(status, m) for m in read):
        return True
    if len(status) < MIN_REMEMBERED:
        return False
    return any(len(m) > len(status) and _contains(m, status) for m in distinct)


def _redacted_attrs(a: Dict[str, Any]) -> Dict[str, Any]:
    out = dict(a)
    msg = out.get("exception.message")
    if isinstance(msg, str) and not _is_redacted(msg):
        out["exception.message"] = MARKER
    stack = out.get("exception.stacktrace")
    if isinstance(stack, str):
        out["exception.stacktrace"] = redact_stack(stack, out.get("exception.type"))
    return out


def redact_span_parts(
    client: bool,
    attributes: Optional[Dict[str, Any]],
    events: Sequence[Tuple[str, Optional[Dict[str, Any]]]],
    status_error: bool,
    status_message: Optional[str],
    known: Sequence[str] = (),
) -> Tuple[Dict[int, Dict[str, Any]], Optional[str], List[str]]:
    """The rule, on plain values. ``events`` is ``(name, attributes)`` per event.

    Returns the new attributes for each event index that changed, the new
    status message (None when unchanged), and the original messages redacted
    (for the per-trace memory).
    """
    a = attributes or {}
    db_client = client and any(
        isinstance(a.get(k), str) and a.get(k) for k in ("db.system", "db.system.name")
    )
    changed: Dict[int, Dict[str, Any]] = {}
    redacted: List[str] = []
    kept: Optional[str] = None
    any_matched = False
    for i, (name, ea) in enumerate(events):
        if name != "exception" or not ea:
            continue
        t = ea.get("exception.type")
        message = ea.get("exception.message")
        stack = ea.get("exception.stacktrace")
        if db_client and _is_network_error(t, message):
            if isinstance(message, str):
                kept = message
            continue
        matched = (
            db_client
            or is_db_error_type(t)
            or (
                bool(known)
                and (
                    (isinstance(message, str) and _contains_any(message, known))
                    or (isinstance(stack, str) and _contains_any(stack_message_text(stack), known))
                )
            )
        )
        if not matched:
            continue
        any_matched = True
        if isinstance(message, str) and message and not _is_redacted(message):
            redacted.append(message)
        new = _redacted_attrs(dict(ea))
        if new != dict(ea):
            changed[i] = new
    new_status: Optional[str] = None
    if isinstance(status_message, str) and status_message and not _is_redacted(status_message):
        if db_client:
            redact = status_message != kept
        elif any_matched and status_error:
            redact = True
        else:
            redact = _related(status_message, redacted) or _related(status_message, known)
        if redact:
            redacted.append(status_message)
            new_status = MARKER
    return changed, new_status, redacted


class DbErrorMessages:
    """Per trace, the messages already redacted. Bounded: ``trace_cap`` traces
    (the oldest goes first), ``per_trace`` messages each, ``ttl`` seconds, and a
    trace's entry goes when the first span this process started in it ends."""

    def __init__(self, trace_cap: int = 1024, per_trace: int = 16, ttl: float = 60.0, now=time.monotonic):
        self._by_trace: "OrderedDict[int, List[Any]]" = OrderedDict()  # [root, messages, at]
        self._cap = trace_cap
        self._per = per_trace
        self._ttl = ttl
        self._now = now
        self._lock = threading.Lock()

    def _entry(self, trace_id: int, create: bool):
        e = self._by_trace.get(trace_id)
        if e is not None and self._now() - e[2] > self._ttl:
            del self._by_trace[trace_id]
            e = None
        if e is None and create:
            while len(self._by_trace) >= self._cap:
                self._by_trace.popitem(last=False)
            e = [None, [], self._now()]
            self._by_trace[trace_id] = e
        return e

    def started(self, trace_id: int, span_id: int) -> None:
        if not trace_id or not span_id:
            return
        with self._lock:
            e = self._entry(trace_id, True)
            if e[0] is None:
                e[0] = span_id

    def known(self, trace_id: int) -> List[str]:
        if not trace_id:
            return []
        with self._lock:
            e = self._entry(trace_id, False)
            return list(e[1]) if e is not None else []

    def remember(self, trace_id: int, messages: Sequence[str]) -> None:
        if not trace_id or not messages:
            return
        with self._lock:
            e = self._entry(trace_id, True)
            for m in messages:
                if len(e[1]) < self._per and m not in e[1]:
                    e[1].append(m)

    def ended(self, trace_id: int, span_id: int) -> None:
        if not trace_id:
            return
        with self._lock:
            e = self._by_trace.get(trace_id)
            if e is not None and e[0] == span_id:
                del self._by_trace[trace_id]

    def __len__(self) -> int:
        return len(self._by_trace)


try:
    from opentelemetry.sdk.trace import SpanProcessor as _SpanProcessor
    from opentelemetry.trace import SpanKind as _SpanKind
    from opentelemetry.trace import Status as _Status
    from opentelemetry.trace import StatusCode as _StatusCode

    _OTEL = True
except Exception:  # pragma: no cover - OTel not installed
    _OTEL = False


def _ids(span) -> Tuple[int, int]:
    ctx = getattr(span, "context", None)
    if ctx is None and hasattr(span, "get_span_context"):
        ctx = span.get_span_context()
    return (getattr(ctx, "trace_id", 0) or 0, getattr(ctx, "span_id", 0) or 0)


def redact_readable_span(span, memory: Optional[DbErrorMessages] = None):
    """A redacted copy of an ended span, or the span itself when nothing in it
    is database error text. The span handed in is never written."""
    trace_id, _ = _ids(span)
    known = memory.known(trace_id) if memory is not None else []
    events = list(span.events or ())
    status = span.status
    status_error = status is not None and status.status_code == _StatusCode.ERROR
    changed, new_status, redacted = redact_span_parts(
        span.kind == _SpanKind.CLIENT,
        dict(span.attributes or {}),
        [(ev.name, dict(ev.attributes or {})) for ev in events],
        status_error,
        getattr(status, "description", None) if status is not None else None,
        known,
    )
    if memory is not None and redacted:
        memory.remember(trace_id, redacted)
    if not changed and new_status is None:
        return span
    out = copy.copy(span)
    if changed:
        new_events = []
        for i, ev in enumerate(events):
            if i in changed:
                ev = copy.copy(ev)
                ev._attributes = changed[i]
            new_events.append(ev)
        out._events = tuple(new_events)
    if new_status is not None:
        out._status = _Status(_StatusCode.ERROR, new_status)
    return out


_WARNED: Set[str] = set()


def _warn_once(key: str, message: str) -> None:
    if key in _WARNED:
        return
    _WARNED.add(key)
    try:
        _log.warning(message)
    except Exception:
        pass


if _OTEL:

    class NeatRedactingSpanProcessor(_SpanProcessor):  # type: ignore[misc, valid-type]
        """Holds the provider's processors, in their order, and hands each a
        redacted copy of every span at ``on_end``. ``on_start`` passes the live
        span through unchanged."""

        def __init__(self, processors: Sequence[Any] = ()):
            self._processors: Tuple[Any, ...] = tuple(processors)
            self._lock = threading.Lock()
            self.memory = DbErrorMessages()

        def add(self, processor) -> None:
            with self._lock:
                self._processors = self._processors + (processor,)

        @property
        def processors(self) -> Tuple[Any, ...]:
            return self._processors

        def on_start(self, span, parent_context=None):
            try:
                self.memory.started(*_ids(span))
            except Exception:
                pass
            for p in self._processors:
                p.on_start(span, parent_context=parent_context)

        def _on_ending(self, span):
            for p in self._processors:
                hook = getattr(p, "_on_ending", None)
                if callable(hook):
                    hook(span)

        def on_end(self, span):
            try:
                out = redact_readable_span(span, self.memory)
            except Exception:
                # Fail closed: a span that can't be checked is not exported.
                _warn_once("redact-error", "neat-otel: a span could not be checked for database error text and was not exported")
                return
            try:
                for p in self._processors:
                    p.on_end(out)
            finally:
                try:
                    self.memory.ended(*_ids(span))
                except Exception:
                    pass

        def shutdown(self):
            for p in self._processors:
                p.shutdown()

        def force_flush(self, timeout_millis: int = 30000):
            ok = True
            for p in self._processors:
                ok = p.force_flush(timeout_millis) and ok
            return ok

    def install(provider=None) -> Optional[Any]:
        """Put redaction in front of every processor on ``provider`` (the
        global one by default). Returns the redacting processor, or None when
        the switch is off or the provider takes no processors. Idempotent."""
        if not enabled():
            return None
        if provider is None:
            from opentelemetry import trace as _trace

            provider = _trace.get_tracer_provider()
        if not callable(getattr(provider, "add_span_processor", None)):
            return None  # no SDK configured: nothing is exported
        multi = getattr(provider, "_active_span_processor", None)
        existing = getattr(multi, "_neat_redacting", None)
        if existing is not None:
            return existing
        lock = getattr(multi, "_lock", None)
        if not _DATA_OK or multi is None or lock is None or not isinstance(getattr(multi, "_span_processors", None), tuple):
            # Fail closed: NEAT can't stand in front of this provider's export.
            _warn_once(
                "fail-closed",
                "neat-otel: can't place database error redaction in front of this TracerProvider's "
                "exporters, so its span processors are shut down and nothing is exported "
                "(NEAT_OTEL_STRIP_DB_ERRORS=0 exports unredacted)",
            )
            try:
                if multi is not None and callable(getattr(multi, "shutdown", None)):
                    multi.shutdown()
                else:
                    provider.shutdown()
            except Exception:
                pass
            return None
        with lock:
            fan = NeatRedactingSpanProcessor(multi._span_processors)
            multi._span_processors = (fan,)
            original_add = multi.add_span_processor

            def add_span_processor(span_processor):
                if span_processor is fan:
                    return original_add(span_processor)
                fan.add(span_processor)

            multi.add_span_processor = add_span_processor
            multi._neat_redacting = fan
        _watch_other_providers(provider)
        return fan

    def _watch_other_providers(global_provider) -> None:
        """Warn once when the app adds a processor to an SDK provider that
        isn't the global one: NEAT didn't configure it and doesn't change it."""
        try:
            from opentelemetry.sdk.trace import TracerProvider
        except Exception:
            return
        if getattr(TracerProvider.add_span_processor, "__neat_watched__", False):
            return
        original = TracerProvider.add_span_processor

        def add_span_processor(self, span_processor):
            if getattr(getattr(self, "_active_span_processor", None), "_neat_redacting", None) is None:
                _warn_once(
                    "other-provider",
                    "neat-otel: a TracerProvider NEAT didn't configure is exporting spans; "
                    "database error text on its spans is not redacted",
                )
            return original(self, span_processor)

        add_span_processor.__neat_watched__ = True  # type: ignore[attr-defined]
        TracerProvider.add_span_processor = add_span_processor  # type: ignore[method-assign]

else:  # pragma: no cover - OTel not installed

    def install(provider=None):  # type: ignore[misc]
        return None
