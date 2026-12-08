#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = ["Pillow==12.2.0"]
# ///
"""Pack the Windows x64 release payload for Microsoft Store using MakeAppx."""

from __future__ import annotations

import argparse
from collections.abc import Iterator
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path, PureWindowsPath
import re
import shutil
import stat
import struct
import subprocess
import tempfile
from zipfile import BadZipFile, ZipFile

from check_windows_pe_imports import MACHINE_AMD64, parse_pe_info

TAURI = Path(__file__).resolve().parents[1] / "src-tauri"
MANIFEST_TEMPLATE = Path(__file__).with_name("windows-msix") / "AppxManifest.xml"
LOGOS = {
    "Square44x44Logo.png": (44, 44),
    "Square150x150Logo.png": (150, 150),
    "StoreLogo.png": (50, 50),
    "Wide310x150Logo.png": (310, 150),
}
REQUIRED_RUNTIME_FILES = (
    "pi-runtime/loupist-pi.exe",
    "pi-runtime/openbb/loupist-openbb.exe",
    "pi-runtime/openbb/runtime-manifest.json",
    "python-runtime/loupist-python-worker.exe",
    "python-runtime/python-snapshot.wasm",
    "embed_assets/model.safetensors",
)


def package_version(version: str) -> str:
    if not re.fullmatch(r"(0|[1-9][0-9]{0,4})(\.(0|[1-9][0-9]{0,4})){2}", version):
        raise ValueError("version must be X.Y.Z with no leading zeros")
    parts = [int(part) for part in version.split(".")]
    if not any(parts) or any(part > 65535 for part in parts):
        raise ValueError("version must be nonzero with each component at most 65535")
    return version + ".0"


def file_status(path: Path) -> os.stat_result:
    metadata = path.lstat()
    attributes = getattr(metadata, "st_file_attributes", 0)
    if stat.S_ISLNK(metadata.st_mode) or attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise ValueError(f"package input contains a link or reparse point: {path}")
    return metadata


def payload_files(source: Path, destination: str) -> Iterator[tuple[Path, str]]:
    mode = file_status(source).st_mode
    if stat.S_ISDIR(mode):
        for child in sorted(source.iterdir()):
            yield from payload_files(child, f"{destination}/{child.name}")
    elif stat.S_ISREG(mode):
        yield source, destination
    else:
        raise ValueError(f"package input is not a regular file or directory: {source}")


def executable_path(input_dir: Path) -> Path:
    # NSIS uses the product name while a Cargo release uses the binary name.
    candidates = [
        path for path in input_dir.iterdir() if path.name.lower() == "loupist.exe"
    ]
    if len(candidates) != 1:
        raise ValueError(f"expected one Loupist.exe in {input_dir}")
    executable = candidates[0]
    if not stat.S_ISREG(file_status(executable).st_mode):
        raise ValueError(f"expected a regular executable at {executable}")
    if parse_pe_info(executable).machine != MACHINE_AMD64:
        raise ValueError(f"expected an x64 executable: {executable}")
    return executable


def executable_version(executable: Path) -> str:
    version = ctypes.WinDLL("version", use_last_error=True)
    version.GetFileVersionInfoSizeW.argtypes = (wintypes.LPCWSTR, wintypes.LPDWORD)
    version.GetFileVersionInfoSizeW.restype = wintypes.DWORD
    version.GetFileVersionInfoW.argtypes = (
        wintypes.LPCWSTR,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.LPVOID,
    )
    version.GetFileVersionInfoW.restype = wintypes.BOOL
    version.VerQueryValueW.argtypes = (
        wintypes.LPCVOID,
        wintypes.LPCWSTR,
        ctypes.POINTER(wintypes.LPVOID),
        ctypes.POINTER(wintypes.UINT),
    )
    version.VerQueryValueW.restype = wintypes.BOOL

    size = version.GetFileVersionInfoSizeW(str(executable), None)
    if not size:
        raise ValueError(f"cannot read PE version resource: {executable}")
    resource = ctypes.create_string_buffer(size)
    fixed = wintypes.LPVOID()
    length = wintypes.UINT()
    if not version.GetFileVersionInfoW(str(executable), 0, size, resource):
        raise ctypes.WinError(ctypes.get_last_error())
    if not version.VerQueryValueW(
        resource, "\\", ctypes.byref(fixed), ctypes.byref(length)
    ):
        raise ValueError(f"missing PE fixed file version: {executable}")
    if length.value != struct.calcsize("<13I") or not fixed.value:
        raise ValueError(f"invalid PE fixed file version: {executable}")
    signature, _, high, low, *_ = struct.unpack(
        "<13I", ctypes.string_at(fixed, length.value)
    )
    if signature != 0xFEEF04BD:
        raise ValueError(f"invalid PE fixed file version signature: {executable}")
    return f"{high >> 16}.{high & 0xFFFF}.{low >> 16}.{low & 0xFFFF}"


def payload(executable: Path, from_cargo: bool) -> list[tuple[Path, str]]:
    files = [(executable, "Loupist.exe")]
    input_dir = executable.parent
    resources = json.loads(
        (TAURI / "tauri.release.conf.json").read_text(encoding="utf-8")
    )
    layout = resources["bundle"]["resources"]
    resource_root = input_dir
    if not from_cargo and not (input_dir / "pi-runtime").exists():
        resource_root = input_dir / "resources"
        if not stat.S_ISDIR(file_status(resource_root).st_mode):
            raise ValueError(f"expected a resource directory at {resource_root}")
    for source, destination in layout.items():
        path = (TAURI / source) if from_cargo else (resource_root / destination)
        # Check parents of individual agent files as well as recursively listed runtime trees.
        root = TAURI if from_cargo else resource_root
        for parent in path.parents:
            if parent == root or not parent.is_relative_to(root):
                break
            file_status(parent)
        files.extend(payload_files(path, destination))
    paths = {name for _, name in files}
    for required in REQUIRED_RUNTIME_FILES:
        if required not in paths:
            raise ValueError(f"package is missing required resource: {required}")
    return files


def create_logos(stage: Path) -> Iterator[tuple[Path, str]]:
    try:
        from PIL import Image
    except ImportError as error:
        raise ValueError("Pillow is required. Run this script with uv run.") from error

    icon_path = TAURI / "icons" / "128x128@2x.png"
    with Image.open(icon_path) as source:
        icon = source.convert("RGBA")
    for name, (width, height) in LOGOS.items():
        side = min(width, height)
        resized = icon.resize((side, side), Image.Resampling.LANCZOS)
        canvas = Image.new("RGBA", (width, height))
        canvas.paste(resized, ((width - side) // 2, (height - side) // 2))
        target = stage / name
        canvas.save(target, format="PNG")
        yield target, f"Assets/{name}"


def write_mapping(path: Path, files: list[tuple[Path, str]]) -> None:
    seen = set()
    with path.open("w", encoding="utf-16", newline="\r\n") as mapping:
        mapping.write("[Files]\n")
        for source, destination in sorted(files, key=lambda pair: pair[1].casefold()):
            folded = destination.casefold()
            if folded in seen:
                raise ValueError(
                    f"duplicate case-insensitive package path: {destination}"
                )
            seen.add(folded)
            if any(character in str(source) + destination for character in '"\r\n'):
                raise ValueError(f"invalid character in package path: {source}")
            mapping.write(f'"{source.absolute()}" "{PureWindowsPath(destination)}"\n')


def find_makeappx(explicit: Path | None) -> Path:
    if explicit is not None:
        return explicit.resolve(strict=True)
    if executable := shutil.which("makeappx.exe"):
        return Path(executable).resolve()
    kits = Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"))
    candidates = (kits / "Windows Kits" / "10" / "bin").glob("10.*/x64/makeappx.exe")
    newest = max(
        candidates,
        key=lambda path: tuple(int(part) for part in path.parents[1].name.split(".")),
        default=None,
    )
    if newest is None:
        raise ValueError(
            "MakeAppx not found. Pass --makeappx with the Windows SDK BuildTools path."
        )
    return newest


def normalize_package_timestamps(path: Path) -> None:
    # MakeAppx stamps the unsigned ZIP headers with wall-clock time. Change
    # only the DOS time/date fields to 1980-01-01. The compressed streams,
    # offsets and block-map local header sizes stay byte-for-byte intact.
    dos_epoch = struct.pack("<HH", 0, 0x21)
    with path.open("r+b") as file, ZipFile(file) as archive:
        central_offset = archive.start_dir  # ZIP64-aware central directory offset
        for entry in archive.infolist():
            file.seek(central_offset)
            central_header = file.read(46)
            file.seek(entry.header_offset)
            if central_header[:4] != b"PK\x01\x02" or file.read(4) != b"PK\x03\x04":
                raise BadZipFile("unexpected MakeAppx ZIP header")
            file.seek(entry.header_offset + 10)
            file.write(dos_epoch)
            file.seek(central_offset + 12)
            file.write(dos_epoch)
            central_offset += 46 + sum(struct.unpack_from("<HHH", central_header, 28))


def package(args: argparse.Namespace) -> Path:
    windows_version = package_version(args.version)
    input_dir = args.input_dir.resolve(strict=True)
    output_dir = args.output_dir.resolve()
    if output_dir.is_relative_to(input_dir):
        raise ValueError("output directory must be outside the input directory")
    output = output_dir / f"Loupist-{args.version}-x64-store.msix"
    if output.exists():
        raise FileExistsError(f"output already exists: {output}")
    executable = executable_path(input_dir)
    actual_version = executable_version(executable)
    if actual_version != windows_version and not args.allow_version_mismatch:
        raise ValueError(
            f"Loupist.exe PE file version {actual_version} does not match MSIX version "
            f"{windows_version}. Use --allow-version-mismatch for a packaging rehearsal only."
        )
    files = payload(executable, args.from_cargo)
    makeappx = find_makeappx(args.makeappx)
    output_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".msix-", dir=output_dir) as temporary:
        stage = Path(temporary)
        manifest = stage / "AppxManifest.xml"
        template = MANIFEST_TEMPLATE.read_text(encoding="utf-8")
        manifest.write_bytes(
            template.replace("@PACKAGE_VERSION@", windows_version).encode("utf-8")
        )
        files.append((manifest, manifest.name))
        files.extend(create_logos(stage))
        mapping = stage / "mapping.txt"
        write_mapping(mapping, files)
        packed = stage / output.name
        result = subprocess.run(
            [
                str(makeappx),
                "pack",
                "/np",
                "/no",
                "/f",
                str(mapping),
                "/p",
                str(packed),
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            errors="replace",
        )
        if result.returncode:
            details = "\n".join(result.stdout.splitlines()[-20:])
            raise ValueError(f"MakeAppx exited with {result.returncode}\n{details}")
        normalize_package_timestamps(packed)
        packed.rename(output)
    return output


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--input-dir", required=True, type=Path, help="directory containing Loupist.exe"
    )
    parser.add_argument("--version", required=True, help="release version X.Y.Z")
    parser.add_argument("--output-dir", required=True, type=Path)
    parser.add_argument("--makeappx", type=Path, help="path to Microsoft MakeAppx.exe")
    parser.add_argument(
        "--allow-version-mismatch",
        action="store_true",
        help="allow a different PE file version for a format rehearsal only",
    )
    parser.add_argument(
        "--from-cargo",
        action="store_true",
        help="read the release resources from this checkout as mapped by tauri.release.conf.json",
    )
    args = parser.parse_args()
    if os.name != "nt":
        parser.error("MSIX packaging requires Windows")
    try:
        print(package(args))
    except (OSError, ValueError, BadZipFile) as error:
        parser.exit(1, f"MSIX packaging failed: {error}\n")


if __name__ == "__main__":
    main()
