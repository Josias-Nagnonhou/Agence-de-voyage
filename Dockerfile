FROM python:3.12-slim

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates nodejs npm \
    && rm -rf /var/lib/apt/lists/*
# Deno : nécessaire à yt-dlp pour lire YouTube
COPY --from=denoland/deno:bin /deno /usr/local/bin/deno
# Cloudflare WARP (gratuit) : YouTube bloque souvent l'adresse des serveurs, on passe par WARP pour YouTube
RUN python -c "import urllib.request as u; u.urlretrieve('https://github.com/ViRb3/wgcf/releases/download/v2.2.30/wgcf_2.2.30_linux_amd64', '/usr/local/bin/wgcf'); u.urlretrieve('https://github.com/whyvl/wireproxy/releases/download/v1.1.2/wireproxy_linux_amd64.tar.gz', '/tmp/wp.tgz')" \
    && tar xzf /tmp/wp.tgz -C /usr/local/bin wireproxy && rm /tmp/wp.tgz && chmod 755 /usr/local/bin/wgcf /usr/local/bin/wireproxy

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -U -r requirements.txt
# animations dessinées sur le serveur (même dessin que le montage sur l'ordinateur)
COPY ovr/package.json ovr/
RUN cd ovr && npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY . .

ENV PYTHONUNBUFFERED=1 MALLOC_ARENA_MAX=2
# Un seul processus (les tâches de fond vivent en mémoire), plusieurs fils pour rester réactif
CMD gunicorn -w 1 --threads 8 --timeout 600 -b 0.0.0.0:${PORT:-10000} app:app
