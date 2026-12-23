# Minimal private Camoufox reader: POST /read {"url":..., "timeout_ms":..., "max_chars":...}
# Fresh browser context per request, no persisted profile, no CAPTCHA solving, 1 at a time.
# v2 (20261107): optional clearance cookies/user_agent supplied by the gateway (Byparr) per request; POST /serp for direct Google search.
import asyncio, ipaddress, json, socket, time, urllib.parse
from aiohttp import web
from camoufox.async_api import AsyncCamoufox
from egress import Egress, firefox_prefs
LOCK = asyncio.Lock(); BROWSER = None; CM = None; VERSION = "camoufox-0.5.9+ssrf-20261108+goto-ddg-20261109+device-20261126+ddgdiag-20261130+slimhtml-20261201+egress-20261222"
# v3 (ssrf-20261108): address policy = only globally routable unicast (ipaddress.is_global), IPv4-mapped/6to4/NAT64 unwrapped,
# ports 80/443 only (CAMOUFOX_ALLOWED_PORTS for tests), and every request the browser makes - including redirect hops, which
# Playwright's route() does not see - is checked after the load, by URL and by the peer IP actually connected to; any non-public hop -> blocked_url, no content returned.
# v4 (egress-20261222): the browser's connections all go through the loopback proxy in egress.py, which applies the same policy to
# the connection itself. The checks here remain: they stop most requests earlier and withhold a page that asked for a private address.
import os
PORTS = {int(p) for p in os.environ.get("CAMOUFOX_ALLOWED_PORTS", "80,443").split(",") if p.strip()}
def _addr_ok(a):
    try: ip = ipaddress.ip_address(a.split('%')[0])
    except ValueError: return False
    if ip.version == 6:
        for inner in (ip.ipv4_mapped, ip.sixtofour, (ip.teredo or (None, None))[1]):
            if inner is not None: return _addr_ok(str(inner))
        if ip in ipaddress.ip_network("64:ff9b::/96"): return _addr_ok(str(ipaddress.ip_address(int(ip) & 0xffffffff)))
    return ip.is_global and not ip.is_multicast
def host_ok(host, port):
    if port not in PORTS: return False
    key = host.lower().rstrip('.')
    try: addrs = {a[4][0] for a in socket.getaddrinfo(key, None)}
    except Exception: addrs = set()
    ok = bool(addrs) and all(_addr_ok(a) for a in addrs) and key not in ("localhost",) and not key.endswith((".localhost", ".local", ".internal"))
    return ok
def public(url):
    try: u = urllib.parse.urlsplit(url); port = u.port or (443 if u.scheme == "https" else 80)
    except ValueError: return False
    if u.scheme not in ("http","https") or not u.hostname or u.username or u.password: return False
    return host_ok(u.hostname, port)
def chain_ok(urls):
    """Every http(s) URL the page requested (incl. redirect targets) must be public. data:/blob:/about: are local."""
    for x in urls:
        if x.split(':', 1)[0].lower() in ("http", "https") and not public(x): return False
    return True
async def peers_ok(responses):
    """Every response must have come through the egress proxy, which connects only to addresses it has checked."""
    for r in responses:
        try: a = await r.server_addr()
        except Exception: a = None
        # behind the proxy the peer is the proxy itself; any other peer is a connection that went around it
        if a and (str(a.get("ipAddress", "")), int(a.get("port", 0))) != ("127.0.0.1", EGRESS.port): return False
    return True
def _name_ok(host):
    key = host.lower().rstrip('.')
    return key != "localhost" and not key.endswith((".localhost", ".local", ".internal"))
EGRESS = Egress(lambda a: _addr_ok(a), _name_ok, lambda p: p in PORTS)
async def guard(route):
    ok = await asyncio.get_running_loop().run_in_executor(None, public, route.request.url)
    await (route.continue_() if ok else route.abort("blockedbyclient"))
async def read(req):
    global BROWSER
    try: body = await req.json()
    except Exception: return web.json_response({"error":"bad_json"}, status=400)
    url = str(body.get("url","")); tmo = min(int(body.get("timeout_ms",30000)),45000); mx = min(int(body.get("max_chars",20000)),200000)
    if not public(url): return web.json_response({"status":"blocked_url","url":url}, status=400)
    if LOCK.locked(): return web.json_response({"status":"busy"}, status=429)
    ck, ua = jar(body, url)
    async with LOCK:
        try:
            return await asyncio.wait_for(_read(url, tmo, mx, ck, ua), timeout=tmo/1000 + 20)
        except asyncio.TimeoutError:
            await _reset()
            return web.json_response({"status":"failed","renderer":VERSION,"requested_url":url,"error":"hard_timeout"}, status=504)
async def _reset():
    global BROWSER, CM
    try:
        if CM: await asyncio.wait_for(CM.__aexit__(None,None,None), 10)
    except Exception: pass
    BROWSER = None; CM = None
    await EGRESS.drop()
async def _launch():
    """Have a running browser whose only way out is the egress proxy. Returns the refusal count to compare with later:
    nothing from an earlier page is still connected when it is taken."""
    global BROWSER, CM
    if BROWSER is not None and not BROWSER.is_connected(): await _reset()
    await EGRESS.drop()
    if BROWSER is not None: return EGRESS.refused
    port = await EGRESS.start()
    CM = AsyncCamoufox(headless="virtual", humanize=False, geoip=False, block_webrtc=True, i_know_what_im_doing=True,
                       proxy={"server": f"http://127.0.0.1:{port}"}, firefox_user_prefs=firefox_prefs(port))
    BROWSER = await CM.__aenter__()
    return EGRESS.refused
async def _read(url, tmo, mx, ck=None, ua=None):
        t0 = time.time()
        refused = await _launch()
        ctx = await BROWSER.new_context(**({"user_agent": ua} if ua else {}))
        if ck: await ctx.add_cookies(ck)
        seen = []; resps = []
        ctx.on("request", lambda r: seen.append(r.url)); ctx.on("response", lambda r: resps.append(r))
        page = await ctx.new_page()
        try:
            await page.route("**/*", guard)
            resp = await page.goto(url, timeout=tmo, wait_until="domcontentloaded")
            if resp and resp.headers.get("x-reader-egress") == "unreachable":   # the proxy's own answer, not a page
                return web.json_response({"status":"failed","renderer":VERSION,"requested_url":url,"error":"connection_failed"}, status=502)
            try: await page.wait_for_load_state("networkidle", timeout=min(8000,tmo))
            except Exception: pass
            html = await page.content(); text = await page.evaluate("document.body ? document.body.innerText : ''")
            hops = list(seen) + [page.url]
            r0 = resp.request if resp else None
            while r0 is not None: hops.append(r0.url); r0 = r0.redirected_from
            if EGRESS.refused != refused or not await peers_ok(resps) or not await asyncio.get_running_loop().run_in_executor(None, chain_ok, hops):
                return web.json_response({"status":"blocked_url","renderer":VERSION,"requested_url":url,"reason":"non_public_hop"}, status=403)
            return web.json_response({"status":"ok","renderer":VERSION,"requested_url":url,"final_url":page.url,"http_status":resp.status if resp else None,
              "title":await page.title(),"text":text[:mx],"text_truncated":len(text)>mx,"html_chars":len(html),"elapsed_ms":int((time.time()-t0)*1000)})
        except Exception as e:
            if EGRESS.refused != refused: return web.json_response({"status":"blocked_url","renderer":VERSION,"requested_url":url,"reason":"non_public_hop"}, status=403)
            return web.json_response({"status":"failed","renderer":VERSION,"requested_url":url,"error":type(e).__name__,"detail":str(e)[:300]}, status=502)
        finally:
            try: await asyncio.wait_for(ctx.close(), 10)
            except Exception: pass
            await EGRESS.drop()
# device emulation for /serp. Camoufox is Firefox, which has no touch/mobile mode, so a device is the
# matching Firefox for Android user agent plus its viewport. Google picks its mobile/tablet layout from these. Answers say
# how the device was produced ("browser_emulation"); a physical phone is a different condition.
DEVICES = {
    "desktop": None,
    "mobile": {"user_agent": "Mozilla/5.0 (Android 14; Mobile; rv:158.0) Gecko/158.0 Firefox/158.0", "viewport": {"width": 412, "height": 915}},
    "tablet": {"user_agent": "Mozilla/5.0 (Android 14; Tablet; rv:158.0) Gecko/158.0 Firefox/158.0", "viewport": {"width": 800, "height": 1280}},
}
def device_context(device, ua=None):
    """Context options for a device. Unknown devices raise ValueError. A clearance user agent only applies to desktop,
    because a mobile request must present the mobile user agent."""
    if device not in DEVICES: raise ValueError("bad_device")
    d = DEVICES[device]
    if d is None: return {"user_agent": ua} if ua else {}
    return {"user_agent": d["user_agent"], "viewport": dict(d["viewport"])}
def jar(body, url):
    """Validate gateway-supplied clearance cookies: only for the target's registrable domain, max 30, bounded sizes."""
    host = (urllib.parse.urlsplit(url).hostname or "").lower(); base = ".".join(host.split(".")[-2:])
    out = []
    for c in (body.get("cookies") or [])[:30]:
        try:
            d = str(c.get("domain") or "").lower()
            if not (d.lstrip(".") == base or d.lstrip(".").endswith("." + base)): continue
            n, v = str(c["name"])[:256], str(c["value"])[:4096]
            e = float(c.get("expires", -1))
            out.append({"name": n, "value": v, "domain": d, "path": str(c.get("path") or "/")[:256], "expires": e if e > 0 else -1, "secure": bool(c.get("secure", True)), "httpOnly": bool(c.get("httpOnly", False))})
        except Exception: continue
    ua = body.get("user_agent"); ua = str(ua)[:400] if ua else None
    return out, ua
# links inside the AI Overview, ads and answer boxes are skipped here too (the gateway re-parses the returned HTML
# with its tested parser; this list is the fallback when no HTML comes back).
SERP_JS = """(n) => { const out = []; const seenBox = new Set(); const BAD = '#tads, #tadsb, #bottomads, #taw, #m-x-content, #botstuff, [data-attrid*="AIOverview" i], [data-text-ad], .related-question-pair, .uEierd, .commercial-unit-desktop-top';
  for (const a of document.querySelectorAll('#search a[href] h3, #rso a[href] h3')) {
  const link = a.closest('a'); if (!link || link.closest(BAD)) continue; const href = link.href || '';
  if (/googleadservices\\.com|doubleclick\\.net|\\/aclk\\b/.test(href)) continue; const box = link.closest('div.g, div[data-hveid], div.MjjYud') || link.parentElement;
  if (seenBox.has(box)) continue; seenBox.add(box);
  if ([...box.querySelectorAll('span, div')].some(e => e.childElementCount === 0 && /^(sponsored|ad|ads)$/i.test(e.textContent.trim()))) continue;
  let sec = link; while (sec.parentElement && !['rso', 'search'].includes(sec.parentElement.id)) sec = sec.parentElement;
  if ([...sec.querySelectorAll('[role="heading"], h2')].some(h => /^(people also ask|ai overview|top stories|related searches)$/i.test(h.textContent.trim()))) continue;
  const sn = box ? (box.querySelector('[data-sncf], .VwiC3b, [style*="-webkit-line-clamp"]') || {}).innerText : '';
  let url = link.href;   // an opaque /goto or /url token: the same anchor's ping or data-href often names the destination
  if (/^https?:\\/\\/(www\\.)?google\\.[^/]+\\/(goto|url)\\b/i.test(url)) for (const at of ['ping', 'data-href']) { try {
    const v = link.getAttribute(at); if (!v) continue; const u = new URL(v, location.href); const d = u.searchParams.get('url') || u.searchParams.get('q');
    if (d && /^https?:\\/\\//i.test(d) && !/(^|\\.)google\\.[a-z.]+$/i.test(new URL(d).hostname)) { url = d; break; } } catch (e) {} }
  out.push({url: url, google_url: link.href, sb: link.getAttribute('data-sb') || '', title: a.innerText, snippet: sn || ''}); if (out.length >= n) break; } return out; }"""
# goto-20261109: Google wraps result links as /goto?url=<opaque token> (seen Nov 6, 2026). Resolve each one inside the SAME
# browser context with the search page as referer (what a real click sends): one request, max_redirects=0, read Location.
# Only genuine Google redirect URLs are requested; the destination page is never fetched here. Unresolved links are left
# as-is (the gateway drops google.* links). Budget-limited so /serp stays within its 60 s limit.
import re
_GHOST = re.compile(r"^(www\.)?google\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$")
_ANYG = re.compile(r"(^|\.)google\.[a-z.]+$")
def _g_redirect(u):
    try: p = urllib.parse.urlparse(u); return bool(_GHOST.match((p.hostname or "").lower())) and p.path in ("/goto", "/url")
    except Exception: return False
def _dest_ok(u):
    try: p = urllib.parse.urlparse(u); return p.scheme in ("http", "https") and bool(p.hostname) and not _ANYG.search(p.hostname.lower())
    except Exception: return False
async def resolve_links(ctx, page, res, referer, budget_s=25.0):
    """Cheapest first: (1) one request in this browser context with the search page as referer;
    (2) scroll the result into view (Google activates links lazily) and retry; (3) a real ctrl-click into a new tab,
    reading where it lands. Steps 1-2 never fetch the destination; step 3 is the fallback and runs under ctx.route(guard)."""
    deadline = time.monotonic() + budget_s; stats = {"resolved": 0, "unresolved": 0, "via_click": 0}
    async def ask(cand):
        try:
            resp = await ctx.request.get(cand, max_redirects=0, timeout=6000, headers={"referer": referer})
            loc = resp.headers.get("location"); await resp.dispose()
            loc = urllib.parse.urljoin(cand, loc) if loc else None
            return loc if loc and _dest_ok(loc) else None
        except Exception: return None
    links = page.locator("#search a[href] h3, #rso a[href] h3")
    for i, r in enumerate(res):
        sb = r.pop("sb", "") or ""
        if not _g_redirect(r.get("url", "")): continue
        cands = [r["url"]] + ([urllib.parse.urljoin("https://www.google.com/", sb)] if sb and _g_redirect(urllib.parse.urljoin("https://www.google.com/", sb)) else [])
        dest = None
        for c in cands:
            if time.monotonic() > deadline: break
            dest = await ask(c)
            if dest: break
        if not dest and time.monotonic() < deadline:
            try:
                await links.nth(i).scroll_into_view_if_needed(timeout=3000); await asyncio.sleep(0.4)
                for c in cands:
                    dest = await ask(c)
                    if dest: break
            except Exception: pass
        if not dest and time.monotonic() + 8 < deadline:
            try:
                async with ctx.expect_page(timeout=8000) as np:
                    await links.nth(i).click(modifiers=["Control"], timeout=3000)
                tab = await np.value
                try:
                    try: await tab.wait_for_url(lambda u: not _ANYG.search((urllib.parse.urlparse(u).hostname or "").lower()), timeout=6000, wait_until="commit")
                    except Exception: pass
                    if _dest_ok(tab.url): dest = tab.url; stats["via_click"] += 1
                finally: await tab.close()
            except Exception: pass
        if dest: r["url"] = dest; r["via"] = "google_redirect"; stats["resolved"] += 1
        else: stats["unresolved"] += 1
    return res, stats
async def serp(req):
    try: body = await req.json()
    except Exception: return web.json_response({"error":"bad_json"}, status=400)
    q = str(body.get("query",""))[:300].strip(); n = max(1, min(int(body.get("num",10)), 10)); hl = str(body.get("hl","en"))[:2]
    if not q: return web.json_response({"status":"bad_query"}, status=400)
    # paging, time filter, country and SafeSearch (validated), plus the page HTML for the gateway's parser.
    # session=signed_in uses the dedicated account's cookies (sent by the gateway) and keeps Google's
    # personalisation on (no pws=0); signed_in_unpersonalized uses the same cookies with pws=0. Either way the page
    # is checked for a signed-in state before anything is returned.
    session = str(body.get("session") or "signed_out")
    if session not in ("signed_out", "signed_in", "signed_in_unpersonalized"): return web.json_response({"status":"bad_session"}, status=400)
    # mode=ai_mode opens Google AI Mode (udm=50) instead of the results page; the gateway parses the answer and its links
    mode = str(body.get("mode") or "results")
    if mode not in ("results", "ai_mode"): return web.json_response({"status":"bad_mode"}, status=400)
    params = {"q": q, "hl": hl, **({"udm": 50} if mode == "ai_mode" else {"num": n}), **({} if session == "signed_in" else {"pws": 0})}
    try: start = int(body.get("start", 0))
    except Exception: start = 0
    if 0 < start <= 90 and start % n == 0: params["start"] = start
    tbs = str(body.get("tbs", ""))
    if tbs in ("qdr:d", "qdr:w", "qdr:m", "qdr:y"): params["tbs"] = tbs
    gl = str(body.get("gl", "")).lower()
    if re.fullmatch(r"[a-z]{2}", gl): params["gl"] = gl
    # uule: Google's encoded location (built by the gateway from a canonical place name); urlencode sends "+" as %2B
    uule = str(body.get("uule", ""))
    if re.fullmatch(r"w\+CAIQICI[A-Za-z0-9_-][A-Za-z0-9+/]{2,84}={0,2}", uule): params["uule"] = uule
    elif uule: return web.json_response({"status":"bad_uule"}, status=400)
    params["safe"] = "off" if body.get("safe") == "off" else "active"
    want_html = body.get("want_html") is True
    device = str(body.get("device") or "desktop")
    if device not in DEVICES: return web.json_response({"status":"bad_device"}, status=400)
    # uule's "+" goes out unencoded (Google reads it as a space): measured on 1 Dec 2026, Google placed a search by uule
    # only in this form and ignored the same uule sent as %2B. UULE_PLUS=encoded keeps the %2B form for comparison.
    if UULE_PLUS == "literal" and "uule" in params:
        # only the fixed "w+CAIQICI" prefix goes out raw; the rest (base64 may hold "+" or "/") is percent-encoded
        u = params.pop("uule"); url = "https://www.google.com/search?" + urllib.parse.urlencode(params) + "&uule=w+CAIQICI" + urllib.parse.quote(u[9:], safe="")
    else:
        url = "https://www.google.com/search?" + urllib.parse.urlencode(params)
    if LOCK.locked(): return web.json_response({"status":"busy"}, status=429)
    ck, ua = jar(body, url)
    if session != "signed_out" and not ck: return web.json_response({"status":"no_session_cookies"}, status=400)
    async with LOCK:
        try: return await asyncio.wait_for(_serp(url, n, ck, ua, want_html, device, session, mode), timeout=60)
        except asyncio.TimeoutError:
            await _reset(); return web.json_response({"status":"timeout"}, status=504)
# a Google page offers a sign-in link only when the visitor is signed out.
SIGNED_OUT_JS = """() => Boolean(document.querySelector('a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/v3/signin"], a[href*="accounts.google.com/signin"]'))"""
AIM_LEN_JS = """() => { const m = document.querySelector('[data-container-id="main-col"], [data-subtree="aimc"]'); return m ? m.innerText.length : -1; }"""
async def _ai_mode_settle(page, budget_s=25.0):
    """AI Mode streams its answer: wait until the answer column stops growing (unchanged for 2.5 s) or the budget ends."""
    deadline = time.monotonic() + budget_s; last, since = -2, time.monotonic()
    while time.monotonic() < deadline:
        cur = await page.evaluate(AIM_LEN_JS)
        if cur != last: last, since = cur, time.monotonic()
        elif cur > 0 and time.monotonic() - since >= 2.5: return cur
        await asyncio.sleep(0.5)
    return last
async def _serp(url, n, ck, ua, want_html=False, device="desktop", session="signed_out", mode="results"):
    refused = await _launch()
    ctx = await BROWSER.new_context(**device_context(device, ua))
    if ck: await ctx.add_cookies(ck)
    seen = []; resps = []
    ctx.on("request", lambda r: seen.append(r.url)); ctx.on("response", lambda r: resps.append(r))
    page = await ctx.new_page()
    try:
        await page.route("**/*", guard)
        await page.goto(url, timeout=40000, wait_until="domcontentloaded")
        try: await page.wait_for_selector('[data-container-id="main-col"], [data-subtree="aimc"], form#captcha-form, #recaptcha' if mode == "ai_mode" else "#search, #rso, form#captcha-form, #recaptcha", timeout=15000 if mode == "ai_mode" else 10000)
        except Exception: pass
        cur = page.url; body = (await page.evaluate("document.body ? document.body.innerText.slice(0,3000) : ''")).lower()
        if "/sorry/" in cur or "consent.google" in cur or "unusual traffic" in body or await page.query_selector("#captcha-form, #recaptcha"):
            return web.json_response({"status":"captcha","renderer":VERSION})
        if session != "signed_out" and await page.evaluate(SIGNED_OUT_JS):
            return web.json_response({"status":"not_signed_in","renderer":VERSION})
        if mode == "ai_mode":
            # the answer and its links are read by the gateway from the page HTML; no organic results, no link resolution
            chars = await _ai_mode_settle(page)
            if chars <= 0:
                return web.json_response({"status": "unrecognised_page", "renderer": VERSION, "mode": mode, "page": {"title": (await page.title())[:120], "path": urllib.parse.urlparse(cur).path[:80], "challenge_text": reads_like_challenge(body)}})
            if EGRESS.refused != refused or not await peers_ok(resps) or not await asyncio.get_running_loop().run_in_executor(None, chain_ok, seen + [page.url]):
                return web.json_response({"status":"blocked_url","renderer":VERSION}, status=403)
            html = await page.evaluate(SLIM_HTML_JS)
            out = {"status": "ok", "renderer": VERSION, "mode": mode, "answer_chars": chars, "params_applied": True, "device": device, "device_applied": True,
                   "device_method": "native" if device == "desktop" else "browser_emulation", "session": session, "session_applied": True,
                   "page": {"title": (await page.title())[:120], "path": urllib.parse.urlparse(cur).path[:80], "location_shown": (await location_shown(page)) if session == "signed_out" else None},
                   "html_bytes": len(html)}
            if len(html) <= 3_000_000: out["html"] = html
            else: out["html_omitted"] = "too_large"
            return web.json_response(out)
        no_match = bool(_NO_MATCH.search(body))   # Google's own "did not match any documents": a real empty result
        if not no_match and not await page.query_selector("#search, #rso, #main"):
            # not a results page, and not one Google marked as a captcha: say why instead of "no results" (title, path and
            # whether the text reads like a challenge; never the page text)
            summ = {"title": (await page.title())[:120], "path": urllib.parse.urlparse(cur).path[:80], "challenge_text": reads_like_challenge(body)}
            return web.json_response({"status": "challenge" if summ["challenge_text"] else "unrecognised_page", "renderer": VERSION, "page": summ})
        res = await page.evaluate(SERP_JS, n)
        await ctx.route("**/*", guard)   # covers the click-fallback tab; this page keeps its own page.route(guard)
        res, rstats = await resolve_links(ctx, page, res, page.url)
        if EGRESS.refused != refused or not await peers_ok(resps) or not await asyncio.get_running_loop().run_in_executor(None, chain_ok, seen + [page.url]):
            return web.json_response({"status":"blocked_url","renderer":VERSION}, status=403)
        out = {"status":"ok","renderer":VERSION,"results": res, "links": rstats, "params_applied": True, "device": device, "device_applied": True,
               # title, path and whether the text reads like a challenge (never the text), so an empty page can be told apart
               "page": {"title": (await page.title())[:120], "path": urllib.parse.urlparse(cur).path[:80], "challenge_text": reads_like_challenge(body), "no_match": no_match,
                        # the place Google's footer says it used, signed out only (a signed-in footer reflects the account)
                        "location_shown": (await location_shown(page)) if session == "signed_out" else None},
               "device_method": "native" if device == "desktop" else "browser_emulation", "session": session, "session_applied": True}
        if want_html:
            # The page without scripts, styles and inline image data: results and their markup stay, the bulk goes.
            # A full Google page often passes 1.5 MB; withheld HTML used to leave only the simpler browser extraction.
            html = await page.evaluate(SLIM_HTML_JS)
            out["html_bytes"] = len(html)
            if len(html) <= 3_000_000: out["html"] = html
            else: out["html_omitted"] = "too_large"
        return web.json_response(out)
    except Exception as e:
        if EGRESS.refused != refused: return web.json_response({"status":"blocked_url","renderer":VERSION}, status=403)
        return web.json_response({"status":"failed","renderer":VERSION,"error":type(e).__name__}, status=502)
    finally:
        try: await asyncio.wait_for(ctx.close(), 10)
        except Exception: pass
        await EGRESS.drop()
# ddg-20261109: DuckDuckGo through the browser. DDG answers this server's IP with a bot challenge (HTTP 202) for plain
# HTTP clients (SearXNG engine, curl), but serves the normal JS site to the real browser. Same lock/guard/post-load checks as /serp.
DDG_JS = """(n) => { const out = []; for (const r of document.querySelectorAll('[data-testid="result"], article[data-nrn="result"]')) {
  const a = r.querySelector('[data-testid="result-title-a"]'); if (!a) continue;
  const sn = r.querySelector('[data-result="snippet"], [data-testid="result-snippet"]');
  out.push({url: a.href, title: a.innerText, snippet: sn ? sn.innerText : ''}); if (out.length >= n) break; } return out; }"""
DDG_DIAG_JS = """() => ({ title: document.title || '', no_results_message: !!document.querySelector('[data-testid="no-results-message"]'),
  markers: [...new Set([...document.querySelectorAll('[data-testid]')].map(e => e.getAttribute('data-testid')))].slice(0, 20),
  text: (document.body && document.body.innerText || '').slice(0, 2000) })"""
_NO_MATCH = re.compile(r"did not match any documents|no results found for|your search .{0,200} did not match", re.I)
# A bot check says so in a sentence ("unusual traffic from your computer network", "complete the following challenge").
# The bare words also turn up in ordinary results ("off-road challenges"), so alone they count only on a page with
# hardly any text, which is what an interstitial looks like.
_CHALLENGE = re.compile(r"bots? use duckduckgo|(detected|noticed) unusual (traffic|activity)|unusual (traffic|activity) (from|on|coming from) (your|this) (computer|device|network|ip)"
                        r"|(verify|confirm|prove) (that )?(you are|you['\u2019]re) (a |not a )?(human|robot)|(verify|confirm|prove) this search was made by a human"
                        r"|(complete|solve|pass) (the|this) (following |security |captcha )?(challenge|captcha|check) (below|to|before)|i['\u2019]m not a robot", re.I)
_CHALLENGE_WORD = re.compile(r"\b(challenge|captcha)\b|unusual (traffic|activity)|are you a robot", re.I)
def reads_like_challenge(text):
    t = str(text or "")
    return bool(_CHALLENGE.search(t) or (len(t.strip()) < 400 and _CHALLENGE_WORD.search(t)))
def ddg_page_summary(d):
    """Title, data-testid markers and whether the text reads like a challenge: enough to tell why, no page content."""
    return {"title": str(d.get("title", ""))[:120], "markers": [str(m)[:40] for m in (d.get("markers") or [])][:20],
            "challenge_text": reads_like_challenge(d.get("text", ""))}
SLIM_HTML_JS = """() => { const d = document.documentElement.cloneNode(true);
  d.querySelectorAll('script, style, noscript, link[rel="preload"], link[rel="stylesheet"]').forEach(e => e.remove());
  d.querySelectorAll('img[src^="data:"], image[href^="data:"]').forEach(e => { e.removeAttribute('src'); e.removeAttribute('href'); });
  d.querySelectorAll('[style]').forEach(e => { if (e.getAttribute('style').length > 300) e.removeAttribute('style'); });
  return '<!doctype html>' + d.outerHTML; }"""
_KL = re.compile(r"^[a-z]{2}-[a-z]{2}$")

UULE_PLUS = os.environ.get("CAMOUFOX_UULE_PLUS", "literal")
if UULE_PLUS not in ("encoded", "literal"): raise SystemExit("CAMOUFOX_UULE_PLUS must be encoded or literal")
# Google's footer names the place it used and why ("Pittsburgh, PA - Based on your IP address - Update location").
_LOC_BASIS = re.compile(r"(?:^|\n)\s*([^\n]{2,80}?)\s*[-–·•]\s*((?:based on|from) your [a-z ]{2,40}|update location|precise location)", re.I)
async def location_shown(page):
    try:
        t = await page.evaluate("(() => { const el = document.querySelector('#fbar, #footcnt, footer, [role=contentinfo]'); return el ? el.innerText.slice(0, 600) : ''; })()")
    except Exception:
        return None
    m = _LOC_BASIS.search(t or "")
    return {"place": m.group(1).strip()[:80], "basis": m.group(2).strip().lower()[:60]} if m else None
async def ddg(req):
    try: body = await req.json()
    except Exception: return web.json_response({"error":"bad_json"}, status=400)
    q = str(body.get("query",""))[:300].strip(); n = max(1, min(int(body.get("num",10)), 10))
    kl = str(body.get("kl","us-en")).lower(); kl = kl if _KL.match(kl) else "us-en"
    if not q: return web.json_response({"status":"bad_query"}, status=400)
    url = "https://duckduckgo.com/?" + urllib.parse.urlencode({"q": q, "kl": kl, "ia": "web"})
    if LOCK.locked(): return web.json_response({"status":"busy"}, status=429)
    async with LOCK:
        try: return await asyncio.wait_for(_ddg(url, n), timeout=60)
        except asyncio.TimeoutError:
            await _reset(); return web.json_response({"status":"timeout"}, status=504)
async def _ddg(url, n):
    refused = await _launch()
    ctx = await BROWSER.new_context()
    seen = []; resps = []
    ctx.on("request", lambda r: seen.append(r.url)); ctx.on("response", lambda r: resps.append(r))
    page = await ctx.new_page()
    try:
        await page.route("**/*", guard)
        await page.goto(url, timeout=40000, wait_until="domcontentloaded")
        try: await page.wait_for_selector('[data-testid="result-title-a"], .anomaly-modal, form[action*="anomaly"], [data-testid="no-results-message"]', timeout=15000)
        except Exception: pass
        if await page.query_selector('.anomaly-modal, form[action*="anomaly"]'):
            return web.json_response({"status":"captcha","renderer":VERSION})
        res = await page.evaluate(DDG_JS, n)
        if EGRESS.refused != refused or not await peers_ok(resps) or not await asyncio.get_running_loop().run_in_executor(None, chain_ok, seen + [page.url]):
            return web.json_response({"status":"blocked_url","renderer":VERSION}, status=403)
        if not res:
            # Nothing matched the result selectors: say what the page was instead of "ok" with no results.
            d = await page.evaluate(DDG_DIAG_JS)
            if not d.get("no_results_message"):
                return web.json_response({"status": "unrecognised_page", "renderer": VERSION, "page": ddg_page_summary(d)})
        return web.json_response({"status":"ok","renderer":VERSION,"results": res})
    except Exception as e:
        if EGRESS.refused != refused: return web.json_response({"status":"blocked_url","renderer":VERSION}, status=403)
        return web.json_response({"status":"failed","renderer":VERSION,"error":type(e).__name__}, status=502)
    finally:
        try: await asyncio.wait_for(ctx.close(), 10)
        except Exception: pass
        await EGRESS.drop()
async def health(_): return web.json_response({"status":"alive","renderer":VERSION})
app = web.Application(client_max_size=16384); app.add_routes([web.post("/read", read), web.post("/serp", serp), web.post("/ddg", ddg), web.get("/healthz", health)])
web.run_app(app, host="0.0.0.0", port=8790)
