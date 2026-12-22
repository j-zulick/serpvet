#!/usr/bin/env python3
"""Capture one query under every device and session, and write which cells were observed.

    python3 bench/comparison_case.py --gateway http://127.0.0.1:8788 --token-file secrets/http-client.token \
        --query "best trail running shoes" --out runs/compare-trail [--location "Pittsburgh, PA"] [--language en]

For each session (signed_out, signed_in, signed_in_unpersonalized) it calls the gateway's `serp` tool once with
action=capture and all three devices (desktop, mobile, tablet), so every cell of the 3 x 3 grid is asked for. Each
cell is then marked:
  observed      the search ran and was saved (status ok, partial or no_results), with the engines that answered;
  not observed  with the reason the gateway gave (for example session_not_supported when signed-in capture is off,
                device_not_supported, engine_unavailable, or the failure status).
A cell is never filled in from another cell. Writes <out>/case.json (every gateway answer, with times) and
<out>/case.md (the grid, per-cell engines and reasons, and how many top pages each pair of observed cells share).
Standard library only; the token is read from a file and never printed.
"""
import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone

DEVICES = ["desktop", "mobile", "tablet"]
SESSIONS = ["signed_out", "signed_in", "signed_in_unpersonalized"]
OBSERVED = {"ok", "partial", "no_results"}


def call(gw, token, tool, args, timeout=300):
    req = urllib.request.Request(gw.rstrip("/") + "/v1/call", data=json.dumps({"tool": tool, "arguments": args}).encode(),
                                 headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        return {"status": "http_%d" % e.code, "error": True}
    except Exception as e:  # network errors are results, not crashes
        return {"status": "transport_error", "error": True, "detail": type(e).__name__}


def reason_of(entry: dict) -> str:
    """Why a cell was not observed: the gateway's own status, plus the engines' left_out reasons when there are any."""
    left = entry.get("left_out") or {}
    reasons = sorted(set(left.values())) if isinstance(left, dict) else []
    status = entry.get("status") or "not_captured"
    return status + (" (" + ", ".join(reasons) + ")" if reasons else "")


def cells_from(answers: dict) -> dict:
    """answers: {session: serp capture answer}. Returns {"device/session": cell}."""
    cells = {}
    for session in SESSIONS:
        ans = answers.get(session) or {}
        captured = {c.get("condition"): c for c in ans.get("captured", []) if isinstance(c, dict)}
        if not captured and ans.get("condition"):  # a single-condition answer has no "captured" list
            captured = {ans["condition"]: ans}
        for device in DEVICES:
            key = f"{device}/{session}"
            entry = captured.get(key)
            if entry is None:
                cells[key] = {"observed": False, "reason": reason_of(ans) if ans.get("error") else "not_captured"}
                continue
            ok = entry.get("status") in OBSERVED and entry.get("search_id") is not None
            engines = entry.get("engines") or {}
            answered = sorted(n for n, e in engines.items() if isinstance(e, dict) and e.get("state") == "results") if isinstance(engines, dict) else []
            count = sum(int(e.get("results") or 0) for e in engines.values() if isinstance(e, dict)) if isinstance(engines, dict) else 0
            cells[key] = {"observed": ok, "status": entry.get("status"), "search_id": entry.get("search_id"), "results": count,
                          "engines_with_results": answered, "reason": None if ok else reason_of(entry)}
    return cells


def overlaps(answers: dict) -> list[dict]:
    """Shared top pages between observed cells of the same session, from the gateway's own compare output."""
    rows = []
    for session in SESSIONS:
        ans = answers.get(session) or {}
        conds = [c.get("condition") for c in ans.get("conditions", [])]
        pages = ans.get("pages") or []
        for i in range(len(conds)):
            for j in range(i + 1, len(conds)):
                a = [p for p in pages if p.get("ranks", [None] * len(conds))[i] is not None]
                b = [p for p in pages if p.get("ranks", [None] * len(conds))[j] is not None]
                if not a or not b:
                    continue
                shared = sum(1 for p in pages if p["ranks"][i] is not None and p["ranks"][j] is not None)
                rows.append({"session": session, "a": conds[i], "b": conds[j], "shared": shared, "a_pages": len(a), "b_pages": len(b)})
    return rows


def to_markdown(query: str, meta: dict, cells: dict, pairs: list[dict]) -> str:
    lines = [f"# Comparison case: {query}", "",
             f"Captured {meta['started']} to {meta['finished']} (UTC) through `serp` capture; location {meta['location'] or 'not set'}, language {meta['language']}.", "",
             "| Session \\ Device | " + " | ".join(DEVICES) + " |", "|---|" + "---|" * len(DEVICES)]
    for s in SESSIONS:
        row = []
        for d in DEVICES:
            c = cells[f"{d}/{s}"]
            row.append((f"observed, {c['results']} results" if c["results"] else "observed, 0 results") if c["observed"] else "not observed: " + str(c["reason"]))
        lines.append(f"| {s} | " + " | ".join(row) + " |")
    observed = sum(1 for c in cells.values() if c["observed"])
    empty = sum(1 for c in cells.values() if c["observed"] and not c["results"])
    lines += ["", f"{observed} of {len(cells)} cells observed. Cells that were not observed are left empty; none is filled in from another cell."
              + (f" {empty} observed cell(s) returned 0 results: the search ran and was saved, but nothing came back, which on a"
                 " common query usually means the page did not parse rather than that nothing exists." if empty else ""), "",
              "## Engines with results per observed cell", ""]
    for k, c in cells.items():
        if c["observed"]:
            lines.append(f"- `{k}` (search {c['search_id']}): " + (", ".join(c["engines_with_results"]) or "no engine returned results"))
    if pairs:
        lines += ["", "## Shared top pages (same session, two devices)", "", "| Session | A | B | Shared | A pages | B pages |", "|---|---|---|---|---|---|"]
        lines += [f"| {p['session']} | {p['a']} | {p['b']} | {p['shared']} | {p['a_pages']} | {p['b_pages']} |" for p in pairs]
    lines += ["", "A single difference between two cells cannot identify its cause: device, session, location and time all change what a search engine shows.", ""]
    return "\n".join(lines)


def run(gateway, token, query, out, location=None, language="en", caller=call):
    started = datetime.now(timezone.utc).isoformat(timespec="seconds")
    answers = {}
    for s in SESSIONS:
        args = {"query": query, "action": "capture", "devices": DEVICES, "sessions": [s], "language": language}
        if location:
            args["location"] = location
        answers[s] = caller(gateway, token, "serp", args)
    finished = datetime.now(timezone.utc).isoformat(timespec="seconds")
    meta = {"query": query, "location": location, "language": language, "started": started, "finished": finished}
    cells, pairs = cells_from(answers), overlaps(answers)
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, "case.json"), "w", encoding="utf-8") as f:
        json.dump({"meta": meta, "cells": cells, "pairs": pairs, "answers": answers}, f, indent=1, sort_keys=True)
    with open(os.path.join(out, "case.md"), "w", encoding="utf-8") as f:
        f.write(to_markdown(query, meta, cells, pairs))
    return cells


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--gateway", required=True)
    ap.add_argument("--token-file", required=True)
    ap.add_argument("--query", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--location")
    ap.add_argument("--language", default="en")
    a = ap.parse_args(argv)
    token = open(a.token_file, encoding="utf-8").read().strip()
    cells = run(a.gateway, token, a.query, a.out, a.location, a.language)
    observed = sum(1 for c in cells.values() if c["observed"])
    print(f"{observed} of {len(cells)} cells observed; wrote {a.out}/case.md and case.json")
    return 0 if observed else 1   # nothing observed: the run failed, though the file says why


if __name__ == "__main__":
    sys.exit(main())
