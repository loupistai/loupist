#!/usr/bin/env python3
"""Inspect normal and delay-load PE import closures for non-inbox DLL gaps."""

from __future__ import annotations

import argparse
from collections import deque
from dataclasses import dataclass
from functools import cache
from pathlib import Path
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

WINDOWS_INBOX_BASELINE_BUILD = "10.0.17763"

# Minimum supported image: Windows 10 1809 (build 17763) Desktop x64 (including
# documented Windows 10 build 10240+ inbox DLLs and API-set contracts).
# Runtime DLLs such as vcruntime140*.dll, msvcp140*.dll, concrt140.dll, vcomp140.dll,
# webview2loader.dll, and post-1809 inbox DLLs (such as dxcore.dll) MUST NOT appear here:
# if imported, they must be bundled or explicitly excluded from the 1809 baseline.
WINDOWS_INBOX_DLLS = frozenset(
    {
        "advapi32.dll",
        "avrt.dll",
        "bcrypt.dll",
        "bcryptprimitives.dll",
        "bluetoothapis.dll",
        "cabinet.dll",
        "cfgmgr32.dll",
        "cldapi.dll",
        "combase.dll",
        "comctl32.dll",
        "comdlg32.dll",
        "credui.dll",
        "crypt32.dll",
        "cryptbase.dll",
        "cryptnet.dll",
        "cryptsp.dll",
        "cryptui.dll",
        "d2d1.dll",
        "d3d9.dll",
        "d3d10.dll",
        "d3d10_1.dll",
        "d3d11.dll",
        "d3d12.dll",
        "d3dcompiler_47.dll",
        "dbghelp.dll",
        "dcomp.dll",
        "dhcpcsvc.dll",
        "dhcpcsvc6.dll",
        "dnsapi.dll",
        "dpapi.dll",
        "dsound.dll",
        "dwmapi.dll",
        "dwrite.dll",
        "dxgi.dll",
        "dxva2.dll",
        "esent.dll",
        "fltlib.dll",
        "fontsub.dll",
        "fwpuclnt.dll",
        "gdi32.dll",
        "gdiplus.dll",
        "glu32.dll",
        "hid.dll",
        "httpapi.dll",
        "iertutil.dll",
        "imagehlp.dll",
        "imm32.dll",
        "iphlpapi.dll",
        "kernel32.dll",
        "kernelbase.dll",
        "ksuser.dll",
        "ktmw32.dll",
        # Optional Media Feature Pack DLLs (mf.dll, mfplat.dll, mfreadwrite.dll)
        # are excluded from the unconditional Windows 10/11 N baseline.
        "mlang.dll",
        "mmdevapi.dll",
        "mpr.dll",
        "msacm32.dll",
        "msasn1.dll",
        "mscms.dll",
        "msctf.dll",
        "msdmo.dll",
        "msi.dll",
        "msimg32.dll",
        "msvfw32.dll",
        "msvcrt.dll",
        "mswsock.dll",
        "ncrypt.dll",
        "ncryptsslp.dll",
        "netapi32.dll",
        "netutils.dll",
        "newdev.dll",
        "normaliz.dll",
        "nsi.dll",
        "ntdll.dll",
        "ntmarta.dll",
        "odbc32.dll",
        "odbccp32.dll",
        "ole32.dll",
        "oleacc.dll",
        "oleaut32.dll",
        "oledlg.dll",
        "opengl32.dll",
        "pdh.dll",
        "powrprof.dll",
        "prntvpt.dll",
        "propsys.dll",
        "psapi.dll",
        "rasapi32.dll",
        "rasdlg.dll",
        "rometadata.dll",
        "rpcrt4.dll",
        "rtworkq.dll",
        "samcli.dll",
        "samlib.dll",
        "schannel.dll",
        "sechost.dll",
        "secur32.dll",
        "sensapi.dll",
        "setupapi.dll",
        "sfc.dll",
        "sfc_os.dll",
        "shcore.dll",
        "shell32.dll",
        "shfolder.dll",
        "shlwapi.dll",
        "srvcli.dll",
        "sspicli.dll",
        "synchronization.dll",
        "t2embed.dll",
        "taskschd.dll",
        "ucrtbase.dll",
        "uiautomationcore.dll",
        "urlmon.dll",
        "user32.dll",
        "userenv.dll",
        "usp10.dll",
        "uuid.dll",
        "uxtheme.dll",
        "version.dll",
        "virtdisk.dll",
        "webservices.dll",
        "websocket.dll",
        "wecapi.dll",
        "wer.dll",
        "wevtapi.dll",
        "winbio.dll",
        "winbrand.dll",
        "windowscodecs.dll",
        "winhttp.dll",
        "wininet.dll",
        "winmm.dll",
        "winscard.dll",
        "winspool.drv",
        "winsta.dll",
        "wintrust.dll",
        "winusb.dll",
        "wkscli.dll",
        "wlanapi.dll",
        "wldap32.dll",
        "wldp.dll",
        "ws2_32.dll",
        "wsock32.dll",
        "wtsapi32.dll",
        "xmllite.dll",
        "xinput1_4.dll",
    }
)

# Exact Windows 10 1809 (build 17763) Desktop inbox API-set contract DLLs.
# Unlisted or fabricated contract names/versions (even with known family prefixes) fail.
WINDOWS_INBOX_APISET_CONTRACTS = frozenset(
    {
        # Universal CRT contracts (Windows 10 1809 inbox)
        "api-ms-win-crt-conio-l1-1-0.dll",
        "api-ms-win-crt-convert-l1-1-0.dll",
        "api-ms-win-crt-environment-l1-1-0.dll",
        "api-ms-win-crt-filesystem-l1-1-0.dll",
        "api-ms-win-crt-heap-l1-1-0.dll",
        "api-ms-win-crt-locale-l1-1-0.dll",
        "api-ms-win-crt-math-l1-1-0.dll",
        "api-ms-win-crt-multibyte-l1-1-0.dll",
        "api-ms-win-crt-private-l1-1-0.dll",
        "api-ms-win-crt-process-l1-1-0.dll",
        "api-ms-win-crt-runtime-l1-1-0.dll",
        "api-ms-win-crt-stdio-l1-1-0.dll",
        "api-ms-win-crt-string-l1-1-0.dll",
        "api-ms-win-crt-time-l1-1-0.dll",
        "api-ms-win-crt-utility-l1-1-0.dll",
        # Core OS contracts
        "api-ms-win-core-apiquery-l1-1-0.dll",
        "api-ms-win-core-apiquery-l1-1-1.dll",
        "api-ms-win-core-apiquery-l2-1-0.dll",
        "api-ms-win-core-atoms-l1-1-0.dll",
        "api-ms-win-core-com-l1-1-0.dll",
        "api-ms-win-core-com-l1-1-1.dll",
        "api-ms-win-core-com-l1-1-2.dll",
        "api-ms-win-core-com-l2-1-1.dll",
        "api-ms-win-core-com-midlproxystub-l1-1-0.dll",
        "api-ms-win-core-comm-l1-1-0.dll",
        "api-ms-win-core-comm-l1-1-1.dll",
        "api-ms-win-core-comm-l1-1-2.dll",
        "api-ms-win-core-console-l1-1-0.dll",
        "api-ms-win-core-console-l1-2-0.dll",
        "api-ms-win-core-console-l1-2-1.dll",
        "api-ms-win-core-console-l2-1-0.dll",
        "api-ms-win-core-console-l2-2-0.dll",
        "api-ms-win-core-console-l3-1-0.dll",
        "api-ms-win-core-console-l3-2-0.dll",
        "api-ms-win-core-datetime-l1-1-0.dll",
        "api-ms-win-core-datetime-l1-1-1.dll",
        "api-ms-win-core-datetime-l1-1-2.dll",
        "api-ms-win-core-debug-l1-1-0.dll",
        "api-ms-win-core-debug-l1-1-1.dll",
        "api-ms-win-core-debug-l1-1-2.dll",
        "api-ms-win-core-delayload-l1-1-0.dll",
        "api-ms-win-core-delayload-l1-1-1.dll",
        "api-ms-win-core-enclave-l1-1-0.dll",
        "api-ms-win-core-enclave-l1-1-1.dll",
        "api-ms-win-core-errorhandling-l1-1-0.dll",
        "api-ms-win-core-errorhandling-l1-1-1.dll",
        "api-ms-win-core-errorhandling-l1-1-2.dll",
        "api-ms-win-core-errorhandling-l1-1-3.dll",
        "api-ms-win-core-fibers-l1-1-0.dll",
        "api-ms-win-core-fibers-l1-1-1.dll",
        "api-ms-win-core-fibers-l2-1-0.dll",
        "api-ms-win-core-fibers-l2-1-1.dll",
        "api-ms-win-core-file-ansi-l1-1-0.dll",
        "api-ms-win-core-file-ansi-l2-1-0.dll",
        "api-ms-win-core-file-fromapp-l1-1-0.dll",
        "api-ms-win-core-file-l1-1-0.dll",
        "api-ms-win-core-file-l1-2-0.dll",
        "api-ms-win-core-file-l1-2-1.dll",
        "api-ms-win-core-file-l1-2-2.dll",
        "api-ms-win-core-file-l2-1-0.dll",
        "api-ms-win-core-file-l2-1-1.dll",
        "api-ms-win-core-file-l2-1-2.dll",
        "api-ms-win-core-firmware-l1-1-0.dll",
        "api-ms-win-core-handle-l1-1-0.dll",
        "api-ms-win-core-heap-l1-1-0.dll",
        "api-ms-win-core-heap-l1-2-0.dll",
        "api-ms-win-core-heap-l2-1-0.dll",
        "api-ms-win-core-heap-obsolete-l1-1-0.dll",
        "api-ms-win-core-interlocked-l1-1-0.dll",
        "api-ms-win-core-interlocked-l1-2-0.dll",
        "api-ms-win-core-io-l1-1-0.dll",
        "api-ms-win-core-io-l1-1-1.dll",
        "api-ms-win-core-job-l1-1-0.dll",
        "api-ms-win-core-job-l2-1-0.dll",
        "api-ms-win-core-kernel32-legacy-ansi-l1-1-0.dll",
        "api-ms-win-core-kernel32-legacy-l1-1-0.dll",
        "api-ms-win-core-kernel32-legacy-l1-1-1.dll",
        "api-ms-win-core-kernel32-legacy-l1-1-2.dll",
        "api-ms-win-core-kernel32-legacy-l1-1-3.dll",
        "api-ms-win-core-kernel32-legacy-l1-1-4.dll",
        "api-ms-win-core-kernel32-legacy-l1-1-5.dll",
        "api-ms-win-core-kernel32-private-l1-1-0.dll",
        "api-ms-win-core-kernel32-private-l1-1-1.dll",
        "api-ms-win-core-kernel32-private-l1-1-2.dll",
        "api-ms-win-core-largeinteger-l1-1-0.dll",
        "api-ms-win-core-libraryloader-l1-1-0.dll",
        "api-ms-win-core-libraryloader-l1-1-1.dll",
        "api-ms-win-core-libraryloader-l1-2-0.dll",
        "api-ms-win-core-libraryloader-l1-2-1.dll",
        "api-ms-win-core-libraryloader-l1-2-2.dll",
        "api-ms-win-core-libraryloader-l2-1-0.dll",
        "api-ms-win-core-libraryloader-private-l1-1-0.dll",
        "api-ms-win-core-localization-ansi-l1-1-0.dll",
        "api-ms-win-core-localization-l1-1-0.dll",
        "api-ms-win-core-localization-l1-2-0.dll",
        "api-ms-win-core-localization-l1-2-1.dll",
        "api-ms-win-core-localization-l1-2-2.dll",
        "api-ms-win-core-localization-l2-1-0.dll",
        "api-ms-win-core-localization-obsolete-l1-1-0.dll",
        "api-ms-win-core-localization-obsolete-l1-2-0.dll",
        "api-ms-win-core-localization-obsolete-l1-3-0.dll",
        "api-ms-win-core-localization-private-l1-1-0.dll",
        "api-ms-win-core-memory-l1-1-0.dll",
        "api-ms-win-core-memory-l1-1-1.dll",
        "api-ms-win-core-memory-l1-1-2.dll",
        "api-ms-win-core-memory-l1-1-3.dll",
        "api-ms-win-core-memory-l1-1-4.dll",
        "api-ms-win-core-memory-l1-1-5.dll",
        "api-ms-win-core-memory-l1-1-6.dll",
        "api-ms-win-core-memory-l1-1-7.dll",
        "api-ms-win-core-misc-l1-1-0.dll",
        "api-ms-win-core-namedpipe-ansi-l1-1-0.dll",
        "api-ms-win-core-namedpipe-ansi-l1-1-1.dll",
        "api-ms-win-core-namedpipe-l1-1-0.dll",
        "api-ms-win-core-namedpipe-l1-2-0.dll",
        "api-ms-win-core-namedpipe-l1-2-1.dll",
        "api-ms-win-core-namedpipe-l1-2-2.dll",
        "api-ms-win-core-namespace-ansi-l1-1-0.dll",
        "api-ms-win-core-namespace-l1-1-0.dll",
        "api-ms-win-core-normalization-l1-1-0.dll",
        "api-ms-win-core-path-l1-1-0.dll",
        "api-ms-win-core-pcw-l1-1-0.dll",
        "api-ms-win-core-perfcounters-l1-1-0.dll",
        "api-ms-win-core-privateprofile-l1-1-0.dll",
        "api-ms-win-core-privateprofile-l1-1-1.dll",
        "api-ms-win-core-processenvironment-ansi-l1-1-0.dll",
        "api-ms-win-core-processenvironment-l1-1-0.dll",
        "api-ms-win-core-processenvironment-l1-2-0.dll",
        "api-ms-win-core-processsecurity-l1-1-0.dll",
        "api-ms-win-core-processthreads-l1-1-0.dll",
        "api-ms-win-core-processthreads-l1-1-1.dll",
        "api-ms-win-core-processthreads-l1-1-2.dll",
        "api-ms-win-core-processthreads-l1-1-3.dll",
        "api-ms-win-core-processtopology-l1-1-0.dll",
        "api-ms-win-core-processtopology-l1-2-0.dll",
        "api-ms-win-core-processtopology-obsolete-l1-1-0.dll",
        "api-ms-win-core-profile-l1-1-0.dll",
        "api-ms-win-core-psapi-ansi-l1-1-0.dll",
        "api-ms-win-core-psapi-l1-1-0.dll",
        "api-ms-win-core-psapi-obsolete-l1-1-0.dll",
        "api-ms-win-core-psm-appnotify-l1-1-0.dll",
        "api-ms-win-core-psm-appnotify-l1-1-1.dll",
        "api-ms-win-core-psm-key-l1-1-0.dll",
        "api-ms-win-core-realtime-l1-1-0.dll",
        "api-ms-win-core-realtime-l1-1-1.dll",
        "api-ms-win-core-registry-l1-1-0.dll",
        "api-ms-win-core-registry-l2-1-0.dll",
        "api-ms-win-core-registry-l2-2-0.dll",
        "api-ms-win-core-registryuserspecific-l1-1-0.dll",
        "api-ms-win-core-rtlsupport-l1-1-0.dll",
        "api-ms-win-core-rtlsupport-l1-2-0.dll",
        "api-ms-win-core-shlwapi-legacy-l1-1-0.dll",
        "api-ms-win-core-shlwapi-obsolete-l1-1-0.dll",
        "api-ms-win-core-shlwapi-obsolete-l1-2-0.dll",
        "api-ms-win-core-shutdown-l1-1-0.dll",
        "api-ms-win-core-shutdown-l1-1-1.dll",
        "api-ms-win-core-sidebyside-ansi-l1-1-0.dll",
        "api-ms-win-core-sidebyside-l1-1-0.dll",
        "api-ms-win-core-string-l1-1-0.dll",
        "api-ms-win-core-string-l2-1-0.dll",
        "api-ms-win-core-string-l2-1-1.dll",
        "api-ms-win-core-string-obsolete-l1-1-0.dll",
        "api-ms-win-core-string-obsolete-l1-1-1.dll",
        "api-ms-win-core-stringansi-l1-1-0.dll",
        "api-ms-win-core-stringloader-l1-1-0.dll",
        "api-ms-win-core-stringloader-l1-1-1.dll",
        "api-ms-win-core-synch-ansi-l1-1-0.dll",
        "api-ms-win-core-synch-l1-1-0.dll",
        "api-ms-win-core-synch-l1-2-0.dll",
        "api-ms-win-core-synch-l1-2-1.dll",
        "api-ms-win-core-sysinfo-l1-1-0.dll",
        "api-ms-win-core-sysinfo-l1-2-0.dll",
        "api-ms-win-core-sysinfo-l1-2-1.dll",
        "api-ms-win-core-sysinfo-l1-2-2.dll",
        "api-ms-win-core-sysinfo-l1-2-3.dll",
        "api-ms-win-core-sysinfo-l1-2-4.dll",
        "api-ms-win-core-sysinfo-l1-2-5.dll",
        "api-ms-win-core-systemtopology-l1-1-0.dll",
        "api-ms-win-core-systemtopology-l1-1-1.dll",
        "api-ms-win-core-threadpool-l1-1-0.dll",
        "api-ms-win-core-threadpool-l1-2-0.dll",
        "api-ms-win-core-threadpool-legacy-l1-1-0.dll",
        "api-ms-win-core-threadpool-private-l1-1-0.dll",
        "api-ms-win-core-timezone-l1-1-0.dll",
        "api-ms-win-core-timezone-l1-1-1.dll",
        "api-ms-win-core-timezone-private-l1-1-0.dll",
        "api-ms-win-core-toolhelp-l1-1-0.dll",
        "api-ms-win-core-ums-l1-1-0.dll",
        "api-ms-win-core-url-l1-1-0.dll",
        "api-ms-win-core-util-l1-1-0.dll",
        "api-ms-win-core-util-l1-1-1.dll",
        "api-ms-win-core-version-l1-1-0.dll",
        "api-ms-win-core-version-l1-1-1.dll",
        "api-ms-win-core-versionansi-l1-1-0.dll",
        "api-ms-win-core-versionansi-l1-1-1.dll",
        "api-ms-win-core-windowserrorreporting-l1-1-0.dll",
        "api-ms-win-core-windowserrorreporting-l1-1-1.dll",
        "api-ms-win-core-winrt-error-l1-1-0.dll",
        "api-ms-win-core-winrt-error-l1-1-1.dll",
        "api-ms-win-core-winrt-errorprivate-l1-1-0.dll",
        "api-ms-win-core-winrt-errorprivate-l1-1-1.dll",
        "api-ms-win-core-winrt-l1-1-0.dll",
        "api-ms-win-core-winrt-registration-l1-1-0.dll",
        "api-ms-win-core-winrt-robuffer-l1-1-0.dll",
        "api-ms-win-core-winrt-roparameterizediid-l1-1-0.dll",
        "api-ms-win-core-winrt-string-l1-1-0.dll",
        "api-ms-win-core-winrt-string-l1-1-1.dll",
        "api-ms-win-core-wow64-l1-1-0.dll",
        "api-ms-win-core-wow64-l1-1-1.dll",
        "api-ms-win-core-wow64-l1-1-2.dll",
        "api-ms-win-core-xstate-l1-1-0.dll",
        "api-ms-win-core-xstate-l1-1-1.dll",
        "api-ms-win-core-xstate-l2-1-0.dll",
        "api-ms-win-core-xstate-l2-1-1.dll",
        # Appmodel / Base / Com / Devices / Downlevel / Eventing / GDI / MM / Security / Service / Shell
        "api-ms-win-appmodel-identity-l1-2-0.dll",
        "api-ms-win-appmodel-runtime-l1-1-0.dll",
        "api-ms-win-appmodel-runtime-l1-1-1.dll",
        "api-ms-win-appmodel-runtime-l1-1-2.dll",
        "api-ms-win-appmodel-runtime-l1-1-3.dll",
        "api-ms-win-appmodel-state-l1-1-0.dll",
        "api-ms-win-appmodel-state-l1-2-0.dll",
        "api-ms-win-base-util-l1-1-0.dll",
        "api-ms-win-com-psmregister-l1-1-0.dll",
        "api-ms-win-com-psmregister-l1-2-0.dll",
        "api-ms-win-com-runtime-l1-1-0.dll",
        "api-ms-win-devices-config-l1-1-0.dll",
        "api-ms-win-devices-config-l1-1-1.dll",
        "api-ms-win-devices-config-l1-1-2.dll",
        "api-ms-win-devices-query-l1-1-0.dll",
        "api-ms-win-devices-query-l1-1-1.dll",
        "api-ms-win-downlevel-advapi32-l1-1-0.dll",
        "api-ms-win-downlevel-advapi32-l1-1-1.dll",
        "api-ms-win-downlevel-advapi32-l2-1-0.dll",
        "api-ms-win-downlevel-advapi32-l2-1-1.dll",
        "api-ms-win-downlevel-advapi32-l3-1-0.dll",
        "api-ms-win-downlevel-advapi32-l4-1-0.dll",
        "api-ms-win-downlevel-kernel32-l1-1-0.dll",
        "api-ms-win-downlevel-kernel32-l2-1-0.dll",
        "api-ms-win-downlevel-normaliz-l1-1-0.dll",
        "api-ms-win-downlevel-ole32-l1-1-0.dll",
        "api-ms-win-downlevel-ole32-l1-1-1.dll",
        "api-ms-win-downlevel-shell32-l1-1-0.dll",
        "api-ms-win-downlevel-shlwapi-l1-1-0.dll",
        "api-ms-win-downlevel-shlwapi-l1-1-1.dll",
        "api-ms-win-downlevel-shlwapi-l2-1-0.dll",
        "api-ms-win-downlevel-shlwapi-l2-1-1.dll",
        "api-ms-win-downlevel-user32-l1-1-0.dll",
        "api-ms-win-downlevel-user32-l1-1-1.dll",
        "api-ms-win-downlevel-version-l1-1-0.dll",
        "api-ms-win-eventing-classicprovider-l1-1-0.dll",
        "api-ms-win-eventing-consumer-l1-1-0.dll",
        "api-ms-win-eventing-controller-l1-1-0.dll",
        "api-ms-win-eventing-legacy-l1-1-0.dll",
        "api-ms-win-eventing-provider-l1-1-0.dll",
        "api-ms-win-eventing-tdh-l1-1-0.dll",
        "api-ms-win-gdi-dpiinfo-l1-1-0.dll",
        "api-ms-win-mm-misc-l1-1-0.dll",
        "api-ms-win-mm-misc-l1-1-1.dll",
        "api-ms-win-mm-time-l1-1-0.dll",
        "api-ms-win-ntuser-rectangle-l1-1-0.dll",
        "api-ms-win-ntuser-sysparams-l1-1-0.dll",
        "api-ms-win-ole32-ie-l1-1-0.dll",
        "api-ms-win-perf-legacy-l1-1-0.dll",
        "api-ms-win-power-base-l1-1-0.dll",
        "api-ms-win-power-setting-l1-1-0.dll",
        "api-ms-win-power-setting-l1-1-1.dll",
        "api-ms-win-ro-typeresolution-l1-1-0.dll",
        "api-ms-win-ro-typeresolution-l1-1-1.dll",
        "api-ms-win-security-activedirectoryclient-l1-1-0.dll",
        "api-ms-win-security-audit-l1-1-0.dll",
        "api-ms-win-security-audit-l1-1-1.dll",
        "api-ms-win-security-base-l1-1-0.dll",
        "api-ms-win-security-base-l1-2-0.dll",
        "api-ms-win-security-base-l1-2-1.dll",
        "api-ms-win-security-base-l1-2-2.dll",
        "api-ms-win-security-cpwl-l1-1-0.dll",
        "api-ms-win-security-credentials-l1-1-0.dll",
        "api-ms-win-security-credentials-l2-1-0.dll",
        "api-ms-win-security-cryptoapi-l1-1-0.dll",
        "api-ms-win-security-lsalookup-l1-1-0.dll",
        "api-ms-win-security-lsalookup-l1-1-1.dll",
        "api-ms-win-security-lsalookup-l2-1-0.dll",
        "api-ms-win-security-lsalookup-l2-1-1.dll",
        "api-ms-win-security-lsapolicy-l1-1-0.dll",
        "api-ms-win-security-provider-l1-1-0.dll",
        "api-ms-win-security-sddl-l1-1-0.dll",
        "api-ms-win-security-systemfunctions-l1-1-0.dll",
        "api-ms-win-security-trustee-l1-1-0.dll",
        "api-ms-win-security-trustee-l1-1-1.dll",
        "api-ms-win-security-trustee-l1-1-2.dll",
        "api-ms-win-service-core-l1-1-0.dll",
        "api-ms-win-service-core-l1-1-1.dll",
        "api-ms-win-service-core-l1-1-2.dll",
        "api-ms-win-service-management-l1-1-0.dll",
        "api-ms-win-service-management-l2-1-0.dll",
        "api-ms-win-service-private-l1-1-0.dll",
        "api-ms-win-service-private-l1-1-1.dll",
        "api-ms-win-service-winsvc-l1-1-0.dll",
        "api-ms-win-service-winsvc-l1-2-0.dll",
        "api-ms-win-shcore-obsolete-l1-1-0.dll",
        "api-ms-win-shcore-path-l1-1-0.dll",
        "api-ms-win-shcore-registry-l1-1-0.dll",
        "api-ms-win-shcore-registry-l1-1-1.dll",
        "api-ms-win-shcore-scaling-l1-1-0.dll",
        "api-ms-win-shcore-scaling-l1-1-1.dll",
        "api-ms-win-shcore-scaling-l1-1-2.dll",
        "api-ms-win-shcore-stream-l1-1-0.dll",
        "api-ms-win-shcore-stream-winrt-l1-1-0.dll",
        "api-ms-win-shcore-sysinfo-l1-1-0.dll",
        "api-ms-win-shcore-taskpool-l1-1-0.dll",
        "api-ms-win-shcore-thread-l1-1-0.dll",
        "api-ms-win-shcore-thread-l1-1-1.dll",
        "api-ms-win-shcore-unicodeconversion-l1-1-0.dll",
        "api-ms-win-shell-changenotify-l1-1-0.dll",
        "api-ms-win-shell-dataobject-l1-1-0.dll",
        "api-ms-win-shell-namespace-l1-1-0.dll",
        "api-ms-win-shell-shcomdlg-l1-1-0.dll",
        "api-ms-win-shell-shellfolders-l1-1-0.dll",
        "api-ms-win-stateseparation-helpers-l1-1-0.dll",
    }
)

# Exact Windows 10 1809 Desktop extension API sets (`ext-ms-win-*`), allowed ONLY as delay-load
# imports so binaries probe OS capability cleanly at runtime.
WINDOWS_DELAYLOAD_EXT_APISET_CONTRACTS = frozenset(
    {
        "ext-ms-win-advapi32-msi-l1-1-0.dll",
        "ext-ms-win-advapi32-ntmarta-l1-1-0.dll",
        "ext-ms-win-advapi32-safer-l1-1-0.dll",
        "ext-ms-win-com-ole32-l1-1-0.dll",
        "ext-ms-win-com-ole32-l1-1-1.dll",
        "ext-ms-win-com-ole32-l1-1-2.dll",
        "ext-ms-win-com-ole32-l1-1-3.dll",
        "ext-ms-win-com-ole32-l1-1-4.dll",
        "ext-ms-win-com-psmregister-l1-1-0.dll",
        "ext-ms-win-com-psmregister-l1-2-0.dll",
        "ext-ms-win-com-psmregister-l1-2-1.dll",
        "ext-ms-win-domainjoin-netjoin-l1-1-0.dll",
        "ext-ms-win-dwmapi-ext-l1-1-0.dll",
        "ext-ms-win-dwmapi-ext-l1-1-1.dll",
        "ext-ms-win-dwmapi-ext-l1-1-2.dll",
        "ext-ms-win-gdi-dc-create-l1-1-0.dll",
        "ext-ms-win-gdi-dc-create-l1-1-1.dll",
        "ext-ms-win-gdi-dc-create-l1-1-2.dll",
        "ext-ms-win-gdi-dc-l1-2-0.dll",
        "ext-ms-win-gdi-devcaps-l1-1-0.dll",
        "ext-ms-win-gdi-draw-l1-1-0.dll",
        "ext-ms-win-gdi-draw-l1-1-1.dll",
        "ext-ms-win-gdi-draw-l1-1-2.dll",
        "ext-ms-win-gdi-font-l1-1-0.dll",
        "ext-ms-win-gdi-font-l1-1-1.dll",
        "ext-ms-win-gdi-font-l1-1-2.dll",
        "ext-ms-win-gdi-font-l1-1-3.dll",
        "ext-ms-win-gdi-metafile-l1-1-0.dll",
        "ext-ms-win-gdi-path-l1-1-0.dll",
        "ext-ms-win-gdi-print-l1-1-0.dll",
        "ext-ms-win-gdi-render-l1-1-0.dll",
        "ext-ms-win-imm-l1-1-0.dll",
        "ext-ms-win-imm-l1-1-1.dll",
        "ext-ms-win-kernel32-appcompat-l1-1-0.dll",
        "ext-ms-win-kernel32-datetime-l1-1-0.dll",
        "ext-ms-win-kernel32-errorhandling-l1-1-0.dll",
        "ext-ms-win-kernel32-file-l1-1-0.dll",
        "ext-ms-win-kernel32-package-l1-1-0.dll",
        "ext-ms-win-kernel32-package-l1-1-1.dll",
        "ext-ms-win-kernel32-package-l1-1-2.dll",
        "ext-ms-win-kernel32-quirks-l1-1-0.dll",
        "ext-ms-win-kernel32-registry-l1-1-0.dll",
        "ext-ms-win-kernel32-sidebyside-l1-1-0.dll",
        "ext-ms-win-kernel32-windowserrorreporting-l1-1-0.dll",
        "ext-ms-win-mpr-multipleproviderrouter-l1-1-0.dll",
        "ext-ms-win-ntuser-dialogbox-l1-1-0.dll",
        "ext-ms-win-ntuser-dialogbox-l1-1-1.dll",
        "ext-ms-win-ntuser-draw-l1-1-0.dll",
        "ext-ms-win-ntuser-draw-l1-1-1.dll",
        "ext-ms-win-ntuser-draw-l1-1-2.dll",
        "ext-ms-win-ntuser-gui-l1-1-0.dll",
        "ext-ms-win-ntuser-gui-l1-2-0.dll",
        "ext-ms-win-ntuser-gui-l1-3-0.dll",
        "ext-ms-win-ntuser-keyboard-l1-1-0.dll",
        "ext-ms-win-ntuser-keyboard-l1-2-0.dll",
        "ext-ms-win-ntuser-keyboard-l1-3-0.dll",
        "ext-ms-win-ntuser-message-l1-1-0.dll",
        "ext-ms-win-ntuser-message-l1-1-1.dll",
        "ext-ms-win-ntuser-message-l1-1-2.dll",
        "ext-ms-win-ntuser-misc-l1-1-0.dll",
        "ext-ms-win-ntuser-misc-l1-2-0.dll",
        "ext-ms-win-ntuser-misc-l1-5-0.dll",
        "ext-ms-win-ntuser-mouse-l1-1-0.dll",
        "ext-ms-win-ntuser-powermanagement-l1-1-0.dll",
        "ext-ms-win-ntuser-rawinput-l1-1-0.dll",
        "ext-ms-win-ntuser-rectangle-ext-l1-1-0.dll",
        "ext-ms-win-ntuser-server-l1-1-0.dll",
        "ext-ms-win-ntuser-string-l1-1-0.dll",
        "ext-ms-win-ntuser-synch-l1-1-0.dll",
        "ext-ms-win-ntuser-uicontext-ext-l1-1-0.dll",
        "ext-ms-win-ntuser-window-l1-1-0.dll",
        "ext-ms-win-ntuser-window-l1-1-1.dll",
        "ext-ms-win-ntuser-window-l1-1-2.dll",
        "ext-ms-win-ntuser-window-l1-1-3.dll",
        "ext-ms-win-ntuser-window-l1-1-4.dll",
        "ext-ms-win-ntuser-windowclass-l1-1-0.dll",
        "ext-ms-win-ntuser-windowclass-l1-1-1.dll",
        "ext-ms-win-ntuser-windowclass-l1-1-2.dll",
        "ext-ms-win-ntuser-windowstation-l1-1-0.dll",
        "ext-ms-win-ntuser-windowstation-l1-1-1.dll",
        "ext-ms-win-ntuser-windowstation-l1-1-2.dll",
        "ext-ms-win-ole32-bindctx-l1-1-0.dll",
        "ext-ms-win-ole32-oleautomation-l1-1-0.dll",
        "ext-ms-win-oleacc-l1-1-0.dll",
        "ext-ms-win-oleacc-l1-1-1.dll",
        "ext-ms-win-oleacc-l1-1-2.dll",
        "ext-ms-win-ras-rasapi32-l1-1-0.dll",
        "ext-ms-win-ras-rasapi32-l1-1-1.dll",
        "ext-ms-win-ras-rasdlg-l1-1-0.dll",
        "ext-ms-win-ro-typeresolution-l1-1-0.dll",
        "ext-ms-win-ro-typeresolution-l1-1-1.dll",
        "ext-ms-win-rtcore-gdi-devcaps-l1-1-0.dll",
        "ext-ms-win-rtcore-gdi-object-l1-1-0.dll",
        "ext-ms-win-rtcore-gdi-rgn-l1-1-0.dll",
        "ext-ms-win-rtcore-gdi-rgn-l1-1-1.dll",
        "ext-ms-win-rtcore-ntuser-cursor-l1-1-0.dll",
        "ext-ms-win-rtcore-ntuser-cursor-l1-1-1.dll",
        "ext-ms-win-rtcore-ntuser-dc-access-l1-1-0.dll",
        "ext-ms-win-rtcore-ntuser-dpi-l1-1-0.dll",
        "ext-ms-win-rtcore-ntuser-dpi-l1-2-0.dll",
        "ext-ms-win-rtcore-ntuser-rawinput-l1-1-0.dll",
        "ext-ms-win-rtcore-ntuser-syscolors-l1-1-0.dll",
        "ext-ms-win-rtcore-ntuser-sysparams-l1-1-0.dll",
        "ext-ms-win-rtcore-ntuser-window-ext-l1-1-0.dll",
        "ext-ms-win-security-cryptui-l1-1-0.dll",
        "ext-ms-win-security-cryptui-l1-1-1.dll",
        "ext-ms-win-security-efs-l1-1-0.dll",
        "ext-ms-win-session-usermgr-l1-1-0.dll",
        "ext-ms-win-session-usermgr-l2-1-0.dll",
        "ext-ms-win-session-wininit-l1-1-0.dll",
        "ext-ms-win-session-winsta-l1-1-0.dll",
        "ext-ms-win-session-winsta-l1-1-1.dll",
        "ext-ms-win-session-winsta-l1-1-2.dll",
        "ext-ms-win-session-winsta-l1-1-3.dll",
        "ext-ms-win-session-wtsapi32-l1-1-0.dll",
        "ext-ms-win-shell-comctl32-init-l1-1-0.dll",
        "ext-ms-win-shell-comctl32-init-l1-1-1.dll",
        "ext-ms-win-shell-comdlg32-l1-1-0.dll",
        "ext-ms-win-shell-shell32-l1-2-0.dll",
        "ext-ms-win-shell-shell32-l1-2-1.dll",
        "ext-ms-win-shell-shlwapi-l1-1-0.dll",
        "ext-ms-win-shell-shlwapi-l1-1-1.dll",
        "ext-ms-win-ui-viewmanagement-l1-1-0.dll",
        "ext-ms-win-uxtheme-themes-l1-1-0.dll",
        "ext-ms-win-wevtapi-eventlog-l1-1-0.dll",
        "ext-ms-win-winrt-storage-l1-1-0.dll",
    }
)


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
    if lowered in WINDOWS_INBOX_DLLS or lowered in WINDOWS_INBOX_APISET_CONTRACTS:
        return True
    # Extension API sets (`ext-ms-win-*`) are optional OS extensions on Desktop editions
    # and are only safe as delay-loaded imports checked at runtime.
    return kind == "delay-load" and lowered in WINDOWS_DELAYLOAD_EXT_APISET_CONTRACTS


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
            raise ValueError(
                f"{path} import directory RVA 0x{import_rva:x} is unmapped"
            )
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


def _extension_search_dirs(binary: Path) -> tuple[Path, ...]:
    """Python registers wheel DLL directories when importing a frozen extension."""
    if binary.suffix.lower() != ".pyd":
        return ()
    for internal in binary.parents:
        if internal.name.lower() != "_internal":
            continue
        parts = binary.relative_to(internal).parts
        dirs = [binary.parent, internal, internal.parent]
        if len(parts) > 1:
            package = parts[0]
            sibling = (
                "pywin32_system32" if package.lower() == "win32" else f"{package}.libs"
            )
            dirs.append(internal / sibling)
        return tuple(dirs)
    return ()


def _find_bundled_dll(
    dll_name: str,
    importer_dir: Path,
    search_dirs: list[Path],
    extension_dirs: tuple[Path, ...],
) -> Path | None:
    target = dll_name.lower()
    seen_dirs: set[Path] = set()
    for directory in (importer_dir, *extension_dirs, *search_dirs):
        resolved_dir = directory.resolve()
        if resolved_dir in seen_dirs or not resolved_dir.is_dir():
            continue
        seen_dirs.add(resolved_dir)
        for candidate in resolved_dir.iterdir():
            if candidate.name.lower() == target and candidate.is_file():
                if (
                    directory in extension_dirs
                    and candidate.resolve().parent != directory
                ):
                    continue
                return candidate
    return None


def audit_pe_import_closure(
    roots: list[Path],
    search_dirs: list[Path],
    *,
    expected_machine: int | None = None,
) -> tuple[list[MissingImport], list[MachineMismatch]]:
    """Audit normal/delay-load PE imports and COFF machine compatibility across roots."""
    read_info = cache(parse_pe_info)
    visited: set[tuple[Path, tuple[Path, ...]]] = set()
    queue = deque(
        (binary, expected_machine, None, _extension_search_dirs(binary))
        for binary in (root.resolve() for root in roots)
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
        binary, req_machine, importer, extension_dirs = queue.popleft()
        if (binary, extension_dirs) in visited:
            continue
        info = read_info(binary)
        target_machine = req_machine if req_machine is not None else info.machine
        if info.machine != target_machine:
            record_mismatch(binary, target_machine, info.machine, importer)
            if importer is not None:
                continue
        visited.add((binary, extension_dirs))
        for entry in info.imports:
            bundled = _find_bundled_dll(
                entry.dll_name, binary.parent, search_dirs, extension_dirs
            )
            if bundled is not None:
                resolved = bundled.resolve()
                dep_info = read_info(resolved)
                if dep_info.machine != target_machine:
                    record_mismatch(resolved, target_machine, dep_info.machine, binary)
                    continue
                inherited_dirs = (
                    () if resolved.suffix.lower() == ".exe" else extension_dirs
                )
                queue.append((resolved, target_machine, binary, inherited_dirs))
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
        parser.error(
            "provide at least one PE binary or --scan-dir containing PE binaries"
        )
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
