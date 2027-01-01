"""Stamp a new version into the football phone script and scriptable/football_version.txt (run before each push of it)."""
import re, datetime, pathlib
v = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d.%H%M")
p = pathlib.Path("scriptable/Football_Arcade.js")
s = re.sub(r'const SCRIPT_VERSION = "[^"]*";', f'const SCRIPT_VERSION = "{v}";', p.read_text(), count=1)
p.write_text(s)
pathlib.Path("scriptable/football_version.txt").write_text(v + "\n")
print(v)
