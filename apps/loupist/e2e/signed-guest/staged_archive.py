"""Verify and replace a closed guest bundle using the sealed release updater archive."""
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZipFile

from signed_qa import (
    OLD_SOURCE, PREDECESSOR, PREDECESSOR_BUILD, PREDECESSOR_PRODUCER, REPO, TAG,
    clean_json, cmd, desktop_identity, digest, ensure, guest_root, pids,
)

CANDIDATE_REPORT = (15958743097, "deb7dfc1f62a3b4629e09548b8efa57ee5d015b07f412805da036c52ec1bd95b")
PREDECESSOR_REPORT = (15892770103, "81d73a89944ec9b37ca12d4c30f2b7635a79466fbdb00701039762510b4a6811")


def signing_report(pin, source, producer):
    artifact_id, expected_digest = pin
    route = f"repos/{REPO}/actions/artifacts/{artifact_id}"
    metadata = json.loads(subprocess.run(
        ["gh", "api", route], check=True, capture_output=True, timeout=30,
    ).stdout)
    producer_info = metadata["workflow_run"]
    ensure(
        metadata["id"] == artifact_id and metadata["name"] == "loupist-signing-report"
        and metadata["expired"] is False and metadata["digest"] == "sha256:" + expected_digest
        and str(producer_info["id"]) == producer and producer_info["head_sha"] == source,
        "Signing report does not belong to the exact producer.",
    )
    archive = subprocess.run(
        ["gh", "api", route + "/zip"], check=True, capture_output=True, timeout=60,
    ).stdout
    ensure(sha256(archive).hexdigest() == expected_digest, "Signing report archive changed.")
    with ZipFile(BytesIO(archive)) as report:
        ensure(report.namelist() == ["signing-report.json"], "Signing report archive has unexpected entries.")
        return json.loads(report.read("signing-report.json"))


def verify_staged_archive(source, assets, source_commit, producer, environment):
    candidate = signing_report(CANDIDATE_REPORT, source_commit, producer)
    predecessor = signing_report(PREDECESSOR_REPORT, OLD_SOURCE, PREDECESSOR_PRODUCER)
    public_key = candidate["updater_public_key"].strip()
    ensure(public_key and public_key == predecessor["updater_public_key"].strip(),
           "The sealed archive signer key differs from the predecessor's configured updater key.")
    metadata = json.loads((assets / "RELEASE-METADATA.json").read_text())
    ensure(candidate["macos_signing"] == metadata["macos_signing"],
           "The pinned signing report differs from sealed release metadata.")
    version = TAG[1:]
    cmd(
        "node", source / "apps/loupist/scripts/verify-updater-signatures.mjs",
        "--version", version, "--assets", assets,
        env={**environment, "LOUPIST_UPDATER_PUBLIC_KEY": public_key},
    )
    archive = assets / f"Loupist-{version}-darwin-aarch64.app.tar.gz"
    return archive, {
        "version": version,
        "archive": archive.name,
        "archive_sha256": digest(archive),
        "signature_sha256": digest(Path(str(archive) + ".sig")),
        "public_key_sha256": sha256(public_key.encode()).hexdigest(),
        "predecessor_key_matched": True,
        "candidate_signing_report_artifact": CANDIDATE_REPORT[0],
        "predecessor_signing_report_artifact": PREDECESSOR_REPORT[0],
        "version_bound_updater_signature_verified": True,
    }


def replace_closed_app(root, destination, archive, expected, evidence):
    root, _home = guest_root(root)
    ensure(destination == root / "install/Loupist.app" and not pids(),
           "Staged replacement requires the closed disposable signed app.")
    predecessor = desktop_identity(destination, PREDECESSOR[1:])
    ensure(predecessor["bundle_version"] == PREDECESSOR_BUILD, "Predecessor build changed before replacement.")
    original = root / "replaced-predecessor.app"
    ensure(not original.exists(), "Predecessor backup destination already exists.")
    with TemporaryDirectory(prefix="verified-updater-", dir=root) as temporary:
        unpacked = Path(temporary) / "Loupist.app"
        cmd("/usr/bin/tar", "-xzf", archive, "-C", temporary)
        ensure(list(Path(temporary).iterdir()) == [unpacked]
               and unpacked.is_dir() and not unpacked.is_symlink(),
               "The verified archive must contain exactly the signed app bundle.")
        ensure(desktop_identity(unpacked, TAG[1:], expected["cdhash"]) == expected,
               "The archive does not contain the same signed build as the draft DMG.")
        ensure(not pids(), "An app process opened before staged replacement.")
        destination.rename(original)
        try:
            unpacked.rename(destination)
            installed = desktop_identity(destination, TAG[1:], expected["cdhash"])
            ensure(installed == expected, "Staged bundle identity changed after replacement.")
        except BaseException:
            if destination.exists():
                destination.rename(unpacked)
            original.rename(destination)
            raise
    clean_json(evidence / "staged-archive-installed.json", {
        "method": "closed-app-replacement-from-verified-signed-updater-archive",
        "predecessor": predecessor,
        "app": installed,
        "in_app_update": False,
    })
