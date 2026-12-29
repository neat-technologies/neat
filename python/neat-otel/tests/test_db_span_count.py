"""The DB span set NEAT installs for a SQLAlchemy app (ADR-322): -sqlalchemy
without the driver's instrumentation, so one query is one DB CLIENT span."""

import os
import shutil
import subprocess
import sys
from importlib.metadata import PackageNotFoundError, version

import pytest


def _installed(dist):
    try:
        version(dist)
        return True
    except PackageNotFoundError:
        return False


@pytest.mark.skipif(
    not _installed("opentelemetry-instrumentation-sqlalchemy") or _installed("opentelemetry-instrumentation-sqlite3"),
    reason="needs -sqlalchemy installed without -sqlite3, the set NEAT installs",
)
def test_one_query_is_one_db_client_span(tmp_path):
    launcher = shutil.which("opentelemetry-instrument") or os.path.join(
        os.path.dirname(sys.executable), "opentelemetry-instrument"
    )
    (tmp_path / "q.py").write_text(
        "from sqlalchemy import create_engine, text\n"
        "e = create_engine('sqlite://')\n"
        "with e.connect() as c:\n"
        "    c.execute(text('select 42'))\n"
    )
    env = {k: v for k, v in os.environ.items() if not k.startswith("OTEL_")}
    env.update(
        OTEL_TRACES_EXPORTER="console",
        OTEL_METRICS_EXPORTER="none",
        OTEL_LOGS_EXPORTER="none",
        NEAT_OTEL_DISCOVERY_DISABLED="1",
    )
    out = subprocess.run(
        [launcher, sys.executable, "q.py"], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=60
    )
    assert out.returncode == 0, out.stderr
    text = out.stdout + out.stderr
    assert text.count('"db.statement": "select 42"') == 1
    assert '"db.system": "sqlite"' in text
