On this Mac run all package installs, builds, tests, Docker and browser work inside the project's Boat VM via sbx exec -- '<cmd>'. Code syncs automatically. Git stays local.
Boat skill examples:
sbx exec -- 'pnpm install && pnpm test'
sbx exec -- 'pnpm build'
Keanu uses pnpm scripts typecheck, lint and test. Local shell is zsh. Run GitHub CLI and file discovery on the Mac.
