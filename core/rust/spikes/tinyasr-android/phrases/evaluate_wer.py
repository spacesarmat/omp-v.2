# -*- coding: utf-8 -*-
"""WER/CER on saved S21 TTS-loop texts (phrases/saved-results.json).

Normalization (same as the keyword scorer and the long10 harness metric):
lowercase, ё -> е, punctuation -> space; CER compares strings with spaces removed.
WER = total word edits / total reference words (corpus level, empty hypothesis
counts as full deletion); CER = total char edits / total reference chars.
"""
import io
import json
import os

from evaluate_keywords import norm_text

HERE = os.path.dirname(os.path.abspath(__file__))


def words(s):
    t = norm_text(s)
    return t.split() if t else []


def chars(s):
    return list(norm_text(s).replace(" ", ""))


def edit_distance(a, b):
    n, m = len(a), len(b)
    prev = list(range(m + 1))
    for i in range(1, n + 1):
        cur = [i] + [0] * m
        ai = a[i - 1]
        for j in range(1, m + 1):
            cost = 0 if ai == b[j - 1] else 1
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
        prev = cur
    return prev[m]


def main():
    with io.open(os.path.join(HERE, "test-phrases.json"), encoding="utf-8") as f:
        phrases = json.load(f)
    with io.open(os.path.join(HERE, "saved-results.json"), encoding="utf-8") as f:
        saved = json.load(f)

    for run in saved["runs"]:
        order = []
        for key in run["order"]:
            for ph in phrases[key]:
                order.append((key, ph["text"]))
        texts = run["texts"]
        assert len(order) == len(texts), (run["id"], len(order), len(texts))

        groups = {}
        for (cat, ref), hyp in zip(order, texts):
            g = groups.setdefault(cat, {"ref_w": 0, "ed_w": 0, "ref_c": 0, "ed_c": 0,
                                        "phrases": 0, "empty": 0, "wer_sum": 0.0,
                                        "cer_sum": 0.0})
            rw, hw = words(ref), words(hyp)
            rc, hc = chars(ref), chars(hyp)
            ew = edit_distance(rw, hw)
            ec = edit_distance(rc, hc)
            g["phrases"] += 1
            if not hw:
                g["empty"] += 1
            g["ref_w"] += len(rw)
            g["ed_w"] += ew
            g["ref_c"] += len(rc)
            g["ed_c"] += ec
            g["wer_sum"] += ew / len(rw) if rw else 0.0
            g["cer_sum"] += ec / len(rc) if rc else 0.0

        print("== %s (%s, %s)" % (run["id"], run["lang"], run["source"]))
        tot = {"ref_w": 0, "ed_w": 0, "ref_c": 0, "ed_c": 0, "phrases": 0,
               "empty": 0, "wer_sum": 0.0, "cer_sum": 0.0}
        for cat in run["order"]:
            g = groups[cat]
            for k in tot:
                tot[k] += g[k]
            print("  %-6s n=%2d empty=%d WER=%.3f CER=%.3f (mean phrase WER=%.3f CER=%.3f)"
                  % (cat, g["phrases"], g["empty"],
                     g["ed_w"] / g["ref_w"], g["ed_c"] / g["ref_c"],
                     g["wer_sum"] / g["phrases"], g["cer_sum"] / g["phrases"]))
        print("  %-6s n=%2d empty=%d WER=%.3f CER=%.3f (mean phrase WER=%.3f CER=%.3f)"
              % ("TOTAL", tot["phrases"], tot["empty"],
                 tot["ed_w"] / tot["ref_w"], tot["ed_c"] / tot["ref_c"],
                 tot["wer_sum"] / tot["phrases"], tot["cer_sum"] / tot["phrases"]))


if __name__ == "__main__":
    main()
