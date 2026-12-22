#!/usr/bin/env python3
"""Run a set of related queries under every device and record what each search engine showed.

    python3 bench/serp_study.py --gateway http://127.0.0.1:8788 --token-file secrets/http-client.token \
        --queries-file study/queries.txt --out runs/study [--language en] [--country us] [--gap 22]

For every query (one per line; "intent | query" lines label the search intent):
  1. Google, captured on desktop, mobile and tablet, signed out (`serp` action=capture, engines=google);
  2. Google signed in, asked once on desktop, so the study records whether that cell could be observed and why not;
  3. the open engines (`search` sources=open: Bing, Brave, DuckDuckGo, YaCy and the rest that answer);
  4. Google's SERP features (`serp` action=features) on desktop and mobile: AI Overview, People Also Ask and other
     blocks, with the AI Overview's cited domains.
Writes <out>/study.json (every gateway answer, with times) and <out>/study.md: per query, which cells were observed,
the top domains per device, how many top pages each pair of devices share, the biggest rank moves, how much each
open engine agrees with Google, and the features seen. Pages are reported by domain, never by listing title, so
prices and vehicle details from result pages are not republished. Standard library only; the token is read from a file
and never printed.
"""
import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from urllib.parse import urlsplit

DEVICES = ["desktop", "mobile", "tablet"]

# Broad page types, by domain. Anything unmatched is "other" (for a local purchase query, mostly dealers).
CATEGORIES = [
    ("marketplace", ("cars.com", "autotrader.com", "cargurus.com", "carfax.com", "truecar.com", "carmax.com", "carvana.com",
                     "autolist.com", "iseecars.com", "capitalone.com", "craigslist.org", "ebay.com", "facebook.com", "offerup.com",
                     "autotempest.com", "vroom.com", "edmunds.com/inventory")),
    ("manufacturer", ("ford.com", "fordservicecontent.com", "owner.ford.com")),
    ("reviews_and_pricing", ("edmunds.com", "kbb.com", "caranddriver.com", "motortrend.com", "consumerreports.org", "jdpower.com",
                             "cars.usnews.com", "autoblog.com", "thedrive.com", "roadandtrack.com", "nadaguides.com")),
    ("forum_or_social", ("reddit.com", "f150forum.com", "f150gen14.com", "ford-trucks.com", "quora.com", "youtube.com", "tiktok.com")),
    ("government", ("nhtsa.gov", "fueleconomy.gov", ".gov")),
    ("reference", ("wikipedia.org",)),
]


def domain_of(url):
    try:
        host = (urlsplit(url).hostname or "").lower()
    except ValueError:
        return ""
    return host[4:] if host.startswith("www.") else host


def category_of(url):
    host, full = domain_of(url), (url or "").lower()
    for name, keys in CATEGORIES:
        for k in keys:
            if "/" in k:
                if k in full:
                    return name
            elif host == k or host.endswith("." + k) or (k.startswith(".") and host.endswith(k)):
                return name
    return "other"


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


def device_lists(capture):
    """{device: [url, ...] in rank order} from a capture answer's compare pages (one session, several devices)."""
    conds = [c.get("condition", "") for c in capture.get("conditions", []) if isinstance(c, dict)]
    out = {}
    for i, cond in enumerate(conds):
        dev = cond.split("/")[0]
        ranked = [(p["ranks"][i], p.get("url")) for p in capture.get("pages", [])
                  if isinstance(p.get("ranks"), list) and len(p["ranks"]) > i and p["ranks"][i] is not None]
        out[dev] = [u for _, u in sorted(ranked)]
    return out


def cell_states(capture):
    """{condition: {observed, status, reason}} from a capture answer."""
    out = {}
    for c in capture.get("captured", []) or []:
        if not isinstance(c, dict):
            continue
        st = c.get("status")
        left = c.get("left_out") or {}
        reason = None if st in ("ok", "partial", "no_results") else st + (" (" + ", ".join(sorted(set(left.values()))) + ")" if isinstance(left, dict) and left else "")
        out[c.get("condition")] = {"observed": st in ("ok", "partial", "no_results"), "status": st, "reason": reason}
    return out


def shared(a, b, top=10):
    sa, sb = {domain_of(u) + urlsplit(u).path.rstrip("/") for u in a[:top]}, {domain_of(u) + urlsplit(u).path.rstrip("/") for u in b[:top]}
    union = sa | sb
    return {"shared": len(sa & sb), "a": len(sa), "b": len(sb), "jaccard": round(len(sa & sb) / len(union), 3) if union else None}


def rank_moves(a, b, top=10, n=3):
    """Pages in both lists, largest rank change first: (domain, rank in a, rank in b)."""
    key = lambda u: domain_of(u) + urlsplit(u).path.rstrip("/")
    ra, rb = {key(u): i + 1 for i, u in enumerate(a[:top])}, {key(u): i + 1 for i, u in enumerate(b[:top])}
    moves = [(k.split("/")[0], ra[k], rb[k]) for k in ra if k in rb and ra[k] != rb[k]]
    return sorted(moves, key=lambda m: -abs(m[1] - m[2]))[:n]


def open_engine_lists(search):
    """{engine: [url, ...] in that engine's rank order} from a `search` answer."""
    out = {}
    for r in search.get("results", []) or []:
        ranks = dict(r.get("other_ranks") or r.get("ranks") or r.get("engine_ranks") or {})
        if isinstance(ranks, dict):
            for eng, rank in ranks.items():
                if isinstance(rank, int):
                    out.setdefault(eng, []).append((rank, r.get("url")))
    return {e: [u for _, u in sorted(v)] for e, v in out.items()}


def feature_summary(f):
    if not isinstance(f, dict) or f.get("error"):
        return {"status": (f or {}).get("status", "not_captured")}
    snaps = [x for x in (f.get("snapshots") or []) if isinstance(x, dict)]
    if snaps:   # the gateway's features answer: one snapshot per look, each with present{block: bool}
        snap = snaps[-1]
        ai = snap.get("ai_overview") or {}
        refs = ai.get("references") or []
        present = snap.get("present") or {}
        return {"status": f.get("status"), "provider": f.get("provider"), "coverage": snap.get("coverage") or f.get("coverage"),
                "ai_overview": bool(present.get("ai_overview") or ai.get("text") or refs),
                "ai_overview_cited_domains": sorted({domain_of(r.get("url", "")) for r in refs if r.get("url")})[:12],
                "blocks": sorted(k for k, v in present.items() if v and k != "ai_overview")}
    ai = f.get("ai_overview") or {}
    refs = ai.get("references") or []
    keys = [k for k in ("people_also_ask", "top_stories", "videos", "shopping", "local_pack", "images", "related_searches", "discussions")
            if f.get(k) or (isinstance(f.get("features"), dict) and f["features"].get(k)) or (isinstance(f.get("features"), list) and k in f["features"])]
    return {"status": f.get("status"), "provider": f.get("provider"), "ai_overview": bool(ai.get("text") or refs),
            "ai_overview_cited_domains": sorted({domain_of(r.get("url", "")) for r in refs if r.get("url")})[:12], "blocks": keys}


def summarize(q):
    google = device_lists(q["capture"])
    cats = {d: {} for d in google}
    for d, urls in google.items():
        for u in urls[:10]:
            c = category_of(u)
            cats[d][c] = cats[d].get(c, 0) + 1
    pairs = {f"{a}/{b}": shared(google[a], google[b]) | {"moves": rank_moves(google[a], google[b])}
             for i, a in enumerate(DEVICES) for b in DEVICES[i + 1:] if google.get(a) and google.get(b)}
    opens = open_engine_lists(q.get("open") or {})
    vs_google = {e: shared(google.get("desktop", []), urls) for e, urls in opens.items()} if google.get("desktop") else {}
    return {"query": q["query"], "intent": q.get("intent"), "cells": cell_states(q["capture"]) | cell_states(q.get("signed_in") or {}),
            "google_top_domains": {d: [domain_of(u) for u in urls[:10]] for d, urls in google.items()},
            "google_categories": cats, "device_pairs": pairs,
            "open_engines": {e: [domain_of(u) for u in urls[:5]] for e, urls in opens.items()}, "open_vs_google_desktop": vs_google,
            "features": {d: feature_summary(f) for d, f in (q.get("features") or {}).items()}}


def to_markdown(meta, rows):
    L = [f"# SERP study: {meta['title']}", "",
         f"Captured {meta['started']} to {meta['finished']} (UTC) on the live service; language {meta['language']}, country {meta['country']}, "
         "location not set (each query names the place). Google through the free browser route (desktop native; mobile and tablet "
         "emulated as Firefox for Android), open engines through SearXNG. Pages are shown by domain only.", ""]
    for r in rows:
        L += [f"## {r['query']}" + (f"  ({r['intent']})" if r.get("intent") else ""), ""]
        obs = [k for k, v in r["cells"].items() if v["observed"]]
        not_obs = [f"`{k}`: {v['reason']}" for k, v in r["cells"].items() if not v["observed"]]
        L.append(f"- Observed: {', '.join(f'`{k}`' for k in obs) or 'none'}" + (f"; not observed: {'; '.join(not_obs)}" if not_obs else ""))
        for d, doms in r["google_top_domains"].items():
            mix = ", ".join(f"{k} {v}" for k, v in sorted(r["google_categories"].get(d, {}).items(), key=lambda kv: -kv[1]))
            L.append(f"- Google {d} ({len(doms)} results; {mix or 'none'}): " + (", ".join(doms) or "no results"))
        for p, s in r["device_pairs"].items():
            mv = "; ".join(f"{m[0]} {m[1]}→{m[2]}" for m in s["moves"])
            L.append(f"- {p}: {s['shared']} of the top pages shared (Jaccard {s['jaccard']})" + (f"; biggest moves: {mv}" if mv else ""))
        for e, s in sorted(r["open_vs_google_desktop"].items()):
            L.append(f"- {e} vs Google desktop: {s['shared']} shared of {s['b']} (top domains: {', '.join(r['open_engines'].get(e, [])) or 'none'})")
        for d, f in r["features"].items():
            if f.get("status") in ("ok", "partial"):
                L.append(f"- Features, {d} ({f.get('coverage') or 'parsed'}): AI Overview {'yes' if f['ai_overview'] else 'no'}"
                         + (f" (cites {', '.join(f['ai_overview_cited_domains'])})" if f["ai_overview_cited_domains"] else "")
                         + (f"; blocks: {', '.join(f['blocks'])}" if f["blocks"] else ""))
            else:
                L.append(f"- Features, {d}: not captured ({f.get('status')})")
        L.append("")
    L += ["A single difference between two cells cannot identify its cause: device, session, location and time all change what a "
          "search engine shows. Each list is one look at one moment.", ""]
    return "\n".join(L)


def run(gateway, token, queries, out, title, language="en", country="us", gap=22, caller=call, sleep=time.sleep):
    started = datetime.now(timezone.utc).isoformat(timespec="seconds")
    raw = []
    for intent, query in queries:
        q = {"query": query, "intent": intent, "times": {"start": datetime.now(timezone.utc).isoformat(timespec="seconds")}}
        q["capture"] = caller(gateway, token, "serp", {"query": query, "action": "capture", "devices": DEVICES, "sessions": ["signed_out"],
                                                       "engines": ["google"], "language": language})
        q["signed_in"] = caller(gateway, token, "serp", {"query": query, "action": "capture", "devices": ["desktop"],
                                                         "sessions": ["signed_in", "signed_in_unpersonalized"], "engines": ["google"], "language": language})
        q["open"] = caller(gateway, token, "search", {"query": query, "sources": "open"})
        q["features"] = {}
        for d in ("desktop", "mobile"):
            sleep(gap)
            q["features"][d] = caller(gateway, token, "serp", {"query": query, "action": "features", "devices": [d], "language": language, "country": country})
        raw.append(q)
        sleep(gap)
    finished = datetime.now(timezone.utc).isoformat(timespec="seconds")
    meta = {"title": title, "language": language, "country": country, "started": started, "finished": finished}
    rows = [summarize(q) for q in raw]
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, "study.json"), "w", encoding="utf-8") as f:
        json.dump({"meta": meta, "summary": rows, "answers": raw}, f, indent=1, sort_keys=True)
    with open(os.path.join(out, "study.md"), "w", encoding="utf-8") as f:
        f.write(to_markdown(meta, rows))
    return rows


def resummarize(out):
    """Rebuild study.md and the summary from the saved answers in <out>/study.json (no new searches)."""
    path = os.path.join(out, "study.json")
    d = json.load(open(path, encoding="utf-8"))
    d["summary"] = [summarize(q) for q in d["answers"]]
    with open(path, "w", encoding="utf-8") as f:
        json.dump(d, f, indent=1, sort_keys=True)
    with open(os.path.join(out, "study.md"), "w", encoding="utf-8") as f:
        f.write(to_markdown(d["meta"], d["summary"]))
    return d["summary"]


def read_queries(path):
    out = []
    for line in open(path, encoding="utf-8"):
        line = line.strip()
        if line and not line.startswith("#"):
            intent, _, query = line.rpartition("|")
            out.append((intent.strip() or None, query.strip()))
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--gateway")
    ap.add_argument("--token-file")
    ap.add_argument("--queries-file")
    ap.add_argument("--out", required=True)
    ap.add_argument("--resummarize", action="store_true", help="only rebuild study.md from <out>/study.json")
    ap.add_argument("--title", default="query set")
    ap.add_argument("--language", default="en")
    ap.add_argument("--country", default="us")
    ap.add_argument("--gap", type=int, default=22, help="seconds between Google searches (the free route allows about one per 20 s)")
    a = ap.parse_args(argv)
    if a.resummarize:
        print(f"{len(resummarize(a.out))} queries re-summarized; wrote {a.out}/study.md")
        return 0
    if not (a.gateway and a.token_file and a.queries_file):
        ap.error("--gateway, --token-file and --queries-file are required to run a study")
    token = open(a.token_file, encoding="utf-8").read().strip()
    rows = run(a.gateway, token, read_queries(a.queries_file), a.out, a.title, a.language, a.country, a.gap)
    print(f"{len(rows)} queries; wrote {a.out}/study.md and study.json")
    seen = any(c["observed"] for r in rows for c in r["cells"].values())
    return 0 if seen else 1   # nothing observed: the run failed, though the file says why


if __name__ == "__main__":
    sys.exit(main())
