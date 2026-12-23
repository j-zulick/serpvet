# Unit tests for the v3 address policy (no browser, no network beyond literal IPs).
import importlib.util, sys, types
src = open(sys.argv[1]).read().split("async def read(req):")[0]   # policy part only
m = types.ModuleType("p"); sys.modules["camoufox"] = types.ModuleType("camoufox"); ca = types.ModuleType("camoufox.async_api"); ca.AsyncCamoufox = object; sys.modules["camoufox.async_api"] = ca
aio = types.ModuleType("aiohttp"); aio.web = object; sys.modules["aiohttp"] = aio
exec(src, m.__dict__)
bad = ["http://127.0.0.1/", "http://169.254.169.254/metadata/v1/", "http://[::ffff:172.17.0.1]/", "http://[::ffff:a9fe:a9fe]/", "http://2886795265/", "http://0x7f000001/",
       "http://10.0.0.2:8090/", "http://[::1]/", "http://[fd00::1]/", "http://[64:ff9b::a9fe:a9fe]/", "http://[2002:a9fe:a9fe::1]/", "http://100.64.0.1/", "http://198.18.0.1/",
       "http://192.0.0.1/", "http://224.0.0.1/", "http://0.0.0.0/", "http://localhost/", "http://1.1.1.1:8080/", "http://1.1.1.1:6379/", "ftp://1.1.1.1/", "http://user:pw@1.1.1.1/", "file:///etc/passwd", "http://[::]/"]
good = ["http://1.1.1.1/", "https://8.8.8.8/", "http://[2606:4700:4700::1111]/"]
fails = [u for u in bad if m.public(u)] + [u for u in good if not m.public(u)]
assert m.chain_ok(["https://1.1.1.1/", "data:text/html,x", "blob:https://x/1", "about:blank"]) and not m.chain_ok(["https://1.1.1.1/", "http://169.254.169.254/"])
print("policy cases", len(bad) + len(good), "failures", fails)
# /serp device emulation (desktop native; mobile and tablet as Firefox for Android UA + viewport).
full = open(sys.argv[1]).read()
d = types.ModuleType("d"); exec(full[full.index("DEVICES = {"):full.index("def jar(body, url):")], d.__dict__)
dfails = []
if d.device_context("desktop") != {}: dfails.append("desktop default")
if d.device_context("desktop", "UA-x") != {"user_agent": "UA-x"}: dfails.append("desktop keeps clearance UA")
mob = d.device_context("mobile", "UA-x")
if "Mobile" not in mob["user_agent"] or mob["viewport"]["width"] >= 600: dfails.append("mobile UA/viewport")
tab = d.device_context("tablet")
if "Tablet" not in tab["user_agent"] or tab["viewport"]["width"] < 600: dfails.append("tablet UA/viewport")
mob["viewport"]["width"] = 1
if d.DEVICES["mobile"]["viewport"]["width"] == 1: dfails.append("shared viewport mutated")
try: d.device_context("watch"); dfails.append("unknown device accepted")
except ValueError: pass
for name in ('"device": device', '"device_applied": True', '"bad_device"', '"session_applied": True', '"not_signed_in"', '"no_session_cookies"', '{"pws": 0}'):
    if name not in full: dfails.append("missing " + name)
print("device and session cases", 6 + 7, "failures", dfails)
# DuckDuckGo: a page with no results and no "no results" message is reported with a short summary, never its text.
g = types.ModuleType("g"); g.re = __import__("re"); exec(full[full.index('DDG_DIAG_JS = """'):full.index("_KL = re.compile")], g.__dict__)
gfails = []
s1 = g.ddg_page_summary({"title": "DuckDuckGo", "markers": ["header"], "text": "Unfortunately, bots use DuckDuckGo too. Please complete the following challenge."})
if s1 != {"title": "DuckDuckGo", "markers": ["header"], "challenge_text": True}: gfails.append("challenge page")
s2 = g.ddg_page_summary({"title": "x" * 500, "markers": ["m%d" % i for i in range(50)], "text": "ordinary page"})
if len(s2["title"]) != 120 or len(s2["markers"]) != 20 or s2["challenge_text"] or "text" in s2: gfails.append("limits")
# A full page of ordinary results that only mentions the words is not a challenge; the real wordings are, at any length.
filler = "Example result about pickup trucks and trail driving. " * 20
for t in ("The best tires for off-road challenges", "What is a CAPTCHA? How a captcha works", "Report unusual activity on a bank account", "Are you a robot? A short story", "The ice bucket challenge explained"):
    if g.ddg_page_summary({"text": filler + t + filler})["challenge_text"]: gfails.append("ordinary words: " + t)
for t in ("Unfortunately, bots use DuckDuckGo too. Please complete the following challenge to confirm this search was made by a human.",
          "Our systems have detected unusual traffic from your computer network.", "Please verify you are a human", "Confirm that you\u2019re not a robot", "I'm not a robot"):
    if not g.ddg_page_summary({"text": filler + t + filler})["challenge_text"]: gfails.append("missed challenge: " + t)
for t in ("Complete the captcha", "Security challenge", "Are you a robot?"):
    if not g.ddg_page_summary({"text": t})["challenge_text"]: gfails.append("missed short challenge page: " + t)
if full.count("_CHALLENGE.search(") != 1: gfails.append("a check that bypasses reads_like_challenge")
for name in ('"unrecognised_page"', 'if not d.get("no_results_message")'):
    if name not in full: gfails.append("missing " + name)
for name in ('SLIM_HTML_JS', "script, style, noscript", 'html_omitted', '3_000_000'):
    if name not in full: gfails.append("missing " + name)
print("ddg diagnosis cases", 17, "failures", gfails)
# Opaque result links: every link's own redirect request runs at once (bounded), so slow links can't use up the budget;
# the scroll fallback runs only for links that failed.
import asyncio, time, urllib.parse
rl = types.ModuleType("rl"); rl.__dict__.update({"asyncio": asyncio, "time": time, "urllib": urllib})
exec(full[full.index("import re\n_GHOST"):full.index("async def serp(req):")], rl.__dict__)
class Resp:
    def __init__(self, loc): self.headers = {"location": loc} if loc else {}
    async def dispose(self): pass
class Req:
    def __init__(self, delay, bad): self.delay, self.bad, self.calls, self.active, self.peak = delay, bad, 0, 0, 0
    async def get(self, url, **kw):
        self.calls += 1; self.active += 1; self.peak = max(self.peak, self.active)
        try:
            await asyncio.sleep(self.delay); tok = url.split("url=")[-1]
            return Resp(None if tok in self.bad else "https://dealer%s.example/page" % tok)
        finally: self.active -= 1
class Ctx:
    def __init__(self, delay, bad=()): self.request = Req(delay, set(bad))
class Loc:
    def __init__(self, page): self.page = page
    def nth(self, i): self.page.i = i; return self
    async def scroll_into_view_if_needed(self, **kw): self.page.seen.add(self.page.i)
    async def click(self, **kw): raise RuntimeError("no click in tests")
class Page:
    def __init__(self): self.seen, self.i = set(), None
    def locator(self, sel): return Loc(self)
rfails = []
res = [{"url": "https://www.google.com/goto?url=%d" % i, "title": "T%d" % i} for i in range(9)]
# every link that answers is resolved, one request at a time, and Google links are never left in place
pg = Page(); ctx = Ctx(0.05); out, st = asyncio.run(rl.resolve_links(ctx, pg, [dict(r) for r in res], "https://www.google.com/search?q=x", budget_s=5.0))
if st != {"resolved": 9, "unresolved": 0, "via_click": 0}: rfails.append("all answering links: %s" % st)
if any(rl._ANYG.search((urllib.parse.urlparse(r["url"]).hostname or "").lower()) for r in out): rfails.append("a google link was left in place")
# one stubborn link (no Location) is retried after scrolling and doesn't stop the links after it
pg = Page(); ctx = Ctx(0.05, bad={"1"}); out, st = asyncio.run(rl.resolve_links(ctx, pg, [dict(r) for r in res], "r", budget_s=5.0))
if st != {"resolved": 8, "unresolved": 1, "via_click": 0}: rfails.append("one stubborn link: %s" % st)
if ctx.request.peak != 1: rfails.append("one request at a time: peak %d" % ctx.request.peak)
direct = [{"url": "https://dealer.example/x", "title": "D"}]
out, st = asyncio.run(rl.resolve_links(Ctx(0.01), Page(), direct, "r"))
if st["resolved"] or st["unresolved"] or out[0]["url"] != "https://dealer.example/x": rfails.append("a direct link was touched")
print("link resolution cases", 3, "failures", rfails)
sys.exit(1 if fails or dfails or gfails or rfails else 0)
