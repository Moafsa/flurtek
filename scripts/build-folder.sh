#!/bin/sh
# Gera public/site/folder-flurtek.pdf a partir de content/folder/folder.html (usa o Chromium do Docker).
set -e
root=$(cd "$(dirname "$0")/.." && pwd)
docker run --rm -v "$root":/repo mcr.microsoft.com/playwright:v1.49.1-jammy sh -c \
  '$(ls -d /ms-playwright/chromium-*/chrome-linux/chrome) --headless --no-sandbox --no-pdf-header-footer --virtual-time-budget=20000 --print-to-pdf=/repo/public/site/folder-flurtek.pdf file:///repo/content/folder/folder.html'
