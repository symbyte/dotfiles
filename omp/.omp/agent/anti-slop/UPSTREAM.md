# Upstream

- Source: https://github.com/dmmulroy/anti-slop
- Commit: `ANTI_SLOP_COMMIT` in `~/dotfiles/makefile`.
- Fetched by `make anti-slop`: `skills/install-anti-slop/assets/anti-slop/` → `plugin/` (untracked), without `effect/` (no Effect in the repos this runs on).
- Oxlint and `@oxlint/plugins`: 1.95.0, pinned together, matching codenta-web.

## Deviations

- Not installed in any repository. `anti-slop-diff.mjs` runs the rules with `oxlintrc.json` and reports only lines the current branch adds; the omp hook `~/.omp/agent/hooks/post/anti-slop.ts` runs it after each `edit`/`write`.
- Rules left off: `no-module-mocking` (codenta-web requires `vi.mock` factories, ENG-3101) and `require-readable-spacing` (formatting; overlaps oxfmt).
