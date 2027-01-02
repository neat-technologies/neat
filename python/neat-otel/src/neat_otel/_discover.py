"""Find the local NEAT daemon and point the trace exporter at it.

Python's twin of ``@neat.is/otel-node``'s ``applyNeatEnv``
(packages/otel-node/src/env.ts): when no OTLP endpoint is set, walk up from
the working directory (at most 8 levels) to the nearest
``neat-out/daemon.json`` and send traces to
``http://localhost:<ports.otlp>/projects/<project>/v1/traces``.

When this runs matters. ``opentelemetry-instrument`` configures the exporter
inside the app process, in ``_load_configurators()``, which comes before every
instrumentor hook, ``opentelemetry_post_instrument`` included
(opentelemetry/instrumentation/auto_instrumentation/__init__.py ``_initialize``:
``distro.configure()``, then ``_load_configurators()``, then
``_load_instrumentors()``, which runs pre_instrument, the instrumentors and
post_instrument). So neat-otel's post_instrument hook is too late to change the
endpoint. The launcher itself, ``opentelemetry-instrument``'s ``run()``, loads
every ``opentelemetry_environment_variables`` entry point before it ``execl``s
the app, and the app inherits the launcher's environment. neat-otel registers
this module in that group, so importing it sets the variables the app's
configurator then reads. Only the launcher loads that group, so discovery
itself runs once, under ``opentelemetry-instrument``, the app's own start
command. The variables it sets are inherited by everything the app starts.

That is not the only thing a child inherits: the launcher puts its
``sitecustomize`` directory on ``PYTHONPATH``, so every Python process the app
starts runs the SDK too (a reloader or worker, and also a Python tool the app
shells out to, such as alembic or ``python -m pip``), and exports to the
endpoint set here.

When nothing names the service (``OTEL_SERVICE_NAME``, a ``service.name`` in
``OTEL_RESOURCE_ATTRIBUTES``, the launcher's ``--service_name``), the name
comes from the nearest ``.neat/services.json``, which ``neat init`` writes with
the name static extraction gave each service directory, so the spans land on
that service's node.

Nothing here raises: a fault leaves the SDK on its own defaults.

No module-level name here may start with ``OTEL_``: the launcher turns every
such attribute of a module in that group into a command-line option.
"""

from __future__ import annotations

import json
import os
import re
import sys
from typing import Iterable, MutableMapping, Optional
from urllib.parse import quote

_MAX_LEVELS = 8

# The OTLP protocol neat-otel picks for traces. The SDK configurator maps only
# "grpc" and "http/protobuf" to an exporter (opentelemetry/sdk/_configuration
# ``_EXPORTER_BY_OTLP_PROTOCOL``), and the daemon accepts protobuf on its
# OTLP/HTTP route (packages/core/src/otel.ts), so it is http/protobuf.
_TRACES_PROTOCOL = "http/protobuf"

_K_ENDPOINT = "OTEL_EXPORTER_OTLP_ENDPOINT"
_K_TRACES_ENDPOINT = "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"
_K_TRACES_PROTOCOL = "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL"
_K_HEADERS = "OTEL_EXPORTER_OTLP_HEADERS"
_K_TRACES_HEADERS = "OTEL_EXPORTER_OTLP_TRACES_HEADERS"
_K_LOGS_EXPORTER = "OTEL_LOGS_EXPORTER"
_K_SERVICE_NAME = "OTEL_SERVICE_NAME"
_K_RESOURCE_ATTRIBUTES = "OTEL_RESOURCE_ATTRIBUTES"
_K_METRICS_EXPORTER = "OTEL_METRICS_EXPORTER"


def endpoint_from_daemon_record(cwd: str, fallback_project: Optional[str] = None) -> Optional[str]:
    """The project-scoped traces URL of the nearest ``neat-out/daemon.json``
    at or above ``cwd``, or None when there is none within 8 levels."""
    directory = os.path.abspath(cwd)
    for _ in range(_MAX_LEVELS):
        try:
            with open(os.path.join(directory, "neat-out", "daemon.json"), encoding="utf-8") as fh:
                record = json.load(fh)
            ports = record.get("ports") if isinstance(record, dict) else None
            port = ports.get("otlp") if isinstance(ports, dict) else None
            if isinstance(port, int) and not isinstance(port, bool):
                project = record.get("project")
                if not (isinstance(project, str) and project):
                    project = fallback_project
                if project:
                    return f"http://localhost:{port}/projects/{project}/v1/traces"
                return f"http://localhost:{port}/v1/traces"
        except Exception:
            pass  # no record here, or an unreadable one: keep walking
        parent = os.path.dirname(directory)
        if parent == directory:
            break
        directory = parent
    return None


def service_name_from_map(cwd: str) -> Optional[str]:
    """The service name ``neat init`` recorded for the directory the app runs
    in: the nearest ``.neat/services.json`` at or above ``cwd`` (at most 8
    levels) maps each service's directory, relative to the project root
    (``.`` for the root), to the name static extraction gave it. The deepest
    key that contains ``cwd`` wins, so spans land on that service's node."""
    start = os.path.abspath(cwd)
    directory = start
    for _ in range(_MAX_LEVELS):
        try:
            with open(os.path.join(directory, ".neat", "services.json"), encoding="utf-8") as fh:
                mapping = json.load(fh)
        except Exception:
            mapping = None
        if isinstance(mapping, dict):
            rel = os.path.relpath(start, directory).replace(os.sep, "/")
            best = None  # (depth, name)
            for key, entry in mapping.items():
                # `{"name": ...}` (other installers add their own fields,
                # ignored here); a bare string is the older form.
                name = entry.get("name") if isinstance(entry, dict) else entry
                if not (isinstance(key, str) and isinstance(name, str) and name):
                    continue
                k = key.strip("/")
                if k in ("", "."):
                    depth = 0
                elif rel == k or rel.startswith(k + "/"):
                    depth = len(k.split("/"))
                else:
                    continue
                if best is None or depth > best[0]:
                    best = (depth, name)
            return best[1] if best else None
        parent = os.path.dirname(directory)
        if parent == directory:
            break
        directory = parent
    return None


def _names_service(given: MutableMapping[str, str]) -> bool:
    if given.get(_K_SERVICE_NAME):
        return True
    for part in (given.get(_K_RESOURCE_ATTRIBUTES) or "").split(","):
        if part.split("=", 1)[0].strip() == "service.name":
            return True
    return False


def _cli_settings(argv: Iterable[str]) -> dict:
    """The OTel variables set as ``opentelemetry-instrument`` options, which the
    launcher writes to the environment only after this module has run.
    ``--exporter_otlp_endpoint X`` stands for ``OTEL_EXPORTER_OTLP_ENDPOINT``."""
    out = {}
    args = list(argv)
    i = 0
    while i < len(args) and args[i].startswith("--"):
        token = args[i][2:]
        if "=" in token:
            name, value = token.split("=", 1)
            i += 1
        else:
            name = token
            value = args[i + 1] if i + 1 < len(args) else ""
            i += 2
        out["OTEL_" + name.upper()] = value
    return out


def platform_environment(env: MutableMapping[str, str]) -> Optional[str]:
    """The environment the hosting platform reports, only when the app is proven
    to run there (sdk-install.md, The environment from the platform, #2657).

    Both platforms' CLIs load these variables on a laptop, so each needs a
    variable only a running deployment has. None when there is no platform, no
    proof or no name: never production by default."""

    def is_set(key: str) -> bool:
        return bool((env.get(key) or "").strip())

    name: Optional[str] = None
    if is_set("VERCEL_DEPLOYMENT_ID") and is_set("VERCEL_REGION"):
        name = env.get("VERCEL_TARGET_ENV") if is_set("VERCEL_TARGET_ENV") else env.get("VERCEL_ENV")
    elif is_set("RAILWAY_DEPLOYMENT_ID") or is_set("RAILWAY_REPLICA_ID"):
        name = env.get("RAILWAY_ENVIRONMENT_NAME")
    name = (name or "").strip()
    return name or None


_ENV_LABEL = re.compile(r"(?:^|,)\s*deployment\.environment(?:\.name)?\s*=")


def apply_neat_env(
    env: Optional[MutableMapping[str, str]] = None,
    cwd: Optional[str] = None,
    argv: Optional[Iterable[str]] = None,
) -> None:
    """Set the trace exporter's endpoint, protocol and bearer for NEAT, leaving
    anything the user already set alone.

    Precedence matches otel-node: an endpoint the user set wins (a platform or
    collector owns the target); then the project daemon's own record; then the
    canonical 4318 route for the project ``NEAT_PROJECT`` names.
    """
    try:
        env = os.environ if env is None else env
        cwd = os.getcwd() if cwd is None else cwd
        given = dict(env)
        given.update(_cli_settings(sys.argv[1:] if argv is None else argv))

        token = env.get("NEAT_OTEL_TOKEN")
        if token and not given.get(_K_HEADERS) and not given.get(_K_TRACES_HEADERS):
            # URL-encoded per the OTLP exporter spec; the exporter unquotes it.
            env[_K_HEADERS] = "Authorization=Bearer%20" + quote(token, safe="")
        # NEAT reads traces only. Left unset, opentelemetry-distro turns on OTLP
        # logs and metrics exporters that post to localhost:4317 (its _configure
        # setdefaults), which nothing serves.
        if not given.get(_K_LOGS_EXPORTER):
            env[_K_LOGS_EXPORTER] = "none"
        if not given.get(_K_METRICS_EXPORTER):
            env[_K_METRICS_EXPORTER] = "none"
        # The name extraction gave this service, when nothing names it: the
        # start path usually does, and an explicit setting always wins.
        if not _names_service(given):
            name = service_name_from_map(cwd)
            if name:
                env[_K_SERVICE_NAME] = name
        # The platform's environment, when it is proven to run there (#2657). A
        # label the customer set, in the environment or on the command line, wins.
        attrs = given.get(_K_RESOURCE_ATTRIBUTES) or ""
        if not _ENV_LABEL.search(attrs):
            platform = platform_environment(env)
            if platform:
                pair = "deployment.environment.name=" + quote(platform, safe="")
                env[_K_RESOURCE_ATTRIBUTES] = (attrs.rstrip().rstrip(",") + "," + pair) if attrs.strip() else pair

        if given.get(_K_TRACES_ENDPOINT) or given.get(_K_ENDPOINT):
            return
        project = env.get("NEAT_PROJECT") or None
        resolved = endpoint_from_daemon_record(cwd, project)
        if resolved is None and project:
            resolved = f"http://localhost:4318/projects/{project}/v1/traces"
        if resolved is None:
            return
        env[_K_TRACES_ENDPOINT] = resolved
        if not given.get(_K_TRACES_PROTOCOL):
            env[_K_TRACES_PROTOCOL] = _TRACES_PROTOCOL
        # On macOS, the HTTP exporter's proxy lookup goes through the system
        # configuration framework, and a pre-fork server (gunicorn) that forks
        # while that lookup is in flight has its workers killed by the
        # Objective-C fork-safety check before they serve a span. The daemon is
        # on localhost, which is never proxied, so naming it in no_proxy lets
        # requests skip the lookup. Set only when the user set neither spelling.
        if sys.platform == "darwin" and "no_proxy" not in env and "NO_PROXY" not in env:
            env["no_proxy"] = "localhost,127.0.0.1"
    except Exception:
        pass  # never fail the launch


# Loaded by opentelemetry-instrument's launcher (see the module docstring).
# NEAT_OTEL_DISCOVERY_DISABLED=1 turns it off.
if os.environ.get("NEAT_OTEL_DISCOVERY_DISABLED", "") != "1":
    apply_neat_env()
