"""pytest plugin (`-p v2_pytest_report`): one JSON line per phase report, written to $V2_PYTEST_OUT."""

import json
import os


def pytest_runtest_logreport(report):
    row = {
        "nodeid": report.nodeid,
        "when": report.when,
        "outcome": report.outcome,
        "xfail": hasattr(report, "wasxfail"),
        "sub": type(report).__name__ != "TestReport",
        "detail": str(report.longrepr)[-500:] if report.failed else "",
    }
    with open(os.environ["V2_PYTEST_OUT"], "a", encoding="utf-8") as out:
        out.write(json.dumps(row) + "\n")
