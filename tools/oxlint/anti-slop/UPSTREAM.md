# Vendored anti-slop

Source: [dmmulroy/anti-slop](https://github.com/dmmulroy/anti-slop), commit `63dbb09f73438e550a6991dc6d778f979ffbf183` (2026-11-20).

Copied: `skills/install-anti-slop/assets/anti-slop/` in full, into this directory. That includes the generic plugin (`index.ts`, `rules/`, `shared/`), the opt-in Effect plugin (`effect/`), and `vendor/eslint-stylistic/` with its own `LICENSE` and `UPSTREAM.md`.

Registered in `oxlint.config.ts`: the generic plugin, with every rule at `error`. The Effect plugin is not registered because this project does not use Effect.

`oxlint` and `@oxlint/plugins` are pinned to the same exact version in `package.json` and have to be upgraded together.

## Local deviations

None.
