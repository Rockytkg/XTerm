"""Resume a workflow-owned draft without modifying published assets."""

import hashlib
import json
import os
from pathlib import Path
import subprocess


def gh(*args):
    return subprocess.check_output(["gh", *args], text=True)


def api(path, **fields):
    args = ["api", f"repos/{os.environ['GITHUB_REPOSITORY']}/{path}"]
    if fields:
        args.extend(["-X", "PATCH"])
        for key, value in fields.items():
            args.extend(["-F" if key == "draft" else "-f", f"{key}={value}"])
    return json.loads(gh(*args))


def digest(path):
    with path.open("rb") as stream:
        return "sha256:" + hashlib.file_digest(stream, "sha256").hexdigest()


def publish():
    tag = os.environ["TAG"]
    sha = os.environ["GITHUB_SHA"]
    preview = os.environ["IS_RELEASE"] == "false"
    marker = f"<!-- xterm-build:{sha} -->"
    notes = Path("release-notes.md").read_text() + "\n" + marker
    files = [*Path("staged").iterdir(), Path("SHA256SUMS")]
    expected = {f.name: digest(f) for f in files}
    # 按标签查询的公开接口可能漏掉草稿，分页列出并拒绝歧义。
    matches = []
    page = 1
    while True:
        rows = api(f"releases?per_page=100&page={page}")
        matches.extend(r for r in rows if r["tag_name"] == tag)
        if len(rows) < 100:
            break
        page += 1
    if not matches:
        flags = ["--prerelease"] if preview else ["--verify-tag"]
        gh("release", "create", tag, "--draft", "--target", sha,
           "--title", f"XTerm {tag}", "--notes", notes, *flags)
        matches = [api("releases/" + gh("release", "view", tag, "--json", "apiUrl", "--jq", ".apiUrl").strip().split("/")[-1])]
    if len(matches) != 1:
        raise SystemExit("Multiple releases for " + tag)
    release = matches[0]
    if (release["prerelease"] != preview or
            not (release["body"] or "").rstrip().endswith(marker)):
        raise SystemExit("Release ownership or channel mismatch")
    path = f"releases/{release['id']}"

    def assets(record):
        return {a["name"]: a.get("digest") for a in record["assets"]
                if a["state"] == "uploaded"}

    if not release["draft"]:
        if assets(release) != expected:
            raise SystemExit("Published assets differ, refusing to overwrite")
        return
    if release["target_commitish"] != sha or any(
            a["name"] not in expected for a in release["assets"]):
        raise SystemExit("Unexpected draft target or files")
    uploaded = assets(release)
    pending = [str(f) for f in files if uploaded.get(f.name) != expected[f.name]]
    if pending:
        gh("release", "upload", tag, "--clobber", *pending)
    current = api(path)
    if not current["draft"] or assets(current) != expected or len(current["assets"]) != len(files):
        raise SystemExit("Incomplete draft or checksum mismatch")
    ref = "heads/main" if preview else "tags/" + tag
    if api("commits/refs/" + ref)["sha"] != sha:
        raise SystemExit("Ref moved during upload")
    api(path, draft="false", body=notes)


if __name__ == "__main__":
    publish()
