"""Test MSIX inputs with synthetic executable and resource files."""

from argparse import Namespace
from importlib.util import find_spec
import json
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import Mock, patch
import xml.etree.ElementTree as ET
from zipfile import ZipFile, ZipInfo

from check_windows_pe_imports import MACHINE_ARM64
from test_check_windows_pe_imports import build_synthetic_pe64

MSIX = runpy.run_path(str(Path(__file__).with_name("package-windows-msix.py")))
FOUNDATION = "http://schemas.microsoft.com/appx/manifest/foundation/windows10"
UAP = "http://schemas.microsoft.com/appx/manifest/uap/windows10"
RESCAP = FOUNDATION + "/restrictedcapabilities"


class WindowsMsixTests(unittest.TestCase):
    def test_package_version(self):
        self.assertEqual(MSIX["package_version"]("0.2.2"), "0.2.2.0")
        self.assertEqual(MSIX["package_version"]("65535.0.0"), "65535.0.0.0")
        for invalid in (
            "v0.2.2",
            "0.2.2.0",
            "0.2.2-rc.1",
            "0.02.2",
            "0.0.0",
            "65536.1.1",
        ):
            with self.subTest(version=invalid), self.assertRaises(ValueError):
                MSIX["package_version"](invalid)

    def test_manifest_points_at_the_generated_assets(self):
        manifest = ET.parse(MSIX["MANIFEST_TEMPLATE"]).getroot()
        identity = manifest.find(f"{{{FOUNDATION}}}Identity")
        self.assertEqual(
            identity.attrib,
            {
                "Name": "JunhoYoon.Loupist",
                "Publisher": "CN=9E1DEEF2-F876-491D-8170-F745F6A833EA",
                "Version": "@PACKAGE_VERSION@",
                "ProcessorArchitecture": "x64",
            },
        )
        application = manifest.find(f".//{{{FOUNDATION}}}Application")
        self.assertEqual(application.attrib["Executable"], "Loupist.exe")
        self.assertEqual(
            application.attrib["EntryPoint"], "Windows.FullTrustApplication"
        )
        self.assertEqual(
            manifest.find(f".//{{{RESCAP}}}Capability").attrib["Name"], "runFullTrust"
        )
        logos = [
            manifest.find(f".//{{{FOUNDATION}}}Logo").text,
            *[
                value
                for key, value in application.find(
                    f"{{{UAP}}}VisualElements"
                ).attrib.items()
                if key.endswith("Logo")
            ],
            application.find(f".//{{{UAP}}}DefaultTile").attrib["Wide310x150Logo"],
        ]
        self.assertCountEqual(logos, [f"Assets\\{name}" for name in MSIX["LOGOS"]])

    def test_payload_uses_the_release_layout_and_excludes_installer_files(self):
        config = MSIX["TAURI"] / "tauri.release.conf.json"
        release = json.loads(config.read_text(encoding="utf-8"))["bundle"]["resources"]
        for nested in (False, True):
            with self.subTest(nested=nested), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                executable = root / "loupist.exe"
                executable.write_bytes(build_synthetic_pe64())
                (root / "uninstall.exe").touch()
                resources = root / "resources" if nested else root
                for source, destination in release.items():
                    path = resources / destination
                    if source.endswith("/"):
                        path.mkdir(parents=True, exist_ok=True)
                    else:
                        path.parent.mkdir(parents=True, exist_ok=True)
                        path.touch()
                for name in MSIX["REQUIRED_RUNTIME_FILES"]:
                    path = resources / name
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.touch()
                expected = {
                    "Loupist.exe",
                    *MSIX["REQUIRED_RUNTIME_FILES"],
                    *(dest for src, dest in release.items() if not src.endswith("/")),
                }
                self.assertSetEqual(
                    {name for _, name in MSIX["payload"](executable, False)}, expected
                )
                (resources / "pi-runtime/loupist-pi.exe").unlink()
                with self.assertRaisesRegex(ValueError, "missing required resource"):
                    MSIX["payload"](executable, False)

    def test_package_gates_staging_on_the_executable_version(self):
        package = MSIX["package"]
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            input_dir = root / "input"
            input_dir.mkdir()
            executable = input_dir / "Loupist.exe"
            executable.write_bytes(build_synthetic_pe64())
            args = Namespace(
                version="0.2.2",
                input_dir=input_dir,
                output_dir=root / "output",
                from_cargo=False,
                makeappx=None,
                allow_version_mismatch=False,
            )
            read_version = Mock(return_value="0.2.1.0")
            stage = Mock(side_effect=ValueError("staging reached"))
            with patch.dict(
                package.__globals__, executable_version=read_version, payload=stage
            ):
                with self.assertRaisesRegex(
                    ValueError, r"0\.2\.1\.0 does not match MSIX version 0\.2\.2\.0"
                ):
                    package(args)
                read_version.assert_called_once_with(executable.resolve())
                stage.assert_not_called()
                self.assertFalse(args.output_dir.exists())

                args.allow_version_mismatch = True
                with self.assertRaisesRegex(ValueError, "staging reached"):
                    package(args)
                stage.assert_called_once_with(executable.resolve(), False)

                stage.reset_mock()
                read_version.return_value = "0.2.2.0"
                args.allow_version_mismatch = False
                with self.assertRaisesRegex(ValueError, "staging reached"):
                    package(args)
                stage.assert_called_once_with(executable.resolve(), False)

    def test_rejects_a_non_x64_executable(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "Loupist.exe").write_bytes(
                build_synthetic_pe64(machine=MACHINE_ARM64)
            )
            with self.assertRaisesRegex(ValueError, "expected an x64 executable"):
                MSIX["executable_path"](root)

    def test_mapping_sorts_paths_and_refuses_case_collisions(self):
        with tempfile.TemporaryDirectory() as temp:
            mapping = Path(temp) / "mapping.txt"
            source = Path(temp) / "Space in name"
            MSIX["write_mapping"](
                mapping, [(source, "b.exe"), (source, "Assets/a.png")]
            )
            self.assertEqual(
                mapping.read_text(encoding="utf-16").splitlines(),
                ["[Files]", f'"{source}" "Assets\\a.png"', f'"{source}" "b.exe"'],
            )
            with self.assertRaisesRegex(
                ValueError, "duplicate case-insensitive package path"
            ):
                MSIX["write_mapping"](mapping, [(source, "b.exe"), (source, "B.EXE")])

    def test_archive_timestamp_normalization_preserves_payload_and_zip64_layout(self):
        with tempfile.TemporaryDirectory() as temp:
            archives = []
            for year in (2025, 2026):
                archive = Path(temp) / f"{year}.msix"
                with ZipFile(archive, "w") as output:
                    for name in ("AppxBlockMap.xml", "Assets/로고.png"):
                        entry = ZipInfo(name, date_time=(year, 12, 8, 9, 42, 0))
                        with output.open(entry, "w", force_zip64=True) as payload:
                            payload.write(name.encode())
                MSIX["normalize_package_timestamps"](archive)
                with ZipFile(archive) as result:
                    for entry in result.infolist():
                        self.assertEqual(entry.date_time, (1980, 1, 1, 0, 0, 0))
                        self.assertEqual(result.read(entry), entry.filename.encode())
                archives.append(archive.read_bytes())
            self.assertEqual(*archives)

    @unittest.skipUnless(
        find_spec("PIL"), "Pillow is available in the packaging environment"
    )
    def test_logo_dimensions_and_determinism(self):
        from PIL import Image

        with (
            tempfile.TemporaryDirectory() as first,
            tempfile.TemporaryDirectory() as second,
        ):
            originals = dict(
                (name, path) for path, name in MSIX["create_logos"](Path(first))
            )
            for path, name in MSIX["create_logos"](Path(second)):
                with Image.open(path) as logo:
                    self.assertEqual(logo.size, MSIX["LOGOS"][path.name])
                    self.assertEqual(logo.mode, "RGBA")
                self.assertEqual(path.read_bytes(), originals[name].read_bytes())
