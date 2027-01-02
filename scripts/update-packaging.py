#!/usr/bin/env python3
"""Updates Scoop, Homebrew, and AUR packaging manifests from a GitHub Release SHA256SUMS.txt."""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path


def parse_checksums(path: Path) -> dict[str, str]:
    sums: dict[str, str] = {}
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        parts = line.split()
        if len(parts) >= 2 and re.fullmatch(r"[0-9a-fA-F]{64}", parts[0]):
            filename = parts[-1].lstrip("*")
            sums[filename] = parts[0].lower()
    return sums


def update_scoop(root: Path, version: str, portable_sha: str) -> None:
    manifest_path = root / "bucket" / "debridrelay.json"
    data = json.loads(manifest_path.read_text(encoding="utf-8"))
    data["version"] = version
    data["architecture"]["64bit"]["url"] = (
        f"https://github.com/AbdullahAlsubhi/DebridRelay/releases/download/"
        f"v{version}/DebridRelay_{version}_x64-portable.zip"
    )
    data["architecture"]["64bit"]["hash"] = portable_sha
    manifest_path.write_text(json.dumps(data, indent=4) + "\n", encoding="utf-8")


def update_homebrew(root: Path, version: str, dmg_sha: str) -> None:
    cask_path = root / "packaging" / "homebrew" / "debridrelay.rb"
    text = cask_path.read_text(encoding="utf-8")
    text, n_ver = re.subn(r'version\s+"[^"]+"', f'version "{version}"', text, count=1)
    text, n_sha = re.subn(r'sha256\s+"[0-9a-fA-F]{64}"', f'sha256 "{dmg_sha}"', text, count=1)
    if n_ver != 1 or n_sha != 1:
        raise RuntimeError(f"Failed updating Homebrew cask (ver={n_ver}, sha={n_sha})")
    cask_path.write_text(text.replace("\r\n", "\n"), encoding="utf-8")


def update_aur(root: Path, version: str, deb_sha: str) -> None:
    pkgbuild_path = root / "packaging" / "aur" / "PKGBUILD"
    pkgbuild = pkgbuild_path.read_text(encoding="utf-8")
    pkgbuild, n1 = re.subn(r"^pkgver=.*$", f"pkgver={version}", pkgbuild, count=1, flags=re.M)
    pkgbuild, n2 = re.subn(r"^pkgrel=.*$", "pkgrel=1", pkgbuild, count=1, flags=re.M)
    pkgbuild, n3 = re.subn(
        r"'[0-9a-fA-F]{64}'", f"'{deb_sha}'", pkgbuild, count=1
    )
    if n1 != 1 or n2 != 1 or n3 != 1:
        raise RuntimeError(f"Failed updating PKGBUILD (ver={n1}, rel={n2}, sha={n3})")
    pkgbuild_path.write_text(pkgbuild.replace("\r\n", "\n"), encoding="utf-8")

    srcinfo_path = root / "packaging" / "aur" / ".SRCINFO"
    srcinfo = srcinfo_path.read_text(encoding="utf-8")
    srcinfo, s1 = re.subn(r"^\tpkgver = .*$", f"\tpkgver = {version}", srcinfo, count=1, flags=re.M)
    srcinfo, s2 = re.subn(r"^\tpkgrel = .*$", "\tpkgrel = 1", srcinfo, count=1, flags=re.M)
    srcinfo, s3 = re.subn(
        r"^\tsource_x86_64 = debridrelay-bin-.*\.deb::.*$",
        f"\tsource_x86_64 = debridrelay-bin-{version}.deb::https://github.com/AbdullahAlsubhi/DebridRelay/releases/download/v{version}/DebridRelay_{version}_amd64.deb",
        srcinfo,
        count=1,
        flags=re.M,
    )
    srcinfo, s4 = re.subn(
        r"^\tsource_x86_64 = LICENSE-.*$",
        f"\tsource_x86_64 = LICENSE-{version}::https://raw.githubusercontent.com/AbdullahAlsubhi/DebridRelay/v{version}/LICENSE",
        srcinfo,
        count=1,
        flags=re.M,
    )
    srcinfo, s5 = re.subn(
        r"^\tsha256sums_x86_64 = [0-9a-fA-F]{64}$",
        f"\tsha256sums_x86_64 = {deb_sha}",
        srcinfo,
        count=1,
        flags=re.M,
    )
    if min(s1, s2, s3, s4, s5) != 1:
        raise RuntimeError(f"Failed updating .SRCINFO ({s1},{s2},{s3},{s4},{s5})")
    srcinfo_path.write_text(srcinfo.replace("\r\n", "\n"), encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--version", required=True, help="Release version without leading v (e.g. 0.14.11)")
    parser.add_argument("--checksums", required=True, type=Path, help="Path to SHA256SUMS.txt")
    parser.add_argument("--root", default=".", type=Path, help="Repository root directory")
    args = parser.parse_args()

    version = args.version.lstrip("v").strip()
    sums = parse_checksums(args.checksums)

    portable_key = f"DebridRelay_{version}_x64-portable.zip"
    dmg_key = f"DebridRelay_{version}_universal.dmg"
    deb_key = f"DebridRelay_{version}_amd64.deb"

    for key in (portable_key, dmg_key, deb_key):
        if key not in sums:
            raise KeyError(f"Missing {key} in {args.checksums}; found: {sorted(sums)}")

    update_scoop(args.root, version, sums[portable_key])
    update_homebrew(args.root, version, sums[dmg_key])
    update_aur(args.root, version, sums[deb_key])
    print(
        f"Updated Scoop ({portable_key}), Homebrew ({dmg_key}), and AUR ({deb_key}) to v{version}."
    )


if __name__ == "__main__":
    main()
