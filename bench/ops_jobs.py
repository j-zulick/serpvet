#!/usr/bin/env python3
"""Run-once operations jobs against a running SerpVet gateway (the `serpvet-ops` Komodo stack runs this file).

Each job reads its inputs from the environment, writes JSON results to OUT_DIR/<job>-<UTC time>/ and prints a short
summary. The client token is read from TOKEN_FILE and never printed. Standard library only.

    JOB=check     one status, one search (QUERY) and one read (READ_URL)
    JOB=auto      one research job for QUESTION: markdown and JSON exports, one live verify, one failed read (FAIL_URL)
    JOB=report    findings, sources and gaps of a finished research job, from its JSON export in PEEK (a run directory)
    JOB=events    the event log of research job PEEK (a job id)
    JOB=compare   bench/comparison_case.py for QUERY (and LOCATION)
    JOB=study     bench/serp_study.py over QFILE (one query per line), every device
    JOB=run1      bench/run_gateway.py over bench/questions.jsonl, then bench/scorer.py
    JOB=lfpush    bench/langfuse_scores.py --push for RUN_DIR (needs LANGFUSE_HOST and keys)
    JOB=import    serp action=import for IMPORT_PAGES ("<query>|||<gzip+base64 page>" items joined by ";;;"),
                  under IMP_DEVICE / IMP_SESSION / IMP_METHOD / IMP_ACCOUNT
    JOB=compare3  serp action=compare for each query in QUERIES (";;;"-separated): signed in, personalisation off and
                  signed out, desktop, with pairwise overlap by page and by site, and each list's length
    JOB=peek      print part of a saved JSON file: PEEK (path), PEEK_KEYS (comma-separated keys or list indexes)
    JOB=drift     ask each query in QUERIES (or QFILE) on one engine, DRIFT_ENGINE (default yahoo; bing, brave or google), and
                  compare its top 10 with that query's previous run: overlap, and the pages that came and went. Alerts when
                  the overlap falls below DRIFT_MIN_OVERLAP (default 0.6). A query that can't be compared fairly (no answer,
                  results dropped as off topic, fewer than 5 pages) is "not_measured", with the reason: it never counts as
                  changed, and it fails the run. DRIFT_PER_RUN queries a week, longer lists in turns (0 = all at once).
                  An open engine: all queries by default, GAP seconds apart (default 5), nothing sent to Google. Each run's
                  drift.json holds the pages the next run compares with, up to 35 days old, so keep OUT_DIR.
                  google: signed-out desktop captures from the gateway's history, 4 queries a week by default (the gateway
                  allows 6 Google searches an hour). Also alerts when the AI Overview appears or disappears, and shows the
                  page's other blocks (map pack, listings, ads, panels).
    JOB=mcp       the MCP endpoint, read-only: server/discover and tools/list on protocol 2026-07-28 (no initialize), then a
                  2025-era initialize and tools/list; reports versions, resultType and tool counts
    JOB=crawl     one page of CRAWL_URL through the crawl tool twice: plain HTTP, then rendered in a browser as CRAWL_DEVICE
                  (default mobile); reports status, records, how each page was fetched and the crawler's browser block.
                  Needs a client token granted the crawl tool; without that grant both calls come back http_403
    JOB=yacy      your own YaCy index: checks YACY_URL answers (anonymous gets 401, the admin login 200), starts a crawl for
                  each URL in SEEDS (";;;"-separated, depth CRAWL_DEPTH, default 2, same domain), reports the index size and
                  runs QUERY against the local index. After a new crawl it first waits until YaCy has finished indexing, at
                  most YACY_WAIT seconds (default 900). Still indexing then: QUERY is not run and the job fails, saying so;
                  YaCy crawls on. Finished means 20 quiet seconds, or 10 more than the crawl delay a start URL's robots.txt asks
                  for; YACY_WAIT has to be longer than that. The admin password comes from YACY_PASSWORD (a Komodo secret) and is never printed.
    JOB=planner   the local planner model at PLANNER_URL (OpenAI-compatible, e.g. http://<private-ip>:8080/v1): lists its models
                  and asks for a short search plan for QUESTION, reporting status, time and the queries it proposed.
    JOB=engines   one search per engine in ENGINES (default bing,brave,yahoo,duckduckgo,google) for QUERY; alerts on an engine
                  that fails or returns nothing. Sends LOCATION (default "none": no location, not even Google's default).
                  When an engine answered another query (all its results were dropped as off topic), one more search over
                  the open engines shows whether a normal search still fills up, and the alert says which it is.
                  Then it re-checks one citation saved by an earlier run and reports which citation scorer answered
                  (citation_scorer: answered, scorer did not answer, or not measured). That part never alerts.

    JOB=answers   QUESTION asked of ANSWER_ENGINES (default chatgpt,perplexity,gemini; add google_ai_mode for Google AI Mode
                  from the server, inside the hourly Google cap) through serp action=answers, every citation checked against the
                  real page; reports per engine status, citations, verdicts, cost and the day's spend against the $2 cap.
                  TARGET_DOMAIN and LOCATION are optional. JOB=import with IMP_SURFACE=ai_mode imports AI Mode pages.

    JOB=aicited   the sources Google's AI Overview cites, one Google search per topic: for each item in QUERIES
                  (";;;"-separated; "topic|query" names the topic) one serp action=features look (desktop, one sample),
                  then one JSON file per topic plus index.json in EXPORT_DIR/EXPORT_NAME (default: the run directory),
                  owned by EXPORT_OWNER ("uid:gid") when set. Each file lists the references (title, url, domain), the
                  cited domains and the route used; the overview's text is kept only as a length and a SHA-256. Asks no
                  answer engine and no grounded answer. Stops before any Google call when a billed SERP API is configured
                  (that route can cost two calls a topic) unless AICITED_ALLOW_SERP_API=yes, and when there are more
                  topics than AICITED_MAX (default 6, the hourly Google budget). Waits GAP seconds (default 20) between topics.

    JOB=site      the public site (APP_MODE=public) as a visitor sees it, measured from the server: the pages, one search for
                  QUERY (twice: the second should come from the cache), the app routes a visitor must not reach (404), and,
                  with the visitor client's own token (VISITOR_TOKEN_FILE), the gateway refusing every route to Google and
                  the answer engines. SITE_URL defaults to http://app-public:8793. On any other address (the public hostname behind
                  nginx, which sets X-Real-IP itself) the limit checks wait SITE_LIMIT_PAUSE seconds (default 61) for a fresh
                  minute, and a 429 that is not the app's own JSON is reported as refused_by=proxy. No Google call is made.

QFILE may be relative to the repository root (docs/examples/...), so it works whatever REF is.

Alerts: when ALERT_WEBHOOK is set (for example an n8n webhook), a JSON summary is POSTed to it when drift finds a change,
when engines finds a failing engine, and when any job fails. Every alert has
source, job, status ("changed", "failing" or "error"), summary (one line, usable as an email subject), at (UTC time)
and out (the run directory), plus the job's details. Nothing is sent when ALERT_WEBHOOK is empty. A job that
could not run alerts "error" and exits 1. A job that ran but did not reach the success it states (see problems())
alerts "failing", naming what failed, and exits 1. A finding is not a failure: when drift finds a change or engines a
failing engine, the run exits 0 if the alert was delivered and 1 if it was not. A query drift could not measure is a
failure, an empty answer included.
"""
import datetime
import json
import re
import urllib.parse
import os
import urllib.error
import urllib.request
import urllib.robotparser
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import run_gateway as rg  # noqa: E402

ROOT = os.path.dirname(HERE)
ENV = os.environ


def env(name, default=""):
    return ENV.get(name) or default


def first_citation(o):
    if isinstance(o, dict):
        if isinstance(o.get("source_id"), str) and isinstance(o.get("quote"), str) and len(o["quote"]) >= 12:
            return o
        vals = o.values()
    elif isinstance(o, list):
        vals = o
    else:
        return None
    for v in vals:
        c = first_citation(v)
        if c:
            return c
    return None


def repo_path(p):
    """A path from the environment: absolute as given, otherwise relative to the repository root."""
    return p if os.path.isabs(p) else os.path.join(ROOT, p)


def split_items(s):
    return [x.strip() for x in (s or "").split(";;;") if x.strip()]


class Job:
    def __init__(self, name, gw, token, out, token_file):
        self.name, self.gw, self.token, self.out, self.token_file = name, gw, token, out, token_file

    def call(self, tool, args, timeout=120):
        return rg.call(self.gw, self.token, tool, args, timeout=timeout)

    def save(self, fname, obj):
        with open(os.path.join(self.out, fname), "w") as f:
            json.dump(obj, f, indent=1, sort_keys=True, default=str)

    def script(self, *args):
        return subprocess.run([sys.executable, *args], capture_output=True, text=True)


def job_check(j):
    st = j.call("status", {})
    se = j.call("search", {"query": env("QUERY", "python 3.14 free threading")})
    rd = j.call("read", {"url": env("READ_URL", "https://peps.python.org/pep-0779/")})
    j.save("check.json", {"status": st, "search": se, "read": rd})
    return {"version": st.get("version"), "status": st.get("status"),
            "search": {"status": se.get("status"), "results": len(se.get("results") or []), "left_out": se.get("left_out")},
            "read": {k: rd.get(k) for k in ("status", "final_url", "http_status", "chars", "reader") if k in rd}}


def job_auto(j):
    q, t0 = env("QUESTION"), time.time()
    if not q:
        return {"status": "invalid_arguments", "reason": "set QUESTION"}
    r = j.call("research", {"question": q, "depth": int(env("DEPTH", "2")), "wait_seconds": 240}, timeout=300)
    jid = r.get("job_id")
    while jid and not r.get("report_sha256") and r.get("status") not in ("completed", "failed", "cancelled", "error") \
            and not r.get("error") and time.time() - t0 < 1200:
        time.sleep(20)
        r = j.call("research", {"question": q, "job_id": jid, "wait_seconds": 60})
    j.save("research.json", r)
    md = j.call("export", {"job_id": jid, "format": "markdown"}) if jid else {}
    js = j.call("export", {"job_id": jid, "format": "json"}) if jid else {}
    j.save("export-markdown.json", md)
    j.save("export-json.json", js)
    c = first_citation(js) or first_citation(r)
    ver = j.call("verify", {"job_id": jid, "source_id": c["source_id"], "quote": c["quote"], "check_live": True}) if c else {"status": "no_citation"}
    j.save("verify-live.json", ver)
    fail = j.call("read", {"url": env("FAIL_URL")}) if env("FAIL_URL") else {}
    j.save("failed-read.json", fail)
    bad = ["%s: %s" % (k, v.get("status")) for k, v in (("markdown export", md), ("JSON export", js), ("verify", ver)) if v.get("error")] if jid else []
    return {"job_id": jid, "problems": bad, "status": r.get("status"), "wall_s": round(time.time() - t0, 1), "export_md": md.get("status"),
            "export_json": js.get("status"), "verify": {k: ver.get(k) for k in ("status", "verdict") if k in ver},
            "citation": c and c.get("source_id"), "failed_read": {k: fail.get(k) for k in ("status", "http_status") if k in fail}}


def report_of(export):
    rep = export.get("content") if isinstance(export, dict) else None
    if isinstance(rep, str):
        try:
            rep = json.loads(rep)
        except ValueError:
            return None
    rep = rep.get("report", rep) if isinstance(rep, dict) else None
    return rep if isinstance(rep, dict) and "findings" in rep else None


def job_report(j):
    with open(os.path.join(env("PEEK"), "export-json.json")) as f:
        rep = report_of(json.load(f))
    if not rep:
        return {"status": "no_report"}
    keep = ("job_id", "status", "stop_reason", "usage", "summary", "gaps", "uncertainty", "limitations", "source_quality")
    return {**{k: rep.get(k) for k in keep},
            "findings": [{"claim": f.get("claim"), "cites": [c.get("source_id") for c in f.get("citations") or []]} for f in rep.get("findings") or []],
            "sources": [{"id": s.get("source_id") or s.get("id"), "type": source_type(s), "url": s.get("url"), "coverage": s.get("coverage")}
                        for s in rep.get("sources") or []]}


def source_type(s):
    t = s.get("source_type", s.get("type"))
    return t.get("type") if isinstance(t, dict) else t


def job_events(j):
    p = j.call("research_progress", {"job_id": env("PEEK"), "after_seq": 0})
    ev = p.get("events") or []
    j.save("events.json", p)
    return {"state": p.get("state"), "stop_reason": p.get("stop_reason"), "usage": p.get("usage"), "warnings": p.get("warnings"),
            "events": [{"seq": e.get("seq"), "type": e.get("type") or e.get("event"), "data": e.get("data") or e.get("payload")} for e in ev[-60:]]}


def job_compare(j):
    cmd = [os.path.join(HERE, "comparison_case.py"), "--gateway", j.gw, "--token-file", j.token_file, "--query", env("QUERY"), "--out", j.out]
    if env("LOCATION"):
        cmd += ["--location", env("LOCATION")]
    p = j.script(*cmd)
    return {"returncode": p.returncode, "stderr": p.stderr[-800:], "case": os.path.exists(os.path.join(j.out, "case.md"))}


def job_study(j):
    qf = repo_path(env("QFILE", "docs/examples/f150-sarasota/queries.txt"))
    p = j.script(os.path.join(HERE, "serp_study.py"), "--gateway", j.gw, "--token-file", j.token_file, "--queries-file", qf,
                 "--out", j.out, "--title", env("TITLE", "query set"), "--gap", env("GAP", "22"))
    return {"returncode": p.returncode, "stderr": p.stderr[-800:], "study": os.path.exists(os.path.join(j.out, "study.md"))}


def job_run1(j):
    qs = os.path.join(HERE, "questions.jsonl")
    p = j.script(os.path.join(HERE, "run_gateway.py"), "--gateway", j.gw, "--token-file", j.token_file, "--questions", qs, "--out", j.out)
    with open(os.path.join(j.out, "scores.json"), "w") as f:
        sc = subprocess.run([sys.executable, os.path.join(HERE, "scorer.py"), "--questions", qs, "--results", os.path.join(j.out, "results.jsonl"),
                             "--md", os.path.join(j.out, "scores.md")], stdout=f, stderr=subprocess.PIPE, text=True)
    return {"run": p.returncode, "scorer": sc.returncode, "files": sorted(os.listdir(j.out))}


def job_lfpush(j):
    run_dir = env("RUN_DIR")
    p = j.script(os.path.join(HERE, "langfuse_scores.py"), "--scores", os.path.join(run_dir, "scores.json"),
                 "--run", os.path.basename(run_dir.rstrip("/")), "--out", run_dir, "--push")
    return {"returncode": p.returncode, "stdout": p.stdout[-2000:], "stderr": p.stderr[-800:]}


def job_import(j):
    rows = []
    for n, part in enumerate(split_items(env("IMPORT_PAGES")), 1):
        if "|||" not in part:
            rows.append({"query": "item %d" % n, "status": "invalid_item", "reason": "expected <query>|||<gzip+base64 page>"})
            continue
        q, b = part.split("|||", 1)
        args = {"action": "import", "query": q.strip(), "devices": [env("IMP_DEVICE", "desktop")], "sessions": [env("IMP_SESSION", "signed_out")],
                "capture_method": env("IMP_METHOD", "other"), "html_gz_b64": b.strip()}
        if env("IMP_ACCOUNT"):
            args["account"] = env("IMP_ACCOUNT")
        if env("IMP_SURFACE") == "ai_mode":
            args["surface"] = "ai_mode"
        r = j.call("serp", args, timeout=300)
        if args.get("surface") == "ai_mode":
            rows.append({"query": q.strip(), "surface": "ai_mode", "status": r.get("status"), "reason": r.get("reason"), "answer_id": r.get("answer_id"),
                         "answer_chars": len(r.get("answer") or ""), "citations": len(r.get("citations") or []), "citation_check": r.get("citation_check"),
                         "verdicts": [((c.get("check") or {}).get("verdict")) for c in (r.get("citations") or [])]})
            continue
        rows.append({"query": q.strip(), "status": r.get("status"), "reason": r.get("reason"), "search_id": r.get("search_id"), "label": r.get("label"),
                     "results": len(r.get("results") or []), "seen": (r.get("page") or {}).get("session_seen_on_page"), "ai_overview": r.get("ai_overview")})
    j.save("import.json", rows)
    return rows


SESSIONS3 = ["signed_in", "signed_in_unpersonalized", "signed_out"]


def overlap(pages, a, b):
    sa = {p["url_key"] for p in pages if p["ranks"][a] is not None}
    sb = {p["url_key"] for p in pages if p["ranks"][b] is not None}
    return round(len(sa & sb) / len(sa | sb), 3) if sa | sb else None


def site_of(url_key):
    """The site of a page key, without www/m and language subdomains (es.quora.com and quora.com are one site)."""
    host = url_key.split("/")[0].lower()
    parts = host.split(".")
    if len(parts) > 2 and (parts[0] in ("www", "m", "mobile") or len(parts[0]) == 2):
        host = ".".join(parts[1:])
    return host


def site_overlap(pages, a, b):
    """Like overlap(), by site rather than page: two lists that show different pages of the same sites still agree."""
    sa = {site_of(p["url_key"]) for p in pages if p["ranks"][a] is not None}
    sb = {site_of(p["url_key"]) for p in pages if p["ranks"][b] is not None}
    return round(len(sa & sb) / len(sa | sb), 3) if sa | sb else None


def top(pages, i, k=3):
    hit = sorted((p for p in pages if p["ranks"][i] is not None), key=lambda p: p["ranks"][i])
    return [p["url_key"].split("/")[0] for p in hit[:k]]


def job_compare3(j):
    rows = []
    for q in split_items(env("QUERIES")):
        cmp = j.call("serp", {"action": "compare", "query": q, "devices": ["desktop"], "sessions": SESSIONS3})
        pages = cmp.get("pages") or []
        rows.append({"query": q, "status": cmp.get("status"), "ids": [c.get("search_id") for c in cmp.get("conditions") or []],
                     **({"grid_url": cmp["grid_url"]} if cmp.get("grid_url") else {}),
                     "in_vs_off": overlap(pages, 0, 1), "in_vs_out": overlap(pages, 0, 2), "off_vs_out": overlap(pages, 1, 2),
                     "sites": {"in_vs_off": site_overlap(pages, 0, 1), "in_vs_out": site_overlap(pages, 0, 2), "off_vs_out": site_overlap(pages, 1, 2)},
                     "counts": {n: sum(1 for p in pages if p["ranks"][i] is not None) for i, n in enumerate(SESSIONS3)},
                     "top3": {n: top(pages, i) for i, n in enumerate(SESSIONS3)}, "pages": pages})
    j.save("compare3.json", rows)
    return [{k: v for k, v in r.items() if k != "pages"} for r in rows]


def job_peek(j):
    with open(env("PEEK")) as f:
        o = json.load(f)
    for part in env("PEEK_KEYS").split(","):
        if part:
            o = o[int(part)] if part.isdigit() else o[part]
    return o


def alert(payload):
    url = env("ALERT_WEBHOOK")
    if not url:
        return "not_configured"
    payload = {"source": "serpvet", "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "out": ENV.get("_OPS_OUT", ""), **payload}
    req = urllib.request.Request(url, data=json.dumps(payload).encode(), headers={"content-type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return "sent_%d" % r.status
    except Exception as e:  # an alert failure never fails the job
        return "failed: " + str(e)[:120]


def queries_from_env():
    qs = split_items(env("QUERIES"))
    if not qs and env("QFILE"):
        with open(repo_path(env("QFILE"))) as f:
            qs = [l.split("|")[-1].strip() for l in f if l.strip() and not l.startswith("#")]
    return qs


def this_weeks(qs, per_run, day):
    """The part of a long list that is due in the week of `day` (Monday to Sunday), at most per_run questions, in turn."""
    if per_run <= 0 or len(qs) <= per_run:
        return qs
    turns = -(-len(qs) // per_run)
    turn = (day - datetime.date(1970, 1, 5)).days // 7 % turns   # weeks since a Monday
    return qs[turn * per_run:(turn + 1) * per_run]


def key_set(search, top=10):
    return [r.get("url_key") or r.get("url") for r in (search.get("results") or [])[:top]]


def page_blocks(item):
    """The Google page's own blocks for a capture or a saved search: engines.google.blocks (captures; engine_outcomes in
    history), else the numeric counts that imports keep in left_out. The registry's left_out lists engines, not blocks."""
    eng = (item.get("engines") if isinstance(item.get("engines"), dict) else None) or item.get("engine_outcomes") or {}
    b = (eng.get("google") or {}).get("blocks")
    if not isinstance(b, dict):
        b = {k: v for k, v in (item.get("left_out") or {}).items() if isinstance(v, (int, float))}
    return {k: v for k, v in b.items() if isinstance(v, (int, float)) and v}


def ai_shown(search):
    return page_blocks(search).get("ai_overview", 0) > 0


DRIFT_OPEN = ("yahoo", "bing", "brave")   # engines the gateway can ask by name; "searxng", "free" and "all" are groups, not one list
DRIFT_MIN_PAGES = 5       # with fewer, one replaced page already moves the overlap below the default floor
DRIFT_MAX_AGE_DAYS = 35   # an older list would be reported as this week's change
RUN_TIME = re.compile(r"drift-(\d{8}T\d{6})Z")


def job_drift(j):
    engine = env("DRIFT_ENGINE", "yahoo")
    if engine != "google" and engine not in DRIFT_OPEN:
        raise ValueError("DRIFT_ENGINE must be one of google, " + ", ".join(DRIFT_OPEN))
    return drift_google(j) if engine == "google" else drift_open(j, engine)


def drift_result(j, rows, changed, waiting, summary, more=None):
    missed = [r for r in rows if r.get("status") == "not_measured"]
    counts = {"checked": len(rows), "measured": len(rows) - len(missed), "not_measured": len(missed), "changed": len(changed), **(more or {})}
    sent = alert({"job": "drift", "status": "changed", "summary": summary + (", %d not measured" % len(missed) if missed else ""),
                  "changed": changed, "checked": len(rows), "not_measured": missed}) if changed else "nothing_to_send"
    out = {**counts, "alert": sent, "waiting_for_their_week": waiting, "rows": rows}
    j.save("drift.json", out)
    return out


def page_overlap(now, before):
    """Shared pages of two lists, measured against the shorter one, so that a shorter list alone is no change. For lists of
    equal length this is shared / all pages (Jaccard)."""
    shared = len(set(now) & set(before))
    return round(shared / (2 * min(len(set(now)), len(set(before))) - shared), 3)


def earlier_pages(root, query, settings, now):
    """(time, pages) of the newest earlier drift run that measured this question with the same settings, or None. Runs of
    today don't count: a second run would compare with the first and lose its change. A file of another shape is skipped."""
    runs = sorted(((m[1], n) for n in os.listdir(root) if (m := RUN_TIME.fullmatch(n))), reverse=True)
    for stamp, name in runs:
        try:
            at = datetime.datetime.strptime(stamp, "%Y%m%dT%H%M%S").replace(tzinfo=datetime.timezone.utc)
            if at.date() >= now.date():
                continue
            if now - at > datetime.timedelta(days=DRIFT_MAX_AGE_DAYS):
                return None
            with open(os.path.join(root, name, "drift.json")) as f:
                rows = json.load(f)["rows"]
            for r in rows:
                if r.get("query") == query and r.get("settings") == settings and r.get("status") != "not_measured":
                    pages = r.get("pages")
                    if isinstance(pages, list) and len(pages) >= DRIFT_MIN_PAGES and all(isinstance(p, str) for p in pages):
                        return at.strftime("%Y-%m-%dT%H:%M:%SZ"), pages
        except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
            continue
    return None


def seconds_until(when):
    try:
        return (datetime.datetime.fromisoformat(when.replace("Z", "+00:00")) - datetime.datetime.now(datetime.timezone.utc)).total_seconds()
    except (AttributeError, TypeError, ValueError):
        return None


def open_pages(j, engine, query, settings):
    """One question to one open engine: (answer, engine's entry, pages, None), or a reason in place of None when it can't be compared."""
    r = j.call("search", {"query": query, "engines": [engine], "location": settings["location"], "language": settings["language"], "num": settings["num"]})
    info = (r.get("engines") or {}).get(engine) or {}
    why = str(info.get("reason") or "")
    results = (r.get("results") or [])[:settings["num"]]
    if r.get("status") != "ok":
        return r, info, [], r.get("reason") or r.get("error_code") or why or (r.get("left_out") or {}).get(engine) \
            or (info.get("status") if info.get("status") != "ok" else None) or r.get("status") or "no_status"
    if why.startswith("off_topic_dropped"):   # part of the answer was for another query
        return r, info, [], why
    keys = [x.get("url_key") if isinstance(x, dict) else None for x in results]
    if not all(isinstance(k, str) and k for k in keys):
        return r, info, [], "result_without_url_key"
    if any(("." + k.split("/")[0]).endswith(".search.yahoo.com") for k in keys):   # Yahoo's own redirect: another address on every search
        return r, info, [], "unresolved_links"
    keys = list(dict.fromkeys(keys))
    return r, info, keys, None if len(keys) >= DRIFT_MIN_PAGES else "only_%d_results" % len(keys)


def drift_open(j, engine):
    """The weekly comparison on one open engine. Its answers aren't in the gateway's history, so each run's own drift.json
    keeps the pages that the next one compares with."""
    floor, gap, rows, changed, compared = float(env("DRIFT_MIN_OVERLAP", "0.6")), int(env("GAP", "5")), [], [], 0
    now = datetime.datetime.strptime(RUN_TIME.fullmatch(os.path.basename(j.out))[1], "%Y%m%dT%H%M%S").replace(tzinfo=datetime.timezone.utc)
    settings = {"engine": engine, "num": 10, "language": "en", "location": "none", "keys": 1}   # keys: raise it when url_key changes its form
    every = queries_from_env()
    due = this_weeks(every, int(env("DRIFT_PER_RUN", "0")), now.date())
    for i, q in enumerate(due):
        if i:
            time.sleep(gap)
        r, info, pages, reason = open_pages(j, engine, q, settings)
        wait = seconds_until(info.get("retry_at")) if reason else None
        if wait is not None and wait <= 120:   # a short pause after one bad page; a refusal pauses for longer and is left alone
            time.sleep(max(wait, 0) + 1)
            r, info, pages, reason = open_pages(j, engine, q, settings)
        if reason:
            capture = r.get("status") if r.get("status") != "ok" else "not_comparable"   # never "ok": readers count by it
            rows.append({"query": q, "capture": capture, "status": "not_measured", "reason": reason, "settings": settings,
                         **({"retry_at": info["retry_at"]} if info.get("retry_at") else {})})
            continue
        row = {"query": q, "capture": "ok", "settings": settings, "pages": pages}
        old = earlier_pages(os.path.dirname(j.out), q, settings, now)
        if not old:
            rows.append({**row, "status": "no_previous_capture"})
            continue
        compared += 1
        ov = page_overlap(pages, old[1])
        row.update(before_at=old[0], top10_overlap=ov, came=[k for k in pages if k not in old[1]], went=[k for k in old[1] if k not in pages],
                   now_results=len(pages), before_results=len(old[1]))
        if ov < floor:
            changed.append(row)
        rows.append(row)
    summary = "SerpVet drift: %s results changed for %d of %d compared questions" % (engine.capitalize(), len(changed), compared)
    if compared > 1 and len(changed) * 2 > compared:
        summary += " (possibly noise or an engine-wide change)"
    return drift_result(j, rows, changed, [q for q in every if q not in due], summary, {"engine": engine, "compared": compared})


def drift_google(j):
    floor, rows, changed = float(env("DRIFT_MIN_OVERLAP", "0.6")), [], []
    every = queries_from_env()
    due = this_weeks(every, int(env("DRIFT_PER_RUN", "4")), datetime.datetime.now(datetime.timezone.utc).date())
    for q in due:
        cap = j.call("serp", {"action": "capture", "query": q, "devices": ["desktop"], "sessions": ["signed_out"], "engines": ["google"]})
        item = cap if "engines" in cap else (cap.get("captured") or [{}])[0]
        g = (item.get("engines") or {}).get("google") or {}
        def not_measured(reason):   # two older captures would say nothing about today, so they are not compared
            rows.append({"query": q, "capture": cap.get("status"), "status": "not_measured", "reason": reason, **({"retry_at": g["retry_at"]} if g.get("retry_at") else {})})
        if cap.get("status") not in OK_SEARCH:
            not_measured(cap.get("reason") or g.get("reason") or g.get("status") or cap.get("status"))
            continue
        if "results" in item and not item["results"]:
            not_measured("no_results")
            continue
        blocks = page_blocks(cap if "engines" in cap else (cap.get("captured") or [{}])[0])   # what the page showed besides organic results
        page = dict(g.get("page_shape") or {}, extraction=g.get("extraction"), links=g.get("link_resolution")) if g.get("page_shape") or g.get("extraction") else None   # links: opaque result links resolved / dropped   # page shape (signed out) and which extraction ran
        hist = j.call("serp", {"action": "history", "query": q, "limit": 20, "with_results": True}).get("searches")   # history rows carry results only when asked
        got = {"results": len(item.get("results") or []), "stored_id": item.get("search_id")}   # what the capture itself returned
        if item.get("search_id") is None or hist is None:
            not_measured("capture_not_saved" if item.get("search_id") is None else "history_unavailable")
            continue
        same = [h for h in hist if h.get("device") == "desktop" and h.get("session") == "signed_out" and h.get("results")][:2]
        if not same or same[0].get("id") != item["search_id"]:
            not_measured("capture_not_in_history")
            continue
        if len(same) < 2:
            rows.append({"query": q, "capture": cap.get("status"), "status": "no_previous_capture", "blocks": blocks, "page": page, "got": got})
            continue
        now, before = key_set(same[0]), key_set(same[1])
        union = set(now) | set(before)
        ov = round(len(set(now) & set(before)) / len(union), 3) if union else None
        row = {"query": q, "capture": cap.get("status"), "now_id": same[0].get("id"), "before_id": same[1].get("id"),
               "before_at": same[1].get("fetched_at"), "top10_overlap": ov, "came": [k for k in now if k not in before],
               "went": [k for k in before if k not in now], "ai_overview": {"before": ai_shown(same[1]), "now": ai_shown(same[0])}, "blocks": blocks, "page": page, "got": got,
               "now_results": len(now), "before_results": len(before)}
        if (ov is not None and ov < floor) or row["ai_overview"]["before"] != row["ai_overview"]["now"]:
            changed.append(row)
        rows.append(row)
    measured = sum(r.get("status") != "not_measured" for r in rows)
    return drift_result(j, rows, changed, [q for q in every if q not in due], "SerpVet drift: %d of %d measured queries changed" % (len(changed), measured))


def job_mcp(j):
    def post(body, headers):
        req = urllib.request.Request(j.gw.rstrip("/") + "/mcp", data=json.dumps(body).encode(), method="POST",
                                     headers={"content-type": "application/json", "accept": "application/json, text/event-stream",
                                              "authorization": "Bearer " + j.token, **headers})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.status, json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}")
    v = "2026-07-28"
    meta = {"io.modelcontextprotocol/protocolVersion": v, "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": {"name": "serpvet-ops", "version": "1"}}
    modern = lambda m: {"mcp-protocol-version": v, "mcp-method": m}
    ds, d = post({"jsonrpc": "2.0", "id": 1, "method": "server/discover", "params": {"_meta": meta}}, modern("server/discover"))
    ls, l = post({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {"_meta": meta}}, modern("tools/list"))
    is_, i = post({"jsonrpc": "2.0", "id": 3, "method": "initialize", "params": {"protocolVersion": "2025-11-25", "capabilities": {},
                                                                              "clientInfo": {"name": "serpvet-ops", "version": "1"}}}, {})
    os_, o = post({"jsonrpc": "2.0", "id": 4, "method": "tools/list", "params": {}}, {})
    dr, lr, ir, orr = (x.get("result") or {} for x in (d, l, i, o))
    out = {"modern": {"discover": {"http": ds, "supported": dr.get("supportedVersions"), "resultType": dr.get("resultType"),
                                   "server": ((dr.get("_meta") or {}).get("io.modelcontextprotocol/serverInfo") or {}).get("version"),
                                   "error": (d.get("error") or {}).get("code")},
                      "tools_list": {"http": ls, "tools": len(lr.get("tools") or []), "resultType": lr.get("resultType"),
                                     "ttlMs": lr.get("ttlMs"), "cacheScope": lr.get("cacheScope"), "error": (l.get("error") or {}).get("code")}},
           "legacy": {"initialize": {"http": is_, "protocolVersion": ir.get("protocolVersion"), "server": (ir.get("serverInfo") or {}).get("version")},
                      "tools_list": {"http": os_, "tools": len(orr.get("tools") or [])}}}
    out["status"] = "ok" if (out["modern"]["discover"]["resultType"] == "complete" and out["modern"]["tools_list"]["tools"]
                             and out["legacy"]["initialize"]["protocolVersion"] and out["legacy"]["tools_list"]["tools"]) else "failed"
    j.save("mcp.json", out)
    return out


def job_crawl(j):
    url = env("CRAWL_URL", "https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html")
    device = env("CRAWL_DEVICE", "mobile")
    def one(extra):
        r = j.call("crawl", {"url": url, "follow": "page", "max_pages": 1, **extra}, timeout=200)
        recs = r.get("records") or []
        return {"status": r.get("status"), "records": len(recs), "reason": r.get("reason"),
                "fetched_via": sorted({x.get("fetched_via") for x in recs if x.get("fetched_via")}),
                "device": sorted({x.get("device") for x in recs if x.get("device")}),
                **({"browser": {k: (r.get("browser") or {}).get(k) for k in ("device", "pages_rendered", "pages_refused")}} if r.get("browser") else {})}
    out = {"url": url, "plain": one({}), "rendered": one({"render": "browser", "device": device})}
    if out["plain"]["status"] == "http_403":
        out["note"] = "this client token is not granted the crawl tool"
    out["status"] = "ok" if out["plain"]["status"] == "ok" and out["rendered"]["status"] == "ok" and out["rendered"]["records"] else "failed"
    j.save("crawl.json", out)
    return out


COVERED = 3   # results other engines must have found for a normal search to count as filled


def is_misread(row, info):
    # The status counts too: YaCy gives the same reason with no_results when its own index holds nothing that fits.
    return not row["results"] and info.get("status") == "answered_another_query" \
        and bool(re.fullmatch(r"off_topic_dropped:\d+", str(info.get("reason") or "")))


def covering_engines(j, q, misread):
    """The other engines that fill an open search for q; [] when they don't, None when the search got no answer."""
    r = j.call("search", {"query": q, "engines": ["searxng"], "location": env("LOCATION", "none")})
    if r.get("error"):   # refused, dropped or never run; a search that ran and failed has no error field
        return None
    # A result's ranks say who found it. "searxng" there only means that the engine was not named.
    found = [set(x.get("ranks") or {}) - set(misread) - {"searxng"} for x in r.get("results") or []]
    found = [f for f in found if f]
    return sorted(set().union(*found)) if len(found) >= COVERED else []


JOB_ID = re.compile(r"\brj_[a-f0-9]{24}\b")
GONE = ("job_not_found", "source_not_found", "not_ready", "no_report")


def saved_job_ids(root, limit=40):
    """Research job ids named in earlier runs' JSON files under root, newest file first."""
    files, ids = [], []
    for d, _, names in os.walk(root):
        for n in names:
            p = os.path.join(d, n)
            if n.endswith((".json", ".jsonl")) and os.path.isfile(p) and os.path.getsize(p) <= 5_000_000:
                files.append((os.path.getmtime(p), p))
    for _, p in sorted(files, reverse=True):
        with open(p, errors="replace") as f:
            for i in JOB_ID.findall(f.read()):
                if i not in ids:
                    ids.append(i)
        if len(ids) >= limit:
            break
    return ids[:limit]


def guarded_quotes(rep):
    """(source id, quote) for each citation whose source passed the page guard; only those are sent to the scorer."""
    ok = {s.get("source_id") for s in rep.get("sources") or [] if (s.get("guard") or {}).get("status") == "ok"}
    return [(c["source_id"], c["quote"]) for f in rep.get("findings") or [] for c in f.get("citations") or []
            if c.get("source_id") in ok and 12 <= len(c.get("quote") or "") <= 600]


def citation_scorer(j, tries=5, seconds=120):
    """Which citation scorer answers? Re-checks one saved, guarded citation: no research job, no live read. The quote is
    its own claim, so a working scorer has an easy question. A source that can't be checked is "not measured"."""
    why, end = "no saved research job", time.monotonic() + seconds
    for jid in saved_job_ids(os.path.dirname(j.out)):
        if time.monotonic() > end:
            return {"outcome": "not measured", "reason": "out of time"}
        r = j.call("research_report", {"job_id": jid}, timeout=60)
        if r.get("status") in GONE:
            why = "research_report: %s" % r["status"]
            continue
        if r.get("status") != "ok":
            return {"outcome": "not measured", "reason": "research_report: %s" % r.get("status")}
        quotes = guarded_quotes(r.get("report") or {})
        why = why if quotes else "no guarded source with a quote"
        for sid, quote in quotes:
            if not tries or time.monotonic() > end:
                return {"outcome": "not measured", "reason": why}
            tries -= 1
            v = j.call("verify", {"job_id": jid, "source_id": sid, "quote": quote, "claim": quote, "check_live": False}, timeout=60)
            if v.get("status") in GONE:
                why = "verify: %s" % v["status"]
                continue
            if v.get("status") != "ok":
                return {"outcome": "not measured", "reason": "verify: %s" % v.get("status")}
            if (v.get("quote") or {}).get("status") not in ("present_at_locator", "moved") or (v.get("integrity") or {}).get("cleaned_ok") is False:
                why = "the saved copy no longer matches"   # the gateway doesn't ask the scorer then
                continue
            s = v.get("support") or {}
            method = s.get("method") or None
            return {"outcome": "answered" if method and not method.startswith("error:") else "scorer did not answer", "status": v["status"],
                    "method": method, "verdict": s.get("verdict"), "score": s.get("score"), "job_id": jid, "source_id": sid}
    return {"outcome": "not measured", "reason": why}


def job_engines(j):
    q, rows, misread = env("QUERY", "python 3.14 free threading"), [], []
    for e in [x.strip() for x in env("ENGINES", "bing,brave,yahoo,duckduckgo,google").split(",") if x.strip()]:
        r = j.call("search", {"query": q, "engines": [e], "location": env("LOCATION", "none")})   # plain by default: no default location
        info = (r.get("engines") or {}).get(e) or {}
        rows.append({"engine": e, "status": r.get("status"), "results": len(r.get("results") or []),
                     "reason": r.get("reason") or r.get("error_code") or info.get("reason") or (r.get("left_out") or {}).get(e),
                     **({"retry_at": info["retry_at"]} if info.get("retry_at") else {}),
                     "top": [x.get("url") for x in (r.get("results") or [])[:3]],
                     **({"location_shown": (info.get("page_shape") or {}).get("location_shown", info.get("location_shown"))}
                        if "location_shown" in (info.get("page_shape") or {}) or "location_shown" in info else {})})
        if is_misread(rows[-1], info):
            misread.append(e)
        time.sleep(int(env("GAP", "5")))
    note = ""
    if misread:   # one more search for all of them: does a normal search still work without them?
        covered = covering_engines(j, q, misread)
        for r in rows:
            if r["engine"] in misread:
                r.update(misread=True, covered_by=covered or [])
        note = " (%s answered another query; a normal search %s)" % (", ".join(misread), "still works through " + ", ".join(covered) if covered
                                                                     else "could not be checked" if covered is None else "did not fill up either")
    bad = [r for r in rows if r["status"] not in ("ok", "partial") or not r["results"]]
    sent = alert({"job": "engines", "status": "failing", "summary": "SerpVet engines: %s failing%s" % (", ".join(r["engine"] for r in bad), note),
                  "failing": bad, "checked": len(rows)}) if bad else "nothing_to_send"
    saved = {"rows": rows, "misread": len(misread), "alert": sent}
    j.save("engines.json", saved)   # kept even if the run is stopped during the next check
    try:   # after the alert, and only reported: it changes neither the alert nor the exit code
        scorer = citation_scorer(j)
    except Exception as e:  # an unreadable file or an answer of another shape
        scorer = {"outcome": "not measured", "reason": type(e).__name__}
    j.save("engines.json", {**saved, "citation_scorer": scorer})
    return {"rows": rows, "failing": len(bad), "misread": len(misread), "alert": sent, "citation_scorer": scorer}


_INPUT = re.compile(r"<input\b[^>]*>", re.I)


def yacy_token(html):
    # YaCy's admin forms need the page's transactionToken; plain GETs to admin pages are refused without it.
    # Attribute order and quoting vary, so each <input> is read on its own.
    for tag in _INPUT.findall(html or ""):
        if re.search(r"name\s*=\s*[\"']?transactionToken\b", tag, re.I):
            m = re.search(r"value\s*=\s*[\"']([^\"']+)[\"']", tag, re.I)
            if m:
                return m.group(1)
    return None


def yaml_safe(value):
    # SearXNG's settings put the YaCy password inside double quotes; a " or \ would break settings.yml.
    return '"' not in value and "\\" not in value


def yacy_crawl_query(url, token, depth=2):
    # A same-domain crawl of one start URL: text indexed, media skipped, old copies kept.
    p = {"crawlingstart": "1", "crawlingMode": "url", "crawlingURL": url, "crawlingDepth": str(depth), "range": "domain",
         "mustmatch": ".*", "mustnotmatch": "", "crawlingQ": "on", "indexText": "on", "indexMedia": "off",
         "storeHTCache": "on", "cachePolicy": "iffresh", "deleteold": "off", "agentName": "yacybot"}
    if token:
        p["transactionToken"] = token
    return urllib.parse.urlencode(p)


def yacy_opener(base, user, password):
    mgr = urllib.request.HTTPPasswordMgrWithDefaultRealm()
    mgr.add_password(None, base, user, password)
    return urllib.request.build_opener(urllib.request.HTTPDigestAuthHandler(mgr), urllib.request.HTTPBasicAuthHandler(mgr))


def http_status(opener, url, timeout=20):
    try:
        with opener.open(url, timeout=timeout) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, ""
    except Exception as e:  # unreachable, timeout
        return type(e).__name__, ""


YACY_QUEUES = ("loaderqueue", "localcrawlerqueue", "limitcrawlerqueue", "noloadcrawlerqueue")   # remote crawls are other peers' work
YACY_POLL, YACY_STEADY = 10, 3   # seconds between two readings; readings in a row that must be alike


def yacy_state(xml):
    """Pages in the index, pages waiting per crawl queue, and whether the crawl is paused, from YaCy's /api/status_p.xml;
    None when a number is missing."""
    def number(path):
        pat = "".join(r"<%s\b[^>]*>(?:(?!</%s>).)*?" % (t, t) for t in path[:-1]) + r"<%s>\s*([\d.,]+)\s*</%s>" % (path[-1], path[-1])
        m = re.search(pat, xml or "", re.S)
        digits = re.sub(r"\D", "", m.group(1)) if m else ""
        return int(digits) if digits else None
    pages, waiting = number(("dbsize", "urlpublictext")), {q: number((q, "size")) for q in YACY_QUEUES}
    if pages is None or None in waiting.values():
        return None
    return {"pages": pages, "waiting": waiting, "paused": bool(re.search(r"<localcrawlerqueue>(?:(?!</localcrawlerqueue>).)*<state>\s*paused", xml, re.S))}


def crawl_delay(url, timeout=10):
    """Seconds the site's robots.txt asks YaCy to leave between two pages; 0 when it asks for none or can't be read."""
    try:
        with urllib.request.urlopen(urllib.parse.urljoin(url, "/robots.txt"), timeout=timeout) as r:
            lines = r.read(500_000).decode("utf-8", "replace").splitlines()
        rules = urllib.robotparser.RobotFileParser()
        rules.modified()   # without a date the parser answers None
        rules.parse(lines)
        return int(rules.crawl_delay("yacybot") or 0)
    except Exception:   # no robots.txt, unreachable, timeout
        return 0


def yacy_settled(read, limit, quiet=0, clock=time.monotonic, sleep=time.sleep):
    """Reads YaCy's state until nothing waits in a crawl queue and the index stopped growing, YACY_STEADY readings in a row
    that span at least `quiet` seconds: a crawl just started has an empty queue too, and a page is counted in no queue while
    it is being indexed or while it waits out the site's crawl delay. Returns
    (outcome, last state, seconds): done, still_indexing, crawl_paused or status_unreadable."""
    start, last, alike, unreadable, since = clock(), None, 0, 0, 0
    while True:
        state = read()
        if state is None:
            unreadable, alike = unreadable + 1, 0
            if unreadable >= YACY_STEADY:
                return "status_unreadable", last, round(clock() - start)
        else:
            unreadable = 0
            idle = not any(state["waiting"].values())
            if state["paused"] and state["waiting"]["localcrawlerqueue"]:
                return "crawl_paused", state, round(clock() - start)
            alike = (alike + 1 if last and last["pages"] == state["pages"] else 1) if idle else 0
            last = state
            if alike == 1:
                since = clock()
            if alike >= YACY_STEADY and clock() - since >= quiet:
                return "done", state, round(clock() - start)
        if clock() - start + YACY_POLL > limit:
            return "still_indexing" if last else "status_unreadable", last, round(clock() - start)
        sleep(YACY_POLL)


def job_yacy(j):
    base = env("YACY_URL", "http://yacy:8090").rstrip("/")
    user, password = env("YACY_USER", "admin"), env("YACY_PASSWORD")
    anon, _ = http_status(urllib.request.build_opener(), base + "/Status.html")
    schemes = []
    try:
        urllib.request.build_opener().open(base + "/Status.html", timeout=20)
    except urllib.error.HTTPError as e:   # which login schemes YaCy offers (Basic, Digest), from its 401 challenge
        schemes = sorted({h.split()[0] for h in e.headers.get_all("WWW-Authenticate") or [] if h.strip()})
    except Exception:
        pass
    out = {"yacy_url": base, "anonymous": anon, "auth_schemes": schemes, "password_set": bool(password)}
    if password:
        out["password_yaml_safe"] = yaml_safe(password)   # yes/no only; the password is never printed
    if not password:
        out["status"] = "no_password"
        return out
    op = yacy_opener(base, user, password)
    login, _ = http_status(op, base + "/Status.html")
    out["admin_login"] = login
    if login != 200:
        out["status"] = "login_failed" if isinstance(login, int) else "unreachable"
        return out
    crawls = []
    for seed in [s.strip() for s in env("SEEDS").split(";;;") if s.strip()][:20]:
        if not re.match(r"^https?://[^\s/]+", seed):
            crawls.append({"seed": seed, "status": "invalid_url"})
            continue
        code, page = http_status(op, base + "/Crawler_p.html")
        token = yacy_token(page)
        code, _ = http_status(op, base + "/Crawler_p.html?" + yacy_crawl_query(seed, token, int(env("CRAWL_DEPTH", "2"))), timeout=60)
        crawls.append({"seed": seed, "status": code, "token": bool(token)})
    out["crawls"] = crawls

    def read():
        code, body = http_status(op, base + "/api/status_p.xml")
        return yacy_state(body) if code == 200 else None

    q = env("QUERY")
    waited = bool(q) and any(c["status"] == 200 for c in crawls)   # only a search after a new crawl has to wait
    if waited:
        limit, delay = int(env("YACY_WAIT", "900")), max(crawl_delay(c["seed"]) for c in crawls if c["status"] == 200)
        quiet = max(YACY_POLL * (YACY_STEADY - 1), delay + YACY_POLL if delay else 0)
        outcome, state, seconds = yacy_settled(read, limit, quiet)
        out["indexing"] = {"outcome": outcome, "seconds": seconds, "quiet_seconds": quiet, "crawl_delay": delay}
    else:
        state = read()
    out["index"] = {"pages": state["pages"], "waiting": sum(state["waiting"].values())} if state else {"status": "unreadable"}
    if waited and outcome != "done":   # a search now would say nothing about the pages still to come
        out["search"] = {"query": q, "status": "not_run", "reason": outcome}
    elif q:
        code, body = http_status(op, base + "/yacysearch.json?" + urllib.parse.urlencode({"query": q, "resource": "local", "maximumRecords": "10"}))
        try:
            items = (json.loads(body).get("channels") or [{}])[0].get("items") or [] if code == 200 else []
        except ValueError:
            items = []
        out["search"] = {"query": q, "status": code, "results": len(items), "top": [i.get("link") for i in items[:5]]}
    out["status"] = "ok"
    out["problems"] = ["crawl %s: %s" % (c["seed"], c["status"]) for c in crawls if c["status"] != 200] + \
        (["indexing: %s after %s s" % (outcome, seconds) + ("; YACY_WAIT has to be above %s" % quiet if limit <= quiet else "")] if waited and outcome != "done" else []) + \
        (["status page: unreadable"] if not waited and not state else []) + \
        (["search: %s" % out["search"]["status"]] if out.get("search", {}).get("status") not in (None, 200, "not_run") else [])
    j.save("yacy.json", out)
    return out


def job_planner(j):
    base = env("PLANNER_URL", "http://llm:8080/v1").rstrip("/")
    op = urllib.request.build_opener()
    code, body = http_status(op, base + "/models")
    try:
        models = [m.get("id") for m in json.loads(body).get("data", [])] if code == 200 else []
    except ValueError:
        models = []
    out = {"planner_url": base, "models_status": code, "models": models[:5]}
    if code != 200:
        out["status"] = "unreachable" if not isinstance(code, int) else "error"
        return out
    question = env("QUESTION", "Is free-threaded Python supported in Python 3.14?")
    req = {"model": models[0] if models else "local", "max_tokens": 200, "temperature": 0,
           "messages": [{"role": "system", "content": "Return 3 short web search queries for the question, one per line, nothing else."},
                        {"role": "user", "content": question}]}
    t0 = time.time()
    try:
        r = op.open(urllib.request.Request(base + "/chat/completions", data=json.dumps(req).encode(), headers={"content-type": "application/json"}), timeout=60)
        text = (json.loads(r.read()).get("choices") or [{}])[0].get("message", {}).get("content") or ""
        out.update({"status": "ok", "seconds": round(time.time() - t0, 1), "queries": [q.strip(" -•\t") for q in text.splitlines() if q.strip()][:5]})
    except Exception as e:
        out.update({"status": "error", "error": type(e).__name__, "seconds": round(time.time() - t0, 1)})
    j.save("planner.json", out)
    return out


def job_answers(j):
    """QUESTION asked of ANSWER_ENGINES through serp action=answers; per engine: status, answer length, citations, the
    citation-check verdicts, cost and the day's spend against the cap. Never prints the answers in full."""
    q = env("QUESTION", "is free-threaded python officially supported in 3.14")
    engines = [e.strip() for e in env("ANSWER_ENGINES", "chatgpt,perplexity,gemini").split(",") if e.strip()]
    args = {"action": "answers", "query": q, "answer_engines": engines}
    if env("TARGET_DOMAIN"):
        args["target_domain"] = env("TARGET_DOMAIN")
    if env("LOCATION"):
        args["location"] = env("LOCATION")
    t0 = time.time()
    r = j.call("serp", args, timeout=600)
    rows = []
    for a in r.get("answers") or []:
        rows.append({"engine": a.get("engine"), "status": a.get("status"), "reason": a.get("reason"), "http_status": a.get("http_status"), "model_used": a.get("model_used"),
                     "answer_chars": len(a.get("answer") or ""), "citations": len(a.get("citations") or []), "citation_check": a.get("citation_check"),
                     "verdicts": [((c.get("check") or {}).get("verdict")) for c in (a.get("citations") or [])], "cost_usd": a.get("cost_usd"),
                     "cost_reported": a.get("cost_reported"), "location_shown": a.get("location_shown"), "visibility": a.get("visibility")})
    out = {"status": r.get("status"), "question": q, "seconds": round(time.time() - t0, 1), "engines": rows, "summary": r.get("summary"), "budget": r.get("budget")}
    j.save("answers.json", {"result": r, "summary": out})
    return out


REFUSED = ("open_engines_only", "http_403")


def job_site(j):
    """Live acceptance of the public site (APP_MODE=public). Fails, never skips: a missing visitor token, a limit that
    does not hold, a private or paid route that answers, or an unhealthy signed-in app all make the job fail."""
    base, q = env("SITE_URL", "http://app-public:8793").rstrip("/"), env("QUERY", "python 3.14 free threading")
    test_ip = env("SITE_TEST_IP", "203.0.113.7")   # TEST-NET-3: a visitor of its own, so the burst limits nobody else

    def get(path, ip=None, url=None):
        h = {"x-requested-with": "serpvet", **({"x-real-ip": ip} if ip else {})}
        req = urllib.request.Request((url or base) + path, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                body = r.read()
                return r.status, (json.loads(body) if "json" in (r.headers.get("content-type") or "") else None), r.headers.get("retry-after")
        except urllib.error.HTTPError as e:
            try:
                return e.code, json.loads(e.read() or b"null"), e.headers.get("retry-after")
            except ValueError:
                return e.code, None, e.headers.get("retry-after")
        except Exception as e:  # unreachable site: a result, not a crash
            return 0, {"status": "transport_error", "detail": type(e).__name__}, None

    pages = {p: get(p)[0] for p in ("/", "/about", "/privacy", "/terms")}
    hc, health, _ = get("/healthz")
    path = "/api/search?" + urllib.parse.urlencode({"q": q})
    c1, s1, _ = get(path)
    c2, s2, _ = get(path)
    s1 = s1 or {}
    results = s1.get("results") or []
    search = {"http": c1, "status": s1.get("status"), "results": len(results), "engines": s1.get("engines"),
              "tags_sample": [{"engines": r.get("engines"), "device": r.get("device")} for r in results[:3]],
              "repeat_http": c2, "repeat_cached": (s2 or {}).get("cached")}
    blocked = {p: get(p)[0] for p in ("/api/grid?" + urllib.parse.urlencode({"q": q}), "/api/audits?" + urllib.parse.urlencode({"query": q}),
                                      "/api/audits/status", "/api/jobs/rj_" + "0" * 24 + "/report")}

    # Limits, as one test visitor: a cached repeat costs no daily search, a fresh search costs one, and the per-minute
    # limit refuses the request after the allowance with 429 and Retry-After. Only one fresh search reaches the engines.
    # Behind a reverse proxy (the public hostname) the proxy sets X-Real-IP itself, so the test visitor is this host's own
    # address and the requests above already count in the app's 60-second window. Start the limits on a fresh window.
    host = urllib.parse.urlsplit(base).hostname or ""
    internal = host in ("app-public", "localhost") or host.startswith("127.")
    pause = int(env("SITE_LIMIT_PAUSE", "0" if internal else "61"))
    if pause > 0:
        time.sleep(pause)
    n, refused_by = 0, None
    def tget(p):
        nonlocal n
        n += 1
        return get(p, ip=test_ip)
    _, u0, _ = tget("/api/usage")
    cc, cs, _ = tget(path)
    _, u1, _ = tget("/api/usage")
    # A query no earlier run asked (the site caches answers for APP_SITE_CACHE_SECONDS), so it must cost one search.
    q2 = env("SITE_FRESH_QUERY") or "%s release notes %s" % (q, time.strftime("%Y%m%d%H%M%S", time.gmtime()))
    fc, fs, _ = tget("/api/search?" + urllib.parse.urlencode({"q": q2}))
    _, u2, _ = tget("/api/usage")
    used = lambda u: ((u or {}).get("used") or {}).get("search")
    per_minute, burst_at, retry_after = int(env("SITE_PER_MINUTE", "30")), None, None
    while n <= per_minute + 2:
        c, body, ra = tget("/api/usage")
        if c == 429:
            # the app answers JSON {"status":"rate_limited"}; anything else came from a proxy in front of it
            burst_at, retry_after = n, ra
            refused_by = "app" if (body or {}).get("status") == "rate_limited" else "proxy"
            break
    limits = {"daily_limit": ((u0 or {}).get("limits") or {}).get("search"), "used_before": used(u0),
              "cached_repeat": {"http": cc, "cached": (cs or {}).get("cached"), "used_after": used(u1)},
              "fresh_search": {"http": fc, "cached": (fs or {}).get("cached"), "status": (fs or {}).get("status"), "used_after": used(u2)},
              "per_minute": per_minute, "refused_at_request": burst_at, "retry_after_s": retry_after,
              "refused_by": refused_by, "fresh_window_pause_s": pause}
    limits_ok = (cc == 200 and limits["cached_repeat"]["cached"] is True and used(u1) == used(u0)
                 and fc == 200 and limits["fresh_search"]["cached"] is False and used(u2) == (used(u0) or 0) + 1
                 and isinstance(limits["daily_limit"], int) and limits["daily_limit"] > 0
                 and burst_at == per_minute + 1 and bool(retry_after) and refused_by == "app")

    # The signed-in app and the gateway behind it stay healthy next to the public site.
    ah, ahb, _ = get("/healthz", url=env("APP_URL", "http://app:8792").rstrip("/"))
    st = j.call("status", {})
    signed_in = {"app_healthz": ah, "app_status": (ahb or {}).get("status"), "app_mode": (ahb or {}).get("mode"),
                 "gateway_status": st.get("status"), "gateway_version": st.get("version")}
    signed_in_ok = ah == 200 and (ahb or {}).get("status") == "alive" and (ahb or {}).get("mode") != "public" and st.get("status") == "ok"

    gateway = None
    tf = env("VISITOR_TOKEN_FILE", "/appsecrets/app-public.token")
    if os.path.exists(tf):
        with open(tf) as f:
            v = Job(j.name, j.gw, f.read().strip(), j.out, tf)
        tries = {"serp answers": ("serp", {"query": q, "action": "answers"}),
                 "serp answers (AI Mode)": ("serp", {"query": q, "action": "answers", "answer_engines": ["google_ai_mode"]}),
                 "search sources both": ("search", {"query": q, "sources": "both"}),
                 "search engines free": ("search", {"query": q, "engines": "free"}),
                 "search engines google": ("search", {"query": q, "engines": ["google"]}),
                 "google_search": ("google_search", {"query": q}),
                 "research": ("research", {"question": q, "wait_seconds": 1})}
        refusals = {k: v.call(t, a).get("status") for k, (t, a) in tries.items()}
        allowed = v.call("search", {"query": q, "sources": "open"})
        gateway = {"refusals": refusals, "all_refused": all(x in REFUSED for x in refusals.values()),
                   "open_search": {"status": allowed.get("status"), "results": len(allowed.get("results") or [])}}
    ok = (all(c == 200 for c in pages.values()) and hc == 200 and (health or {}).get("mode") == "public" and c1 == 200
          and search["repeat_cached"] is True and all(c == 404 for c in blocked.values())
          and gateway is not None and gateway["all_refused"] and limits_ok and signed_in_ok)
    out = {"status": "ok" if ok else "failed", "site": base, "pages": pages, "health": health, "search": search,
           "blocked_routes": blocked, "limits": {**limits, "ok": limits_ok}, "signed_in": {**signed_in, "ok": signed_in_ok},
           "gateway_as_visitor": gateway if gateway else "missing: no VISITOR_TOKEN_FILE (fails the job)"}
    j.save("site.json", out)
    return out


def job_guard(j):
    """The page guard's status, then one research job (QUESTION, DEPTH default 1) and the guard records of the pages it
    read: per source the guard status, findings and input, never the page text."""
    st = j.call("research_status", {})
    ae = st.get("answer_engines") or {}
    out = {"version": st.get("version"), "pagevet": st.get("pagevet"), "google_grounded": st.get("google_grounded"),
           "answer_engines_budget": (ae.get("openrouter") or {}).get("daily_usd_cap") if isinstance(ae.get("openrouter"), dict) else ae.get("budget")}
    q, t0 = env("QUESTION", "is free-threaded python officially supported in 3.14"), time.time()
    r = j.call("research", {"question": q, "depth": int(env("DEPTH", "1")), "wait_seconds": 240}, timeout=300)
    jid = r.get("job_id")
    while jid and not r.get("report_sha256") and r.get("status") not in ("completed", "failed", "cancelled", "error") \
            and not r.get("error") and time.time() - t0 < 1200:
        time.sleep(20)
        r = j.call("research", {"question": q, "job_id": jid, "wait_seconds": 60})
    js = j.call("export", {"job_id": jid, "format": "json"}) if jid else {}
    j.save("research.json", r)
    j.save("export-json.json", js)
    rep = report_of(js) or {}
    rows = [{"source_id": s.get("source_id") or s.get("id"), "url": s.get("url"), "guard": s.get("guard")} for s in rep.get("sources") or []]
    failures = [f for f in (rep.get("failures") or r.get("failures") or []) if isinstance(f, dict) and str(f.get("status", f.get("failure", ""))).startswith("guard_")]
    counts = {}
    for row in rows:
        k = (row["guard"] or {}).get("status", "none")
        counts[k] = counts.get(k, 0) + 1
    out.update({"question": q, "job_id": jid, "job_status": r.get("status"), "stop_reason": rep.get("stop_reason"), "wall_s": round(time.time() - t0, 1),
                "sources": len(rows), "guard_counts": counts, "guarded_sources": rows[:12], "guard_failures": failures[:12],
                "report_sha256": r.get("report_sha256")})
    return out


def job_grounded(j):
    """One grounded_answer call (Google-grounded Gemini, display-only): the status, the answer's length and the number of
    sources and links, never the answer text, its sources or its Search Suggestions (they are shown to a person or not
    kept at all)."""
    q = env("QUESTION", "is free-threaded python officially supported in 3.14")
    t0 = time.time()
    r = j.call("grounded_answer", {"question": q}, timeout=120)
    keys = sorted(r.keys()) if isinstance(r, dict) else []
    def n(k):
        v = r.get(k) if isinstance(r, dict) else None
        return len(v) if isinstance(v, (list, str)) else None
    st = j.call("research_status", {})
    return {"question": q, "status": r.get("status"), "error": r.get("error"), "reason": r.get("reason"), "seconds": round(time.time() - t0, 1),
            "keys": keys, "answer_chars": n("answer"), "sources": n("sources"), "supports": n("supports"), "grounded": r.get("grounded"),
            "queries_used": r.get("queries_used"), "budget": r.get("budget"), "search_suggestions": bool(r.get("search_suggestions_html")),
            "google_grounded": st.get("google_grounded"), "pagevet": st.get("pagevet")}


GSC_DIR = "docs/examples/search-console-synthetic"


def job_gsc(j):
    """Search Console and Bing exports through track (no Google call, nothing stored): the repo's synthetic sample
    files, each checked against the totals they must give. FAILS when any check fails."""
    def read(name):
        with open(repo_path(os.path.join(env("GSC_DIR", GSC_DIR), name))) as f:
            return f.read()
    ai, perf, bing, two = read("gsc-generative-ai-pages.csv"), read("gsc-performance-pages.csv"), read("bing-ai-grounding.csv"), read("gsc-export.csv")
    a = j.call("track", {"action": "search_console", "content": ai})
    jn = j.call("track", {"action": "search_console", "content": perf, "ai_content": ai})
    p = j.call("track", {"action": "search_console", "content": two})
    k = j.call("track", {"action": "keywords", "content": bing})
    top = {x.get("page", "").rsplit("/", 1)[-1]: x for x in (jn.get("top") or [])}
    checks = {
        "ai_alone": a.get("status") == "ok" and a.get("impressions") == 11150 and a.get("rows") == 7 and "AI Overviews + AI Mode combined" in (a.get("measures") or ""),
        "joined_by_page": jn.get("status") == "ok" and (top.get("original-paint") or {}).get("ai_to_web_impressions") == 0.599 and (top.get("certified") or {}).get("ai_to_web_impressions") == 0.039,
        "performance_two_periods": p.get("status") == "ok" and p.get("export") == "performance" and len(p.get("queries") or []) == 14,
        "bing_grounding_queries": k.get("status") == "ok" and k.get("provider") == "bing_ai_performance" and k.get("queries") == 4
                                  and (k.get("set_queries") or [{}])[0].get("query") == "ford f-150 trim levels explained",
    }
    j.save("gsc.json", {"ai": a, "joined": jn, "performance": p, "keywords": k})
    out = {"status": "ok" if all(checks.values()) else "fail", "checks": checks,
           "statuses": {"ai": a.get("status"), "joined": jn.get("status"), "performance": p.get("status"), "keywords": k.get("status")},
           "reasons": {n: r.get("reason") for n, r in (("ai", a), ("joined", jn), ("performance", p), ("keywords", k)) if r.get("error")}}
    if out["status"] != "ok":
        raise RuntimeError("gsc checks failed: " + json.dumps(out)[:280])
    return out


def slug(text):
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:60] or "topic"


def topics_from_env():
    """QUERIES items as (topic, query): "topic|query", or the query alone (it is then its own topic)."""
    out = []
    for item in queries_from_items():
        topic, _, query = item.rpartition("|")
        out.append(((topic or query).strip(), query.strip()))
    return out


def queries_from_items():
    items = split_items(env("QUERIES"))
    if not items and env("QFILE"):
        with open(repo_path(env("QFILE"))) as f:
            items = [l.strip() for l in f if l.strip() and not l.startswith("#")]
    return items


def job_aicited(j):
    """One serp action=features look per topic; the AI Overview's references written as JSON for another tool to read."""
    import hashlib
    topics = topics_from_env()
    cap = int(env("AICITED_MAX", "6"))
    if not topics:
        raise RuntimeError("aicited needs QUERIES (or QFILE): one query per topic")
    if len(topics) > cap:
        raise RuntimeError("aicited: %d topics is over AICITED_MAX=%d (one Google search each, inside the hourly budget)" % (len(topics), cap))
    st = j.call("research_status", {})
    providers = ((st.get("google") or {}).get("providers")) or {}
    billed = sorted(p for p in ("serpapi", "serper") if (providers.get(p) or {}).get("configured"))
    if billed and env("AICITED_ALLOW_SERP_API") != "yes":
        out = {"status": "refused", "reason": "billed_serp_api_configured", "providers": billed, "google_calls": 0,
               "hint": "the features look would use a billed SERP API (up to two calls a topic); set AICITED_ALLOW_SERP_API=yes to allow it"}
        j.save("aicited.json", out)
        return out
    dest = os.path.join(env("EXPORT_DIR"), slug(env("EXPORT_NAME", os.path.basename(j.out)))) if env("EXPORT_DIR") else j.out
    os.makedirs(dest, exist_ok=True)
    gap, rows, urls, domains, calls, tried = float(env("GAP", "20")), [], set(), set(), 0, 0
    for i, (topic, query) in enumerate(topics):
        if i:
            time.sleep(gap)
        r = j.call("serp", {"action": "features", "query": query, "devices": ["desktop"], "samples": 1}, timeout=300)
        attempts = r.get("attempts") or []
        done = sum(1 for a in attempts if a.get("status") in ("ok", "no_results"))   # looks that returned a results page
        calls += done
        tried += len(attempts)
        snap = (r.get("snapshots") or [{}])[-1] if r.get("status") == "ok" else {}
        aio = snap.get("ai_overview") or {}
        refs = [{"index": x.get("index", n), "title": x.get("title"), "url": x.get("url"), "domain": x.get("domain")}
                for n, x in enumerate(aio.get("references") or []) if isinstance(x, dict) and x.get("url")]
        text = aio.get("text") or ""
        shown = bool((snap.get("present") or {}).get("ai_overview") or aio)
        doc = {"schema": "serpvet.ai_cited_sources/v1", "topic": topic, "query": query, "status": r.get("status"), "reason": r.get("reason") or r.get("hint"),
               "captured_at": snap.get("captured_at"), "device": r.get("device"), "language": r.get("language"), "country": r.get("country"),
               "provider": r.get("provider"), "coverage": r.get("coverage"), "attempts": attempts, "raw_sha256": snap.get("raw_sha256"),
               "ai_overview": {"shown": shown, "citations": aio.get("citations"), "text_chars": len(text),
                               "text_sha256": hashlib.sha256(text.encode()).hexdigest() if text else None,
                               "references": refs, "cited_domains": sorted({x["domain"] for x in refs if x["domain"]})}}
        fname = "%02d-%s.json" % (i + 1, slug(topic))
        with open(os.path.join(dest, fname), "w") as f:
            json.dump(doc, f, indent=1, sort_keys=True)
        urls.update(x["url"] for x in refs)
        domains.update(doc["ai_overview"]["cited_domains"])
        rows.append({"topic": topic, "query": query, "file": fname, "status": r.get("status"), "provider": r.get("provider"), "google_calls": done, "attempts": len(attempts),
                     "ai_overview_shown": shown, "citations": aio.get("citations"), "references": len(refs), "cited_domains": len(doc["ai_overview"]["cited_domains"])})
    ok = [x for x in rows if x["status"] == "ok"]
    out = {"status": "ok" if len(ok) == len(rows) else "partial" if ok else "no_capture", "schema": "serpvet.ai_cited_sources/v1", "export_dir": dest,
           "topics": len(rows), "captured": len(ok), "ai_overview_shown": sum(1 for x in rows if x["ai_overview_shown"]),
           "citations_listed": sum(1 for x in rows if x["citations"] == "listed"), "references": sum(x["references"] for x in rows),
           "unique_urls": len(urls), "unique_domains": len(domains), "google_calls": calls, "attempts": tried, "answer_engine_calls": 0, "grounded_answer_calls": 0, "rows": rows}
    with open(os.path.join(dest, "index.json"), "w") as f:
        json.dump(out, f, indent=1, sort_keys=True)
    if env("EXPORT_OWNER"):
        uid, gid = (int(x) for x in env("EXPORT_OWNER").split(":"))
        for name in [""] + os.listdir(dest):
            os.chown(os.path.join(dest, name), uid, gid)
    j.save("aicited.json", out)
    if not ok:
        raise RuntimeError("aicited: no topic was captured (%s)" % ", ".join(sorted({str(x["status"]) for x in rows})))
    return out


JOBS = {"answers": job_answers, "check": job_check, "auto": job_auto, "report": job_report, "events": job_events, "compare": job_compare, "study": job_study,
        "run1": job_run1, "lfpush": job_lfpush, "import": job_import, "compare3": job_compare3, "peek": job_peek, "drift": job_drift, "engines": job_engines, "mcp": job_mcp, "crawl": job_crawl, "yacy": job_yacy, "planner": job_planner, "site": job_site,
        "guard": job_guard, "grounded": job_grounded, "aicited": job_aicited, "gsc": job_gsc}


OK_SEARCH = ("ok", "partial", "no_results")   # the search ran; it may have found nothing


def problems(name, result):
    """What went wrong in a job that ran to the end without raising, as short phrases; an empty list when nothing did. A
    schedule sees only the exit code, so each of these fails the run. Every job names what counts as success, so a status
    nobody thought of is a problem, not a pass."""
    def unless(label, status, good=("ok",)):
        return [] if status in good else ["%s: %s" % (label, status)]
    if name == "check":
        return unless("gateway", result.get("status")) + unless("search", result["search"]["status"], ("ok", "partial")) + unless("read", result["read"].get("status"), ("ok", "partial"))
    if name in ("auto", "planner", "yacy", "grounded"):
        return unless(name, result.get("status")) + list(result.get("problems") or [])
    if name == "answers":
        return unless("answers", result.get("status"), ("ok", "partial"))
    if name == "guard":
        return unless("research job", result.get("job_status"))
    if name == "events":
        return [] if result.get("state") else ["no job state"]
    if name == "report":
        return ["no_report"] if result.get("status") == "no_report" else []
    if name == "aicited":
        return unless("captures", result.get("status"), ("ok", "partial"))
    if name in ("compare", "study", "lfpush"):
        return ["exit code %s" % result["returncode"]] if result.get("returncode") else []
    if name == "run1":
        return ["%s exit code %s" % (k, result[k]) for k in ("run", "scorer") if result.get(k)]
    if name == "import":   # empty_answer: an AI Mode page that was saved, but showed no answer
        return [p for r in result for p in unless(r.get("query"), r.get("status"), OK_SEARCH + ("empty_answer",))] or ([] if result else ["nothing to import"])
    if name == "compare3":   # no_saved_searches: normal before the first captures
        return [p for r in result for p in unless(r.get("query"), r.get("status"), ("ok", "partial", "no_saved_searches"))] or ([] if result else ["no queries"])
    if name == "drift":
        unsent = ["%d changed, alert %s" % (result["changed"], result["alert"])] if result.get("changed") and not str(result.get("alert")).startswith("sent_2") else []
        # every unmeasured question fails the run with its reason, an empty answer too: Google's page may have changed
        return [p for r in result["rows"] for p in (["%s: %s" % (r.get("query"), r["reason"])] if r.get("status") == "not_measured"
                                                    else unless(r.get("query"), r.get("capture"), OK_SEARCH))] + unsent + ([] if result["rows"] else ["no queries"])
    if name == "engines":   # a delivered alert is this job's signal: an engine can be refused for weeks
        return ["%d failing, alert %s" % (result["failing"], result["alert"])] if result.get("failing") and not str(result.get("alert")).startswith("sent_2") else []
    return []   # crawl, mcp, gsc and site fail on their own; peek prints a file


def main():
    name = env("JOB", "check")
    if name not in JOBS:
        print(json.dumps({"status": "unknown_job", "job": name, "jobs": sorted(JOBS)}))
        return 2
    token_file = env("TOKEN_FILE", "/run/token")
    with open(token_file) as f:
        token = f.read().strip()
    out = os.path.join(env("OUT_DIR", "/out"), f"{name}-{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}")
    os.makedirs(out, exist_ok=True)
    ENV["_OPS_OUT"] = out
    print("out:", out, flush=True)
    try:
        result = JOBS[name](Job(name, env("GATEWAY_URL", "http://gateway:8788"), token, out, token_file))
    except Exception as e:  # report, alert, and fail the run so a scheduler sees it
        err = (type(e).__name__ + ": " + str(e))[:300]
        sent = alert({"job": name, "status": "error", "summary": "SerpVet %s job failed: %s" % (name, err[:120]), "error": err})
        print(json.dumps({"status": "error", "job": name, "error": err, "alert": sent}), flush=True)
        return 1
    if isinstance(result, dict) and result.get("status") == "failed":
        # a check that ran but found a fault (a page down, a limit not holding, a closed route answering) alerts and
        # fails the run, so a schedule reports it the same way as a job that could not run
        parts = sorted(k for k, v in result.items() if isinstance(v, dict) and v.get("ok") is False)
        result["alert"] = alert({"job": name, "status": "failing", "summary": "SerpVet %s check failed%s" % (name, (": " + ", ".join(parts)) if parts else ""),
                                 "failing": parts})
        print(json.dumps(result, indent=1, default=str)[:20000], flush=True)
        return 1
    found = problems(name, result)
    print(json.dumps(result, indent=1, default=str)[:20000], flush=True)
    if not found:
        return 0
    sent = "already_tried" if name == "engines" else alert({"job": name, "status": "failing", "summary": "SerpVet %s job: %s" % (name, "; ".join(found)[:200]), "failing": found[:20]})
    print(json.dumps({"status": "failed", "job": name, "problems": found[:20], "alert": sent}), flush=True)
    return 1


if __name__ == "__main__":
    sys.exit(main())
