"""neat-otel's database error types must equal the python section of the data
ingest reads (packages/types/src/redact/db-error-types.json), so the preload
and the daemon redact the same errors (otel-ingest.md, #2393)."""

import json
import os
import re

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
OURS = os.path.join(HERE, "..", "src", "neat_otel", "db_error_types.json")
INGEST = os.path.join(HERE, "..", "..", "..", "packages", "types", "src", "redact", "db-error-types.json")


def _ours():
    with open(OURS, encoding="utf-8") as f:
        return json.load(f)


def test_every_entry_lists_what_it_was_captured_from():
    data = _ours()
    for entry in data["modules"] + data["classes"]:
        assert entry.get("seen"), entry
    for code in data["codes"]:
        re.compile(code["pattern"])


def test_matches_the_python_section_ingest_reads():
    if not os.path.exists(INGEST):
        pytest.skip(
            "packages/types/src/redact/db-error-types.json is not in this checkout "
            "(it lands with the ingest redaction, #2384); nothing to compare yet"
        )
    with open(INGEST, encoding="utf-8") as f:
        ingest = json.load(f)
    ours = _ours()
    py = ingest["python"]
    assert sorted(m["prefix"] for m in ours["modules"]) == sorted(m["prefix"] for m in py.get("modules", []))
    assert sorted(c["name"] for c in ours["classes"]) == sorted(c["name"] for c in py.get("classes", []))
    node_codes = {c["pattern"] for c in ingest.get("node", {}).get("codes", [])}
    for c in ours["codes"]:
        assert c["pattern"] in node_codes
