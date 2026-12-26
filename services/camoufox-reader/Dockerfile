# syntax=docker/dockerfile:1
# Camoufox reader: renders JavaScript pages and runs browser-only search routes (Google, DuckDuckGo)
# behind an address policy that blocks private, link-local and metadata addresses on every request,
# including redirect hops and sub-resources.
FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends libgtk-3-0 libx11-xcb1 libasound2 libdbus-glib-1-2 libxt6 xvfb fonts-liberation ca-certificates && rm -rf /var/lib/apt/lists/*
# camoufox 0.5.9 fetches exactly one browser build (Firefox 158) and needs Playwright below 1.63. The mobile and tablet
# user agents in server.py must name the same Firefox version; CI checks that.
# pip is removed once it has done its work, with the copy Python keeps in ensurepip: the base image's version has
# published flaws, and nothing uses it at run time.
RUN pip install --no-cache-dir "camoufox[geoip]==0.5.9" aiohttp==3.14.5 playwright==1.62.0 && pip uninstall -y --root-user-action=ignore pip && rm -r /usr/local/lib/python3.12/ensurepip && useradd -m -u 1000 cf && chown -R cf /usr/local/lib/python3.12/site-packages/camoufox /usr/local/lib/python3.12/site-packages/fpgen
# camoufox also installs its checksummed fingerprint model into the fpgen package during fetch, so cf owns that folder too.
USER cf
# camoufox fetch asks api.github.com for the browser release, unauthenticated, which shared CI runners can hit the rate
# limit on. An optional build secret `github_token` is exposed to it through ~/.netrc for this step only (deleted in
# the same layer, never stored in the image), with retries.
RUN --mount=type=secret,id=github_token,uid=1000 sh -c '\
  if [ -s /run/secrets/github_token ]; then umask 077; printf "machine api.github.com login x-access-token password %s\n" "$(cat /run/secrets/github_token)" > "$HOME/.netrc"; fi; \
  for i in 1 2 3 4; do python -m camoufox fetch && ok=1 && break; sleep $((i * 15)); done; \
  rm -f "$HOME/.netrc"; [ "${ok:-0}" = 1 ]'
COPY --chown=cf server.py egress.py /home/cf/
WORKDIR /home/cf
EXPOSE 8790
CMD ["python", "server.py"]
