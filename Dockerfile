FROM python:3.12-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends stockfish \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .

ENV STOCKFISH_PATH=/usr/games/stockfish

# One worker is required: games are kept in memory.
# Threads let it handle several players at once.
CMD gunicorn -w 1 --threads 8 --timeout 60 -b 0.0.0.0:${PORT:-8000} app:app
