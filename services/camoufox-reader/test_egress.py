# The egress proxy on its own: no browser, loopback only. 127.0.0.2 stands in for a public address.
import asyncio, socket
from egress import Egress, firefox_prefs

async def main():
    fails = []; n = 0; hits = []
    def check(name, ok):
        nonlocal n; n += 1
        if not ok: fails.append(name)
    def site(tag):
        async def handle(r, w):
            head = await r.readuntil(b"\r\n\r\n"); hits.append((tag, head))
            size = next((int(l.split(b":")[1]) for l in head.split(b"\r\n") if l.lower().startswith(b"content-length:")), 0)
            body = await r.readexactly(size) if size else b""
            out = tag.encode() + b" " + str(len(body)).encode() + b" " + b"z" * 300000
            w.write(b"HTTP/1.1 200 OK\r\nContent-Length: " + str(len(out)).encode() + b"\r\n\r\n" + out); await w.drain(); w.close()
        return handle
    pub = await asyncio.start_server(site("PUBLIC"), "127.0.0.2", 0); port = pub.sockets[0].getsockname()[1]
    priv = await asyncio.start_server(site("PRIVATE"), "127.0.0.1", port)
    names = {"public.test": ["127.0.0.2"], "mixed.test": ["127.0.0.2", "127.0.0.1"], "rebind.test": ["127.0.0.2"]}; lookups = []
    loop = asyncio.get_running_loop(); real = loop.getaddrinfo
    async def lookup(host, p, **kw):
        if host not in names:
            if host.endswith(".test"): raise socket.gaierror("no such host")
            return await real(host, p, **kw)
        lookups.append(host); found = names[host]
        if host == "rebind.test": names[host] = ["127.0.0.1"]
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (a, p)) for a in found]
    loop.getaddrinfo = lookup
    e = Egress(lambda a: a == "127.0.0.2", lambda h: h != "localhost", lambda p: p == port); await e.start()
    async def send(data):
        r, w = await asyncio.open_connection("127.0.0.1", e.port); w.write(data); await w.drain()
        out = await asyncio.wait_for(r.read(), 10); w.close(); return out
    async def tunnel(target):
        r, w = await asyncio.open_connection("127.0.0.1", e.port); w.write(f"CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n".encode()); await w.drain()
        head = await asyncio.wait_for(r.readuntil(b"\r\n\r\n"), 10)
        if b" 200 " not in head: w.close(); return head
        w.write(b"GET /t HTTP/1.1\r\nHost: t\r\n\r\n"); await w.drain(); out = await asyncio.wait_for(r.read(), 10); w.close(); return out
    get = lambda host, path="/a?b=1": f"GET http://{host}:{port}{path} HTTP/1.1\r\nHost: {host}\r\nProxy-Connection: keep-alive\r\nConnection: keep-alive\r\n\r\n".encode()
    # allowed
    out = await send(get("public.test")); seen = hits[-1][1]
    check("plain http", b"PUBLIC 0" in out and len(out) > 300000)
    check("origin form, no proxy headers", seen.startswith(b"GET /a?b=1 HTTP/1.1\r\n") and b"roxy-" not in seen and seen.count(b"Connection: close") == 1 and b"keep-alive" not in seen)
    check("post body", b"PUBLIC 200000" in await send(f"POST http://public.test:{port}/p HTTP/1.1\r\nHost: public.test\r\nContent-Length: 200000\r\n\r\n".encode() + b"x" * 200000))
    check("connect", b"PUBLIC 0" in await tunnel(f"public.test:{port}"))
    check("allowed targets are not counted", e.refused == 0)
    # refused, and never contacted
    for i, (name, res) in enumerate([("literal", await send(get("127.0.0.1"))), ("localhost", await send(get("localhost"))), ("mixed answers", await send(get("mixed.test"))),
                      ("connect literal", await tunnel(f"127.0.0.1:{port}")), ("connect other port", await tunnel("127.0.0.1:6379")), ("ipv6 loopback", await tunnel("[::1]:443"))], 1):
        check(name, b" 403 " in res)
    check("refusals counted", e.refused == 6)
    check("public host, disallowed port", b" 403 " in await tunnel("public.test:25") and e.refused == 6)
    check("unknown name is an error, not a refusal", b" 502 " in await tunnel(f"none.test:{port}") and e.refused == 6)
    lookups.clear()
    check("connects to the address it checked", b"PUBLIC" in await tunnel(f"rebind.test:{port}") and lookups == ["rebind.test"])
    check("next lookup is checked again", b" 403 " in await tunnel(f"rebind.test:{port}"))
    # the path and query go out exactly as sent
    for path in ("//a/b", "/a?", "/a%2Fb?x=//y", "?q=1"):
        await send(get("public.test", path)); want = path if path.startswith("/") else "/" + path
        check("path " + path, hits[-1][1].startswith(b"GET " + want.encode() + b" HTTP/1.1\r\n"))
    # the proxy marks its own answers; a connection that never asks for anything is closed without one
    dead = socket.socket(); dead.bind(("127.0.0.2", 0)); e.port_ok = lambda p: p in (port, dead.getsockname()[1])
    check("unreachable is marked", b"X-Reader-Egress: unreachable" in await tunnel(f"public.test:{dead.getsockname()[1]}")); dead.close()
    r0, w0 = await asyncio.open_connection("127.0.0.1", e.port); w0.write_eof(); check("no request, no answer", await asyncio.wait_for(r0.read(), 5) == b""); w0.close()
    # a server that accepts and then stops reading, with the browser gone: drop() leaves nothing behind
    held = []
    async def stall(r, w): held.append(w); await asyncio.sleep(3600)
    st = await asyncio.start_server(stall, "127.0.0.2", 0, limit=1024); sp = st.sockets[0].getsockname()[1]; e.port_ok = lambda p: p in (port, sp)
    clients = []
    for _ in range(10):
        r1, w1 = await asyncio.open_connection("127.0.0.1", e.port); w1.write(f"CONNECT public.test:{sp} HTTP/1.1\r\n\r\n".encode()); await r1.readuntil(b"\r\n\r\n")
        w1.write(b"x" * 8_000_000); clients.append(w1)
    await asyncio.sleep(0.5); before = len(e._tasks)
    for w1 in clients: w1.transport.abort()
    await asyncio.wait_for(e.drop(), 5)
    check("drop ends stalled connections", before == 10 and not e._tasks and not e._open_w)
    # a slow lookup left over from an earlier page is not counted after drop()
    slow = loop.getaddrinfo
    async def late(host, p, **kw):
        if host != "slow.test": return await slow(host, p, **kw)
        await asyncio.sleep(0.5); return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", p))]
    loop.getaddrinfo = late
    _, w2 = await asyncio.open_connection("127.0.0.1", e.port); w2.write(f"CONNECT slow.test:{port} HTTP/1.1\r\n\r\n".encode()); await asyncio.sleep(0.1)
    await e.drop(); was = e.refused; await asyncio.sleep(0.8); check("late lookup not counted", e.refused == was); w2.close()
    e.port_ok = lambda p: p == port
    # a second request on the same connection cannot name another target
    await send(get("public.test") + get("127.0.0.1", "/second"))
    for bad in (b"GET / HTTP/1.1\r\n\r\n", b"nonsense\r\n\r\n", b"GET ftp://public.test/ HTTP/1.1\r\n\r\n", b"CONNECT public.test HTTP/1.1\r\n\r\n", b"CONNECT :99999999 HTTP/1.1\r\n\r\n", b"GET http://public.test/ HTTP/1.1\r\nX: " + b"y" * 70000 + b"\r\n\r\n"):
        check("bad request " + repr(bad[:24]), b" 400 " in await send(bad))
    check("private server never contacted", not [h for h in hits if h[0] == "PRIVATE"])
    p = firefox_prefs(e.port)
    check("browser settings", p["network.proxy.type"] == 1 and p["network.proxy.allow_hijacking_localhost"] and not p["network.proxy.failover_direct"] and p["network.proxy.no_proxies_on"] == "" and p["network.proxy.ssl_port"] == e.port)
    print("egress proxy cases", n, "failures", fails); assert not fails
asyncio.run(main())
