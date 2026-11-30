#!/bin/sh
# Starts WaBridge as the unprivileged "node" user. A persistent disk (Render, Docker volume) is often
# mounted owned by root, so the data folder is handed to "node" first, then root privileges are dropped.
set -e
DATA_DIR="${DATA_DIR:-/app/data}"
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR"
  if [ "$(stat -c %u "$DATA_DIR")" != "$(id -u node)" ]; then
    chown -R node:node "$DATA_DIR"
  fi
  exec su-exec node "$@"
fi
exec "$@"
