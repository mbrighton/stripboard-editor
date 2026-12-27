#!/bin/sh
# Builds the images for an Intel/AMD NAS on another computer and packs them as images.tar.gz.
set -e
cd "$(dirname "$0")"
P=linux/amd64
docker build --platform $P -t stripboard-nas-django ../../src/backend
docker build --platform $P -t stripboard-nas-nextjs \
  --build-arg NEXT_PUBLIC_API_URL=/api \
  --build-arg NEXT_PUBLIC_AGENT=1 \
  --build-arg NEXT_PUBLIC_SELF_HOSTED=1 \
  ../../src/frontend
docker pull --platform $P caddy:2-alpine
docker save stripboard-nas-django stripboard-nas-nextjs caddy:2-alpine | gzip > images.tar.gz
echo "Made images.tar.gz. Copy it into the folder on the NAS and run setup.sh there."
