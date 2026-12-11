# Install Loupist

## macOS 13 or newer on Apple Silicon

1. Download [Loupist-macOS-arm64.dmg](https://github.com/loupistai/loupist/releases/latest/download/Loupist-macOS-arm64.dmg).
2. Open the file and drag Loupist to Applications.
3. Open Loupist from Applications. Starting with 0.1.3, the release is signed with Developer ID and notarized by Apple. On first launch, you should see the standard macOS confirmation for an app downloaded from the internet. If it appears, click **Open**.

**If you downloaded 0.1.2**

That download uses Loupist’s self-signed certificate. If macOS blocks its first launch, click **OK** on macOS 13 or 14, or **Done** on macOS 15 or later. Open **System Settings → Privacy & Security**, find the message about Loupist under **Security**, and click **Open Anyway**. Confirm with your Mac login password if requested. If the button has disappeared, open the app again to bring back the prompt.

If macOS says Loupist "is damaged and can't be opened", the download may be incomplete or may have been changed. Delete it, download again, and check it as described below. Do not work around that message.

**Verify your download**

Checksum. Download `SHA256SUMS` from the same release and compare:

```sh
shasum -a 256 ~/Downloads/Loupist-macOS-arm64.dmg
```

Build provenance. With the [GitHub CLI](https://cli.github.com), check that GitHub built this exact file from this repository's release workflow:

```sh
gh attestation verify ~/Downloads/Loupist-macOS-arm64.dmg --repo loupistai/loupist \
  --signer-workflow loupistai/loupist/.github/workflows/release.yml
```

Publisher. For 0.1.3 and later Developer ID releases, look for `TeamIdentifier=FX2J28HNK6` in the signature details and compare that team ID with `macos_signing.team_id` in the same release’s `RELEASE-METADATA.json`. To check the signature and stapled notarization ticket, run:

```sh
codesign --verify --deep --strict -R '=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists' /Applications/Loupist.app
codesign -dvv /Applications/Loupist.app
xcrun stapler validate /Applications/Loupist.app
```

**Workspace and account upgrades**

- Your data stays in your Loupist folders and is upgraded in place by later versions, after a backup is written beside each database. Downgrading is not supported.
- When updating from 0.1.2, macOS asks once per saved Data connection key because the app’s signing identity changes. Enter your Mac login password and click **Always Allow**. Later updates from the same Developer ID team should retain access to that key without another prompt. If you choose **Deny**, the key stays saved. Open **Settings → Data connections → Try again** to grant access later. A saved GitHub sharing token can prompt in the same way. AI sign-ins are unaffected.
- Loupist is a research tool. It places no orders and is not a licensed adviser. Read the [disclaimer](README.md#disclaimer) before you rely on it.

## Windows x64

Download [Loupist-Windows-x64-setup.exe](https://github.com/loupistai/loupist/releases/latest/download/Loupist-Windows-x64-setup.exe) and compare its SHA-256 with the entry in the same release’s `SHA256SUMS`. Run this command in the download folder:

```powershell
Get-FileHash .\Loupist-Windows-x64-setup.exe -Algorithm SHA256
```

You can install the same release from the [Microsoft Store](https://apps.microsoft.com/detail/9PNDL3CWJSB4). Otherwise open the installer to install Loupist for your Windows account. The app uses Microsoft Edge WebView2 Runtime. The installer is unsigned, so Windows may display an unknown-publisher warning or block installation under your device policy. To upgrade from v0.2.0, download the v0.2.1 installer from the release page. From v0.2.1 onward, Settings → Updates checks for updates and verifies the installer’s Tauri signature.

## macOS updates

Loupist checks the stable signed update feed every 4 hours while it is open. On launch it checks again when at least 15 minutes have passed since the last successful check, so a same-day release is found on reopen. A failed check keeps its retry schedule instead of that launch shortcut. Settings → Updates also provides **Check for updates**, and the app menu item **Check for Updates…** runs that check immediately. Download, installation, and restart always require user confirmation. Prereleases are never offered on the stable channel.

If the last successful check found a release newer than the installed version,
Loupist checks the feed again on launch. The update indicators return when the
feed confirms an offer. A failed check keeps the remembered version for the next
launch and follows the usual retry schedule while the app is open. When the
installed version reaches the remembered version, normal scheduling resumes.
The Updates page reports that no newer release is available after a successful
check finds none, including a result remembered from before relaunch.

Settings shows update errors and the kinds of work blocking installation in the
interface language, never the host's diagnostic strings. A background check failure
says Loupist will retry later; a manual failure asks the user to check the internet
connection and try again. Download or signature-verification failure, installation
failure and a changed update offer each have their own localized guidance. Unknown
host failures use a localized message for the failed operation. If macOS is
still handling a saved-key write or removal, an installation request reports
that blocker immediately. Retry once the Keychain operation finishes.

Compatible development databases are upgraded in place on first open, after a private backup is written beside the database. Formats older than the supported baseline, and databases from newer versions, are refused and left unchanged.
