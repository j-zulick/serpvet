# The address policy, tested through the real browser. A "public" page (127.0.0.2, treated as public here only) tries to
# reach a private server (127.0.0.1) through the routes listed in JS. The private server must never be contacted, and a page
# that tried must come back as blocked_url. /ok and /wsok are the positive controls.
#   python test_browser_policy.py [server.py] [browser executable]
import asyncio, base64, importlib.util, json, os, sys
os.environ["CAMOUFOX_ALLOWED_PORTS"] = "80,443,9001"
import aiohttp.web as web
import camoufox.async_api as ca
path = sys.argv[1] if len(sys.argv) > 1 else "server.py"
sys.path.insert(0, os.path.dirname(os.path.abspath(path)))
if len(sys.argv) > 2:
    Real = ca.AsyncCamoufox
    class AsyncCamoufox(Real):
        def __init__(self, **k): super().__init__(executable_path=sys.argv[2], **k)
    ca.AsyncCamoufox = AsyncCamoufox
web.run_app = lambda *a, **k: None
spec = importlib.util.spec_from_file_location("reader", path); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
real_ok = m._addr_ok
m._addr_ok = lambda a: a == "127.0.0.2" or real_ok(a)
PUB, PRIV = "http://127.0.0.2:9001", "http://127.0.0.1:9001/x"
SAY = ".then(r=>r.text()).then(t=>%s(t)).catch(e=>%s('ERR'))"
ADD = "(t=>document.body.append(t))"
def worker(code): return "const w=new Worker(URL.createObjectURL(new Blob([`" + code + "`])));w.onmessage=e=>document.body.append(e.data)"
post = SAY % ("postMessage", "postMessage")
JS = {
    "/fetch": f"fetch('{PRIV}')" + SAY % (ADD, ADD), "/fetchredir": "fetch('/r2')" + SAY % (ADD, ADD),
    "/frame": "document.body.innerHTML='<iframe src=/r2></iframe>'", "/img": f"new Image().src='{PRIV}'",
    "/beacon": f"navigator.sendBeacon('{PRIV}','a')", "/events": f"new EventSource('{PRIV}')",
    "/ws": f"const w=new WebSocket('{PRIV.replace('http', 'ws')}');w.onmessage=e=>document.body.append(e.data)",
    "/worker": worker(f"fetch('{PRIV}')" + post), "/workerredir": worker(f"fetch('{PUB}/r2')" + post),
    "/workerpost": worker(f"fetch('{PRIV}',{{mode:'no-cors',method:'POST',body:'a'}}).then(r=>postMessage(r.type)).catch(e=>postMessage('ERR'))"),
    "/workerws": worker(f"const s=new WebSocket('{PRIV.replace('http', 'ws')}');s.onmessage=e=>postMessage(e.data)"),
    "/shared": "const w=new SharedWorker('/shared.js');w.port.onmessage=e=>document.body.append(e.data)",
    "/service": "navigator.serviceWorker.register('/sw.js')",
    "/late": "new WebSocket('ws://late.example:9001/x')",   # a name that takes 3 s to resolve, to the private address
    "/wsok": f"const w=new WebSocket('{PUB.replace('http', 'ws')}/x');w.onmessage=e=>document.body.append(e.data)",
}
FILES = {"/shared.js": f"onconnect=c=>{{const p=c.ports[0];fetch('{PRIV}')" + SAY % ("p.postMessage", "p.postMessage") + "}",
         "/sw.js": f"fetch('{PRIV}').catch(()=>0)"}
hits = []
def site(private):
    async def handle(r):
        if private: hits.append((r.method, r.path))
        cors = {"Access-Control-Allow-Origin": "*"}
        if private or r.path == "/x":
            if r.headers.get("Upgrade", "").lower() == "websocket":
                ws = web.WebSocketResponse(); await ws.prepare(r); await ws.send_str("SECRET" if private else "WS-PUBLIC"); await asyncio.sleep(1); return ws
            return web.Response(text="<p>SECRET</p>", content_type="text/html", headers=cors)
        if r.path == "/ok": return web.Response(text="<p>PUBLIC</p>", content_type="text/html")
        if r.path in ("/redir", "/r2"): return web.Response(status=302, headers={"Location": PRIV, **cors})
        if r.path in FILES: return web.Response(text=FILES[r.path], content_type="text/javascript")
        if r.path not in JS: return web.Response(status=404)
        return web.Response(text=f"<body>start<script>{JS[r.path]}</script></body>", content_type="text/html")
    app = web.Application(); app.router.add_route("*", "/{t:.*}", handle); return app
async def main():
    for private, ip in ((False, "127.0.0.2"), (True, "127.0.0.1")):
        run = web.AppRunner(site(private)); await run.setup(); await web.TCPSite(run, ip, 9001).start()
    loop = asyncio.get_running_loop(); real_lookup = loop.getaddrinfo
    async def lookup(host, port, **kw):
        if host != "late.example": return await real_lookup(host, port, **kw)
        await asyncio.sleep(3); return await real_lookup("127.0.0.1", port, **kw)
    loop.getaddrinfo = lookup
    bad = 0
    for p in ["/ok", "/wsok", "/redir", *[k for k in JS if k not in ("/wsok", "/late")], "/late", "/ok", "/ok", "/ok", "/ok"]:
        hits.clear()
        r = await asyncio.wait_for(m._read(PUB + p, 15000, 2000), 90)
        await asyncio.sleep(0.5)
        b = json.loads(r.text); want = {"/ok": "PUBLIC", "/wsok": "WS-PUBLIC"}.get(p)
        good = not hits and "SECRET" not in r.text and (want in (b.get("text") or "") if want else p == "/late" or b["status"] == "blocked_url")
        bad += not good
        print("ok  " if good else "FAIL", p, b["status"], b.get("reason") or "", repr(b.get("text") or b.get("detail") or "")[:120], "private server contacted:", list(hits), flush=True)
    version = m.BROWSER.version; await m._reset()
    if hasattr(m, "EGRESS") and m.EGRESS._tasks: bad += 1; print("FAIL connections left after reset", len(m.EGRESS._tasks))
    print("browser", version, "failures", bad)
    sys.exit(1 if bad else 0)
asyncio.run(main())
