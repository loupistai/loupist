# Contributing to Loupist

Loupist is licensed under AGPL-3.0-only. See [Licensing](LICENSING.md). By contributing, you agree to the [Contributor License Agreement](CLA.md) and certify that you have the right to submit the work. Report vulnerabilities through the [security policy](SECURITY.md). Do not commit credentials, databases, user memory, or build output.

## Setup

Install the desktop app with [desktop development](apps/loupist/README.md#development). From the repository root, the fast gate is:

```sh
npm --prefix apps/loupist run check:changed
```

While iterating, run the narrowest command that can fail, from `apps/loupist`: `./node_modules/.bin/tsc --noEmit -p tsconfig.app.json`, `./node_modules/.bin/tsc --noEmit -p tsconfig.node.json`, `./node_modules/.bin/eslint --max-warnings=0 src`, `node ./scripts/check-design-tokens.mjs --enforce`, or the test that owns the behavior.

## Interface

A UI change follows [the style guide](docs/STYLEGUIDE.md). Existing legacy `src/styles/*.css` are frozen by `apps/loupist/scripts/check-design-tokens.mjs`. New or updated UI uses standard shadcn/ui (`src/components/ui/`) and Tailwind v4. Do not add a non-exempt `.css` file.

## Tests

Tests follow [AGENTS.md](AGENTS.md#tests) and [what not to test](docs/agents-md-refs/test-antipatterns.md). Tests are the exception. Prove a UI change by running or capturing the app. Add a unit test only for a high-cost invariant: security, storage, parsers, calculations, state machines, or cross-platform paths.

## Platforms

Ship for macOS Apple Silicon, Windows x64 and the Microsoft Store, and Linux. Keep markets and copy global. Do not hardcode one country or one script. See [cross-platform support](docs/agents-md-refs/cross-platform-support.md).

## Pull requests

Branch from `main`. Sign every commit with `git commit -s`. Write commits, the pull request, and review comments in English. List the checks you ran. Do not claim a check you did not run.
