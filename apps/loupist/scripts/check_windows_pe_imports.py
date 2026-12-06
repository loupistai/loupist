#!/usr/bin/env python3
"""Inspect normal and delay-load PE import closures for non-inbox DLL gaps."""

from __future__ import annotations

import argparse
from collections import deque
from dataclasses import dataclass
from pathlib import Path
import re
import struct
import sys

IMAGE_FILE_MACHINE_OFFSET = 0x3C
PE_SIGNATURE = b"PE\0\0"
PE32_MAGIC = 0x10B
PE32PLUS_MAGIC = 0x20B
IMAGE_DIRECTORY_ENTRY_IMPORT = 1
IMAGE_DIRECTORY_ENTRY_DELAY_IMPORT = 13

MACHINE_X86 = 0x014C
MACHINE_AMD64 = 0x8664
MACHINE_ARM64 = 0xAA64
MACHINE_NAMES = {
    "x86": MACHINE_X86,
    "amd64": MACHINE_AMD64,
    "x64": MACHINE_AMD64,
    "arm64": MACHINE_ARM64,
}
PE_SCAN_EXTENSIONS = frozenset({".exe", ".dll", ".pyd"})

# Minimum supported image: Windows 10 1809 (build 17763) Desktop x64.
# Known inbox System32/WinSxS-forwarded DLLs that ship with Windows 10 1809+.
# Runtime DLLs such as vcruntime140*.dll, msvcp140*.dll, concrt140.dll, vcomp140.dll,
# and webview2loader.dll MUST NOT appear here: if imported, they must be bundled.
WINDOWS_INBOX_DLLS = frozenset(
    {
        "advapi32.dll",
        "bcrypt.dll",
        "bcryptprimitives.dll",
        "cabinet.dll",
        "cfgmgr32.dll",
        "cldapi.dll",
        "combase.dll",
        "comctl32.dll",
        "comdlg32.dll",
        "credui.dll",
        "crypt32.dll",
        "cryptbase.dll",
        "d2d1.dll",
        "d3d11.dll",
        "dbghelp.dll",
        "dnsapi.dll",
        "dwmapi.dll",
        "dwrite.dll",
        "dxgi.dll",
        "gdi32.dll",
        "gdiplus.dll",
        "imagehlp.dll",
        "imm32.dll",
        "iphlpapi.dll",
        "kernel32.dll",
        "kernelbase.dll",
        "mpr.dll",
        "msimg32.dll",
        "msi.dll",
        "msvcrt.dll",
        "mswsock.dll",
        "ncrypt.dll",
        "netapi32.dll",
        "normaliz.dll",
        "ntdll.dll",
        "ole32.dll",
        "oleaut32.dll",
        "opengl32.dll",
        "pdh.dll",
        "powrprof.dll",
        "propsys.dll",
        "psapi.dll",
        "rpcrt4.dll",
        "schannel.dll",
        "secur32.dll",
        "setupapi.dll",
        "shcore.dll",
        "shell32.dll",
        "shlwapi.dll",
        "sspicli.dll",
        "synchronization.dll",
        "taskschd.dll",
        "ucrtbase.dll",
        "urlmon.dll",
        "user32.dll",
        "userenv.dll",
        "usp10.dll",
        "uuid.dll",
        "uxtheme.dll",
        "version.dll",
        "wevtapi.dll",
        "windowscodecs.dll",
        "winhttp.dll",
        "wininet.dll",
        "winmm.dll",
        "wintrust.dll",
        "wldap32.dll",
        "ws2_32.dll",
        "wtsapi32.dll",
    }
)

# Qualified Windows 10 1809+ Desktop API-set contract prefixes (`-l<major>-<minor>[-<patch>].dll`).
WINDOWS_INBOX_APISET_PREFIXES = (
    "api-ms-win-core-",
    "api-ms-win-crt-",
    "api-ms-win-security-",
    "api-ms-win-eventing-",
    "api-ms-win-service-",
    "api-ms-win-shcore-",
    "api-ms-win-shell-",
    "api-ms-win-downlevel-",
    "api-ms-win-ro-",
    "api-ms-win-winrt-",
    "api-ms-win-ntuser-",
    "api-ms-win-gdi-",
    "api-ms-win-power-",
    "api-ms-win-devices-",
    "api-ms-win-networking-",
    "api-ms-win-appmodel-",
    "api-ms-win-mm-",
    "api-ms-win-ole32-",
    "api-ms-win-com-",
    "api-ms-win-perf-",
    "api-ms-win-stateseparation-",
    "api-ms-win-base-",
    "api-ms-win-obsolete-",
)
_APISET_VERSION_RE = re.compile(r"-l\d+-\d+(?:-\d+)?\.dll$")


@dataclass(frozen=True)
class Section:
    virtual_address: int
    virtual_size: int
    raw_pointer: int
    raw_size: int


@dataclass(frozen=True)
class PeImport:
    kind: str
    dll_name: str


@dataclass(frozen=True)
class PeInfo:
    machine: int
    imports: list[PeImport]


@dataclass(frozen=True)
class MissingImport:
    importer: Path
    kind: str
    dll_name: str


@dataclass(frozen=True)
class MachineMismatch:
    binary: Path
    expected_machine: int
    actual_machine: int
    importer: Path | None = None


def is_windows_inbox_dll(name: str, *, kind: str = "import") -> bool:
    lowered = name.strip().lower()
    if lowered in WINDOWS_INBOX_DLLS:
        return True
    if not _APISET_VERSION_RE.search(lowered):
        return False
    if lowered.startswith(WINDOWS_INBOX_APISET_PREFIXES):
        return True
    # Extension API sets (`ext-ms-win-*`) are optional OS extensions on Desktop editions
    # and are only safe as delay-loaded imports checked at runtime.
    return kind == "delay-load" and lowered.startswith("ext-ms-win-")


def _rva_to_offset(sections: list[Section], rva: int) -> int | None:
    if rva == 0:
        return None
    for section in sections:
        if section.raw_pointer == 0 or section.raw_size == 0:
            continue
        start = section.virtual_address
        if start <= rva < start + section.raw_size:
            return section.raw_pointer + (rva - start)
    return None


def _read_c_string(data: bytes, offset: int) -> str:
    if offset < 0 or offset >= len(data):
        raise ValueError(f"PE string offset {offset} out of bounds")
    end = data.find(b"\0", offset, min(len(data), offset + 512))
    if end == -1:
        raise ValueError(f"Unterminated PE import DLL name at offset {offset}")
    return data[offset:end].decode("ascii", errors="replace")


def parse_pe_info(path: Path) -> PeInfo:
    """Return COFF machine type plus normal and delay-load imports from a PE32 or PE32+ file."""
    data = path.read_bytes()
    if len(data) < 0x40 or data[:2] != b"MZ":
        raise ValueError(f"{path} is not a DOS/PE executable")
    pe_offset = struct.unpack_from("<I", data, IMAGE_FILE_MACHINE_OFFSET)[0]
    if pe_offset + 24 > len(data) or data[pe_offset : pe_offset + 4] != PE_SIGNATURE:
        raise ValueError(f"{path} does not contain a valid PE header")

    coff_offset = pe_offset + 4
    machine, num_sections, _ts, _sym, _nsym, opt_size, _chars = struct.unpack_from(
        "<HHIIIHH", data, coff_offset
    )
    opt_offset = coff_offset + 20
    if opt_offset + opt_size > len(data) or opt_size < 2:
        raise ValueError(f"{path} has truncated optional header")
    magic = struct.unpack_from("<H", data, opt_offset)[0]
    if magic == PE32_MAGIC:
        if opt_size < 96:
            raise ValueError(f"{path} PE32 optional header too small")
        image_base = struct.unpack_from("<I", data, opt_offset + 28)[0]
        num_rva_and_sizes = struct.unpack_from("<I", data, opt_offset + 92)[0]
        data_dirs_offset = opt_offset + 96
    elif magic == PE32PLUS_MAGIC:
        if opt_size < 112:
            raise ValueError(f"{path} PE32+ optional header too small")
        image_base = struct.unpack_from("<Q", data, opt_offset + 24)[0]
        num_rva_and_sizes = struct.unpack_from("<I", data, opt_offset + 108)[0]
        data_dirs_offset = opt_offset + 112
    else:
        raise ValueError(f"{path} has unknown PE optional header magic 0x{magic:x}")

    sec_offset = opt_offset + opt_size
    if sec_offset + num_sections * 40 > len(data):
        raise ValueError(f"{path} has truncated section table")
    sections: list[Section] = []
    for index in range(num_sections):
        entry = sec_offset + index * 40
        vsize, vaddr, raw_size, raw_ptr = struct.unpack_from("<IIII", data, entry + 8)
        sections.append(Section(vaddr, vsize, raw_ptr, raw_size))

    max_dirs = (opt_offset + opt_size - data_dirs_offset) // 8
    dir_count = min(num_rva_and_sizes, max_dirs)

    def data_dir(index: int) -> tuple[int, int]:
        if index >= dir_count:
            return (0, 0)
        return struct.unpack_from("<II", data, data_dirs_offset + index * 8)

    imports: list[PeImport] = []

    import_rva, import_size = data_dir(IMAGE_DIRECTORY_ENTRY_IMPORT)
    if import_rva and import_size:
        offset = _rva_to_offset(sections, import_rva)
        if offset is None:
            raise ValueError(f"{path} import directory RVA 0x{import_rva:x} is unmapped")
        while offset + 20 <= len(data):
            fields = struct.unpack_from("<IIIII", data, offset)
            if not any(fields):
                break
            name_rva = fields[3]
            if name_rva != 0:
                name_off = _rva_to_offset(sections, name_rva)
                if name_off is None:
                    raise ValueError(
                        f"{path} import DLL name RVA 0x{name_rva:x} is unmapped"
                    )
                imports.append(PeImport("import", _read_c_string(data, name_off)))
            offset += 20

    delay_rva, delay_size = data_dir(IMAGE_DIRECTORY_ENTRY_DELAY_IMPORT)
    if delay_rva and delay_size:
        offset = _rva_to_offset(sections, delay_rva)
        if offset is None:
            raise ValueError(
                f"{path} delay import directory RVA 0x{delay_rva:x} is unmapped"
            )
        while offset + 32 <= len(data):
            fields = struct.unpack_from("<IIIIIIII", data, offset)
            gr_attrs, sz_name = fields[0], fields[1]
            if not any(fields) or sz_name == 0:
                break
            if gr_attrs & 1:
                name_rva = sz_name
            else:
                if sz_name < image_base:
                    raise ValueError(
                        f"{path} legacy delay-load VA 0x{sz_name:x} below ImageBase 0x{image_base:x}"
                    )
                name_rva = sz_name - image_base
            name_off = _rva_to_offset(sections, name_rva)
            if name_off is None:
                raise ValueError(
                    f"{path} delay-load DLL name RVA 0x{name_rva:x} is unmapped"
                )
            imports.append(PeImport("delay-load", _read_c_string(data, name_off)))
            offset += 32

    return PeInfo(machine=machine, imports=imports)


def parse_pe_imports(path: Path) -> list[PeImport]:
    """Return normal and delay-load imported DLL names from a PE32 or PE32+ file."""
    return parse_pe_info(path).imports


def _find_bundled_dll(
    dll_name: str, importer_dir: Path, search_dirs: list[Path]
) -> Path | None:
    target = dll_name.lower()
    seen_dirs: set[Path] = set()
    for directory in (importer_dir, *search_dirs):
        resolved_dir = directory.resolve()
        if resolved_dir in seen_dirs or not resolved_dir.is_dir():
            continue
        seen_dirs.add(resolved_dir)
        for candidate in resolved_dir.iterdir():
            if candidate.name.lower() == target and candidate.is_file():
                return candidate
    return None


def audit_pe_import_closure(
    roots: list[Path],
    search_dirs: list[Path],
    *,
    expected_machine: int | None = None,
) -> tuple[list[MissingImport], list[MachineMismatch]]:
    """Audit normal/delay-load PE imports and COFF machine compatibility across roots."""
    visited: set[Path] = set()
    queue: deque[tuple[Path, int | None, Path | None]] = deque(
        (root.resolve(), expected_machine, None) for root in roots
    )
    missing: list[MissingImport] = []
    mismatches: list[MachineMismatch] = []
    seen_mismatches: set[tuple[Path, int, int, Path | None]] = set()

    def record_mismatch(
        binary: Path, required: int, actual: int, importer: Path | None
    ) -> None:
        key = (binary, required, actual, importer)
        if key not in seen_mismatches:
            seen_mismatches.add(key)
            mismatches.append(MachineMismatch(binary, required, actual, importer))

    while queue:
        binary, req_machine, importer = queue.popleft()
        if binary in visited:
            continue
        info = parse_pe_info(binary)
        target_machine = req_machine if req_machine is not None else info.machine
        if info.machine != target_machine:
            record_mismatch(binary, target_machine, info.machine, importer)
            if importer is not None:
                continue
        visited.add(binary)
        for entry in info.imports:
            bundled = _find_bundled_dll(entry.dll_name, binary.parent, search_dirs)
            if bundled is not None:
                resolved = bundled.resolve()
                dep_info = parse_pe_info(resolved)
                if dep_info.machine != target_machine:
                    record_mismatch(resolved, target_machine, dep_info.machine, binary)
                    continue
                if resolved not in visited:
                    queue.append((resolved, target_machine, binary))
                continue
            if is_windows_inbox_dll(entry.dll_name, kind=entry.kind):
                continue
            missing.append(MissingImport(binary, entry.kind, entry.dll_name))

    return missing, mismatches


def check_pe_import_closure(
    roots: list[Path], search_dirs: list[Path]
) -> list[MissingImport]:
    """Walk normal and delay-load PE imports across roots and return unresolved DLLs."""
    missing, _ = audit_pe_import_closure(roots, search_dirs)
    return missing


def _collect_roots(binaries: list[Path], scan_dirs: list[Path]) -> list[Path]:
    roots = list(binaries)
    for scan_dir in scan_dirs:
        if not scan_dir.is_dir():
            raise ValueError(f"--scan-dir is not a directory: {scan_dir}")
        discovered = sorted(
            candidate
            for candidate in scan_dir.rglob("*")
            if candidate.is_file() and candidate.suffix.lower() in PE_SCAN_EXTENSIONS
        )
        roots.extend(discovered)
    return roots


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "binaries",
        nargs="*",
        type=Path,
        help="Root Windows PE executables/DLLs to inspect.",
    )
    parser.add_argument(
        "--scan-dir",
        action="append",
        dest="scan_dirs",
        type=Path,
        default=[],
        help="Recursively scan directory for .exe/.dll/.pyd root binaries.",
    )
    parser.add_argument(
        "--search-dir",
        action="append",
        dest="search_dirs",
        type=Path,
        default=[],
        help="Additional directory to search for bundled DLL dependencies in this process loader context.",
    )
    parser.add_argument(
        "--expected-machine",
        choices=sorted(MACHINE_NAMES),
        default=None,
        help="Require every root and resolved bundled PE dependency to match this COFF machine.",
    )
    args = parser.parse_args(argv)
    roots = _collect_roots(args.binaries, args.scan_dirs)
    if not roots:
        parser.error("provide at least one PE binary or --scan-dir containing PE binaries")
    expected_machine = (
        MACHINE_NAMES[args.expected_machine] if args.expected_machine else None
    )
    missing, mismatches = audit_pe_import_closure(
        roots, args.search_dirs, expected_machine=expected_machine
    )
    for mismatch in mismatches:
        via = f" (required by {mismatch.importer})" if mismatch.importer else ""
        print(
            f"ERROR: {mismatch.binary} has COFF machine 0x{mismatch.actual_machine:04x}, expected 0x{mismatch.expected_machine:04x}{via}",
            file=sys.stderr,
        )
    for item in missing:
        print(
            f"ERROR: {item.importer} has unresolved {item.kind} dependency: {item.dll_name}",
            file=sys.stderr,
        )
    return 1 if (missing or mismatches) else 0


if __name__ == "__main__":
    raise SystemExit(main())
