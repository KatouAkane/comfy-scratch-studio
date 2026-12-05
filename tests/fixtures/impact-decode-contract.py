"""Exercise the pinned Impact-Pack hook and decode functions with a recording GPU boundary."""
import ast
import hashlib
import json
import logging
import sys
import time
from pathlib import Path
from types import SimpleNamespace
from zipfile import ZipFile

ARCHIVE_SHA256 = "caf61c0635f2a3e70ce8fc9db84eb4ed4d53e101a3f33fb77986f1e54158b668"
archive = Path(sys.argv[1])
if hashlib.sha256(archive.read_bytes()).hexdigest() != ARCHIVE_SHA256:
    raise ValueError("Unexpected Impact-Pack archive")

calls = []


class Decoder:
    def decode(self, vae, latent, tile_size, overlap):
        calls.append([tile_size, overlap])
        return (object(),)


class DetailerHook:
    def pre_decode(self, latent):
        return latent


scope = {
    "nodes": SimpleNamespace(VAEDecodeTiled=Decoder),
    "io": SimpleNamespace(ComfyNode=object, NodeOutput=lambda hook: hook),
    "DetailerHook": DetailerHook,
    "time": time,
    "logging": logging,
}


def load_definitions(bundle, filename, names):
    entry = next(item for item in bundle.namelist() if item.endswith("/modules/impact/" + filename))
    parsed = ast.parse(bundle.read(entry), filename=entry)
    selected = [node for node in parsed.body if getattr(node, "name", None) in names]
    assert len(selected) == len(names)
    exec(compile(ast.Module(body=selected, type_ignores=[]), entry, "exec"), scope)


with ZipFile(archive) as bundle:
    load_definitions(bundle, "hooks.py", {"AdvancedOptionsDetailerHook"})
    scope["hooks"] = SimpleNamespace(AdvancedOptionsDetailerHook=scope["AdvancedOptionsDetailerHook"])
    load_definitions(bundle, "hook_nodes.py", {"DetailerAdvancedOptionsHook"})
    load_definitions(bundle, "core.py", {"_detailer_vae_tiles", "_decode_detail_latent"})

hook = scope["DetailerAdvancedOptionsHook"].execute(**json.loads(sys.argv[2]))
tiles = scope["_detailer_vae_tiles"](hook.get_detailer_options(), "decode", True)
scope["_decode_detail_latent"](object(), {}, tiles, hook)
print(json.dumps(calls))
