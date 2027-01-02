"""Shared harness for the Python graders (T3/T4): `from judge import check, finish`.

Results are appended to $V2_JUDGE_OUT as JSON lines instead of stdout, so output printed by the
code under test cannot corrupt them and a killed run still keeps the checks that completed.
"""

import json
import os
import sys
import traceback

_checks = []


def check(group, regression=False):
	def register(fn):
		_checks.append((group, regression, fn))
		return fn

	return register


def finish():
	with open(os.environ["V2_JUDGE_OUT"], "w", encoding="utf-8") as out:

		def emit(row):
			out.write(json.dumps(row, ensure_ascii=False) + "\n")
			out.flush()

		emit({"plan": [{"group": g, "name": fn.__name__, "regression": r} for g, r, fn in _checks]})
		for group, regression, fn in _checks:
			row = {"group": group, "name": fn.__name__, "ok": False, "regression": regression}
			try:
				fn()
				row["ok"] = True
			except BaseException as exc:
				row["detail"] = "".join(traceback.format_exception_only(type(exc), exc)).strip()[-800:]
			emit(row)
	sys.exit(0)
