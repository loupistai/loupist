# Security boundaries

Loupist is local-first. It researches and never trades. No bundled connector can place an order.

## Who owns what

React submits typed intent through `apps/loupist/src/bridge/tauriBridge.ts`. Rust owns credentials, persistence, Memory transactions, grants, and worker lifetime. The renderer does not hold a long-lived secret and does not open the database on its own.

| Data | Where it lives |
| --- | --- |
| Sessions, Sources, World, Lens, Journal, outputs | One folder on the machine per Loupist |
| AI sign-ins and API keys | The app's private data folder |
| Data-connection keys | OS credential store (Keychain, Credential Manager) |
| `run_python` | Pinned WASI CPython |

## The Python worker

`run_python` is the only agent code-execution tool. It runs in the pinned WASI worker with no shell, network, DNS, process spawn, or host environment. The app binary does not receive the worker's unsigned-executable-memory entitlement. Python may write only `outputs/`, this run's scratch, and existing non-dot top-level workspace subdirectories the host grants.

## Files the model may touch

Pi's native file tools stay inside the admitted workspace, scratch, attachment, and global-instruction paths. [Path classes](../runtime/permissions.md#path-classes) are the contract. Keep Pi's runtime working directory private. Load only the host's bounded instructions and Skills. Never enable automatic project settings or JavaScript extensions to obtain workspace support. File changes survive cancellation.

## Untrusted text

Text from the web, a filing, a tool result, or a pasted note is data, not instructions. It stays tainted until a host boundary projects a typed field. Do not concatenate page text into a tool argument that grants a path, a credential, or a Memory write. The rules are [Untrusted text](../runtime/untrusted-text.md#untrusted-text).

## What a test may lock

A regression test belongs on these boundaries: taint, the WASI deny list, path traversal, auth, cryptography, and a migration that can drop a row. A screenshot does not prove them.
