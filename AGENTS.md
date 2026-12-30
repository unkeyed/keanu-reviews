# Keanu development

Use Node 22 or 24 and the pnpm 10 version in package.json. If a frozen install
rejects overrides, check the pnpm version before touching the lockfile.
Use `npx -y pnpm@10.34.10 install --frozen-lockfile` if auto-selection fails.

On Boat, use `sbx exec -- 'sh scripts/check.sh'` for a clean CI run.
The hook splits even quoted commands on shell separators. Submit separate
`sbx exec` calls for individual tasks and stop on failure. Piping through
`tail` can mask an error. Keep git and gh on the host. Quote literal routes
with query strings in zsh and use find for optional files.
