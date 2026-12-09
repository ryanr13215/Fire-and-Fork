FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg curl unzip ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app.py .
ENV PORT=10000
# Upgrade yt-dlp on start: TikTok/Instagram change often and old versions break.
CMD pip install -q -U "yt-dlp[curl-cffi]" ; uvicorn app:app --host 0.0.0.0 --port ${PORT}
