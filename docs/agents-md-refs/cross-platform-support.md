# Cross-platform support

Loupist ships on macOS and Windows. Linux is also a development and test host.

| Host | What to verify |
| --- | --- |
| macOS Apple Silicon | Release target. WKWebView, Keychain, OS input, and signed updates |
| Windows x64 | Microsoft Store and the installer. WebView2, Credential Manager, and per-user install |
| Linux | Shared code and native suites. WebKitGTK. Xvfb when no display is set |

The Store listing is `https://apps.microsoft.com/detail/9PNDL3CWJSB4`. The installer remains the GitHub `Loupist-Windows-x64-setup.exe`. Document both. Do not describe Windows as a beta-only side path.

## Guards

Branch on the runtime OS at the edge that needs it: paths, shortcuts, credential stores, and window chrome. Do not scatter `platform === "darwin"` through a component that can take the difference as data. Keyboard shortcuts show the platform glyph (⌘ on macOS, Ctrl elsewhere). Paths use the host APIs, never a hardcoded `/Users` or `C:\`.

## WebViews

Windows WebView2 keeps `style-src-elem 'self'`. Do not inject a runtime `<style>` element. macOS WKWebView and Linux WebKitGTK are held to the same rule so one stylesheet serves every host. A feature that depends on a Chromium-only CSS behavior needs a fallback that the other two webviews already implement.

Hidden renderer screenshots and background checks must not raise the OS window or take the keyboard and pointer. See [Never steal focus](../../AGENTS.md#never-steal-focus).

## Locale

The interface is multilingual. Layout survives a long CJK string and a long German word: wrap, do not clip a fixed tab, and do not size a control to one English word. The 700×560 window is the floor on every host.

## Checks

Run the narrowest affected test on the host you have. Record the hosts you did not run. A macOS handoff that changes UI flow, the bridge, or persistence also runs `npm --prefix apps/loupist/e2e run test:native`. Linux setup is [host setup](../dev/checks.md#linux-cloud-development).
