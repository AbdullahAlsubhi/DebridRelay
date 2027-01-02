#!/usr/bin/env python3
"""Generates F-Droid config.yml and app metadata YAML for DebridRelay's self-hosted repo."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path

APP_METADATA_YML = """Categories:
  - Internet
License: MIT
AuthorName: Abdullah Alsubhi
AuthorWebSite: https://github.com/AbdullahAlsubhi
WebSite: https://abdullahalsubhi.github.io/DebridRelay/
SourceCode: https://github.com/AbdullahAlsubhi/DebridRelay
IssueTracker: https://github.com/AbdullahAlsubhi/DebridRelay/issues
Changelog: https://github.com/AbdullahAlsubhi/DebridRelay/releases
AutoName: DebridRelay
"""


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--work-dir", required=True, type=Path)
    parser.add_argument("--keystore", required=True, type=Path)
    args = parser.parse_args()

    work = args.work_dir
    meta_dir = work / "metadata"
    meta_dir.mkdir(parents=True, exist_ok=True)
    (meta_dir / "app.debridrelay.desktop.yml").write_text(APP_METADATA_YML, encoding="utf-8")

    cfg_lines = [
        'repo_url: "https://abdullahalsubhi.github.io/DebridRelay/fdroid/repo"',
        'repo_name: "DebridRelay F-Droid Repo"',
        'repo_icon: "fdroid-icon.png"',
        (
            'repo_description: "Official F-Droid repository for DebridRelay — open-source '
            'download manager, built-in video downloader, and Debrid cloud client for Android."'
        ),
        "archive_older: 0",
        f"keystore: {json.dumps(str(args.keystore))}",
        f'keystorepass: {json.dumps(os.environ["FDROID_KEYSTORE_PASS"])}',
        f'repo_keyalias: {json.dumps(os.environ["FDROID_KEY_ALIAS"])}',
        f'keypass: {json.dumps(os.environ["FDROID_KEY_PASS"])}',
        'keydname: "CN=DebridRelay F-Droid Repo, OU=DebridRelay, O=AbdullahAlsubhi, C=US"',
    ]
    cfg_path = work / "config.yml"
    cfg_path.write_text("\n".join(cfg_lines) + "\n", encoding="utf-8")
    os.chmod(cfg_path, 0o600)


if __name__ == "__main__":
    main()
