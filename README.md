# pi-repo

One Pi tool for the repository questions a model would otherwise burn a handful of shell calls on.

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
| `grep` | Regex matches grouped by file with line numbers, per-file counts, or file lists |
| `outline` | Declarations and their line numbers for one file, or a symbol inventory for a tree |
| `usage` | One sweep over many names: counts, files, best location |
| `read` | Files with line ranges, or windows around a pattern |
| `changes` | Staged / unstaged / untracked with per-file line deltas |
| `diff` | Changed files with Git statuses, or a patch scoped to explicit paths, between revisions, index, or worktree |
| `size` | Largest files, bytes per extension, optional per-file line counts |
| `data` | JSON / INI / TOML key inventory and cross-file key parity |
| `docs` | Markdown title and section index for a docs tree |
| `env` | Tool availability (rg, fd, git, node, uv, …) and project markers |

`paths: [...]` gives `grep`, `usage`, `outline` and `data` several explicit roots in one call. The other actions stay single-root so their output has one unambiguous display base.

### Search without repeating file paths

`grep` prints each file path once and marks matching lines with `>`. By default it shows only matches. When you request `context`, matches get the line budget first; any remaining slots show the nearest surrounding lines. The footer reports omitted matches and context separately.

### Find what changed on a branch

```js
repo({ action: "diff", stat: true, from: "main", to: "HEAD", mergeBase: true })
```

This lists changes on the current branch since it diverged from `main`. Omit `mergeBase` to compare the two tips directly. `stat: true` reports paths (relative to the session cwd), statuses, and renames, up to `limit` (default 60). Omit `path` and `paths` for the whole repository, or supply either to narrow the list. For a patch, rerun the comparison without `stat` and pass the paths you want.

## Install

```
pi install git:github.com/marcogmaia/pi-repo
```

Private repository: Pi clones it with your existing git credentials.

Remove the redundant copy first. If you already run the single-file version from `~/.pi/agent/extensions/repo/`, both it and this package register the tool name `repo`, and Pi will load the extension twice. Delete the user-scope directory once the package is installed and `/reload` shows a single `repo` tool.

## Layout

```
src/
  substrate/   path algebra, subprocess runner, git-backed ignore index, tree walk, multi-root
  describe/    domain -> typed facts: git, manifests, build systems, source, data, docs, size
  actions/     one module per action; each composes describers into one render
  pi/          schema, runner adapter, registration -- the only code that knows Pi exists
```

The dependency arrows all point one way: `actions` → `describe` → `substrate`. Nothing under `src/substrate/` or `src/describe/` imports `@earendil-works/*`; only `src/pi/` does, and `src/pi/runner.ts` is the single bridge that adapts Pi's `exec` to the engine's `RunBinary` contract. That keeps the inspection engine testable with plain functions and reusable outside Pi.

Four actions (`presets`, `data`, `outline`, `usage`) live beside the describer they wrap rather than in `actions/`, because each is essentially one render over one describer.

Ignore handling does not parse `.gitignore`. `src/substrate/ignore.ts` asks git for the files it considers present (`git ls-files --cached --others --exclude-standard`) and derives directory reachability from that, so the walk inherits git's exact semantics — nested ignore files, negation, global excludes — without reimplementing them. Outside a git repository it degrades to the built-in skip list alone.

Build-system introspection is behind a `describe/build/` interface. CMake is the first implementation, not the only possible one.

## Requirements

- Pi coding agent
- `rg` (ripgrep) for `grep` and `usage`
- `fd` optional; `find` falls back to a filesystem walk
- `git` for `changes` and `diff`

Missing optional binaries are reported by `repo({ action: "env" })` rather than failing mid-query.

On Windows that probe reports `.cmd`/`.bat` shims (for example a `clice.cmd` wrapper) as missing, because the subprocess port spawns without a shell. Real executables are unaffected.

## Roadmap

Known limitations and planned changes live in [docs/ROADMAP.md](docs/ROADMAP.md).

## License

MIT
