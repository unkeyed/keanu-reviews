---
name: keanu-checks
description: Install dependencies, diagnose pnpm overrides errors and run CI or focused tests for Keanu in Boat.
---

For all four CI steps use `sbx exec -- 'sh scripts/check.sh'`. The script
stops at the first error. For a subset, issue one call per requested step.

- `sbx exec -- 'pnpm install --frozen-lockfile'`
- `sbx exec -- 'pnpm typecheck'`
- `sbx exec -- 'pnpm lint'`
- `sbx exec -- 'pnpm test'` (append a test file path to focus)

The packageManager pin selects pnpm 10. If the VM ignores it, prefix each
pnpm command with npx and specify the version, for example
`sbx exec -- 'npx -y pnpm@10.34.10 test'`. Keep the frozen lockfile.
