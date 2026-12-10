# Образ сборки магазина для refresh.sh: Node и то, что нужно помощнику Pier
# pier-overlay (glibc, libssl3, корневые сертификаты для DoH зоны .pier).
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends libssl3 ca-certificates \
  && rm -rf /var/lib/apt/lists/*
