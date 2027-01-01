# -*- coding: utf-8 -*-
"""Score live human-voice results (phrases/live-failed-results.json) under the
refined keyword rules from evaluate_keywords.py."""
import io
import json
import os

from evaluate_keywords import keyword_matches_all

HERE = os.path.dirname(os.path.abspath(__file__))


def main():
    with io.open(os.path.join(HERE, "live-failed-results.json"), encoding="utf-8") as f:
        data = json.load(f)
    for run in data["runs"]:
        total = 0
        passed = 0
        empty = 0
        print("== %s" % run["id"])
        for idx, item in enumerate(run["texts"], 1):
            for rep, hyp in enumerate(item["final"], 1):
                total += 1
                is_empty = hyp.strip() == ""
                if is_empty:
                    empty += 1
                ok = (not is_empty) and keyword_matches_all(item["keywords"], hyp)
                if ok:
                    passed += 1
                print("  #%d rep%d empty=%s kw=%s ref=%r hyp=%r"
                      % (idx, rep, is_empty, ok,
                         item["text"], hyp))
        print("  TOTAL=%d empty=%d keywordPass=%d (%.0f%%)"
              % (total, empty, passed, 100.0 * passed / total if total else 0.0))


if __name__ == "__main__":
    main()
