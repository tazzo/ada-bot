FROM node:24-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    jq \
    python3 \
    python3-pip \
    python3-venv \
    ripgrep \
    sqlite3 \
    tzdata \
  && rm -rf /var/lib/apt/lists/*

# Create unprivileged user 'ada' (UID/GID 1001) used after privilege drop
RUN groupadd -g 1001 ada \
  && useradd -u 1001 -g 1001 -m -d /data/home -s /bin/bash ada

WORKDIR /app
COPY package.json tsconfig.json ./
COPY src ./src
COPY public ./public
COPY templates ./templates

RUN mkdir -p /data && chown -R 1001:1001 /data

ENV ADA_DATA_DIR=/data \
    ADA_HTTP_BIND=0.0.0.0 \
    ADA_HTTP_PORT=7820 \
    ADA_UID=1001 \
    ADA_GID=1001 \
    TZ=Europe/Rome

EXPOSE 7820

# Starts as root solely to load /run/secrets/* into private memory, then immediately
# drops privileges to UID/GID 1001 ('ada') before opening sockets or spawning workers.
USER root
CMD ["node", "src/main.ts"]
