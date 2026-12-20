"""Export a portable Cargo vendor diff from a verified crates.io archive (Python 3.11+)."""

import argparse
import difflib
import hashlib
from pathlib import Path
import sys
import tarfile
import tomllib

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("archive", type=Path, help="Original .crate archive for the patched version")
archive = parser.parse_args().archive
root = Path(__file__).resolve().parents[1] / "src-tauri"
with (root / "Cargo.toml").open("rb") as f:
    manifest = tomllib.load(f)
expected = manifest["package"]["metadata"]["vendor-checksums"].get(archive.stem)
with archive.open("rb") as f:
    if hashlib.file_digest(f, "sha256").hexdigest() != expected:
        parser.error("archive does not match the pinned upstream SHA-256")
for entry in manifest["patch"]["crates-io"].values():
    crate = root / entry["path"]
    with (crate / "Cargo.toml").open("rb") as f:
        package = tomllib.load(f)["package"]
    if archive.stem == f"{package['name']}-{package['version']}":
        break
else:
    parser.error("no matching local crate")
prefix = archive.stem + "/"


def tracked(path):
    return path == "Cargo.toml" or path.startswith(("src/", "tests/", "benches/", "examples/"))


# Read directly from the archive. Never write to the Cargo cache or the checkout.
with tarfile.open(archive, "r:gz") as tar:
    original = {
        member.name[len(prefix):]: tar.extractfile(member).read()
        for member in tar
        if member.isfile() and member.name.startswith(prefix) and tracked(member.name[len(prefix):])
    }
if "Cargo.toml" not in original:
    parser.error("unexpected archive layout")
current = {p.relative_to(crate).as_posix() for folder in ("src", "tests", "benches", "examples")
           for p in (crate / folder).rglob("*") if p.is_file()}
current.add("Cargo.toml")
for path in sorted(original.keys() | current):
    before = original.get(path, b"")
    after = (crate / path).read_bytes() if path in current else b""
    if before == after:
        continue
    old = "a/" + path if path in original else "/dev/null"
    new = "b/" + path if path in current else "/dev/null"
    for line in difflib.diff_bytes(difflib.unified_diff, before.splitlines(True), after.splitlines(True),
                                  fromfile=old.encode(), tofile=new.encode()):
        sys.stdout.buffer.write(line)
        if not line.endswith(b"\n"):
            sys.stdout.buffer.write(b"\n\\ No newline at end of file\n")
