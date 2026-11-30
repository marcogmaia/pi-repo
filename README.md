# pi-repo

One Pi tool that answers repository questions the model would otherwise burn 3–10 shell calls on.

```
repo({ action: "overview", path: "." })
repo({ action: "grep",    pattern: "handleFoo", glob: ["*.cpp", "!external/**"] })
repo({ action: "changes" })
```

Every action returns one bounded, `.gitignore`-aware, repo-relative render. Paths come back posix-normalized so they paste straight into the next tool call. Walks honour `.gitignore` and a built-in skip list (`build`, `out`, `node_modules`, `.clice`, …) unless you ask for `includeIgnored: true`. Output is capped and subprocesses are time-boxed, so a bad glob cannot flood the context window.

## Actions

| Action | Answers |
|---|---|
| `overview` | Stack, manifests, top-level layout, file counts, git state — in one look |
| `modules` | Build targets, links in both directions, include dirs, subdirs |
| `presets` | Configure / build / test presets, their inherits chain and binaries |
| `tree` | Directory tree with a depth limit |
| `find` | Glob file or directory search (`fd`, with an fs fallback) |
| `grep` | Regex search with `path:line` output, per-file counts, or file lists |
| `outline` | Declarations and their line numbers for one file, or a symbol inventory for a tree |
| `usage` | One sweep over many names: counts, files, best location |
| `read` | Files with line ranges, or windows around a pattern |
| `changes` | Staged / unstaged / untracked with per-file line deltas |
| `diff` | Git patch between revisions, index, or worktree, scoped to explicit paths |
| `size` | Largest files, bytes per extension, optional per-file line counts |
| `data` | JSON / INI / TOML key inventory and cross-file key parity |
| `docs` | Markdown title and section index for a docs tree |
| `env` | Tool availability (rg, fd, git, node, uv, …) and project markers |

`paths: [...]` gives `grep`, `usage`, `outline` and `data` several explicit roots in one call. The other actions stay single-root so their output has one unambiguous display base.

## Install

```
pi install git:github.com/marcogmaia/pi-repo
```

Private repository: Pi clones it with your existing git credentials.

## Layout

```
src/
  substrate/   path algebra, subprocess runner, .gitignore index, tree walk, multi-root
  describe/    domain -> typed facts: git, manifests, build systems, source, data, docs, size
  actions/     the 15 actions; each composes describers into one render
  pi/          schema + registration. The only place that knows Pi exists.
```

The dependency arrows all point one way: `actions` → `describe` → `substrate`. Nothing under `src/substrate/` or `src/describe/` imports `@earendil-works/*`; only `src/pi/` does. That keeps the inspection engine testable with plain functions and reusable outside Pi.

Build-system introspection is behind a `describe/build/` interface. CMake is the first implementation, not the only possible one.

## Requirements

- Pi coding agent
- `rg` (ripgrep) for `grep` and `usage`
- `fd` optional; `find` falls back to a filesystem walk
- `git` for `changes` and `diff`

Missing optional binaries are reported by `repo({ action: "env" })` rather than failing mid-query.

## License

MIT
