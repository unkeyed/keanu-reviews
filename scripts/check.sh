#!/bin/sh
# Run from the repository root inside the development environment.
set -eu
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
