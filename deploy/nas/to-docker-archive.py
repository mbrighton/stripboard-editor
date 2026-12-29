#!/usr/bin/env python3
"""Rewrites `docker save` output as one classic Docker archive per image.

Newer Docker versions save the OCI layout (blobs/sha256/...), which QNAP's Container
Station refuses to import. This writes the layout Docker used before version 25:
<layer id>/layer.tar, <config id>.json, manifest.json and repositories.

Usage: to-docker-archive.py <saved.tar or .tar.gz> <output folder>
"""
import gzip
import hashlib
import io
import json
import os
import shutil
import sys
import tarfile
import tempfile


def add_bytes(out, name, data):
    info = tarfile.TarInfo(name)
    info.size = len(data)
    info.mode = 0o644
    out.addfile(info, io.BytesIO(data))


def add_dir(out, name):
    info = tarfile.TarInfo(name)
    info.type = tarfile.DIRTYPE
    info.mode = 0o755
    out.addfile(info)


def unpacked_layer(src, name, tmp):
    """The layer as a plain tar on disk, and its sha256."""
    raw = src.extractfile(name)
    magic = raw.read(4)
    raw.seek(0)
    if magic[:2] == b"\x1f\x8b":
        raw = gzip.GzipFile(fileobj=raw)
    elif magic == b"\x28\xb5\x2f\xfd":
        sys.exit(f"{name} is zstd-compressed, which this script does not read")
    path = os.path.join(tmp, "layer.tar")
    digest = hashlib.sha256()
    with open(path, "wb") as f:
        while chunk := raw.read(1 << 20):
            digest.update(chunk)
            f.write(chunk)
    return path, digest.hexdigest()


def convert(src, image, outdir):
    config = src.extractfile(image["Config"]).read()
    config_id = hashlib.sha256(config).hexdigest()
    parsed = json.loads(config)
    diff_ids = parsed["rootfs"]["diff_ids"]
    tag = image["RepoTags"][0]
    if len(image["Layers"]) != len(diff_ids):
        sys.exit(f"{tag}: the file is incomplete")
    repo, version = tag.rsplit(":", 1)
    target = os.path.join(outdir, repo.replace("/", "-") + ".tar")

    layers, parent = [], None
    with tempfile.TemporaryDirectory() as tmp, tarfile.open(target, "w", format=tarfile.USTAR_FORMAT) as out:
        for i, (name, diff_id) in enumerate(zip(image["Layers"], diff_ids)):
            path, digest = unpacked_layer(src, name, tmp)
            if "sha256:" + digest != diff_id:
                sys.exit(f"{tag}: layer {i} does not match its checksum")
            layer_id = hashlib.sha256(f"{parent} {diff_id}".encode()).hexdigest()
            meta = {"id": layer_id, "created": "1970-01-01T00:00:00Z", "os": "linux"}
            if parent:
                meta["parent"] = parent
            if i == len(diff_ids) - 1:
                meta.update({k: parsed[k] for k in ("created", "architecture", "config") if k in parsed})
            add_dir(out, layer_id)
            add_bytes(out, f"{layer_id}/VERSION", b"1.0")
            add_bytes(out, f"{layer_id}/json", json.dumps(meta).encode())
            info = tarfile.TarInfo(f"{layer_id}/layer.tar")
            info.size = os.path.getsize(path)
            info.mode = 0o644
            with open(path, "rb") as f:
                out.addfile(info, f)
            layers.append(f"{layer_id}/layer.tar")
            parent = layer_id
        add_bytes(out, f"{config_id}.json", config)
        manifest = [{"Config": f"{config_id}.json", "RepoTags": [tag], "Layers": layers}]
        add_bytes(out, "manifest.json", json.dumps(manifest).encode())
        add_bytes(out, "repositories", json.dumps({repo: {version: parent}}).encode())
    print(target)


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    source, outdir = sys.argv[1:]
    os.makedirs(outdir, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        # Layers are read out of order, so a compressed file is unpacked once first
        plain = os.path.join(tmp, "saved.tar")
        with open(source, "rb") as f:
            gz = f.read(2) == b"\x1f\x8b"
        with (gzip.open if gz else open)(source, "rb") as f, open(plain, "wb") as g:
            shutil.copyfileobj(f, g, 1 << 20)
        with tarfile.open(plain) as src:
            for image in json.load(src.extractfile("manifest.json")):
                convert(src, image, outdir)


if __name__ == "__main__":
    main()
