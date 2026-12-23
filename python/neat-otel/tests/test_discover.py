"""Endpoint discovery: with no OTLP endpoint set, the launcher finds the
project's daemon from ``neat-out/daemon.json`` (the same walk-up rule as
otel-node's env.ts) before the app's exporter is configured."""

import json
import os
import shutil
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from importlib.metadata import entry_points

import pytest

from neat_otel import _discover
from neat_otel._discover import apply_neat_env, endpoint_from_daemon_record, service_name_from_map


def _record(root, port=4319, project="shop"):
    out = root / "neat-out"
    out.mkdir(parents=True, exist_ok=True)
    rec = {"ports": {"otlp": port}}
    if project is not None:
        rec["project"] = project
    (out / "daemon.json").write_text(json.dumps(rec))


def test_entry_point_is_in_the_launchers_group():
    found = entry_points()
    group = "opentelemetry_environment_variables"
    eps = found.select(group=group) if hasattr(found, "select") else found.get(group, [])
    assert {ep.value for ep in eps if ep.name == "neat"} == {"neat_otel._discover"}


def test_module_adds_no_launcher_options():
    # The launcher turns every OTEL_* attribute of a module in this group into a
    # command-line option; this module must add none.
    assert [a for a in dir(_discover) if a.startswith("OTEL_")] == []


def test_walks_up_to_the_nearest_record(tmp_path):
    _record(tmp_path, port=4321, project="shop")
    deep = tmp_path / "a" / "b" / "c"
    deep.mkdir(parents=True)
    assert endpoint_from_daemon_record(str(deep)) == "http://localhost:4321/projects/shop/v1/traces"


def test_stops_after_eight_levels(tmp_path):
    _record(tmp_path)
    seven = tmp_path.joinpath(*["d"] * 7)
    eight = tmp_path.joinpath(*["d"] * 8)
    eight.mkdir(parents=True)
    assert endpoint_from_daemon_record(str(seven)) is not None
    assert endpoint_from_daemon_record(str(eight)) is None


def test_record_without_project_uses_fallback_then_bare_route(tmp_path):
    _record(tmp_path, port=4400, project=None)
    assert endpoint_from_daemon_record(str(tmp_path), "api") == "http://localhost:4400/projects/api/v1/traces"
    assert endpoint_from_daemon_record(str(tmp_path)) == "http://localhost:4400/v1/traces"


def test_unreadable_record_is_skipped(tmp_path):
    _record(tmp_path, port=4500)
    child = tmp_path / "svc"
    (child / "neat-out").mkdir(parents=True)
    (child / "neat-out" / "daemon.json").write_text("{not json")
    assert endpoint_from_daemon_record(str(child)) == "http://localhost:4500/projects/shop/v1/traces"


def test_sets_traces_endpoint_and_protocol(tmp_path):
    _record(tmp_path, port=4322)
    env = {}
    apply_neat_env(env, str(tmp_path), [])
    assert env["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"] == "http://localhost:4322/projects/shop/v1/traces"
    assert env["OTEL_EXPORTER_OTLP_TRACES_PROTOCOL"] == "http/protobuf"
    assert env["OTEL_LOGS_EXPORTER"] == "none"
    assert env["OTEL_METRICS_EXPORTER"] == "none"
    assert "OTEL_EXPORTER_OTLP_HEADERS" not in env


@pytest.mark.parametrize("key", ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"])
def test_an_endpoint_the_user_set_wins(tmp_path, key):
    _record(tmp_path)
    env = {key: "https://collector.example:4318"}
    apply_neat_env(env, str(tmp_path), [])
    assert env == {
        key: "https://collector.example:4318",
        "OTEL_LOGS_EXPORTER": "none",
        "OTEL_METRICS_EXPORTER": "none",
    }


def test_a_launcher_option_counts_as_set(tmp_path):
    # `opentelemetry-instrument --exporter_otlp_endpoint X app` writes X to the
    # environment only after this module ran.
    _record(tmp_path)
    for argv in (
        ["--exporter_otlp_endpoint", "http://c:4318", "python", "app.py"],
        ["--exporter_otlp_traces_endpoint=http://c:4318", "python", "app.py"],
    ):
        env = {}
        apply_neat_env(env, str(tmp_path), argv)
        assert "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT" not in env
    # Options after the app's command belong to the app.
    env = {}
    apply_neat_env(env, str(tmp_path), ["python", "app.py", "--exporter_otlp_endpoint", "x"])
    assert env["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"].endswith("/projects/shop/v1/traces")


def test_user_protocol_and_exporters_are_kept(tmp_path):
    _record(tmp_path)
    env = {
        "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL": "grpc",
        "OTEL_LOGS_EXPORTER": "console",
        "OTEL_METRICS_EXPORTER": "otlp",
    }
    apply_neat_env(env, str(tmp_path), [])
    assert env["OTEL_EXPORTER_OTLP_TRACES_PROTOCOL"] == "grpc"
    assert env["OTEL_LOGS_EXPORTER"] == "console"
    assert env["OTEL_METRICS_EXPORTER"] == "otlp"


def test_neat_project_without_a_record_uses_4318(tmp_path):
    env = {"NEAT_PROJECT": "billing"}
    apply_neat_env(env, str(tmp_path), [])
    assert env["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"] == "http://localhost:4318/projects/billing/v1/traces"


def test_nothing_found_sets_no_endpoint(tmp_path):
    env = {}
    apply_neat_env(env, str(tmp_path), [])
    assert "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT" not in env
    assert "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL" not in env


def test_token_becomes_a_bearer_header(tmp_path):
    env = {"NEAT_OTEL_TOKEN": "t0k/en+="}
    apply_neat_env(env, str(tmp_path), [])
    assert env["OTEL_EXPORTER_OTLP_HEADERS"] == "Authorization=Bearer%20t0k%2Fen%2B%3D"
    from opentelemetry.util.re import parse_env_headers

    assert parse_env_headers(env["OTEL_EXPORTER_OTLP_HEADERS"], liberal=True) == {
        "authorization": "Bearer t0k/en+="
    }


@pytest.mark.parametrize("key", ["OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_TRACES_HEADERS"])
def test_headers_the_user_set_win(tmp_path, key):
    env = {"NEAT_OTEL_TOKEN": "t", key: "x-api-key=1"}
    apply_neat_env(env, str(tmp_path), [])
    assert env[key] == "x-api-key=1"
    assert len([k for k in env if k.endswith("HEADERS")]) == 1


def _names(root, mapping):
    (root / ".neat").mkdir(parents=True, exist_ok=True)
    (root / ".neat" / "services.json").write_text(json.dumps(mapping))


def test_service_name_comes_from_the_deepest_key_containing_cwd(tmp_path):
    _names(
        tmp_path,
        {
            ".": {"name": "monorepo"},
            "services/api": {"name": "api", "instrumentations": ["x#Y"], "nxProject": "api"},
            "services/api/worker": {"name": "api-worker"},
        },
    )
    (tmp_path / "services" / "api" / "worker" / "jobs").mkdir(parents=True)
    (tmp_path / "services" / "web").mkdir(parents=True)
    assert service_name_from_map(str(tmp_path / "services" / "api")) == "api"
    assert service_name_from_map(str(tmp_path / "services" / "api" / "worker" / "jobs")) == "api-worker"
    assert service_name_from_map(str(tmp_path / "services" / "web")) == "monorepo"
    assert service_name_from_map(str(tmp_path)) == "monorepo"


def test_the_older_string_form_still_reads(tmp_path):
    _names(tmp_path, {".": "monorepo", "services/api": "api"})
    (tmp_path / "services" / "api").mkdir(parents=True)
    assert service_name_from_map(str(tmp_path / "services" / "api")) == "api"


def test_an_entry_without_a_name_is_skipped(tmp_path):
    _names(tmp_path, {".": {"name": "monorepo"}, "services/api": {"nxProject": "api"}})
    (tmp_path / "services" / "api").mkdir(parents=True)
    assert service_name_from_map(str(tmp_path / "services" / "api")) == "monorepo"


def test_service_name_needs_a_containing_key(tmp_path):
    _names(tmp_path, {"services/api": {"name": "api"}})
    (tmp_path / "services" / "apiv2").mkdir(parents=True)
    assert service_name_from_map(str(tmp_path / "services" / "apiv2")) is None
    assert service_name_from_map(str(tmp_path / "elsewhere")) is None


def test_service_name_is_set_only_when_nothing_names_the_service(tmp_path):
    _names(tmp_path, {".": {"name": "shop"}})
    env = {}
    apply_neat_env(env, str(tmp_path), [])
    assert env["OTEL_SERVICE_NAME"] == "shop"
    for given, argv in (
        ({"OTEL_SERVICE_NAME": "mine"}, []),
        ({"OTEL_RESOURCE_ATTRIBUTES": "deployment.environment=prod, service.name=mine"}, []),
        ({}, ["--service_name", "mine", "python", "app.py"]),
    ):
        env = dict(given)
        apply_neat_env(env, str(tmp_path), argv)
        assert env.get("OTEL_SERVICE_NAME") in (None, "mine")
        assert env.get("OTEL_SERVICE_NAME") != "shop"


def test_macos_skips_the_proxy_lookup_for_localhost(tmp_path, monkeypatch):
    # gunicorn workers forked mid-lookup are killed by macOS's fork-safety check.
    _record(tmp_path)
    monkeypatch.setattr(sys, "platform", "darwin")
    env = {}
    apply_neat_env(env, str(tmp_path), [])
    assert env["no_proxy"] == "localhost,127.0.0.1"
    env = {"NO_PROXY": "corp.example"}
    apply_neat_env(env, str(tmp_path), [])
    assert "no_proxy" not in env and env["NO_PROXY"] == "corp.example"
    monkeypatch.setattr(sys, "platform", "linux")
    env = {}
    apply_neat_env(env, str(tmp_path), [])
    assert "no_proxy" not in env


class _Capture(BaseHTTPRequestHandler):
    posts = []

    def do_POST(self):  # noqa: N802
        body = self.rfile.read(int(self.headers.get("content-length", "0")))
        _Capture.posts.append(
            (self.path, self.headers.get("content-type"), self.headers.get("authorization"), body)
        )
        self.send_response(200)
        self.send_header("content-type", "application/x-protobuf")
        self.end_headers()

    def log_message(self, *args):
        pass


@pytest.mark.skipif(shutil.which("opentelemetry-instrument") is None and not os.path.exists(
    os.path.join(os.path.dirname(sys.executable), "opentelemetry-instrument")
), reason="opentelemetry-instrument not installed")
def test_opentelemetry_instrument_sends_to_the_discovered_daemon(tmp_path):
    """End to end: an app under `opentelemetry-instrument`, with no OTel
    variable set, exports its span to the route its daemon.json names."""
    server = HTTPServer(("127.0.0.1", 0), _Capture)
    _Capture.posts = []
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        _record(tmp_path, port=server.server_address[1], project="shop")
        _names(tmp_path, {".": {"name": "root-svc"}, "services/api": {"name": "api-svc"}})
        app_dir = tmp_path / "services" / "api"
        app_dir.mkdir(parents=True)
        (app_dir / "app.py").write_text(
            "from opentelemetry import trace\n"
            "from opentelemetry.trace import SpanKind\n"
            "with trace.get_tracer('app').start_as_current_span('outbound', kind=SpanKind.CLIENT):\n"
            "    pass\n"
            "trace.get_tracer_provider().shutdown()\n"
        )
        env = {k: v for k, v in os.environ.items() if not k.startswith("OTEL_")}
        env["NEAT_OTEL_TOKEN"] = "secret"
        launcher = shutil.which("opentelemetry-instrument") or os.path.join(
            os.path.dirname(sys.executable), "opentelemetry-instrument"
        )
        done = subprocess.run(
            [launcher, sys.executable, "app.py"],
            cwd=app_dir,
            env=env,
            capture_output=True,
            text=True,
            timeout=60,
        )
        assert done.returncode == 0, done.stderr
        assert _Capture.posts, done.stderr
        route, ctype, auth, body = _Capture.posts[0]
        assert route == "/projects/shop/v1/traces"
        assert ctype == "application/x-protobuf"
        assert auth == "Bearer secret"
        assert b"outbound" in body
        # The name extraction gave the service, from .neat/services.json.
        assert b"api-svc" in body
        # code.* stamped by the post_instrument hook still rides along.
        assert b"code.file.path" in body
        # No logs or metrics exporter posted anywhere.
        assert {p[0] for p in _Capture.posts} == {"/projects/shop/v1/traces"}
    finally:
        server.shutdown()
