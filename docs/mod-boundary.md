# Mod boundary: who owns what

A world lives in `mods/<id>/`. The engine lives in the package `@matthxie/switchboard-city`
([matthxie/switchboard-city](https://github.com/matthxie/switchboard-city)) and knows nothing about any world. This page says what a mod
may import, who owns each folder, and what a PR from `mods/<id>/` may touch. `tools/mod-lint.mjs` enforces it.

## What is public

A mod may import only:

1. **`#agentville/mod`**, the public barrel (the package's `engine/mod/public.js`, `@matthxie/switchboard-city/mod`, mapped in
   `package.json` `"imports"`). It holds
   `API_VERSION`, `MOD_CODE_MAX`, `FEATURES`, `hash`, `ROAD`, `LAYOUT_GROUND`, `LOT`, the layout kit
   (`createRaster`, `routeOnRaster`, `noise`, `flood4`, `distance4`, `rectsBounds`, `near`, `inRect`) and the terrain kit
   (`checkClasses`, `classByName`). The old relative path to `web/src/engine/mod/public.js` (now a deprecated re-export) is also accepted.
2. **Its own files** (`./`, `../` inside `mods/<id>/`).

Anything else is engine-internal. A mod never imports another mod: share code with `extends` and `ctx.parent`.

The first-party worlds (`agentville.base`, `agentville.fantasy`) ship with the package, with their own copies of the
classic planner files. No mod in `mods/` gets an exception.

## The rules (`tools/mod-lint.mjs`)

| Rule | Meaning |
|---|---|
| M1 | A mod imports only its own files, the public barrel and its grandfathered files. |
| M2 | No bare, `node:` or URL specifiers, and no `import()` with a non-literal argument. |
| M3 | No import from another mod's folder. |
| M4 | The folder name equals `mod.id`. The `agentville.` prefix is reserved for first-party mods (`agentville.base`, `agentville.fantasy`). Folders starting with `_` (the template) are exempt. |
| M5 | No `Math.random`, `Date.now`, `performance.now` or `new Date(`. Worlds must be deterministic: use `hash` and the seeded draws the hooks give you. |
| M7 | No `fetch`, `XMLHttpRequest`, `WebSocket`, `localStorage`, `sessionStorage`, `indexedDB`, `document`, `window` or `navigator` identifiers (comments and strings are ignored). Ownership hygiene, not a sandbox. A mod draws from its input and owns no I/O. |
| E1 | `web/src/engine/**` (now only re-export stubs) never imports `mods/**`. |

API: `checkModImports(modDir, { root }) -> { errors: [{ file, spec, rule }] }` and `checkEngineImports(root)`.
Run `node tools/mod-lint.mjs` (all mods and the engine) or `node tools/mod-lint.mjs <id>...`.

## The ratchet

The world-word ratchet (no world words in the engine) moved with the engine: it is a test of the package.

## Who owns what

| Path | Owner | Review |
|---|---|---|
| `mods/<id>/**` (third-party) | The mod's author | Review is routed to the author through their CODEOWNERS line; a maintainer merges. |
| First-party worlds | Package maintainers | In `@matthxie/switchboard-city` (`worlds/`). |
| `mods/index.js` | Generated, gitignored (`npm run mods`) | Never committed, so world PRs cannot conflict on it. `dev`, `build` and `test` regenerate it. |
| The engine | Package maintainers | In `@matthxie/switchboard-city`. `web/src/engine/**` here holds only deprecated re-export stubs. |
| `tools/`, `docs/`, `package.json`, `test/`, `.github/` | Maintainers | Reviewed (CODEOWNERS `*` and `/.github/`). |

### What a PR from `mods/<id>/` may touch

- Files inside `mods/<id>/`.
- Its own line in `.github/CODEOWNERS` (`/mods/<id>/ @handle`).
- Nothing outside `mods/<id>/` and its one CODEOWNERS line. Tests for a world live inside `mods/<id>/` if needed; `test/` stays maintainer-owned.

It may not touch `web/src/engine/**`, another mod, `tools/` or `package.json`. If a world needs something the engine does
not offer, open an issue or an engine PR on [matthxie/switchboard-city](https://github.com/matthxie/switchboard-city).

## CODEOWNERS

The repo ships `.github/CODEOWNERS`. Order matters: the last matching pattern wins.

```
# Maintainers own the engine, tooling and the first-party worlds.
/web/src/engine/    @qin2500
/tools/             @qin2500
/mods/agentville.*/ @qin2500

# World authors: add your own line in your first PR, so you review your own folder.
# /mods/<your-mod-id>/ @your-handle
```

A world author adds one line for their own folder (`/mods/<your-mod-id>/ @your-handle`) in their first PR. With branch
protection set to "require review from code owners", a PR that only touches `/mods/<id>/` is reviewed by its author, and
any PR that touches the engine, tools or the index needs a maintainer.

CI (`.github/workflows/mods.yml`) runs `npm run lint:mods` and the engine and mod tests on every pull request.
