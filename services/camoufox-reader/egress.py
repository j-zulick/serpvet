# Outbound proxy for the reader's browser, on loopback inside the container. The browser is configured to send every
# connection here, so the address policy is applied to the connection itself, whatever part of a page opened it.
# Each target is resolved once, every address must pass the policy, and the connection goes to the address that was
# checked (no second lookup). Handles CONNECT (https, wss, ws) and plain http. No request is logged.
import asyncio, socket, urllib.parse

HEAD_MAX = 65536; CONNECT_S = 20; NEXT_S = 6   # with another address left to try, move on after NEXT_S

class Refused(Exception): pass          # a private or otherwise non-public target
class PortRefused(Refused): pass         # a public target on a port the policy does not allow

class Egress:
    """addr_ok(ip), name_ok(host) and port_ok(port) are the reader's policy. `refused` counts attempts on non-public targets;
    a disallowed port on a public host is turned down too, but does not count against the page."""
    def __init__(self, addr_ok, name_ok, port_ok):
        self.addr_ok, self.name_ok, self.port_ok = addr_ok, name_ok, port_ok
        self.server = None; self.port = 0; self.refused = 0; self._tasks = set(); self._open_w = set()

    async def start(self):
        if self.server is None:
            self.server = await asyncio.start_server(self._client, "127.0.0.1", 0, limit=HEAD_MAX)
            self.port = self.server.sockets[0].getsockname()[1]
        return self.port

    async def drop(self):
        """End every connection and wait until it is gone, so one page's leftovers can't outlive it or count against the next."""
        tasks = [t for t in self._tasks if t is not asyncio.current_task()]
        for t in tasks: t.cancel()
        for w in list(self._open_w): w.transport.abort()
        await asyncio.gather(*tasks, return_exceptions=True)

    async def _open(self, host, port):
        if not self.name_ok(host): raise Refused()
        infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)   # gaierror: no such host
        addrs = list(dict.fromkeys(i[4][0] for i in infos))
        if not addrs or not all(self.addr_ok(a) for a in addrs): raise Refused()
        if not self.port_ok(port): raise PortRefused()
        err = OSError("no address")
        addrs = addrs[:4]
        for a in addrs:
            try: return await asyncio.wait_for(asyncio.open_connection(a, port), CONNECT_S if a == addrs[-1] else NEXT_S)
            except (OSError, asyncio.TimeoutError) as e: err = e
        raise err

    async def _client(self, r, w):
        t = asyncio.current_task(); self._tasks.add(t); self._open_w.add(w); up = None
        try:
            try: head = await asyncio.wait_for(r.readuntil(b"\r\n\r\n"), 60)
            except (asyncio.TimeoutError, OSError): return               # no request came: close without an answer
            except asyncio.IncompleteReadError as e:
                if not e.partial: return
                raise
            first, _, rest = head.partition(b"\r\n"); method, target, version = first.decode("latin-1").split(" ")
            if method == "CONNECT":
                u = urllib.parse.urlsplit("//" + target); host, port, out = u.hostname, u.port, b""
                if not host or port is None: raise ValueError("bad target")
            else:
                u = urllib.parse.urlsplit(target); host, port = u.hostname, u.port or 80
                if u.scheme != "http" or not host: raise ValueError("bad target")
                rest_url = target[len("http://"):].split("#", 1)[0]          # keep the path and query exactly as sent
                cut = min((i for i in (rest_url.find("/"), rest_url.find("?")) if i >= 0), default=len(rest_url))
                path = rest_url[cut:]; path = path if path.startswith("/") else "/" + path
                lines = [l for l in rest.split(b"\r\n") if l]
                upgrade = any(l.lower().startswith(b"upgrade:") for l in lines)
                drop = (b"proxy-",) if upgrade else (b"proxy-", b"connection:", b"keep-alive:")
                lines = [l for l in lines if not l.lower().startswith(drop)]
                if not upgrade: lines.append(b"Connection: close")   # one request per connection, so each one is checked
                out = b"\r\n".join([f"{method} {path} {version}".encode("latin-1"), *lines]) + b"\r\n\r\n"
            up = await self._open(host, port); self._open_w.add(up[1])
            if method == "CONNECT": w.write(b"HTTP/1.1 200 Connection established\r\n\r\n"); await w.drain()
            else: up[1].write(out); await up[1].drain()
            await self._tunnel(r, w, *up)
        except Refused as e:
            self.refused += not isinstance(e, PortRefused); await self._say(w, b"403 Forbidden", b"refused")
        except (OSError, asyncio.TimeoutError):
            await self._say(w, b"502 Bad Gateway", b"unreachable")
        except (ValueError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
            await self._say(w, b"400 Bad Request", b"bad-request")
        finally:
            if up: up[1].transport.abort(); self._open_w.discard(up[1])
            w.close()
            try: await asyncio.wait_for(w.wait_closed(), 10)               # let the browser take what is still unsent
            except (OSError, asyncio.TimeoutError): pass
            finally: w.transport.abort(); self._open_w.discard(w); self._tasks.discard(t)

    async def _tunnel(self, cr, cw, ur, uw):
        async def pump(a, b):
            try:
                while data := await a.read(65536): b.write(data); await b.drain()
                if b.can_write_eof(): b.write_eof()
            except (OSError, RuntimeError): pass
        up = asyncio.create_task(pump(cr, uw)); down = asyncio.create_task(pump(ur, cw))
        try:   # the server's side ending ends the exchange; once the browser has closed, the server gets 30 s to finish
            await asyncio.wait({up, down}, return_when=asyncio.FIRST_COMPLETED)
            if not down.done(): await asyncio.wait({down}, timeout=30)
        finally:
            up.cancel(); down.cancel()
            await asyncio.gather(up, down, return_exceptions=True)

    async def _say(self, w, status, why):
        """An answer from the proxy itself, marked so the reader can tell it from a page."""
        try: w.write(b"HTTP/1.1 " + status + b"\r\nX-Reader-Egress: " + why + b"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"); await w.drain()
        except OSError: pass

def firefox_prefs(port):
    """Send everything to the proxy: no loopback exception, no direct fallback, no transport that avoids it."""
    return {"network.proxy.type": 1, "network.proxy.http": "127.0.0.1", "network.proxy.http_port": port,
            "network.proxy.ssl": "127.0.0.1", "network.proxy.ssl_port": port, "network.proxy.no_proxies_on": "",
            "network.proxy.allow_hijacking_localhost": True, "network.proxy.failover_direct": False,
            "network.http.http3.enable": False, "network.webtransport.enabled": False,
            "network.dns.disablePrefetch": True, "network.dns.disablePrefetchFromHTTPS": True, "network.predictor.enabled": False}
