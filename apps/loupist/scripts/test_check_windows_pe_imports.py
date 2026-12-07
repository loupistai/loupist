#!/usr/bin/env python3
"""Unit tests for the Windows PE import closure checker using synthetic PE32+ fixtures."""

from __future__ import annotations

from pathlib import Path
import struct
import tempfile
import unittest

import check_windows_pe_imports as pe_check


def build_synthetic_pe64(
    *,
    machine: int = pe_check.MACHINE_AMD64,
    image_base: int = 0x140000000,
    normal_imports: list[str] | None = None,
    delay_imports: list[str] | None = None,
    delay_uses_rva: bool = True,
) -> bytes:
    """Build a minimal valid PE32+ image with one .rdata section holding import descriptors."""
    section_rva = 0x1000
    section_raw_offset = 0x200

    rdata = bytearray()

    def append_cstr(text: str) -> int:
        rva = section_rva + len(rdata)
        rdata.extend(text.encode("ascii") + b"\0")
        return rva

    normal_names = list(normal_imports or [])
    delay_names = list(delay_imports or [])

    import_dir_rva = 0
    import_dir_size = 0
    if normal_names:
        import_dir_rva = section_rva + len(rdata)
        desc_table_off = len(rdata)
        import_dir_size = (len(normal_names) + 1) * 20
        rdata.extend(b"\0" * import_dir_size)
        for index, name in enumerate(normal_names):
            name_rva = append_cstr(name)
            struct.pack_into("<I", rdata, desc_table_off + index * 20 + 12, name_rva)
            struct.pack_into("<I", rdata, desc_table_off + index * 20 + 16, 0x10)

    delay_dir_rva = 0
    delay_dir_size = 0
    if delay_names:
        delay_dir_rva = section_rva + len(rdata)
        delay_table_off = len(rdata)
        delay_dir_size = (len(delay_names) + 1) * 32
        rdata.extend(b"\0" * delay_dir_size)
        gr_attrs = 1 if delay_uses_rva else 0
        for index, name in enumerate(delay_names):
            name_rva = append_cstr(name)
            name_field = name_rva if delay_uses_rva else image_base + name_rva
            struct.pack_into(
                "<II",
                rdata,
                delay_table_off + index * 32,
                gr_attrs,
                name_field & 0xFFFFFFFF,
            )

    while len(rdata) % 512 != 0:
        rdata.append(0)
    if not rdata:
        rdata.extend(b"\0" * 512)

    headers = bytearray(section_raw_offset)
    headers[:2] = b"MZ"
    pe_off = 0x80
    struct.pack_into("<I", headers, 0x3C, pe_off)
    headers[pe_off : pe_off + 4] = b"PE\0\0"

    coff_off = pe_off + 4
    num_sections = 1
    opt_size = 240  # Standard PE32+ optional header with 16 data directories
    struct.pack_into(
        "<HHIIIHH", headers, coff_off, machine, num_sections, 0, 0, 0, opt_size, 0x22
    )

    opt_off = coff_off + 20
    struct.pack_into("<H", headers, opt_off, 0x20B)
    struct.pack_into("<Q", headers, opt_off + 24, image_base)
    struct.pack_into("<I", headers, opt_off + 108, 16)

    data_dirs_off = opt_off + 112
    struct.pack_into(
        "<II", headers, data_dirs_off + 1 * 8, import_dir_rva, import_dir_size
    )
    struct.pack_into(
        "<II", headers, data_dirs_off + 13 * 8, delay_dir_rva, delay_dir_size
    )

    sec_off = opt_off + opt_size
    headers[sec_off : sec_off + 6] = b".rdata"
    struct.pack_into(
        "<IIII",
        headers,
        sec_off + 8,
        len(rdata),
        section_rva,
        len(rdata),
        section_raw_offset,
    )

    return bytes(headers) + bytes(rdata)


class CheckWindowsPeImportsTest(unittest.TestCase):
    def test_inbox_only_imports_pass(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            exe = root / "loupist.exe"
            exe.write_bytes(
                build_synthetic_pe64(
                    normal_imports=[
                        "KERNEL32.dll",
                        "bcrypt.dll",
                        "api-ms-win-crt-runtime-l1-1-0.dll",
                    ],
                    delay_imports=["CRYPT32.dll"],
                )
            )
            self.assertEqual(pe_check.check_pe_import_closure([exe], []), [])

    def test_missing_normal_and_delay_load_crt_imports_fail(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            exe = root / "worker.exe"
            exe.write_bytes(
                build_synthetic_pe64(
                    normal_imports=["KERNEL32.dll", "VCRUNTIME140.dll"],
                    delay_imports=["MSVCP140.dll"],
                )
            )
            missing = pe_check.check_pe_import_closure([exe], [])
            self.assertEqual(
                [(m.kind, m.dll_name) for m in missing],
                [("import", "VCRUNTIME140.dll"), ("delay-load", "MSVCP140.dll")],
            )

    def test_bundled_dll_closure_succeeds_when_present_and_fails_on_transitive_gap(
        self,
    ):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            deps = root / "deps"
            deps.mkdir()
            exe = root / "app.exe"
            helper = deps / "helper.dll"
            exe.write_bytes(
                build_synthetic_pe64(normal_imports=["KERNEL32.dll", "helper.dll"])
            )
            helper.write_bytes(
                build_synthetic_pe64(
                    normal_imports=["KERNEL32.dll"],
                    delay_imports=["VCRUNTIME140_1.dll"],
                )
            )

            missing = pe_check.check_pe_import_closure([exe], [deps])
            self.assertEqual(
                missing,
                [
                    pe_check.MissingImport(
                        helper.resolve(), "delay-load", "VCRUNTIME140_1.dll"
                    )
                ],
            )

            (deps / "vcruntime140_1.dll").write_bytes(
                build_synthetic_pe64(normal_imports=["KERNEL32.dll", "ucrtbase.dll"])
            )
            self.assertEqual(pe_check.check_pe_import_closure([exe], [deps]), [])

    def test_legacy_va_delay_load_import_is_resolved(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            exe = root / "legacy.exe"
            exe.write_bytes(
                build_synthetic_pe64(
                    image_base=0x40000000,
                    delay_imports=["CONCRT140.dll"],
                    delay_uses_rva=False,
                )
            )
            missing = pe_check.check_pe_import_closure([exe], [])
            self.assertEqual(len(missing), 1)
            self.assertEqual(missing[0].kind, "delay-load")
            self.assertEqual(missing[0].dll_name, "CONCRT140.dll")

    def test_cross_process_dll_isolation_rejects_sibling_process_dlls(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            install_root = root / "install"
            worker_dir = root / "python-runtime"
            install_root.mkdir()
            worker_dir.mkdir()

            gui = install_root / "loupist.exe"
            gui_helper = install_root / "helper.dll"
            worker = worker_dir / "loupist-python-worker.exe"
            gui.write_bytes(
                build_synthetic_pe64(normal_imports=["KERNEL32.dll", "helper.dll"])
            )
            gui_helper.write_bytes(
                build_synthetic_pe64(normal_imports=["KERNEL32.dll"])
            )
            worker.write_bytes(
                build_synthetic_pe64(normal_imports=["KERNEL32.dll", "helper.dll"])
            )

            self.assertEqual(
                pe_check.audit_pe_import_closure(
                    [gui], [install_root], expected_machine=pe_check.MACHINE_AMD64
                ),
                ([], []),
            )
            missing, mismatches = pe_check.audit_pe_import_closure(
                [worker], [worker_dir], expected_machine=pe_check.MACHINE_AMD64
            )
            self.assertEqual(mismatches, [])
            self.assertEqual(
                missing,
                [pe_check.MissingImport(worker.resolve(), "import", "helper.dll")],
            )

    def test_machine_mismatch_rejects_wrong_architecture_dependencies_and_roots(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            worker = root / "loupist-python-worker.exe"
            dep = root / "helper.dll"
            worker.write_bytes(
                build_synthetic_pe64(
                    machine=pe_check.MACHINE_AMD64,
                    normal_imports=["KERNEL32.dll", "helper.dll"],
                )
            )
            dep.write_bytes(
                build_synthetic_pe64(
                    machine=pe_check.MACHINE_ARM64,
                    normal_imports=["KERNEL32.dll"],
                )
            )

            _, mismatches_explicit = pe_check.audit_pe_import_closure(
                [worker], [root], expected_machine=pe_check.MACHINE_AMD64
            )
            self.assertEqual(
                mismatches_explicit,
                [
                    pe_check.MachineMismatch(
                        dep.resolve(),
                        pe_check.MACHINE_AMD64,
                        pe_check.MACHINE_ARM64,
                        worker.resolve(),
                    )
                ],
            )
            _, mismatches_implicit = pe_check.audit_pe_import_closure([worker], [root])
            self.assertEqual(mismatches_implicit, mismatches_explicit)
            self.assertEqual(
                pe_check.main(["--expected-machine", "amd64", str(worker)]),
                1,
            )

            arm_exe = root / "arm64-only.exe"
            arm_exe.write_bytes(
                build_synthetic_pe64(
                    machine=pe_check.MACHINE_ARM64,
                    normal_imports=["KERNEL32.dll"],
                )
            )
            self.assertEqual(
                pe_check.main(["--expected-machine", "amd64", str(arm_exe)]),
                1,
            )

    def test_openbb_internal_scan_and_apiset_qualification(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            openbb = root / "openbb"
            internal = openbb / "_internal"
            nested = internal / "pkg"
            nested.mkdir(parents=True)

            exe = openbb / "loupist-openbb.exe"
            python_dll = internal / "python312.dll"
            ext_pyd = nested / "ext.pyd"
            exe.write_bytes(
                build_synthetic_pe64(normal_imports=["KERNEL32.dll", "python312.dll"])
            )
            python_dll.write_bytes(
                build_synthetic_pe64(
                    normal_imports=["api-ms-win-core-synch-l1-2-0.dll"],
                    delay_imports=["ext-ms-win-ntuser-window-l1-1-0.dll"],
                )
            )
            ext_pyd.write_bytes(
                build_synthetic_pe64(normal_imports=["python312.dll", "KERNEL32.dll"])
            )

            # The bootloader executable needs its explicit _internal search directory.
            self.assertEqual(
                pe_check.main(
                    [
                        "--expected-machine",
                        "amd64",
                        "--scan-dir",
                        str(openbb),
                        "--search-dir",
                        str(openbb),
                    ]
                ),
                1,
            )
            self.assertEqual(
                pe_check.main(
                    [
                        "--expected-machine",
                        "amd64",
                        "--scan-dir",
                        str(openbb),
                        "--search-dir",
                        str(openbb),
                        "--search-dir",
                        str(internal),
                    ]
                ),
                0,
            )

            bad_apiset = root / "bad-apiset.exe"
            bad_apiset.write_bytes(
                build_synthetic_pe64(
                    normal_imports=[
                        "ext-ms-win-ntuser-window-l1-1-0.dll",
                        "api-ms-win-custom-l1-1-0.dll",
                    ]
                )
            )
            missing = pe_check.check_pe_import_closure([bad_apiset], [])
            self.assertEqual(
                [item.dll_name for item in missing],
                [
                    "ext-ms-win-ntuser-window-l1-1-0.dll",
                    "api-ms-win-custom-l1-1-0.dll",
                ],
            )

    def test_python_extension_searches_its_wheel_and_checks_the_dependency_chain(self):
        with tempfile.TemporaryDirectory() as tmp:
            bundle = Path(tmp) / "openbb"
            internal = bundle / "_internal"
            module = internal / "pkg" / "nested" / "ext.pyd"
            sidecar = internal / "pkg.libs" / "math.dll"
            win32 = internal / "win32" / "win32api.pyd"
            pywintypes = internal / "pywin32_system32" / "pywintypes312.dll"
            for binary, imports in [
                (module, ["math.dll"]),
                (sidecar, ["python312.dll"]),
                (win32, ["pywintypes312.dll"]),
                (pywintypes, ["python312.dll"]),
                (internal / "python312.dll", ["runtime.dll"]),
                (bundle / "runtime.dll", ["kernel32.dll"]),
            ]:
                binary.parent.mkdir(parents=True, exist_ok=True)
                binary.write_bytes(build_synthetic_pe64(normal_imports=imports))

            def audit():
                return pe_check.audit_pe_import_closure(
                    [module, win32], [], expected_machine=pe_check.MACHINE_AMD64
                )

            self.assertEqual(audit(), ([], []))
            pywintypes.write_bytes(build_synthetic_pe64(machine=pe_check.MACHINE_ARM64))
            self.assertEqual(
                audit()[1],
                [
                    pe_check.MachineMismatch(
                        pywintypes.resolve(),
                        pe_check.MACHINE_AMD64,
                        pe_check.MACHINE_ARM64,
                        win32.resolve(),
                    )
                ],
            )
            sidecar.write_bytes(build_synthetic_pe64(delay_imports=["missing.dll"]))
            self.assertEqual(
                audit()[0],
                [
                    pe_check.MissingImport(
                        sidecar.resolve(), "delay-load", "missing.dll"
                    )
                ],
            )
            sidecar.unlink()
            self.assertEqual(
                audit()[0],
                [pe_check.MissingImport(module.resolve(), "import", "math.dll")],
            )

    def test_python_wheel_search_is_isolated_per_loader(self):
        with tempfile.TemporaryDirectory() as tmp:
            bundle = Path(tmp) / "openbb"
            internal = bundle / "_internal"
            module = internal / "pkg" / "ext.pyd"
            sidecar = internal / "pkg.libs" / "wheel.dll"
            helper = internal / "shared.dll"
            exe = internal / "helper.exe"
            worker = Path(tmp) / "loupist-python-worker.exe"
            other = internal / "other" / "other.pyd"
            for binary, imports in [
                (module, ["shared.dll", "helper.exe"]),
                (exe, ["wheel.dll"]),
                (worker, ["shared.dll", "wheel.dll"]),
                (other, ["wheel.dll"]),
                (helper, ["wheel.dll"]),
                (sidecar, ["kernel32.dll"]),
            ]:
                binary.parent.mkdir(parents=True, exist_ok=True)
                binary.write_bytes(build_synthetic_pe64(normal_imports=imports))
            # The same helper must pass from pkg and fail from the executable.
            for roots in ([module, worker, other], [other, worker, module]):
                missing = pe_check.check_pe_import_closure(roots, [internal])
                self.assertCountEqual(
                    missing,
                    [
                        pe_check.MissingImport(binary.resolve(), "import", "wheel.dll")
                        for binary in (worker, helper, other, exe)
                    ],
                )

    def test_inbox_desktop_dlls_pass_while_fabricated_apiset_contracts_fail(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            desktop_app = root / "desktop-app.exe"
            desktop_app.write_bytes(
                build_synthetic_pe64(
                    normal_imports=[
                        "dcomp.dll",
                        "oleacc.dll",
                        "uiautomationcore.dll",
                        "winspool.drv",
                        "KERNEL32.dll",
                    ]
                )
            )
            self.assertEqual(pe_check.check_pe_import_closure([desktop_app], []), [])

            fake_contract_app = root / "fake-apiset.exe"
            fake_contract_app.write_bytes(
                build_synthetic_pe64(
                    normal_imports=[
                        "dcomp.dll",
                        "api-ms-win-core-reviewfixture-l99-0-0.dll",
                    ],
                    delay_imports=[
                        "api-ms-win-core-reviewfixture-l99-0-0.dll",
                        "ext-ms-win-core-reviewfixture-l99-0-0.dll",
                    ],
                )
            )
            missing = pe_check.check_pe_import_closure([fake_contract_app], [])
            self.assertEqual(
                [(item.kind, item.dll_name) for item in missing],
                [
                    ("import", "api-ms-win-core-reviewfixture-l99-0-0.dll"),
                    ("delay-load", "api-ms-win-core-reviewfixture-l99-0-0.dll"),
                    ("delay-load", "ext-ms-win-core-reviewfixture-l99-0-0.dll"),
                ],
            )

    def test_documented_windows10_inbox_and_winrt_contracts_pass(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            exe = root / "win10-deps.exe"
            exe.write_bytes(
                build_synthetic_pe64(
                    normal_imports=[
                        "KERNEL32.dll",
                        "WinUSB.dll",
                        "api-ms-win-core-winrt-robuffer-l1-1-0.dll",
                    ]
                )
            )
            self.assertEqual(pe_check.check_pe_import_closure([exe], []), [])
            self.assertEqual(pe_check.WINDOWS_INBOX_BASELINE_BUILD, "10.0.17763")

            post_1809 = root / "post-1809.exe"
            post_1809.write_bytes(build_synthetic_pe64(normal_imports=["dxcore.dll"]))
            missing = pe_check.check_pe_import_closure([post_1809], [])
            self.assertEqual([item.dll_name for item in missing], ["dxcore.dll"])

            media_pack = root / "media-pack-dep.exe"
            media_pack.write_bytes(build_synthetic_pe64(normal_imports=["mfplat.dll"]))
            missing_media = pe_check.check_pe_import_closure([media_pack], [])
            self.assertEqual([item.dll_name for item in missing_media], ["mfplat.dll"])


if __name__ == "__main__":
    unittest.main()
