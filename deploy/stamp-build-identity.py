"""Stamp a verified source snapshot; never run against a mutable production checkout."""
import datetime
import json
import pathlib
import re
import sys

root = pathlib.Path(sys.argv[1])
commit = sys.argv[2]
if not re.fullmatch(r"[0-9a-f]{40}", commit):
    raise SystemExit("Pass the full, verified Git commit SHA (40 lowercase hexadecimal digits).")
path = root / "src/build-identity.json"
identity = json.loads(path.read_text())
identity.update(commit=commit, builtAt=datetime.datetime.now(datetime.timezone.utc).isoformat())
path.write_text(json.dumps(identity) + "\n")
