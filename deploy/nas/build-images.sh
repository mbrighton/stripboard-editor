#!/bin/sh
# Builds the images for an Intel/AMD NAS on another computer and packs them in images/.
# Needs Docker and Python 3.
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
docker save -o images-saved.tar stripboard-nas-django stripboard-nas-nextjs caddy:2-alpine
# Container Station does not import the layout newer Docker versions save
python3 to-docker-archive.py images-saved.tar images
rm -f images-saved.tar
echo "Made the files in images/. Import them in Container Station, or copy the folder to the NAS and run setup.sh."
