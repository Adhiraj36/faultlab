#!/usr/bin/env python3
"""check_links.py - check that README.md's source links still point at what they claim.

For every relative link in README.md:
  - the file must exist;
  - a #Lnn or #Lnn-Lmm anchor must be inside the file, and a link text ending in a line number
    ("controller.c:29", ":45", "7–17") must name the same lines as the anchor;
  - if the README line (a table row) cites APIs in `code spans`, the API one of those spans names
    (its first identifier) must appear on the linked lines.
Exit code 0 only if every link passes, so it can gate a commit or CI job.
usage: tools/check_links.py [README.md]
"""
import pathlib
import re
import sys

readme = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "README.md")
root = readme.resolve().parent
LINK = re.compile(r"\[([^\]]*)\]\(([^)\s]+)\)")
IDENT = re.compile(r"[A-Za-z_][A-Za-z0-9_\-]{2,}")
failures, checked = [], 0

for n, line in enumerate(readme.read_text().splitlines(), 1):
    spans = re.findall(r"`([^`]+)`", LINK.sub(lambda m: "", line))      # code spans outside link texts
    names = {IDENT.findall(s)[0] for s in spans if IDENT.findall(s)}  # the API each span names
    for text, target in LINK.findall(line):
        if re.match(r"[a-z]+:", target) or target.startswith("#"):
            continue                                                     # web link or in-page anchor
        path, _, anchor = target.partition("#")
        f = root / path
        checked += 1
        where = f"README.md:{n} [{text}]({target})"
        if not f.exists():
            failures.append(f"{where}: no such file")
            continue
        m = re.fullmatch(r"L(\d+)(?:-L(\d+))?", anchor)
        if not m:
            continue
        lo, hi = int(m[1]), int(m[2] or m[1])
        lines = f.read_text(errors="replace").splitlines()
        if not 1 <= lo <= hi <= len(lines):
            failures.append(f"{where}: {path} has {len(lines)} lines")
            continue
        said = re.search(r"(\d+)(?:[–-](\d+))?$", text)
        if said and (int(said[1]), int(said[2] or said[1])) != (lo, hi):
            failures.append(f"{where}: the text says line {said[0]}, the anchor L{lo}" + (f"-L{hi}" if hi != lo else ""))
        cited = "\n".join(lines[lo - 1:hi])
        if names and not any(name in cited for name in names):
            failures.append(f"{where}: none of {sorted(names)} on {path}:{lo}" + (f"-{hi}" if hi != lo else ""))

for f in failures:
    print("FAIL", f)
print(f"{checked} links checked, {len(failures)} failed")
sys.exit(1 if failures else 0)
