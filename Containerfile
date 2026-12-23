# obsidian-mirror: headless Obsidian + the relay, in one container.
# The image holds no Obsidian code: entrypoint.sh downloads the official release from
# Obsidian's GitHub into the /data volume on first start.
FROM docker.io/library/node:22-bookworm-slim

# Electron's runtime libraries, fontconfig for the relay's /fonts.css (fc-list), and base fonts.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl tini xz-utils fontconfig fonts-dejavu-core fonts-noto-core fonts-noto-color-emoji \
      libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libgbm1 libgtk-3-0 libasound2 \
      libxss1 libxkbcommon0 libxcomposite1 libxdamage1 libxrandr2 libxshmfence1 libsecret-1-0 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY relay.mjs auth.mjs page-agent.js launch-obsidian.sh entrypoint.sh fetch-fonts.mjs ./
COPY public ./public

# Fonts fetch-fonts.mjs downloads live in the data volume, so they are fetched once.
RUN printf '<?xml version="1.0"?>\n<!DOCTYPE fontconfig SYSTEM "fonts.dtd">\n<fontconfig><dir>/data/fonts</dir></fontconfig>\n' > /etc/fonts/conf.d/99-data-fonts.conf

ENV VAULT=/vault \
    DATA=/data \
    OBSIDIAN_VERSION=1.15.1 \
    HOST=0.0.0.0 \
    PORT=8484

# uid 1000 (node): with rootless podman and `userns: keep-id` the vault stays owned by you.
RUN mkdir -p /data /vault && chown node:node /data /vault
USER node
VOLUME ["/data"]
EXPOSE 8484
ENTRYPOINT ["tini", "--", "/app/entrypoint.sh"]
