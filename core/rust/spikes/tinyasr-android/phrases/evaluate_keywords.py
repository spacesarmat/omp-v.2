# -*- coding: utf-8 -*-
"""Re-score saved S21 TTS-loop texts under refined keyword rules (draft).

Rules (proposal for owner approval):
1. Basic: lowercase, ё -> е, punctuation -> space.
2. Numbers: number words (RU and EN, 1-10, cardinal and ordinal) and digits
   become the same token '#N' (part 2 == part two == часть вторая).
3. Word forms: light stemmer: RU strips common endings (including -ени, -ения,
   -ости, -ая, -ой, ...); EN strips -ies -> -y, -ing, -ed, -es, -s, -e.
   Double consonants collapse to one (Форрест == Форест, Гарри == Хари).
4. Spelling variants: Latin keywords also match their Cyrillic transliteration
   (matrix -> матрикс, harry -> хари/гари, film -> филм); Cyrillic keywords
   also match a Latin transliteration (not needed for current runs).
5. A keyword is matched if any token of the hypothesis matches its stem.
   A phrase passes if ALL its keywords match and the final text is not empty.
"""
import json, re, sys, os

HERE = os.path.dirname(os.path.abspath(__file__))

RU_NUM = {
    "один": "1", "одна": "1", "одно": "1", "первый": "1", "первая": "1", "первое": "1", "первые": "1",
    "два": "2", "две": "2", "второй": "2", "вторая": "2", "второе": "2", "вторые": "2",
    "три": "3", "третий": "3", "третья": "3", "третье": "3",
    "четыре": "4", "четвёртый": "4", "четвертый": "4", "четвёртая": "4", "четвертая": "4",
    "пять": "5", "пятый": "5", "пятая": "5", "шесть": "6", "шестой": "6", "шестая": "6",
    "семь": "7", "седьмой": "7", "седьмая": "7", "восемь": "8", "восьмой": "8", "восьмая": "8",
    "девять": "9", "девятый": "9", "девятая": "9", "десять": "10", "десятый": "10", "десятая": "10",
}
EN_NUM = {
    "zero": "0", "one": "1", "first": "1", "two": "2", "second": "2", "three": "3", "third": "3",
    "four": "4", "fourth": "4", "five": "5", "fifth": "5", "six": "6", "sixth": "6",
    "seven": "7", "seventh": "7", "eight": "8", "eighth": "8", "nine": "9", "ninth": "9",
    "ten": "10", "tenth": "10",
}

RU_ENDINGS = [
    "иями", "ями", "ами", "ого", "его", "ому", "ему", "ыми", "ими", "ения", "ение", "ении",
    "ению", "ения", "остью", "ости", "ость", "ой", "ей", "ий", "ый", "ая", "яя", "ое", "ее",
    "ые", "ие", "ую", "юю", "ов", "ев", "ам", "ям", "ах", "ях", "ом", "ем", "ия", "ья", "ию",
    "ью", "ени", "и", "ы", "а", "я", "о", "е", "у", "ю", "ь",
]
EN_ENDINGS = ["ies", "ing", "ed", "es", "s", "e"]

TRANS = [
    ("shch", "щ"), ("sch", "щ"), ("sh", "ш"), ("ch", "ч"), ("zh", "ж"), ("kh", "х"),
    ("ts", "ц"), ("ya", "я"), ("yu", "ю"), ("yo", "е"), ("je", "е"), ("ja", "я"), ("ju", "ю"),
    ("a", "а"), ("b", "б"), ("c", "к"), ("d", "д"), ("e", "е"), ("f", "ф"), ("g", "г"),
    ("h", "х"), ("i", "и"), ("j", "дж"), ("k", "к"), ("l", "л"), ("m", "м"), ("n", "н"),
    ("o", "о"), ("p", "п"), ("q", "к"), ("r", "р"), ("s", "с"), ("t", "т"), ("u", "у"),
    ("v", "в"), ("w", "в"), ("x", "кс"), ("y", "и"), ("z", "з"),
]


def translit_latin_to_cyr(s):
    out = []
    i = 0
    s = s.lower()
    while i < len(s):
        for a, b in TRANS:
            if s.startswith(a, i):
                out.append(b)
                i += len(a)
                break
        else:
            out.append(s[i])
            i += 1
    return "".join(out)


def stem_ru(w):
    for e in RU_ENDINGS:
        if len(w) - len(e) >= 3 and w.endswith(e):
            w = w[:-len(e)]
            break
    return w


def stem_en(w):
    if len(w) > 4 and w.endswith("ies"):
        w = w[:-3] + "y"
    else:
        for e in EN_ENDINGS:
            if len(w) - len(e) >= 3 and w.endswith(e):
                w = w[:-len(e)]
                break
    return w


def collapse_double(w):
    return re.sub(r"(.)\1+", r"\1", w)


def has_cyr(s):
    return re.search(r"[а-я]", s) is not None


def norm_text(s):
    """Shared normalization: lowercase, ё -> е, punctuation -> space."""
    s = s.lower().replace("ё", "е")
    return re.sub(r"[^a-zа-я0-9]+", " ", s).strip()


def tokens(text):
    t = norm_text(text)
    out = []
    for w in t.split():
        if w.isdigit():
            out.append("#" + str(int(w)))
            continue
        if w in RU_NUM:
            out.append("#" + RU_NUM[w])
            continue
        if w in EN_NUM:
            out.append("#" + EN_NUM[w])
            continue
        out.append(w)
    return out


def variants(word):
    """All comparison keys for one token (stems, transliterations)."""
    res = set()

    def add(w):
        if not w or w.startswith("#"):
            res.add(w)
            return
        cyr = has_cyr(w)
        st = stem_ru(w) if cyr else stem_en(w)
        res.add(collapse_double(st))

    add(word)
    if re.search(r"[a-z]", word) and word not in ("#",):
        cyr = translit_latin_to_cyr(word)
        add(cyr)
        alt = cyr.replace("х", "г", 1)  # Harry -> Гарри as an accepted variant
        if alt != cyr:
            add(alt)
    return res


def keyword_matches(kw, hyp_tokens):
    kw_tokens = tokens(kw)
    hyp_vars = []
    for t in hyp_tokens:
        hyp_vars.append(variants(t))
    for kt in kw_tokens:
        kv = variants(kt) if not kt.startswith("#") else {kt}
        if not any(kv & hv for hv in hyp_vars):
            return False
    return True


def evaluate():
    phrases = json.load(open(os.path.join(HERE, "test-phrases.json"), encoding="utf-8"))
    saved = json.load(open(os.path.join(HERE, "saved-results.json"), encoding="utf-8"))
    summary = {}
    for run in saved["runs"]:
        order = []
        for key in run["order"]:
            order.extend(phrases[key])
        texts = run["texts"]
        assert len(order) == len(texts), (run["id"], len(order), len(texts))
        failed = []
        passed = 0
        empty = 0
        for i, (ph, hyp) in enumerate(zip(order, texts)):
            is_empty = hyp.strip() == ""
            if is_empty:
                empty += 1
            ok = (not is_empty) and keyword_matches_all(ph["keywords"], hyp)
            if ok:
                passed += 1
            else:
                failed.append((i + 1, ph["text"], ph["keywords"], hyp))
        summary[run["id"]] = {"total": len(order), "empty": empty, "passed": passed,
                              "failed": failed}
    return summary


def keyword_matches_all(keywords, hyp):
    hyp_tokens = tokens(hyp)
    return all(keyword_matches(kw, hyp_tokens) for kw in keywords)


if __name__ == "__main__":
    data = evaluate()
    for rid, s in data.items():
        print("== %s: total=%d empty=%d keywordPass=%d (%.0f%%)" % (
            rid, s["total"], s["empty"], s["passed"], 100.0 * s["passed"] / s["total"]))
        for n, ref, kws, hyp in s["failed"]:
            print("  #%d ref=%r kw=%s hyp=%r" % (n, ref, kws, hyp))
