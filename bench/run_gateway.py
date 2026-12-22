#!/usr/bin/env python3
"""Run benchmark questions through a SerpVet gateway (research jobs) and save one JSON per question.

    python3 bench/run_gateway.py --gateway http://127.0.0.1:8788 --token-file secrets/http-client.token \
        --questions bench/questions.jsonl --out runs/run1 [--ids A1,B1] [--repeat 1] [--pause 25]

Resumable: questions whose output file exists are skipped. Writes <out>/DONE with a UTC timestamp at the end, then
`python3 bench/run_gateway.py --score ...` (or bench/scorer.py directly) turns the outputs into scores.
Standard library only; the token is read from a file and never printed.
"""
import argparse, json, os, sys, time, urllib.request, urllib.error

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "adapters"))


def call(gw, token, tool, args, timeout=170):
    req = urllib.request.Request(gw.rstrip("/") + "/v1/call", data=json.dumps({"tool": tool, "arguments": args}).encode(),
                                 headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        return {"status": "http_%d" % e.code, "error": True}
    except Exception as e:  # network errors are results, not crashes
        return {"status": "transport_error", "error": True, "detail": type(e).__name__}


def run(a):
    token = open(a.token_file).read().strip()
    qs = [json.loads(l) for l in open(a.questions) if l.strip()]
    if a.ids:
        want = set(a.ids.split(","))
        qs = [q for q in qs if q["id"] in want]
    os.makedirs(a.out, exist_ok=True)
    budgets = {"max_seconds": a.max_seconds, "max_pages": a.max_pages, "max_searches": a.max_searches}
    for rep in range(1, a.repeat + 1):
        for q in qs:
            name = q["id"] if a.repeat == 1 else "%s.r%d" % (q["id"], rep)
            path = os.path.join(a.out, name + ".json")
            if os.path.exists(path):
                continue
            t0 = time.time()
            s = call(a.gateway, token, "research_start", {"objective": q["question"], "budgets": budgets})
            j, p = s.get("job_id"), None
            while j:
                p = call(a.gateway, token, "research_progress", {"job_id": j})
                if p.get("state") in ("completed", "failed", "cancelled", "partial") or time.time() - t0 > a.max_seconds + 120:
                    break
                time.sleep(5)
            r = call(a.gateway, token, "research_report", {"job_id": j}) if j else {"status": "start_failed", "detail": s}
            r["_bench"] = {"id": q["id"], "repeat": rep, "job_id": j, "wall_seconds": round(time.time() - t0, 1), "progress": p}
            with open(path + ".tmp", "w") as f:
                json.dump(r, f, indent=1)
            os.replace(path + ".tmp", path)
            print("%s %s %.0fs" % (name, (p or {}).get("state", r.get("status")), time.time() - t0), flush=True)
            time.sleep(a.pause)   # keeps the browser search routes under their rate limits
    with open(os.path.join(a.out, "DONE"), "w") as f:
        f.write(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))


def normalize(a):
    """Writes results.jsonl; returns how many questions got a report from a job that did not fail."""
    from normalize import gateway_report
    reports = 0
    with open(os.path.join(a.out, "results.jsonl"), "w") as out:
        for fn in sorted(os.listdir(a.out)):
            if not fn.endswith(".json") or fn in ("run.json",):
                continue
            d = json.load(open(os.path.join(a.out, fn)))
            b = d.get("_bench") or {}
            if not d.get("report"):
                rec = {"system": "ours", "question_id": b.get("id"), "repeat": b.get("repeat", 1), "status": d.get("status", "failed"), "answer": "", "claims": []}
            else:
                u = (b.get("progress") or {}).get("usage", {})
                reports += (b.get("progress") or {}).get("state") not in ("failed", "cancelled")
                rec = gateway_report(d["report"], question_id=b.get("id"), repeat=b.get("repeat", 1), wall_s=b.get("wall_seconds"),
                                     searches=u.get("searches"), pages_read=u.get("pages"))
            out.write(json.dumps(rec) + "\n")
    print("wrote", os.path.join(a.out, "results.jsonl"))
    return reports


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--gateway", default="http://127.0.0.1:8788")
    ap.add_argument("--token-file")
    ap.add_argument("--questions", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "questions.jsonl"))
    ap.add_argument("--out", required=True)
    ap.add_argument("--ids")
    ap.add_argument("--repeat", type=int, default=1)
    ap.add_argument("--pause", type=int, default=25)
    ap.add_argument("--max-seconds", type=int, default=300)
    ap.add_argument("--max-pages", type=int, default=10)
    ap.add_argument("--max-searches", type=int, default=10)
    ap.add_argument("--normalize", action="store_true", help="only write <out>/results.jsonl from saved outputs")
    a = ap.parse_args()
    if a.normalize:
        normalize(a)
    else:
        if not a.token_file:
            ap.error("--token-file is required to run questions")
        run(a)
        sys.exit(0 if normalize(a) else 1)   # no question got a report: the run failed
