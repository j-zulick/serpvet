# Research gateway: MCP + HTTP tool server (search, read, research jobs, citation verification).
FROM node:24-slim AS deps
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod

FROM node:24-slim
# npm, corepack and yarn come with the base image; nothing here uses them at run time.
RUN rm -r /usr/local/lib/node_modules /opt/yarn-* /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
ENV NODE_ENV=production RESEARCH_STATE_DIR=/state RESEARCH_BIND=0.0.0.0 PORT=8788
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY vendor ./vendor
COPY bin ./bin
# chmod: source checked out with restrictive modes (e.g. umask 077) must still be readable by the runtime user
RUN chmod -R a+rX /app && mkdir -p /state && chown node:node /state
USER node
# The MCP Registry checks that this image belongs to the server named in server.json.
LABEL io.modelcontextprotocol.server.name="io.github.j-zulick/serpvet"
EXPOSE 8788
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:8788/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.mjs"]
