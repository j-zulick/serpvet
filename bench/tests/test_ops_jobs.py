"""Tests for ops_jobs.py: a local fake gateway records calls; synthetic data only."""
import datetime
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
sys.path.insert(0, HERE)
import ops_jobs  # noqa: E402

PAGES = [{"url_key": "a.example/1", "ranks": [1, 1, None]}, {"url_key": "b.example/2", "ranks": [2, None, None]},
         {"url_key": "c.example/3", "ranks": [None, 2, 1]}]


def pages(*names, **extra):
    """An open engine's answer: one result per name; the fields as the gateway sends them."""
    return {"status": "ok", "results": [{"url": "https://%s.example/p" % n, "url_key": "%s.example/p" % n} for n in names],
            "engines": {"yahoo": {"status": "ok", "state": "results", "results": len(names)}}, "left_out": {}, **extra}


class Fake(BaseHTTPRequestHandler):
    calls = []
    hooks = []
    billed = False
    refuse = False
    hook_status = 204
    search = None   # engine-check tests: {engine: answer}; an int is an HTTP status, "drop" closes the connection
    saved = None    # citation-scorer tests: {job id or (job id, source id): answer}, same special answers
    captures = {}   # drift tests: {query: the capture's answer}
    asked = None    # drift tests on an open engine: {query: answer, or a list of answers in turn}

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        Fake.calls.append(body)
        if self.path == "/hook":
            Fake.hooks.append(body)
            self.send_response(Fake.hook_status); self.end_headers(); return
        if Fake.refuse:
            self.send_response(403); self.send_header("content-length", "0"); self.end_headers(); return
        a = body.get("arguments", {})
        if Fake.asked is not None and body.get("tool") == "search":
            out = Fake.asked[a["query"]]
            out = (out.pop(0) if len(out) > 1 else out[0]) if isinstance(out, list) else out
            out = out() if callable(out) else out
            if out == "drop":
                return
            data = json.dumps(out).encode()
            self.send_response(200); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(data))); self.end_headers()
            self.wfile.write(data); return
        if (Fake.search is not None and body.get("tool") == "search") or (Fake.saved is not None and body.get("tool") in ("research_report", "verify")):
            out = (Fake.search[a["engines"][0]] if body["tool"] == "search" else
                   Fake.saved.get(a["job_id"] if body["tool"] == "research_report" else (a["job_id"], a["source_id"]), {"status": "job_not_found", "error": True}))
            if out == "drop":
                return   # no answer at all: the server closes the connection
            data = b"{}" if isinstance(out, int) else json.dumps(out).encode()
            self.send_response(out if isinstance(out, int) else 200)
            self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(data))); self.end_headers()
            self.wfile.write(data); return
        if self.path == "/mcp":
            m = body.get("method")
            modern = self.headers.get("mcp-protocol-version") == "2026-07-28"
            res = ({"supportedVersions": ["2026-07-28"], "resultType": "complete", "_meta": {"io.modelcontextprotocol/serverInfo": {"version": "9.9.9"}}} if m == "server/discover"
                   else {"tools": [{"name": "search"}, {"name": "read"}], **({"resultType": "complete", "ttlMs": 0, "cacheScope": "private"} if modern else {})} if m == "tools/list"
                   else {"protocolVersion": "2025-11-25", "serverInfo": {"version": "9.9.9"}})
            data = json.dumps({"jsonrpc": "2.0", "id": body.get("id"), "result": res}).encode()
            self.send_response(200); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(data))); self.end_headers()
            self.wfile.write(data); return
        if body["tool"] == "status":
            out = {"status": "ok", "version": "9.9.9"}
        elif body["tool"] == "serp" and a.get("action") == "compare":
            out = {"status": "ok", "conditions": [{"search_id": 1}, {"search_id": 2}, {"search_id": 3}], "pages": PAGES,
                   "grid_url": "https://app.example/grid?query=" + a["query"]}
        elif body["tool"] == "serp" and a.get("action") == "history" and a["query"] == "history down":
            out = {"status": "failed", "error": True}
        elif body["tool"] == "serp" and a.get("action") == "history":
            # like the real tool: rows carry results only when with_results is asked for
            s1 = {"id": 2, "device": "desktop", "session": "signed_out", "fetched_at": "t2", "left_out": {"ai_overview": 1}}
            s0 = {"id": 1, "device": "desktop", "session": "signed_out", "fetched_at": "t1", "left_out": {}}
            if a.get("with_results"):
                s1["results"] = [{"url_key": "a.example/1"}, {"url_key": "z.example/9"}]
                s0["results"] = [{"url_key": "a.example/1"}, {"url_key": "b.example/2"}]
            out = {"status": "ok", "searches": [s1, s0]}
        elif body["tool"] == "serp" and a.get("action") == "capture" and a["query"] in Fake.captures:
            out = Fake.captures[a["query"]]
        elif body["tool"] == "serp" and a.get("action") == "capture":
            out = {"status": "ok", "condition": "desktop/signed_out", "search_id": 2, "results": [{"url": "https://a.example/1"}], "left_out": {"bing": "not_asked"},
                   "engines": {"google": {"status": "ok", "blocks": {"ad": 0, "local_pack": 1, "sponsored_listings": 1, "knowledge_panel": 0},
                                          "extraction": "parser", "page_shape": {"layout": "rso", "title_links": 7, "headings": ["Places"]}}}}
        elif body["tool"] == "research_status":
            out = {"status": "ok", "google": {"providers": {"serpapi": {"configured": Fake.billed}, "browser": {"configured": True}}}}
        elif body["tool"] == "serp" and a.get("action") == "features":
            shown = "solar" not in a["query"]
            refs = [{"index": 0, "title": "Guide", "url": "https://a.example/guide", "domain": "a.example"},
                    {"index": 1, "title": "Shop", "url": "https://b.example/shop", "domain": "b.example"}]
            out = ({"status": "engine_unavailable", "error": True, "attempts": [{"provider": "browser", "status": "captcha"}]} if "blocked" in a["query"] else
                   {"status": "ok", "query": a["query"], "device": "desktop", "language": "en", "provider": "browser", "coverage": "browser_parsed" if shown else "presence_only",
                    "attempts": [{"provider": "browser", "status": "ok"}],
                    "snapshots": [{"captured_at": "2026-01-01T00:00:00.000Z", "present": {"ai_overview": shown},
                                   **({"ai_overview": {"references": refs, "cited_domains": ["a.example", "b.example"], "text": "Synthetic overview text.", "citations": "listed"}} if shown else {})}]})
        elif body["tool"] == "serp" and a.get("action") == "answers":
            out = {"status": "partial", "summary": {"engines_answered": 1}, "budget": {"spent_usd_today": 0.01, "daily_usd_cap": 2},
                   "answers": [{"engine": "chatgpt", "status": "ok", "answer": "A long synthetic answer.", "cost_usd": 0.01, "cost_reported": True,
                                "citations": [{"url": "https://a.example/1", "check": {"verdict": "supported"}}, {"url": "https://b.example/2"}],
                                "citation_check": {"checked": 1, "supported": 1}},
                               {"engine": "gemini", "status": "answer_budget_exhausted"}]}
        elif body["tool"] == "serp" and a.get("surface") == "ai_mode":
            out = {"status": "ok", "answer_id": 3, "answer": "synthetic", "citations": [{"url": "https://a.example/1", "check": {"verdict": "partial"}}], "citation_check": {"checked": 1}}
        elif body["tool"] == "serp":
            out = {"status": "ok", "search_id": 7, "label": "import:other", "results": [{"rank": 1}], "page": {"session_seen_on_page": "signed_out"}}
        elif body["tool"] == "crawl":
            rendered = a.get("render") == "browser"
            out = {"status": "ok", "records": [{"url": a["url"], **({"fetched_via": "browser", "device": a.get("device")} if rendered else {"fetched_via": "http"})}],
                   **({"browser": {"device": a.get("device"), "pages_rendered": 1, "pages_refused": 0}} if rendered else {})}
        elif body["tool"] == "search":
            out = ({"status": "failed", "results": [], "engines": {"brave": {"state": "failed", "reason": "upstream_rate_limited", "retry_at": "t9"}}}
                   if a.get("engines") == ["brave"] else {"status": "ok", "results": [{"url": "https://a.example/"}],
                   **({"engines": {"google": {"state": "ok", "page_shape": {"location_shown": {"place": "Pittsburgh, PA", "basis": "footer"}}}}}
                      if a.get("engines") == ["google"] else {})})
        elif self.path == "/hook":
            out = {"ok": True}
        else:
            out = {"status": "ok", "results": []}
        data = json.dumps(out).encode()
        self.send_response(200); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(data))); self.end_headers()
        self.wfile.write(data)

    def log_message(self, *a):
        pass


class OpsJobsTest(unittest.TestCase):
    def setUp(self):
        self.srv = HTTPServer(("127.0.0.1", 0), Fake)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.d = tempfile.mkdtemp()
        self.tok = os.path.join(self.d, "token"); open(self.tok, "w").write("synthetic-token\n")
        Fake.calls = []
        Fake.hooks = []
        Fake.refuse = False
        Fake.hook_status = 204
        Fake.search = None
        Fake.saved = None
        Fake.captures = {}
        Fake.asked = None

    def tearDown(self):
        self.srv.shutdown()

    def run_job(self, **env):
        e = {**os.environ, "GATEWAY_URL": "http://127.0.0.1:%d" % self.srv.server_port, "TOKEN_FILE": self.tok, "OUT_DIR": self.d, **env}
        return subprocess.run([sys.executable, os.path.join(HERE, "ops_jobs.py")], env=e, capture_output=True, text=True)

    def test_overlap_and_top(self):
        self.assertEqual(ops_jobs.overlap(PAGES, 0, 1), round(1 / 3, 3))
        self.assertEqual(ops_jobs.overlap(PAGES, 0, 2), 0.0)
        self.assertEqual(ops_jobs.top(PAGES, 1), ["a.example", "c.example"])
        self.assertEqual(ops_jobs.site_of("es.quora.example/q"), "quora.example")
        self.assertEqual(ops_jobs.site_of("www.dealer.example/used"), "dealer.example")
        self.assertEqual(ops_jobs.site_of("dealer.example/used"), "dealer.example")
        same_site = [{"url_key": "dealer.example/a", "ranks": [1, None, None]}, {"url_key": "www.dealer.example/b", "ranks": [None, None, 1]}]
        self.assertEqual(ops_jobs.overlap(same_site, 0, 2), 0.0)
        self.assertEqual(ops_jobs.site_overlap(same_site, 0, 2), 1.0)

    def test_check_and_import_jobs(self):
        p = self.run_job(JOB="check", QUERY="q", READ_URL="https://example.org/")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn('"version": "9.9.9"', p.stdout)
        self.assertNotIn("synthetic-token", p.stdout)
        p = self.run_job(JOB="import", IMPORT_PAGES="q one|||H4sIAAAA;;;q two|||H4sIBBBB", IMP_DEVICE="mobile", IMP_SESSION="signed_out")
        self.assertEqual(p.returncode, 0, p.stderr)
        sent = [c["arguments"] for c in Fake.calls if c["tool"] == "serp"]
        self.assertEqual([s["query"] for s in sent], ["q one", "q two"])
        self.assertEqual((sent[0]["devices"], sent[0]["sessions"], sent[0]["html_gz_b64"]), (["mobile"], ["signed_out"], "H4sIAAAA"))
        self.assertNotIn("account", sent[0])

    def test_a_failure_found_by_a_job_fails_the_run(self):
        """A schedule sees only the exit code."""
        P = ops_jobs.problems
        for name, bad, good in [
                ("compare", {"returncode": 2}, {"returncode": 0}), ("lfpush", {"returncode": 1}, {"returncode": 0}),
                ("run1", {"run": 0, "scorer": 1}, {"run": 0, "scorer": 0}),
                ("import", [{"query": "a", "status": "ok"}, {"query": "b", "status": "invalid_page"}], [{"query": "a", "status": "no_results"}, {"query": "b", "status": "empty_answer"}]),
                ("compare3", [{"query": "a", "status": "failed"}], [{"query": "a", "status": "no_saved_searches"}]), ("compare3", [], [{"query": "a", "status": "ok"}]),
                ("planner", {"status": "unreachable"}, {"status": "ok"}), ("yacy", {"status": "login_failed"}, {"status": "ok"}),
                ("guard", {"job_status": "running"}, {"job_status": "ok"}), ("guard", {"job_status": "http_429"}, {"job_status": "ok"}),
                ("yacy", {"status": "ok", "problems": ["search: 500"]}, {"status": "ok", "problems": []}),
                ("drift", {"rows": [{"query": "a", "capture": "captcha"}]}, {"rows": [{"query": "a", "capture": "no_results"}]}),
                ("answers", {"status": "failed"}, {"status": "partial"}), ("grounded", {"status": "http_403"}, {"status": "ok"}),
                ("auto", {"status": "daily_job_limit"}, {"status": "ok"}), ("events", {"state": None}, {"state": "completed"}),
                ("report", {"status": "no_report"}, {"status": "completed"}), ("aicited", {"status": "refused"}, {"status": "partial"})]:
            self.assertEqual(len(P(name, bad)), 1, name)
            self.assertEqual(P(name, good), [], name)
        for sent, n in [("sent_204", 0), ("sent_500", 1), ("not_configured", 1), ("failed: timed out", 1)]:
            self.assertEqual(len(P("engines", {"failing": 1, "alert": sent})), n, sent)
        self.assertEqual(P("engines", {"failing": 0, "alert": "nothing_to_send"}), [])
        ok = {"status": "ok", "search": {"status": "ok"}, "read": {"status": "ok"}}
        self.assertEqual(P("check", ok), [])
        self.assertEqual(P("check", {**ok, "read": {"status": "http_403"}}), ["read: http_403"])

    def test_the_quieter_failures_also_fail_the_run(self):
        P = ops_jobs.problems
        self.assertEqual(P("drift", {"rows": [{"query": "a", "capture": "ok"}], "changed": 1, "alert": "not_configured"}), ["1 changed, alert not_configured"])
        self.assertEqual(P("drift", {"rows": [{"query": "a", "capture": "ok"}], "changed": 1, "alert": "sent_204"}), [])
        self.assertEqual(P("auto", {"status": "ok", "problems": ["verify: http_403"]}), ["verify: http_403"])

        class Job:   # research works, everything after it is refused
            def call(self, tool, args, timeout=0):
                return {"status": "ok", "job_id": "rj_x", "report_sha256": "0" * 64} if tool == "research" else {"status": "http_403", "error": True}

            def save(self, *a):
                pass
        old = dict(ops_jobs.ENV)
        try:
            ops_jobs.ENV["QUESTION"] = "q"
            self.assertEqual(ops_jobs.job_auto(Job())["problems"], ["markdown export: http_403", "JSON export: http_403"])
        finally:
            ops_jobs.ENV.clear(); ops_jobs.ENV.update(old)
        p = self.run_job(JOB="import", IMPORT_PAGES="q one|||H4sIAAAA;;;no separator here", ALERT_WEBHOOK="")
        self.assertEqual(p.returncode, 1, p.stdout)
        self.assertIn("item 2: invalid_item", p.stdout)
        self.assertNotIn("no separator here", p.stdout, "the item can be page data")

    def test_run_gateway_counts_only_reports_from_jobs_that_did_not_fail(self):
        import argparse
        import run_gateway
        report = {"summary": "s", "findings": [], "sources": []}
        for i, (state, rep, want) in enumerate([("failed", report, 0), ("completed", report, 1), ("completed", None, 0)]):
            out = os.path.join(self.d, "rg%d" % i); os.makedirs(out)
            with open(os.path.join(out, "A1.json"), "w") as f:
                json.dump({"report": rep, "_bench": {"id": "A1", "progress": {"state": state}}}, f)
            self.assertEqual(run_gateway.normalize(argparse.Namespace(out=out)), want, state)
            self.assertEqual(len(open(os.path.join(out, "results.jsonl")).readlines()), 1)

    def test_every_job_fails_when_the_gateway_refuses_everything(self):
        Fake.refuse = True
        qf = os.path.join(self.d, "q.txt"); open(qf, "w").write("one query\n")
        jobs = {"check": {}, "auto": {"QUESTION": "q"}, "events": {"PEEK": "rj_x"}, "guard": {}, "grounded": {}, "answers": {}, "compare3": {"QUERIES": "a"},
                "drift": {"QUERIES": "a"}, "engines": {"ENGINES": "bing", "GAP": "0"}, "import": {"IMPORT_PAGES": "a|||H4sIAAAA"},
                "compare": {"QUERY": "a"}, "study": {"QFILE": qf, "GAP": "0"}}
        for name, extra in jobs.items():
            p = self.run_job(JOB=name, ALERT_WEBHOOK="", **extra)
            self.assertEqual(p.returncode, 1, name + ": " + p.stdout[-600:] + p.stderr[-300:])
            self.assertNotIn("synthetic-token", p.stdout + p.stderr, name)
        p = self.run_job(JOB="drift", QUERIES="a", DRIFT_ENGINE="google", ALERT_WEBHOOK="")
        self.assertEqual(p.returncode, 1, p.stdout)

    def test_exit_code_and_alert_of_a_failed_run(self):
        hook = "http://127.0.0.1:%d/hook" % self.srv.server_port
        p = self.run_job(JOB="planner", PLANNER_URL="http://127.0.0.1:1/v1", ALERT_WEBHOOK=hook)
        self.assertEqual(p.returncode, 1, p.stdout)
        self.assertEqual([(h["job"], h["status"], h["failing"]) for h in Fake.hooks], [("planner", "failing", ["planner: unreachable"])])
        self.assertIn('"problems": ["planner: unreachable"]', p.stdout)
        p = self.run_job(JOB="yacy", YACY_URL="http://127.0.0.1:1", YACY_PASSWORD="", ALERT_WEBHOOK="")
        self.assertEqual(p.returncode, 1, p.stdout)
        p = self.run_job(JOB="compare3", QUERIES="q one")
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)

    def test_page_blocks_reads_the_google_engine_entry_not_the_registry_left_out(self):
        self.assertEqual(ops_jobs.page_blocks({"left_out": {"bing": "engine_unavailable"},
                                               "engines": {"google": {"blocks": {"ai_overview": 1, "ad": 0}}}}), {"ai_overview": 1})
        self.assertEqual(ops_jobs.page_blocks({"engine_outcomes": {"google": {"blocks": {"local_pack": 2}}}, "left_out": {}}), {"local_pack": 2})
        self.assertEqual(ops_jobs.page_blocks({"left_out": {"ai_overview": 1, "unresolved_links": 0}}), {"ai_overview": 1}, "imports")
        self.assertEqual(ops_jobs.page_blocks({"left_out": {"bing": "engine_unavailable"}}), {})
        self.assertTrue(ops_jobs.ai_shown({"engine_outcomes": {"google": {"blocks": {"ai_overview": 1}}}}))

    def test_report_names_each_source(self):
        run = os.path.join(self.d, "run"); os.makedirs(run)
        rep = {"job_id": "rj_x", "findings": [{"claim": "c", "citations": [{"source_id": "S1"}]}],
               "sources": [{"source_id": "S1", "source_type": {"type": "primary", "why": "x"}, "url": "https://a.example/", "coverage": "complete"}]}
        with open(os.path.join(run, "export-json.json"), "w") as f:
            json.dump({"content": json.dumps({"report": rep})}, f)
        p = self.run_job(JOB="report", PEEK=run)
        self.assertEqual(p.returncode, 0, p.stdout)
        out = json.loads(p.stdout[p.stdout.index("{"):])
        self.assertEqual(out["sources"], [{"id": "S1", "type": "primary", "url": "https://a.example/", "coverage": "complete"}])
        self.assertEqual(out["findings"][0]["cites"], ["S1"])

    def test_compare3_and_unknown_job(self):
        p = self.run_job(JOB="compare3", QUERIES="alpha;;;beta")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn('"in_vs_off": 0.333', p.stdout)
        self.assertIn('"grid_url": "https://app.example/grid?query=alpha"', p.stdout)
        self.assertEqual(self.run_job(JOB="nope").returncode, 2)

    def test_drift_and_engines_alert_through_the_webhook(self):
        hook = "http://127.0.0.1:%d/hook" % self.srv.server_port
        p = self.run_job(JOB="drift", DRIFT_ENGINE="google", QUERIES="acme roadster", ALERT_WEBHOOK=hook)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn('"top10_overlap": 0.333', p.stdout)
        self.assertEqual(Fake.hooks[-1]["job"], "drift")
        self.assertEqual(Fake.hooks[-1]["status"], "changed")
        self.assertEqual(Fake.hooks[-1]["summary"], "SerpVet drift: 1 of 1 measured queries changed")
        self.assertTrue(Fake.hooks[-1]["out"].startswith(self.d) and Fake.hooks[-1]["at"].endswith("Z"))
        self.assertEqual(Fake.hooks[-1]["changed"][0]["came"], ["z.example/9"])
        self.assertEqual(Fake.hooks[-1]["changed"][0]["blocks"], {"local_pack": 1, "sponsored_listings": 1}, "non-zero block counts only")
        self.assertEqual(Fake.hooks[-1]["changed"][0]["page"]["title_links"], 7)
        self.assertEqual(Fake.hooks[-1]["changed"][0]["page"]["extraction"], "parser")
        p = self.run_job(JOB="engines", ENGINES="bing,brave", GAP="0", ALERT_WEBHOOK=hook)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual([f["engine"] for f in Fake.hooks[-1]["failing"]], ["brave"])
        self.assertEqual(Fake.hooks[-1]["failing"][0]["reason"], "upstream_rate_limited")
        self.assertEqual(Fake.hooks[-1]["failing"][0]["retry_at"], "t9")
        n = len(Fake.hooks)
        p = self.run_job(JOB="engines", ENGINES="bing", GAP="0")
        self.assertIn('"alert": "nothing_to_send"', p.stdout)
        self.assertEqual(len(Fake.hooks), n, "no webhook set and nothing failing: nothing sent")
        p = self.run_job(JOB="engines", ENGINES="google,bing", GAP="0")
        rows = json.loads(p.stdout[p.stdout.index("{"):])["rows"]
        self.assertEqual(rows[0]["location_shown"], {"place": "Pittsburgh, PA", "basis": "footer"})
        self.assertNotIn("location_shown", rows[1], "engines without a page shape get no location_shown key")

    def drift(self, **env):
        p = self.run_job(**{"JOB": "drift", "DRIFT_ENGINE": "google", "ALERT_WEBHOOK": "http://127.0.0.1:%d/hook" % self.srv.server_port, **env})
        out = json.loads(p.stdout[p.stdout.index("{"):p.stdout.rindex("\n}") + 2])
        return p.returncode, out, {r["query"]: r for r in out["rows"]}

    def test_drift_a_question_google_did_not_answer_today_is_not_measured_and_never_changed(self):
        # every question has two older captures that differ, so comparing those would report a change
        page = {"results": [{"url": "https://a.example/1"}], "search_id": 2}
        Fake.captures = {
            "refused": {"status": "failed", "results": [], "engines": {"google": {"status": "engine_unavailable", "state": "failed", "reason": "engine_cooldown", "retry_at": "t9"}}},
            "no reason": {"status": "failed", "results": [], "engines": {"google": {"status": "engine_unavailable", "state": "failed"}}},
            "nothing found": {"status": "no_results", "results": [], "search_id": 3, "engines": {"google": {"status": "no_results"}}},
            "not saved": {"status": "ok", "results": [{"url": "https://a.example/1"}], "search_id": 9, "engines": {"google": {"status": "ok"}}},
            "no id": {"status": "ok", "results": [{"url": "https://a.example/1"}], "engines": {"google": {"status": "ok"}}},
            "history down": {"status": "ok", **page, "engines": {"google": {"status": "ok"}}},
            "good": {"status": "ok", **page, "engines": {"google": {"status": "ok"}}}}
        code, out, rows = self.drift(QUERIES=";;;".join(Fake.captures), DRIFT_PER_RUN="0")
        self.assertEqual({q: (r["status"], r["reason"]) for q, r in rows.items() if q != "good"},
                         {"refused": ("not_measured", "engine_cooldown"), "no reason": ("not_measured", "engine_unavailable"),
                          "nothing found": ("not_measured", "no_results"), "not saved": ("not_measured", "capture_not_in_history"), "no id": ("not_measured", "capture_not_saved"),
                          "history down": ("not_measured", "history_unavailable")})
        self.assertEqual(rows["refused"]["retry_at"], "t9")
        self.assertFalse([q for q, r in rows.items() if q != "good" and "top10_overlap" in r])
        self.assertEqual((out["checked"], out["measured"], out["not_measured"], out["changed"]), (7, 1, 6, 1))
        self.assertEqual([h["summary"] for h in Fake.hooks if h["status"] == "changed"], ["SerpVet drift: 1 of 1 measured queries changed, 6 not measured"])
        self.assertEqual(code, 1)
        self.assertEqual([h["failing"] for h in Fake.hooks if h["status"] == "failing"],
                         [["refused: engine_cooldown", "no reason: engine_unavailable", "nothing found: no_results", "not saved: capture_not_in_history", "no id: capture_not_saved",
                           "history down: history_unavailable"]])

    def test_drift_that_measured_nothing_fails_and_alerts(self):
        Fake.captures = {"empty": {"status": "no_results", "results": [], "search_id": 3, "engines": {"google": {"status": "no_results"}}}}
        code, out, _ = self.drift(QUERIES="empty")
        self.assertEqual((code, out["measured"]), (1, 0))
        self.assertEqual([(h["status"], h["failing"]) for h in Fake.hooks], [("failing", ["empty: no_results"])])

    def test_drift_takes_a_long_list_in_turns_and_says_what_waits(self):
        qs = ["q%d" % i for i in range(1, 9)]
        day = datetime.date
        first, second = ops_jobs.this_weeks(qs, 4, day(2026, 12, 28)), ops_jobs.this_weeks(qs, 4, day(2027, 1, 4))
        self.assertEqual((first, second), (qs[4:], qs[:4]))
        self.assertEqual(ops_jobs.this_weeks(qs, 4, day(2027, 1, 3)), first, "the same turn all week, Monday to Sunday")
        self.assertEqual(ops_jobs.this_weeks(qs, 4, day(2027, 1, 11)), first)
        self.assertEqual(ops_jobs.this_weeks(qs[:4], 4, day(2026, 12, 28)), qs[:4], "a short list runs whole")
        self.assertEqual(ops_jobs.this_weeks(qs, 0, day(2026, 12, 28)), qs, "0: no turns")
        nine = qs + ["q9"]
        turns = [ops_jobs.this_weeks(nine, 4, day(2026, 12, 28) + datetime.timedelta(weeks=w)) for w in range(3)]
        self.assertEqual(sorted(q for t in turns for q in t), nine)
        self.assertTrue(all(len(t) <= 4 for t in turns))
        _, out, rows = self.drift(QUERIES=";;;".join(qs))
        self.assertEqual(len(rows), 4)
        self.assertEqual(sorted(list(rows) + out["waiting_for_their_week"]), qs)
        asked = [c["arguments"]["query"] for c in Fake.calls if c.get("tool") == "serp" and c["arguments"]["action"] == "capture"]
        self.assertEqual(asked, list(rows))

    # The weekly comparison on an open engine. An earlier run is a saved drift.json in a folder named after its time.
    SETTINGS = {"engine": "yahoo", "num": 10, "language": "en", "location": "none", "keys": 1}

    def saved_run(self, days, rows, seconds=0):
        at = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=days, seconds=seconds)
        d = os.path.join(self.d, at.strftime("drift-%Y%m%dT%H%M%SZ")); os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "drift.json"), "w") as f:
            f.write(rows if isinstance(rows, str) else json.dumps({"rows": [
                {"query": q, "capture": "ok", "settings": self.SETTINGS, "pages": ["%s.example/p" % n for n in names]} for q, names in rows.items()]}))
        return d, at.strftime("%Y-%m-%dT%H:%M:%SZ")

    def open_drift(self, asked, **env):
        Fake.asked, Fake.calls, Fake.hooks = asked, [], []
        return self.drift(**{"DRIFT_ENGINE": "", "DRIFT_PER_RUN": "", "GAP": "0", "QUERIES": ";;;".join(asked), **env})

    def test_open_drift_asks_only_yahoo_and_the_first_run_has_nothing_to_compare(self):
        qs = {"q%d" % i: pages(*"abcdefg") for i in range(1, 9)}
        code, out, rows = self.open_drift(qs, LOCATION="Sarasota, FL")
        self.assertEqual(code, 0)
        self.assertEqual([c for c in Fake.calls], [{"tool": "search", "arguments": {"query": q, "engines": ["yahoo"], "location": "none", "language": "en", "num": 10}} for q in qs])
        self.assertEqual({r["status"] for r in rows.values()}, {"no_previous_capture"})
        self.assertEqual((out["engine"], out["checked"], out["measured"], out["compared"], out["changed"], out["alert"]), ("yahoo", 8, 8, 0, 0, "nothing_to_send"))
        self.assertEqual(Fake.hooks, [])
        for per_run, n in (("0", 8), ("4", 4)):
            _, out, rows = self.open_drift(qs, DRIFT_PER_RUN=per_run)
            self.assertEqual((len(rows), len(out["waiting_for_their_week"])), (n, 8 - n))

    def test_open_drift_compares_with_the_week_before(self):
        _, before_at = self.saved_run(7, {"same": "abcdefg", "one new": "abcdefg", "two new": "abcdefg", "shorter": "abcdefghij", "short enough": "abcdefg", "at the floor": "abcdefgh", "twice": "abcdefg"})
        asked = {"same": pages(*"gfedcba"), "one new": pages(*"abcdefX"), "two new": pages(*"abcdeXY"), "shorter": pages(*"bdfhj"), "short enough": pages(*"abcde"), "at the floor": pages(*"abcdefXY"), "twice": pages(*"aabbccddeefg")}
        code, out, rows = self.open_drift(asked)
        self.assertEqual(code, 0)
        self.assertEqual({q: r["top10_overlap"] for q, r in rows.items()}, {"same": 1.0, "one new": 0.75, "two new": 0.556, "shorter": 1.0, "short enough": 1.0, "at the floor": 0.6, "twice": 1.0})
        self.assertEqual(rows["twice"]["pages"], ["%s.example/p" % n for n in "abcde"], "each page once, out of the first ten results")
        self.assertEqual((out["compared"], out["changed"]), (7, 1))
        self.assertEqual([h["summary"] for h in Fake.hooks], ["SerpVet drift: Yahoo results changed for 1 of 7 compared questions"])
        c = Fake.hooks[0]["changed"][0]
        self.assertEqual((c["query"], c["came"], c["went"], c["before_at"]), ("two new", ["X.example/p", "Y.example/p"], ["f.example/p", "g.example/p"], before_at))
        # a change whose alert was lost fails the run, and is still a change when the job runs again the same day
        Fake.hook_status = 500
        code, out, _ = self.open_drift({"two new": pages(*"abcdeXY")})
        self.assertEqual((code, out["changed"]), (1, 1))
        Fake.hook_status = 204
        code, out, _ = self.open_drift({"two new": pages(*"abcdeXY")})
        self.assertEqual((code, out["changed"], out["alert"]), (0, 1, "sent_204"))

    def test_open_drift_says_when_most_questions_changed(self):
        self.saved_run(7, {"q1": "abcdefg", "q2": "abcdefg", "q3": "abcdefg"})
        self.open_drift({"q1": pages(*"tuvwxyz"), "q2": pages(*"tuvwxyz"), "q3": pages(*"abcdefg")})
        self.assertEqual(Fake.hooks[0]["summary"], "SerpVet drift: Yahoo results changed for 2 of 3 compared questions (possibly noise or an engine-wide change)")

    def test_open_drift_picks_the_right_earlier_run(self):
        good, other = {"q": "abcdefg"}, {"q": "tuvwxyz"}
        now = pages(*"abcdefg")
        failed = json.dumps({"rows": [{"query": "q", "capture": "failed", "status": "not_measured", "settings": self.SETTINGS}]})
        row = {"query": "q", "capture": "ok", "settings": self.SETTINGS, "pages": ["t.example/p"] * 7}
        skipped = [failed, "{not json", "[]", "{}", json.dumps({"rows": 3}), "[" * 200000, json.dumps({"rows": ["q"]}), json.dumps({"rows": [{**row, "pages": "tuvwxyz"}]}),
                   json.dumps({"rows": [{**row, "pages": [1, 2, 3, 4, 5]}]}), json.dumps({"rows": [{"query": "q", "capture": "ok", "top10_overlap": 0.1}]})]
        skipped += [json.dumps({"rows": [{**row, "settings": {**self.SETTINGS, k: v}}]}) for k, v in (("engine", "bing"), ("num", 5), ("language", "de"), ("location", "x"), ("keys", 2))]
        old, before_at = self.saved_run(20, good)
        for i, text in enumerate(skipped):
            self.saved_run(1 + i, text)
        d, _ = self.saved_run(25, other)
        os.utime(os.path.join(old, "drift.json"), (1, 1))   # the folder's time decides, not the file's date
        os.makedirs(os.path.join(self.d, "drift-notes")); os.makedirs(os.path.join(self.d, "engines-20260101T000000Z"))
        code, out, rows = self.open_drift({"q": now})
        self.assertEqual((code, rows["q"]["top10_overlap"], rows["q"]["before_at"]), (0, 1.0, before_at))

    def test_open_drift_does_not_use_today_or_a_list_older_than_35_days(self):
        self.saved_run(0, {"q": "tuvwxyz"})
        self.saved_run(36, {"q": "tuvwxyz"})
        self.assertEqual(self.open_drift({"q": pages(*"abcdefg")})[2]["q"]["status"], "no_previous_capture")
        self.saved_run(34, {"q": "abcdefg"})
        self.assertEqual(self.open_drift({"q": pages(*"abcdefg")})[2]["q"]["top10_overlap"], 1.0)

    def test_open_drift_what_cannot_be_compared_is_not_measured(self):
        later = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=15)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        yahoo = lambda **e: {"status": "failed", "results": [], "engines": {"yahoo": e}, "left_out": {}}
        no_key, link = pages(*"abcdefg"), pages(*"abcdefg")
        del no_key["results"][3]["url_key"]
        link["results"][3]["url_key"] = "r.search.yahoo.com/_ylt=abc"
        asked = {"cooldown": yahoo(status="degraded", state="failed", reason="cooldown", retry_at=later),
                 "off": {"status": "no_engines", "results": [], "engines": {}, "left_out": {"yahoo": "unknown_engine"}},
                 "empty": {"status": "no_results", "results": [], "engines": {"yahoo": {"status": "ok", "state": "zero_results"}}},
                 "misread": yahoo(status="answered_another_query", state="failed", reason="off_topic_dropped:10"),
                 "some dropped": pages(*"abcdef", engines={"yahoo": {"status": "ok", "state": "results", "reason": "off_topic_dropped:4"}}),
                 "four": pages(*"abcd"), "no key": no_key, "link": link, "no object": {**pages(), "results": ["a"] * 7}, "refused": {"status": "http_403", "error": True}, "gone": "drop"}
        want = {"cooldown": "cooldown", "off": "unknown_engine", "empty": "no_results", "misread": "off_topic_dropped:10", "some dropped": "off_topic_dropped:4",
                "four": "only_4_results", "no key": "result_without_url_key", "link": "unresolved_links", "no object": "result_without_url_key", "refused": "http_403", "gone": "transport_error"}
        self.saved_run(7, {q: "tuvwxyz" for q in list(asked) + ["changed"]})
        code, out, rows = self.open_drift({**asked, "changed": pages(*"abcdefg"), "new": pages(*"abcdefg")})
        self.assertEqual({q: r.get("reason") for q, r in rows.items() if r.get("status") == "not_measured"}, want)
        self.assertEqual(rows["cooldown"]["retry_at"], later)
        self.assertFalse([q for q in asked if "pages" in rows[q] or "top10_overlap" in rows[q]])
        self.assertEqual(sum(r["capture"] != "ok" for r in out["rows"]), out["not_measured"], "how the daily reader counts them")
        self.assertEqual((code, out["checked"], out["measured"], out["compared"], out["changed"]), (1, 13, 2, 1, 1))
        self.assertEqual([(h["status"], h["summary"]) for h in Fake.hooks][0], ("changed", "SerpVet drift: Yahoo results changed for 1 of 1 compared questions, 11 not measured"))
        self.assertEqual(Fake.hooks[1]["status"], "failing")
        self.assertEqual(len(Fake.calls) - len(Fake.hooks), 13, "a long pause is not waited out")

    def test_open_drift_waits_out_a_short_pause_once(self):
        def paused(seconds):
            at = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(seconds=seconds)
            return {"status": "failed", "results": [], "engines": {"yahoo": {"status": "degraded", "state": "failed", "reason": "cooldown", "retry_at": at.strftime("%Y-%m-%dT%H:%M:%S.000Z")}}}
        short = paused(3)
        until = short["engines"]["yahoo"]["retry_at"]
        now = lambda: datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        code, out, rows = self.open_drift({"q": lambda: pages(*"abcdefg") if now() >= until else short})   # answers only when the pause is over
        self.assertEqual((code, out["measured"], len(Fake.calls)), (0, 1, 2))
        code, out, rows = self.open_drift({"q": [paused(0)]})
        self.assertEqual((code, rows["q"]["reason"], len([c for c in Fake.calls if c.get("tool")])), (1, "cooldown", 2))

    def test_drift_refuses_an_engine_it_does_not_know(self):
        for name in ("searxng", "free", "all", "altavista", "yahoo,bing"):
            Fake.calls = []
            p = self.run_job(JOB="drift", DRIFT_ENGINE=name, QUERIES="a", ALERT_WEBHOOK="")
            self.assertEqual((p.returncode, Fake.calls), (1, []), name)
            self.assertIn("DRIFT_ENGINE must be one of", p.stdout)

    def test_the_komodo_stack_passes_every_drift_setting(self):
        root = os.path.join(HERE, "..")
        names = set(re.findall(r'env\("(DRIFT_[A-Z_]+)"', open(os.path.join(HERE, "ops_jobs.py")).read()))
        self.assertEqual(names, {"DRIFT_ENGINE", "DRIFT_MIN_OVERLAP", "DRIFT_PER_RUN"})
        stack = open(os.path.join(root, "deploy", "komodo", "serpvet-ops.stack.yaml")).read()
        for n in names | {"GAP"}:
            self.assertIn("      %s: ${%s:-}" % (n, n), stack)

    # What the gateway answers when every row an engine gave was dropped as off topic.
    @staticmethod
    def misread(engine, reason="off_topic_dropped:10", status="answered_another_query", results=()):
        return {"status": "failed", "results": list(results), "engines": {engine: {"status": status, "state": "failed", "reason": reason}}}

    # An open search, with the engines that found each row (None: a row without ranks).
    @staticmethod
    def found_by(*ranks):
        return {"status": "ok", "results": [{"url": "https://%d.example/" % i, **({} if r is None else {"ranks": r})} for i, r in enumerate(ranks)]}

    def check_engines(self, search, code=0, hook=True, **env):
        Fake.search, Fake.calls, Fake.hooks = search, [], []
        url = {"ALERT_WEBHOOK": "http://127.0.0.1:%d/hook" % self.srv.server_port} if hook else {}
        p = self.run_job(JOB="engines", ENGINES=",".join(k for k in search if k != "searxng"), GAP="0", QUERY="acme roadster", **url, **env)
        self.assertEqual(p.returncode, code, p.stdout + p.stderr)
        out = json.JSONDecoder().raw_decode(p.stdout[p.stdout.index("{"):])[0]
        extra = [c["arguments"] for c in Fake.calls if c.get("tool") == "search" and c["arguments"]["engines"] == ["searxng"]]
        return out, (Fake.hooks[-1] if Fake.hooks else None), extra

    def test_engines_says_whether_a_normal_search_covers_an_engine_that_answered_another_query(self):
        y, b = {"yahoo": 1}, {"bing": 1}
        works = "SerpVet engines: bing failing (bing answered another query; a normal search still works through yahoo)"
        thin = "SerpVet engines: bing failing (bing answered another query; a normal search did not fill up either)"
        unknown = "SerpVet engines: bing failing (bing answered another query; a normal search could not be checked)"
        for name, answer, covered, summary in [
                ("another engine filled it", self.found_by(y, y, y), ["yahoo"], works),
                ("two rows are too few", self.found_by(y, y), [], thin),
                ("only the misread engine", self.found_by(b, b, b), [], thin),
                ("both engines", self.found_by({**b, **y}, {**b, **y}, {**b, **y}), ["yahoo"], works),
                ("only two of three rows from another engine", self.found_by(y, y, b), [], thin),
                ("no engine named", self.found_by({"searxng": 1}, {"searxng": 2}, {"searxng": 3}), [], thin),
                ("ranks missing", self.found_by(None, None, None), [], thin),
                ("failed", {"status": "failed", "results": []}, [], thin),
                ("never ran", {"status": "operation_failed", "error": True}, [], unknown),
                ("refused", 403, [], unknown),
                ("connection dropped", "drop", [], unknown)]:
            with self.subTest(name):
                out, sent, extra = self.check_engines({"bing": self.misread("bing"), "searxng": answer})
                self.assertEqual((out["failing"], out.get("misread")), (1, 1), "still failing, still alerted")
                self.assertEqual(sent["summary"], summary)
                self.assertEqual([(r["engine"], r["misread"], r["covered_by"], r["reason"]) for r in sent["failing"]],
                                 [("bing", True, covered, "off_topic_dropped:10")])
                self.assertEqual(len(extra), 1)

    def test_engines_asks_once_for_all_misread_engines_and_leaves_other_failures_alone(self):
        limited = {"status": "failed", "results": [],
                   "engines": {"brave": {"status": "failed", "state": "failed", "reason": "upstream_rate_limited", "retry_at": "t9"}}}
        out, sent, extra = self.check_engines({"bing": self.misread("bing"), "brave": limited, "searxng": self.found_by(*[{"yahoo": 1}] * 3)})
        self.assertEqual([r["engine"] for r in sent["failing"]], ["bing", "brave"])
        self.assertEqual((sent["failing"][1]["reason"], sent["failing"][1]["retry_at"]), ("upstream_rate_limited", "t9"))
        self.assertNotIn("misread", sent["failing"][1])
        self.assertEqual((out["failing"], out.get("misread")), (2, 1))
        both = self.found_by(*[{"bing": 1, "brave": 1}] * 3)
        out, sent, extra = self.check_engines({"bing": self.misread("bing"), "brave": self.misread("brave"), "searxng": both}, LOCATION="Austin, TX")
        self.assertEqual(extra, [{"query": "acme roadster", "engines": ["searxng"], "location": "Austin, TX"}], "one extra call for both")
        self.assertEqual([r["covered_by"] for r in sent["failing"]], [[], []], "a misread engine never counts as cover")
        self.assertEqual(out["misread"], 2)

    def test_engines_asks_nothing_more_when_no_engine_was_misread(self):
        row = {"url": "https://a.example/"}
        for name, answer, failing in [
                ("fine", {"status": "ok", "results": [row]}, 0),
                ("text before the reason", self.misread("bing", reason="x off_topic_dropped:3"), 1),
                ("no number", self.misread("bing", reason="off_topic_dropped:"), 1),
                ("the status YaCy gives", self.misread("bing", status="no_results"), 1),
                ("some rows were kept", {**self.misread("bing", results=[row]), "status": "ok"}, 0)]:
            with self.subTest(name):
                out, sent, extra = self.check_engines({"bing": answer, "searxng": self.found_by(*[{"yahoo": 1}] * 3)})
                self.assertEqual((extra, out["failing"], out.get("misread")), ([], failing, 0))
                self.assertNotIn("misread", out["rows"][0])
                self.assertEqual(sorted(out), ["alert", "citation_scorer", "failing", "misread", "rows"])
                if failing:
                    self.assertEqual(sent["summary"], "SerpVet engines: bing failing")

    def test_engines_still_fails_the_run_when_the_alert_about_a_misread_engine_was_not_delivered(self):
        search = {"bing": self.misread("bing"), "searxng": self.found_by(*[{"yahoo": 1}] * 3)}
        for hook in (False, True):   # no webhook set, then one that answers 500
            Fake.hook_status = 500
            out, _, _ = self.check_engines(search, code=1, hook=hook)
            self.assertEqual((out["failing"], out.get("misread")), (1, 1))

    JOB_A, JOB_B = "rj_" + "a" * 24, "rj_" + "b" * 24
    QUOTE = "The roadster weighs 900 kilograms."

    # A finished report: one citation per source, and what the page guard said about each source (None: never guarded).
    def report(self, **guards):
        return {"status": "ok", "report": {
            "findings": [{"claim": "Synthetic claim.", "citations": [{"source_id": s, "quote": self.QUOTE}]} for s in guards],
            "sources": [{"source_id": s, **({"guard": {"status": g}} if g else {})} for s, g in guards.items()]}}

    @staticmethod
    def verified(method="nli:synthetic/model", verdict="supported", quote="present_at_locator", cleaned_ok=True):
        return {"status": "ok", "quote": {"status": quote}, "integrity": {"cleaned_ok": cleaned_ok},
                "support": {"verdict": verdict, "score": 0.99 if method else None, "method": method}}

    def check_scorer(self, saved, files=None, answer=None, code=0):
        """One engine check with a saved run in OUT_DIR; returns the scorer's part, the whole result and the calls it made."""
        for name, text in (files or {"auto-1/export-json.json": json.dumps({"job_id": self.JOB_A})}).items():
            os.makedirs(os.path.dirname(os.path.join(self.d, name)), exist_ok=True)
            with open(os.path.join(self.d, name), "w") as f:
                f.write(text)
        Fake.saved = saved
        out, sent, _ = self.check_engines({"yahoo": answer or {"status": "ok", "results": [{"url": "https://a.example/"}]}}, code=code)
        self.assertEqual({c["tool"] for c in Fake.calls if "tool" in c} - {"search", "research_report", "verify"}, set(), "nothing that starts a job or a model")
        return out["citation_scorer"], out, [c["arguments"] for c in Fake.calls if c.get("tool") == "verify"]

    def test_engines_reports_which_scorer_answered_for_a_guarded_source(self):
        got, out, asked = self.check_scorer({self.JOB_A: self.report(S1=None, S2="blocked", S3="ok"), (self.JOB_A, "S3"): self.verified()})
        self.assertEqual(got, {"outcome": "answered", "status": "ok", "method": "nli:synthetic/model", "verdict": "supported", "score": 0.99,
                               "job_id": self.JOB_A, "source_id": "S3"})
        self.assertEqual(asked, [{"job_id": self.JOB_A, "source_id": "S3", "quote": self.QUOTE, "claim": self.QUOTE, "check_live": False}],
                         "only the guarded source, with no live page read")
        run = [d for d in os.listdir(self.d) if d.startswith("engines-")][0]
        with open(os.path.join(self.d, run, "engines.json")) as f:
            self.assertEqual(json.load(f)["citation_scorer"], got)

    def test_engines_says_when_the_scorer_did_not_answer(self):
        for name, method in [("no method", None), ("empty method", ""), ("scorer error", "error:nli_http_500")]:
            with self.subTest(name):
                got, out, _ = self.check_scorer({self.JOB_A: self.report(S1="ok"), (self.JOB_A, "S1"): self.verified(method, "unreviewed")})
                self.assertEqual((got["outcome"], got["status"], got["method"], got["verdict"]), ("scorer did not answer", "ok", method or None, "unreviewed"))
                self.assertEqual((out["failing"], out["alert"]), (0, "nothing_to_send"), "reported, not alerted")

    def test_engines_never_reads_a_missing_source_as_a_scorer_result(self):
        gone, one = {"status": "source_not_found", "error": True}, self.report(S1="ok")
        for name, saved in [
                ("job gone", {}),
                ("source gone", {self.JOB_A: one, (self.JOB_A, "S1"): gone}),
                ("quote gone", {self.JOB_A: one, (self.JOB_A, "S1"): self.verified(None, "unreviewed", quote="missing")}),
                ("saved copy damaged", {self.JOB_A: one, (self.JOB_A, "S1"): self.verified(None, "unreviewed", cleaned_ok=False)}),
                ("no guarded source", {self.JOB_A: self.report(S1=None, S2="unavailable")}),
                ("report refused", {self.JOB_A: 403}),
                ("report dropped", {self.JOB_A: "drop"}),
                ("verify refused", {self.JOB_A: one, (self.JOB_A, "S1"): 429}),
                ("report of another shape", {self.JOB_A: {"status": "ok", "report": {"findings": ["x"], "sources": 3}}})]:
            with self.subTest(name):
                got, out, _ = self.check_scorer(saved)
                self.assertEqual((got["outcome"], sorted(got)), ("not measured", ["outcome", "reason"]))
                self.assertTrue(got["reason"])
                self.assertEqual((out["failing"], out["alert"]), (0, "nothing_to_send"))

    def test_engines_with_no_saved_job_asks_the_gateway_nothing(self):
        got, _, asked = self.check_scorer({}, files={"check-1/check.json": "{}", "auto-1/notes.txt": self.JOB_A})
        self.assertEqual((got, asked), ({"outcome": "not measured", "reason": "no saved research job"}, []))
        self.assertEqual({c["tool"] for c in Fake.calls}, {"search"})

    def test_engines_tries_the_next_saved_source_and_the_next_job(self):
        saved = {self.JOB_A: self.report(S1="ok"), (self.JOB_A, "S1"): {"status": "source_not_found", "error": True},
                 self.JOB_B: self.report(S4="ok", S5="ok"), (self.JOB_B, "S4"): self.verified(quote="missing"), (self.JOB_B, "S5"): self.verified()}
        got, _, asked = self.check_scorer(saved, files={"run1-1/results.jsonl": json.dumps({"job_id": self.JOB_A}) + "\n" + json.dumps({"job_id": self.JOB_B})})
        self.assertEqual((got["outcome"], got["job_id"], got["source_id"]), ("answered", self.JOB_B, "S5"))
        self.assertEqual(len(asked), 3)

    def test_the_scorer_check_moves_on_from_a_report_that_is_gone_and_stops_at_its_limits(self):
        both = {"auto-1/a.json": json.dumps([self.JOB_A, self.JOB_B])}
        got, _, _ = self.check_scorer({self.JOB_B: self.report(S1="ok"), (self.JOB_B, "S1"): self.verified()}, files=both)
        self.assertEqual((got["outcome"], got["job_id"]), ("answered", self.JOB_B))
        gone = {"status": "source_not_found", "error": True}
        got, _, asked = self.check_scorer({self.JOB_A: self.report(**{"S%d" % i: "ok" for i in range(1, 9)}), **{(self.JOB_A, "S%d" % i): gone for i in range(1, 9)}},
                                          files={"auto-1/a.json": json.dumps(self.JOB_A)})
        self.assertEqual((got, len(asked)), ({"outcome": "not measured", "reason": "verify: source_not_found"}, 5))
        got, _, _ = self.check_scorer({}, files={"auto-1/a.json": json.dumps(["rj_%024x" % i for i in range(50)])})
        self.assertEqual((got["reason"], sum(c.get("tool") == "research_report" for c in Fake.calls)), ("research_report: job_not_found", 40))

    def test_the_scorer_check_has_a_time_limit_and_runs_after_the_rows_are_saved(self):
        os.makedirs(os.path.join(self.d, "auto-1"))
        with open(os.path.join(self.d, "auto-1", "a.json"), "w") as f:
            f.write(json.dumps(self.JOB_A))
        j = ops_jobs.Job("engines", "http://127.0.0.1:%d" % self.srv.server_port, "t", os.path.join(self.d, "engines-1"), self.tok)
        self.assertEqual(ops_jobs.citation_scorer(j, seconds=-1), {"outcome": "not measured", "reason": "out of time"})
        self.assertEqual(Fake.calls, [])
        os.makedirs(j.out)
        real, seen = ops_jobs.citation_scorer, []

        def stopped(job):
            with open(os.path.join(job.out, "engines.json")) as f:
                seen.append(json.load(f))
            raise KeyboardInterrupt
        ops_jobs.citation_scorer = stopped
        try:
            os.environ.update(ENGINES="yahoo", GAP="0")
            self.assertRaises(KeyboardInterrupt, ops_jobs.job_engines, j)
        finally:
            ops_jobs.citation_scorer = real
            del os.environ["ENGINES"], os.environ["GAP"]
        self.assertEqual([r["engine"] for r in seen[0]["rows"]], ["yahoo"])

    def test_the_scorer_check_changes_neither_the_alert_nor_the_exit_code(self):
        silent = {self.JOB_A: self.report(S1="ok"), (self.JOB_A, "S1"): self.verified(None, "unreviewed")}
        got, out, _ = self.check_scorer(silent, answer={"status": "failed", "results": []})
        self.assertEqual((got["outcome"], out["failing"], Fake.hooks[-1]["summary"]), ("scorer did not answer", 1, "SerpVet engines: yahoo failing"))
        self.assertNotIn("citation_scorer", Fake.hooks[-1])
        tools = [c.get("tool", "alert") for c in Fake.calls]
        self.assertLess(tools.index("alert"), tools.index("verify"), "the alert never waits for the scorer")

    def test_aicited_writes_one_file_per_topic_with_one_google_search_each_and_no_answer_engine(self):
        exp = os.path.join(self.d, "exports")
        p = self.run_job(JOB="aicited", QUERIES="Brake rotors|best front brake rotors;;;home solar cost;;;blocked query", GAP="0",
                         EXPORT_DIR=exp, EXPORT_NAME="study-cited", EXPORT_OWNER="%d:%d" % (os.getuid(), os.getgid()))
        self.assertEqual(p.returncode, 0, p.stderr)
        out = json.loads(p.stdout[p.stdout.index("{"):])
        self.assertEqual((out["status"], out["topics"], out["captured"], out["ai_overview_shown"], out["citations_listed"]), ("partial", 3, 2, 1, 1))
        self.assertEqual((out["references"], out["unique_urls"], out["unique_domains"], out["google_calls"], out["attempts"]), (2, 2, 2, 2, 3))
        dest = os.path.join(exp, "study-cited")
        self.assertEqual(sorted(os.listdir(dest)), ["01-brake-rotors.json", "02-home-solar-cost.json", "03-blocked-query.json", "index.json"])
        doc = json.load(open(os.path.join(dest, "01-brake-rotors.json")))
        self.assertEqual((doc["schema"], doc["topic"], doc["query"]), ("serpvet.ai_cited_sources/v1", "Brake rotors", "best front brake rotors"))
        self.assertEqual([r["url"] for r in doc["ai_overview"]["references"]], ["https://a.example/guide", "https://b.example/shop"])
        self.assertNotIn("Synthetic overview text.", json.dumps(doc))          # the overview text is kept as a length and a hash only
        self.assertEqual(doc["ai_overview"]["text_chars"], 24)
        self.assertFalse(json.load(open(os.path.join(dest, "02-home-solar-cost.json")))["ai_overview"]["shown"])
        tools = [(c.get("tool"), (c.get("arguments") or {}).get("action")) for c in Fake.calls]
        self.assertEqual(tools, [("research_status", None)] + [("serp", "features")] * 3)   # one look per topic; nothing else is asked
        self.assertTrue(all(c["arguments"].get("samples") == 1 for c in Fake.calls[1:]))

    def test_aicited_stops_before_google_when_a_billed_serp_api_is_configured_or_the_list_is_too_long(self):
        Fake.billed = True
        try:
            p = self.run_job(JOB="aicited", QUERIES="best front brake rotors", GAP="0")
            out = json.JSONDecoder().raw_decode(p.stdout[p.stdout.index("{"):])[0]
            self.assertEqual((out["status"], out["reason"], out["google_calls"]), ("refused", "billed_serp_api_configured", 0))
            self.assertEqual([c.get("tool") for c in Fake.calls], ["research_status"])
        finally:
            Fake.billed = False
        Fake.calls = []
        p = self.run_job(JOB="aicited", QUERIES=";;;".join("q%d" % i for i in range(7)), GAP="0")
        self.assertEqual(p.returncode, 1)
        self.assertIn("AICITED_MAX", p.stdout)
        self.assertEqual(Fake.calls, [])

    def test_mcp_checks_both_protocol_eras(self):
        p = self.run_job(JOB="mcp")
        self.assertEqual(p.returncode, 0, p.stderr)
        out = json.loads(p.stdout[p.stdout.index("{"):])
        self.assertEqual(out["status"], "ok")
        self.assertEqual(out["modern"]["discover"]["supported"], ["2026-07-28"])
        self.assertEqual(out["modern"]["tools_list"]["cacheScope"], "private")
        self.assertEqual(out["legacy"]["initialize"]["protocolVersion"], "2025-11-25")
        self.assertEqual(out["legacy"]["tools_list"]["tools"], 2)
        self.assertNotIn("synthetic-token", p.stdout)

    def test_answers_reports_each_engine_without_the_answer_text(self):
        p = self.run_job(JOB="answers", QUESTION="best gooseneck kettle", ANSWER_ENGINES="chatgpt, gemini", TARGET_DOMAIN="brightkettle.example")
        self.assertEqual(p.returncode, 0, p.stderr)
        sent = [c["arguments"] for c in Fake.calls if c["tool"] == "serp"][0]
        self.assertEqual(sent, {"action": "answers", "query": "best gooseneck kettle", "answer_engines": ["chatgpt", "gemini"], "target_domain": "brightkettle.example"})
        out = json.loads(p.stdout[p.stdout.index("{"):])
        self.assertEqual([e["status"] for e in out["engines"]], ["ok", "answer_budget_exhausted"])
        self.assertEqual(out["engines"][0]["verdicts"], ["supported", None])
        self.assertEqual(out["budget"]["daily_usd_cap"], 2)
        self.assertNotIn("A long synthetic answer", p.stdout)
        p = self.run_job(JOB="import", IMPORT_PAGES="q|||H4sIAAAA", IMP_SURFACE="ai_mode", IMP_SESSION="signed_in", IMP_ACCOUNT="dedicated_test", IMP_METHOD="browser_pane")
        self.assertEqual(p.returncode, 0, p.stderr)
        sent = [c["arguments"] for c in Fake.calls if c["tool"] == "serp"][-1]
        self.assertEqual((sent["surface"], sent["account"], sent["capture_method"]), ("ai_mode", "dedicated_test", "browser_pane"))
        self.assertIn('"verdicts": [', p.stdout)

    def test_crawl_runs_plain_then_rendered(self):
        p = self.run_job(JOB="crawl", CRAWL_URL="https://shop.example/item")
        self.assertEqual(p.returncode, 0, p.stderr)
        out = json.loads(p.stdout[p.stdout.index("{"):])
        self.assertEqual(out["status"], "ok")
        self.assertEqual(out["plain"]["fetched_via"], ["http"])
        self.assertEqual(out["rendered"]["fetched_via"], ["browser"])
        self.assertEqual(out["rendered"]["device"], ["mobile"])
        self.assertEqual(out["rendered"]["browser"]["pages_rendered"], 1)

    def test_a_job_error_alerts_and_exits_1(self):
        hook = "http://127.0.0.1:%d/hook" % self.srv.server_port
        p = self.run_job(JOB="peek", PEEK=os.path.join(self.d, "missing.json"), ALERT_WEBHOOK=hook)
        self.assertEqual(p.returncode, 1, p.stdout)
        self.assertIn('"status": "error"', p.stdout)
        self.assertEqual(Fake.hooks[-1]["status"], "error")
        self.assertEqual(Fake.hooks[-1]["job"], "peek")
        self.assertIn("FileNotFoundError", Fake.hooks[-1]["error"])
        self.assertNotIn("synthetic-token", json.dumps(Fake.hooks[-1]))
        n = len(Fake.hooks)
        p = self.run_job(JOB="peek", PEEK=os.path.join(self.d, "missing.json"))
        self.assertEqual(p.returncode, 1)
        self.assertIn('"alert": "not_configured"', p.stdout)
        self.assertEqual(len(Fake.hooks), n)


if __name__ == "__main__":
    unittest.main()


def yacy_xml(pages, local=0, loader=0, state="running"):   # the parts of YaCy's own status_p.xml template that matter here
    return ("""<?xml version="1.0"?>
<status>
  <ppm>12</ppm>
  <traffic><in>900</in><crawler>7</crawler></traffic>
  <dbsize>
    <urlpublictext>%s</urlpublictext>
    <urlpublictextSegmentCount>3</urlpublictextSegmentCount>
    <webgraph>0</webgraph>
  </dbsize>
  <loaderqueue>
    <size>%d</size>
    <max>200</max>
  </loaderqueue>
  <localcrawlerqueue>
    <size>%d</size>
    <state>%s</state>
  </localcrawlerqueue>
  <limitcrawlerqueue>
    <size>0</size>
    <state>running</state>
  </limitcrawlerqueue>
  <remotecrawlerqueue>
    <size>9</size>
    <state>paused</state>
  </remotecrawlerqueue>
  <noloadcrawlerqueue>
    <size>0</size>
    <state>running</state>
  </noloadcrawlerqueue>
</status>""" % (pages, loader, local, state))


class FakeYacy(BaseHTTPRequestHandler):
    seen = []
    status = []   # the status pages to answer with, in order; the last one stays

    def log_message(self, *a):
        pass

    def do_GET(self):
        import base64
        ok = self.headers.get("Authorization") == "Basic " + base64.b64encode(b"admin:s3cret").decode()
        if not ok:
            self.send_response(401); self.send_header("WWW-Authenticate", 'Basic realm="yacy"'); self.end_headers(); return
        FakeYacy.seen.append(self.path)
        if self.path.startswith("/Crawler_p.html?"):
            body = b"started"
        elif self.path == "/Crawler_p.html":
            body = b'<input type="hidden" name="transactionToken" value="tok123">'
        elif self.path == "/api/status_p.xml":
            body = (FakeYacy.status.pop(0) if len(FakeYacy.status) > 1 else FakeYacy.status[0]).encode()
        elif self.path.startswith("/yacysearch.json"):
            body = json.dumps({"channels": [{"items": [{"link": "https://docs.example/a"}, {"link": "https://docs.example/b"}]}]}).encode()
        else:
            body = b"ok"
        self.send_response(200); self.end_headers(); self.wfile.write(body)


class YacyJob(unittest.TestCase):
    def test_token_and_crawl_query(self):
        self.assertEqual(ops_jobs.yacy_token('<form><input type="hidden" name="transactionToken" value="abc-1"></form>'), "abc-1")
        self.assertEqual(ops_jobs.yacy_token("<input value='z9' type=hidden name=transactionToken>"), "z9")
        self.assertTrue(ops_jobs.yaml_safe("Ab9+/="))
        self.assertFalse(ops_jobs.yaml_safe('a"b'))
        self.assertFalse(ops_jobs.yaml_safe("a\\b"))
        self.assertIsNone(ops_jobs.yacy_token("<form></form>"))
        q = ops_jobs.yacy_crawl_query("https://docs.example/", "abc-1", 1)
        self.assertIn("crawlingURL=https%3A%2F%2Fdocs.example%2F", q)
        self.assertIn("crawlingDepth=1", q)
        self.assertIn("range=domain", q)
        self.assertIn("transactionToken=abc-1", q)

    def test_job_logs_in_seeds_reports_index_and_searches_without_printing_the_password(self):
        srv = HTTPServer(("127.0.0.1", 0), FakeYacy)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        saved = {}

        class J:
            def save(self, name, obj):
                saved[name] = obj

        old, poll, delay = dict(ops_jobs.ENV), ops_jobs.YACY_POLL, ops_jobs.crawl_delay
        ops_jobs.YACY_POLL = 0.01
        ops_jobs.crawl_delay = lambda url: 0   # no request to the made-up site
        FakeYacy.seen, FakeYacy.status = [], [yacy_xml(40, local=3), yacy_xml(41, loader=1), yacy_xml(42)]
        try:
            ops_jobs.ENV.update({"YACY_URL": "http://127.0.0.1:%d" % srv.server_address[1], "YACY_PASSWORD": "s3cret",
                                 "SEEDS": "https://docs.example/;;;not a url", "QUERY": "free threading"})
            out = ops_jobs.job_yacy(J())
            self.assertEqual(out["status"], "ok")
            self.assertEqual(out["anonymous"], 401)
            self.assertEqual(out["auth_schemes"], ["Basic"])
            self.assertEqual(out["admin_login"], 200)
            self.assertEqual(out["crawls"][0], {"seed": "https://docs.example/", "status": 200, "token": True})
            self.assertEqual(out["crawls"][1]["status"], "invalid_url")
            self.assertEqual(out["index"], {"pages": 42, "waiting": 0})
            self.assertEqual(out["indexing"]["outcome"], "done")
            self.assertEqual(out["problems"], ["crawl not a url: invalid_url"])
            last_status = max(i for i, p in enumerate(FakeYacy.seen) if p == "/api/status_p.xml")
            search = [i for i, p in enumerate(FakeYacy.seen) if p.startswith("/yacysearch.json")]
            self.assertEqual(len(search), 1)
            self.assertGreater(search[0], last_status)   # the search comes after the last look at the queues
            self.assertTrue(out["password_yaml_safe"])
            self.assertEqual(out["search"]["results"], 2)
            self.assertNotIn("s3cret", json.dumps(out))
            self.assertTrue(any("transactionToken=tok123" in p for p in FakeYacy.seen))

            # still indexing when the time is up: no search, and the run fails with the reason
            FakeYacy.seen, FakeYacy.status = [], [yacy_xml(42, local=3)]
            ops_jobs.ENV.update({"SEEDS": "https://docs.example/", "YACY_WAIT": "0"})
            out = ops_jobs.job_yacy(J())
            self.assertEqual(out["search"], {"query": "free threading", "status": "not_run", "reason": "still_indexing"})
            self.assertEqual(out["index"], {"pages": 42, "waiting": 3})
            self.assertEqual(ops_jobs.problems("yacy", out), ["indexing: still_indexing after 0 s; YACY_WAIT has to be above 0.02"])
            self.assertFalse(any(p.startswith("/yacysearch.json") for p in FakeYacy.seen))

            # no new crawl: the search runs at once, whatever else YaCy is doing; no QUERY: nothing to wait for
            ops_jobs.ENV["SEEDS"] = ""
            out = ops_jobs.job_yacy(J())
            self.assertEqual((out["search"]["results"], out["problems"], "indexing" in out), (2, [], False))
            ops_jobs.ENV.update({"SEEDS": "https://docs.example/", "QUERY": ""})
            out = ops_jobs.job_yacy(J())
            self.assertEqual(("search" in out, out["problems"], "indexing" in out), (False, [], False))
            FakeYacy.status = ["<html>an error page</html>"]
            self.assertEqual(ops_jobs.job_yacy(J())["problems"], ["status page: unreadable"])

            ops_jobs.ENV["YACY_PASSWORD"] = "wrong"
            self.assertEqual(ops_jobs.job_yacy(J())["status"], "login_failed")
            ops_jobs.ENV.pop("YACY_PASSWORD")
            self.assertEqual(ops_jobs.job_yacy(J())["status"], "no_password")
        finally:
            ops_jobs.ENV.clear(); ops_jobs.ENV.update(old)
            ops_jobs.YACY_POLL, ops_jobs.crawl_delay = poll, delay
            srv.shutdown()

    def test_state_from_yacys_status_page(self):
        st = ops_jobs.yacy_state(yacy_xml("1,234", local=2, loader=1, state="paused"))
        self.assertEqual(st, {"pages": 1234, "paused": True,
                              "waiting": {"loaderqueue": 1, "localcrawlerqueue": 2, "limitcrawlerqueue": 0, "noloadcrawlerqueue": 0}})
        self.assertFalse(ops_jobs.yacy_state(yacy_xml(5))["paused"])   # the remote crawl is paused, the local one is not
        for page in ("", None, "<html>no</html>", yacy_xml(""), yacy_xml(5).replace("<loaderqueue>", "<other>")):
            self.assertIsNone(ops_jobs.yacy_state(page))

    def test_waits_until_the_queues_are_empty_and_the_index_stands_still(self):
        def run(pages, limit=900, quiet=20):
            now, left = [0], list(pages)

            def sleep(s):
                now[0] += s
            reads = []

            def read():
                reads.append(now[0])
                return ops_jobs.yacy_state(left.pop(0) if len(left) > 1 else left[0])
            outcome, state, seconds = ops_jobs.yacy_settled(read, limit, quiet, clock=lambda: now[0], sleep=sleep)
            return outcome, state and state["pages"], seconds, len(reads)
        # today's case: an empty queue at the start, then pages arrive; the first readings must not count as the end
        self.assertEqual(run([yacy_xml(10), yacy_xml(10), yacy_xml(12), yacy_xml(15, local=4), yacy_xml(15), yacy_xml(15), yacy_xml(15)]), ("done", 15, 60, 7))
        self.assertEqual(run([yacy_xml(10)]), ("done", 10, 20, 3))   # nothing new to index
        self.assertEqual(run([yacy_xml(10, loader=1)], 60), ("still_indexing", 10, 60, 7))
        self.assertEqual(run([yacy_xml(10, local=2, state="paused")]), ("crawl_paused", 10, 0, 1))
        self.assertEqual(run(["", "", yacy_xml(10)]), ("done", 10, 40, 5))   # two unreadable answers are passed over
        self.assertEqual(run([yacy_xml(10), ""]), ("status_unreadable", 10, 30, 4))
        # a crawl delay of 30 s: between two pages YaCy shows an empty queue and a still index for 30 s
        slow = [yacy_xml(n) for n in (10, 11, 12) for _ in range(3)] + [yacy_xml(13)]
        self.assertEqual(run(slow)[1], 10)   # 20 quiet seconds end too early
        self.assertEqual(run(slow, quiet=40), ("done", 13, 130, 14))
        # the limit: 20 is too short in practice because each reading takes time; an unreadable answer starts the count again
        self.assertEqual(run([yacy_xml(10)], 19)[0], "still_indexing")
        self.assertEqual(run([yacy_xml(10), yacy_xml(10), "", yacy_xml(10)]), ("done", 10, 50, 6))
        self.assertEqual(run(["", ""], 10)[:2], ("status_unreadable", None))
        self.assertEqual(run([yacy_xml(10, state="paused")]), ("done", 10, 20, 3))   # paused with nothing waiting

    def test_crawl_delay_from_robots_txt(self):
        class Site(BaseHTTPRequestHandler):
            robots = b""

            def log_message(self, *a):
                pass

            def do_GET(self):
                self.send_response(200 if self.path == "/robots.txt" and Site.robots else 404); self.end_headers(); self.wfile.write(Site.robots)
        srv = HTTPServer(("127.0.0.1", 0), Site)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        url = "http://127.0.0.1:%d/docs/start" % srv.server_address[1]
        try:
            for robots, want in ((b"", 0), (b"User-agent: *\nDisallow: /x\n", 0), (b"User-agent: *\nCrawl-delay: 30\n", 30),
                                 (b"User-agent: yacybot\nCrawl-delay: 45\n\nUser-agent: *\nCrawl-delay: 5\n", 45), (b"User-agent: *\nCrawl-delay: soon\n", 0)):
                Site.robots = robots
                self.assertEqual(ops_jobs.crawl_delay(url), want, robots)
        finally:
            srv.shutdown()
        self.assertEqual(ops_jobs.crawl_delay("http://127.0.0.1:1/"), 0)



class FakeLlm(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        self.send_response(200); self.end_headers(); self.wfile.write(json.dumps({"data": [{"id": "qwen3-1.7b"}]}).encode())

    def do_POST(self):
        self.rfile.read(int(self.headers["content-length"]))
        self.send_response(200); self.end_headers()
        self.wfile.write(json.dumps({"choices": [{"message": {"content": "python 3.14 free threading\n- PEP 779 status\nfree-threaded build support"}}]}).encode())


class PlannerJob(unittest.TestCase):
    def test_lists_models_and_returns_queries(self):
        srv = HTTPServer(("127.0.0.1", 0), FakeLlm)
        threading.Thread(target=srv.serve_forever, daemon=True).start()

        class J:
            def save(self, name, obj):
                pass

        old = dict(ops_jobs.ENV)
        try:
            ops_jobs.ENV["PLANNER_URL"] = "http://127.0.0.1:%d/v1" % srv.server_address[1]
            out = ops_jobs.job_planner(J())
            self.assertEqual(out["status"], "ok")
            self.assertEqual(out["models"], ["qwen3-1.7b"])
            self.assertEqual(out["queries"], ["python 3.14 free threading", "PEP 779 status", "free-threaded build support"])
            ops_jobs.ENV["PLANNER_URL"] = "http://127.0.0.1:1/v1"
            self.assertEqual(ops_jobs.job_planner(J())["status"], "unreachable")
        finally:
            ops_jobs.ENV.clear(); ops_jobs.ENV.update(old)
            srv.shutdown()
