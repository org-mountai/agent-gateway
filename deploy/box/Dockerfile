# Generic Phase-1 Agent Box: one rootless container, one gateway, one Pi agent.
#
# The image is deliberately small and generic. Identity, workspace, Pi settings
# and sessions are supplied by volumes at run time, never baked in here.
#
# Node is pinned by exact version and image digest. Pi is pinned by the
# repository's package.json/package-lock.json (1.7.0) and checked below.
FROM node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20

ENV NODE_ENV=production \
    HOME=/tmp \
    AGENT_GATEWAY_RUNTIME=pi-native \
    AGENT_GATEWAY_HOST=0.0.0.0 \
    AGENT_GATEWAY_PORT=8787 \
    AGENT_GATEWAY_MODELS=assistant \
    PI_NATIVE_CWD=/box/workspace \
    PI_NATIVE_AGENT_DIR=/box/pi-agent \
    PI_CODING_AGENT_DIR=/box/pi-agent \
    PI_STORE_DIR=/box/store

WORKDIR /app

# Runtime dependencies only; TypeScript is a development dependency and is not
# needed because Node 24 executes the .ts entrypoint directly.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY deploy/box/pi-agent-defaults /opt/box-defaults/pi-agent
COPY deploy/box/workspace /opt/box-defaults/workspace
COPY deploy/box/entrypoint.sh /usr/local/bin/box-entrypoint
COPY deploy/box/supervisor.sh /usr/local/bin/box-supervisor

RUN test "$(node --version)" = "v24.21.0" \
 && node -e "const p=require('./node_modules/@earendil-works/pi-coding-agent/package.json'); if(p.version!=='1.7.0'){console.error('unexpected Pi version '+p.version);process.exit(1)}" \
 && chmod 0755 /usr/local/bin/box-entrypoint /usr/local/bin/box-supervisor \
 && mkdir -p /box/workspace /box/pi-agent /box/store

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/local/bin/box-entrypoint"]
