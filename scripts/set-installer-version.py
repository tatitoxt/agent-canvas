import json
import re
import sys

tag = sys.argv[1]
match = re.fullmatch(r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", tag)
if not match:
    raise SystemExit(f"tag must be vMAJOR.MINOR.PATCH with numeric components: {tag}")
major, minor, patch = map(int, match.groups())
if major > 255 or minor > 255 or patch > 65535:
    raise SystemExit("tag exceeds Windows MSI version limits (major/minor <= 255, patch <= 65535)")
path = "src-tauri/tauri.conf.json"
with open(path, encoding="utf-8") as source:
    config = json.load(source)
config["version"] = f"{major}.{minor}.{patch}"
config.setdefault("bundle", {})["createUpdaterArtifacts"] = False
with open(path, "w", encoding="utf-8") as target:
    json.dump(config, target, indent=2)
    target.write("\n")
