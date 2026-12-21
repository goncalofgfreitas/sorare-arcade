"""Step 5: map Sorare's GraphQL API for NBA.

Sorare's schema changes often, and on football the root `player(s)` queries returned 422,
so instead of guessing, this asks the API what it offers and writes a short summary.
Send me data/raw/sorare_schema_summary.txt (it holds no key) and I'll write the
NBA fetch queries against the real field names.

Set your key first (it is read from the environment, never stored in the files):
  macOS/Linux:  export SORARE_API_KEY="..."
  Windows PS:   $env:SORARE_API_KEY="..."
"""
import json
import os
import re
import sys

import requests

from config import RAW, SORARE_KEY_ENV, SORARE_URL

INTROSPECTION = """
query {
  __schema {
    queryType { name }
    types {
      kind name
      fields(includeDeprecated: true) {
        name isDeprecated
        args { name type { kind name ofType { kind name ofType { kind name } } } }
        type { kind name ofType { kind name ofType { kind name ofType { kind name } } } }
      }
      possibleTypes { name }
      enumValues { name }
    }
  }
}"""

INTERESTING = re.compile(r"nba|basketball|nbaplayer|gamestat|playergamescore|anyplayer|anygame|injur|so5score|fixture",
                         re.I)


def type_str(t):
    if t is None:
        return "?"
    if t["kind"] == "NON_NULL":
        return type_str(t["ofType"]) + "!"
    if t["kind"] == "LIST":
        return "[" + type_str(t["ofType"]) + "]"
    return t["name"]


BLOCK = re.compile(r"^(type|interface|union|enum|input)\s+(\w+)[^{=\n]*(\{.*?^\}|=[^\n]*)", re.S | re.M)


def sdl_fallback(key):
    r = requests.get(SORARE_URL + "/schema", headers={"APIKEY": key}, timeout=120)
    r.raise_for_status()
    sdl = r.text
    (RAW / "sorare_schema.graphql").write_text(sdl, encoding="utf-8")
    lines = []
    for kind, name, body in BLOCK.findall(sdl):
        if name == "Query" or INTERESTING.search(name):
            lines.append(f"\n## {kind} {name}\n{body}")
    out = RAW / "sorare_schema_summary.txt"
    out.write_text("\n".join(lines), encoding="utf-8")
    print(f"wrote sorare_schema.graphql ({len(sdl):,} chars) and {out.name} ({len(lines)} types)")


def get_key():
    """From the environment, or on Windows from the user settings `setx` writes to,
    so Jupyter does not need restarting after setx."""
    key = os.environ.get(SORARE_KEY_ENV)
    if not key and sys.platform == "win32":
        try:
            import winreg
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as k:
                key = winreg.QueryValueEx(k, SORARE_KEY_ENV)[0]
        except OSError:
            key = None
    return key


def main():
    key = get_key()
    if not key:
        sys.exit(f"Set the {SORARE_KEY_ENV} environment variable first.")
    r = requests.post(SORARE_URL, json={"query": INTROSPECTION},
                      headers={"APIKEY": key, "Content-Type": "application/json"}, timeout=120)
    print("HTTP", r.status_code)
    body = r.json()
    if "errors" in body and not body.get("data"):
        print("Introspection is disabled; downloading the published schema (SDL) instead.")
        return sdl_fallback(key)
    (RAW / "sorare_schema.json").write_text(json.dumps(body, indent=1))

    types = {t["name"]: t for t in body["data"]["__schema"]["types"]}
    root = types[body["data"]["__schema"]["queryType"]["name"]]
    lines = ["# ROOT QUERY FIELDS"]
    for f in root["fields"] or []:
        args = ", ".join(f"{a['name']}: {type_str(a['type'])}" for a in f["args"])
        lines.append(f"{f['name']}({args}) -> {type_str(f['type'])}")
    lines.append("\n# NBA-RELATED TYPES")
    for name, t in sorted(types.items()):
        if name.startswith("__") or not INTERESTING.search(name):
            continue
        lines.append(f"\n## {t['kind']} {name}")
        if t.get("possibleTypes"):
            lines.append("  one of: " + ", ".join(p["name"] for p in t["possibleTypes"]))
        for f in t.get("fields") or []:
            args = ", ".join(f"{a['name']}: {type_str(a['type'])}" for a in f["args"])
            dep = " (deprecated)" if f["isDeprecated"] else ""
            lines.append(f"  {f['name']}({args}) -> {type_str(f['type'])}{dep}")
        if t.get("enumValues"):
            lines.append("  values: " + ", ".join(v["name"] for v in t["enumValues"]))
    out = RAW / "sorare_schema_summary.txt"
    out.write_text("\n".join(lines))
    print(f"wrote {out} ({len(lines)} lines) and sorare_schema.json")


if __name__ == "__main__":
    main()
