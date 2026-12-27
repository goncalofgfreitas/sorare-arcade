"""Stamp a new version into the phone script and scriptable/version.txt (run before each push of the phone script)."""
import re, datetime, pathlib
v = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d.%H%M")
p = pathlib.Path("scriptable/NBA_Arcade.js")
s = re.sub(r'const SCRIPT_VERSION = "[^"]*";', f'const SCRIPT_VERSION = "{v}";', p.read_text(), count=1)
p.write_text(s)
pathlib.Path("scriptable/version.txt").write_text(v + "\n")
print(v)
