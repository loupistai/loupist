## Summary

Describe the change and why it belongs in Loupist.

## Checks

- [ ] `npm --prefix apps/loupist run check:changed` passed. I did not claim a check I did not run.
- [ ] Any UI change follows [the style guide](../docs/STYLEGUIDE.md): shadcn/ui and Tailwind v4. Legacy `src/styles/*.css` stay frozen by the design-token ratchet, and the change adds no non-exempt CSS file.
- [ ] Tests follow [AGENTS.md](../AGENTS.md#tests) and [what not to test](../docs/agents-md-refs/test-antipatterns.md). A UI change was proven by running or capturing the app. Any new unit test covers only security, storage, parsers, calculations, state machines, or cross-platform paths.
- [ ] The change holds on macOS Apple Silicon, Windows x64 / Microsoft Store, and Linux, and stays global for markets and languages.
- [ ] Every commit is signed with `git commit -s` (Developer Certificate of Origin).

## Contribution terms

- [ ] I have read and agree to the [Loupist Contributor License Agreement](https://github.com/loupistai/loupist/blob/main/CLA.md).
- [ ] I have the right to submit this work.
- [ ] If an employer or another legal entity may own this work, I have obtained its permission or arranged a separate corporate agreement.
