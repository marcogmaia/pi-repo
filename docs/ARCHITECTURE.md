# Architecture

`repo` is one Pi tool covering repository inspection. Its source is four tiers, each allowed to know strictly less than the tier above it:

```
src/pi/          host adapter: typebox schema, tool registration, argument normalization
src/actions/     one renderer per action: facts -> one bounded string
src/describe/    domain -> typed facts: git, manifests, build systems, source, data
src/substrate/   path algebra, process port, .gitignore index, tree walk, multi-root
src/constants.ts caps and skip lists: a leaf, imports nothing
```

`src/pi/index.ts` is the entry Pi loads (`pi.extensions` in `package.json`), so a call travels down the stack: schema -> action -> describers -> substrate. Nothing travels back up.

This document explains what each tier owns, why the boundaries sit where they do, and the output contract every action has to keep.

## The boundary test

Each tier is defined by one question:

| Tier | Question it answers | What it may not know |
|---|---|---|
| `substrate/` | How do I resolve, print and walk paths, and run a binary safely? | Actions, languages, build systems, Pi (the host is adapted in `src/pi/runner.ts`) |
| `describe/` | What is true about this git tree, manifest, build file, source file or data file? | Which action asked, how the answer is laid out |
| `actions/` | What should one call print? | Pi, `pi.exec`, the tool schema |
| `pi/` | What does Pi register, and how are arguments normalized? | Nothing about how facts are computed |

If a piece of code cannot answer its tier's question without reaching into another tier's data, it belongs a tier lower.

## substrate/

The substrate knows about bytes, paths and processes. It has no notion of an action and no notion of a programming language.

### `src/substrate/paths.ts`

- `normalizePath` turns the tool argument into an absolute path: empty means the session cwd, a leading `@` is stripped (editor-style `@src/file.ts`), relative paths resolve against the cwd.
- `toPosix` / `relPosix` are the only path printers. `relPosix` returns `.` for the base itself, so output never contains an empty cell.
- `pathKey` case-folds absolute paths on Windows and macOS, so `git ls-files` output and `readdir` agree on case-insensitive filesystems. `isInsidePath` uses the same key for containment tests.
- `computeBase`, `baseNote`, `rebaseOutput` implement the display-base rules described under [Output contract](#output-contract).
- `rgSkipArgs`, `fdSkipArgs` translate the same skip list into each tool's dialect: ripgrep globs are anchored at the search root, so every skip name needs `!dir/**` **and** `!**/dir/**`; fd's `--exclude` matches a bare name at any depth, so one entry per name is enough.
- `truncate` enforces `MAX_OUTPUT_CHARS`, cutting on a line boundary when one exists near the limit and appending the omitted line/char count plus a hint to narrow the query.
- `formatBytes`, `isBinaryBuffer`, `globToRegExp` are shared formatting and matching helpers. `isBinaryBuffer` scans only the first `BINARY_SNIFF_BYTES` for a NUL byte.
- `RunBinary` is the process port: a plain function type `(command, args, cwd, allowNoMatches?) => Promise<BinaryResult>`. `createRunner(pi, signal)` is the adapter that turns Pi's `exec` into that port, applying `PROCESS_TIMEOUT_MS`, `MAX_PROCESS_BYTES`, abort-signal checks, and the `allowNoMatches` rule (rg/fd exit 1 with empty stderr means "no matches", not failure). Killed and buffer-truncated runs come back as `{ ok: false }` with a message, never as a partial render. The adapter itself lives in `src/pi/runner.ts`, not here: `paths.ts` declares only the port, which is why it imports no host types.
- `binaryVersion` runs `<tool> --version` once per process and memoizes it in `versionCache`; `undefined` means "not on PATH", which is how optional tools degrade instead of failing.

Nothing below `src/pi/` touches the host object. `createRunner` lives in `src/pi/runner.ts` and is the only adapter between Pi's `exec` and the `RunBinary` port; everything else depends on that function type, so actions and describers can be exercised with a stub.

### `src/substrate/ignore.ts`

`buildIgnoreIndex` asks git once per call: `git ls-files -z --cached --others --exclude-standard`. The result is two sets of case-folded absolute paths, `files` and `dirs`. A directory is reachable only if some allowed file lives under it, which is enough to keep ignored trees out of a walk without implementing a `.gitignore` parser. Outside a git repository (or when git is missing) the function returns `undefined`; the walk then loses per-repo ignores but keeps the built-in skip list.

### `src/substrate/walk.ts`

`walk` is an iterative depth-first traversal (explicit stack, no recursion) that sorts each directory by name and stops at `MAX_WALK_ENTRIES`, reporting `capped`. Symlinks are listed but never descended, so a link cycle cannot trap the walk. Filter order is fixed:

1. `ALWAYS_SKIP_DIRS` (`.git`, `.hg`, `.svn`) - never content;
2. `SKIP_DIRS` (build, out, node_modules, .clice, ...) - unless `includeIgnored`;
3. `exclude` globs, tested against the relative path and the bare file name;
4. the `IgnoreIndex` (unless `includeIgnored`).

`WalkOptions` bundles `maxDepth`, `includeDirs`, `includeIgnored`, `exclude` and `ignoreIndex`, so one filter object is threaded from the tool call to every describer. `extensionCounts` / `formatCounts` produce the `cpp:120 ts:8` summaries used by `overview` and `modules`.

### `src/substrate/roots.ts`

Multi-root queries need algebra, not just a loop:

- `resolveRoots` uses explicit `paths` when present, otherwise the single inspected path.
- `pruneRoots` drops a root already contained in another root, so a file cannot be counted twice by one query.
- `walkRoots` concatenates several walks and dedupes by `pathKey`.
- `rootsPathArgs` emits positional paths after `--`, so a directory named `-foo` can never be parsed as a flag; `rootLabel` builds the header label.
- `padCell` and `escapeRegex` are the table and regex helpers shared by `usage`, `data` and `outline`.

## describe/

A describer answers one domain question and returns data, not layout. The shared rule: parse once, return records, let the action decide what to print.

- **`src/describe/git.ts`** - `gitState` returns the one-line summary `overview` prints (branch, uncommitted count, head subject, ahead/behind). `parseStatusPorcelain`, `parseNameStatus` and `parseNumstat` return typed records from `-z` output, including rename/copy source records; `countLinesIfText` sniffs binaries and oversize files before counting lines.
- **`src/describe/manifests.ts`** - `describeManifest` maps a filename to `{ file, kind, details }` (npm, python, rust, go, cmake, cmake-presets, vcpkg, dotnet, make, docker, docker-compose, CI, conan); `findManifests` walks depth-limited and collects them; `readJson` is the tolerant JSON reader the other describers reuse.
- **`src/describe/build/cmake.ts`** - CMake parsing: comment stripping (including bracket comments), balanced-parenthesis argument reading, argument splitting, variable expansion, and `parseCmake` producing `CmakeParse` = `{ targets: { kind, name, links, includes }[], subdirs, linkOnly }`. That record is the normal form the module renderer consumes.
- **`src/describe/build/presets.ts`** - `CMakePresets.json` / `CMakeUserPresets.json` reading (inherits chains, binaryDir, cache variable names) plus the `presets` action renderer.
- **`src/describe/source/outline.ts`** - per-language rule tables (`CPP_OUTLINE`, `TS_OUTLINE`, `PYTHON_OUTLINE`, `POWERSHELL_OUTLINE`, `MARKDOWN_OUTLINE`, `JSON_OUTLINE`, `INI_OUTLINE`, `TOML_OUTLINE`, `CMAKE_OUTLINE`) and the `OutlineLanguage` contract (`rules`, `depthMode`, `braces`). Strings and comments are masked before matching, and brace/paren scopes are tracked, so a local inside a function body never appears in the outline. `OutlineSymbol` is `{ line, indent, kind, name }`.
- **`src/describe/source/usage.ts`** - one ripgrep JSON sweep for every requested name: `usagePattern` orders alternatives longest-first and applies word boundaries per alternative, `collectUsageStats` builds `UsageHit` per name (count, per-file counts, first hit, declaration hit), `looksLikeDeclaration` separates a definition from a call.
- **`src/describe/data.ts`** - JSON/INI/TOML inventories: `flattenDataValue` flattens to dotted key paths (`key[]` for arrays, depth-capped), `parseSectionKeys` nests `[Window][Debug]` as `Window.Debug`, `dataKeys` reads one file, `renderDataParity` compares requested keys across files.

Four modules in this tier also own an action entry point (`actionPresets`, `actionData`, `actionOutline`, `actionUsage`); see [actions/](#actions). `docs` and `size` have no describer: `src/actions/docs.ts` and `src/actions/size.ts` read files directly, because their fact is a single pass over file bytes with no reusable intermediate shape.

## actions/

An action module owns exactly one thing: the text of one call. It receives the process port when it needs one and already-normalized paths, calls describers, and returns a string. It never imports the host, never calls `pi.exec`, and never re-derives the display base.

The argument order is fixed by convention: `run` when a subprocess is needed, then `cwd`, then the inspected root or roots, then `base`, then action options and `limit`. `read`, `diff` and `env` stop before `base` because they print cwd- or worktree-relative labels and ignore `relativeTo`.

Eleven action modules live in `src/actions/`:

| Module | Composes |
|---|---|
| `overview.ts` | walk + `extensionCounts` + `gitState` + `findManifests`, one screen |
| `modules.ts` | CMakeLists discovery (fd, walk fallback) + `parseCmake` + reverse-link map + per-target `->` / `<-` / `inc:` lines, manifest fallback for non-CMake repos |
| `tree.ts` | depth-limited walk, indented render, `... N more` |
| `find.ts` | fd with `--`-guarded positional paths, walk fallback, glob matched against path and basename |
| `grep.ts` | ripgrep `--json` grouped by rebased file; `--count-matches` and `--files-with-matches` for summaries |
| `read.ts` | file reads with line ranges or `around` windows, merged ranges, binary guard |
| `changes.ts` | porcelain status + numstat joined per file, per-group limits |
| `diff.ts` | endpoint resolution (`:index`, `:worktree`, revisions), merge-base comparison, `-R` when endpoints are reversed, `--literal-pathspecs`, bounded `--name-status` list or scoped patch |
| `size.ts` | largest files, bytes per extension, optional line counts |
| `docs.ts` | markdown title / `##` section index, grouped by directory |
| `env.ts` | tool versions and project markers |

The other four action entry points sit next to the describer that computes their facts and are imported by `src/pi/index.ts` directly: `actionPresets` in `src/describe/build/presets.ts`, `actionData` in `src/describe/data.ts`, `actionOutline` in `src/describe/source/outline.ts`, `actionUsage` in `src/describe/source/usage.ts`. The contract is identical; only the file location differs. New action modules belong in `src/actions/`.

Two failure styles, on purpose: conditions the model can act on are returned as text (`"repo grep requires ripgrep (rg) on PATH."`, `"usage takes at most 60 names (got 74); split the list."`), while caller misuse throws (`repo diff accepts path or paths, not both.`).

The rendered text is the interface. Headings, aligned columns and `raise limit` hints are what the model reads and what tests pin; a reformat is a behavior change, not a cleanup.

In grep's line mode, `limit` counts source lines, not file headings or separators. Matches marked `>` take priority; remaining slots go to context nearest a match in the same file, with ties broken in source order. Selected lines are printed in source order, and the footer counts omitted matches and context separately.

## pi/

`src/pi/index.ts`

- Default export `repoExtension(pi: ExtensionAPI)`; the single `pi.registerTool` call declares `name: "repo"`, label, description, `promptSnippet`, `promptGuidelines` and `parameters: repoParameters`.
- `execute` is the only place that knows the whole action list: it checks the abort signal, builds the runner, normalizes `path`, rejects missing paths (except for `changes`, `diff` and `read`, which report their own missing files), resolves `paths` for the four multi-root actions, computes the display base, builds `WalkOptions`, dispatches by `action`, and truncates the result once at the end.
- `details` carries `{ action, path, error? }`; `error` is set only for `missing-path`, `missing-pattern` and `unknown-action`.

`src/pi/schema.ts`

- `repoParameters` is one flat `Type.Object`: every action name in a `StringEnum`, then every parameter with a description. The descriptions are load-bearing: they are the only documentation the model sees for defaults and per-action meaning.
- `RepoParams` is `Static<typeof repoParameters>`, so adding a parameter updates the implementation's type automatically.
- `WALK_ACTIONS` lists the actions that get an `IgnoreIndex`; `buildWalkOptions` builds it only when `includeIgnored` is false; `toStringList` normalizes optional string arrays.

The schema is flat rather than a union of per-action objects so the tool stays one entry in context with one description; the action enum plus described, optional parameters keeps the surface small while letting each action interpret only the fields it needs.

## The one-way rule

> `actions` -> `describe` -> `substrate`. `pi` may import anything below it. Nothing below `pi` imports the host; the single adapter (`createRunner`) lives in `src/pi/runner.ts`.

What the rule protects:

- **Testability.** Actions and describers are plain functions over paths and strings. `RunBinary` is a function type, so a test passes a stub instead of spawning git or rg, and no test needs a Pi session.
- **Reusability.** The engine is not an extension with a CLI bolted on; it is a library the extension happens to expose. A different host, a script or a test harness can call the same functions.
- **A small blast radius.** A host API change reaches `src/pi/` and the runner adapter, not every renderer.

The rule is enforced by review, not by the compiler: a dependency cycle typechecks perfectly. Practical checks:

- `@earendil-works/*` should appear only in `src/pi/`. The runner adapter (`src/pi/runner.ts`) is what buys a plain-function port for everything else; a host import below `src/pi/` is a regression.
- `src/substrate/` must not import `src/actions/`, `src/describe/` or `src/pi/`. If two tiers need the same helper, move it down, not sideways.
- `src/describe/` must not import `src/actions/` or `src/pi/`.

## Why the host packages are peer dependencies

`package.json` has no `dependencies`. `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai` and `typebox` are `peerDependencies` pinned to `"*"`.

Pi loads the extension and supplies those modules itself. If the extension declared them as regular dependencies, npm would install a second physical copy inside the extension's own tree. That copy bypasses Pi's extension module mapping and creates duplicate registries: a second `typebox` type universe (schema identity and `Static<>` inference stop matching the host's) and a second host API object, so the tool would register against an object that is not the one driving the session. A physical copy is a correctness bug, not a version preference.

`"*"` means "whatever the host provides": the extension never pins, upgrades or shadows the host, and installing `pi-repo` cannot downgrade the Pi it runs in. For local typechecking the peer packages must resolve to the host's own copies; in this checkout `node_modules/@earendil-works/*` are junctions into the local Pi install, and `.gitignore` reserves `.types/` for such junction targets.

## Output contract

Every action, whatever it prints, obeys four rules.

### 1. Repo-relative posix paths

Paths are printed relative to the display base and with `/` separators on every platform. `toPosix` / `relPosix` do this for paths the code builds; `rebaseOutput` does it for paths printed by rg or fd, which are cwd-relative and may carry a trailing slash for directories. No action prints an absolute path for a file it discovered (the one exception is a literal absolute path copied out of a build file, such as an absolute include directory), and no action prints a backslash.

"Repo-relative" here means relative to the base chosen for the call, not necessarily the repository root: `repo({ action: "tree", path: "src" })` prints `substrate/paths.ts`, not `src/substrate/paths.ts`.

### 2. One display base per call

`computeBase(cwd, target, relativeTo)` picks the base:

- `relativeTo: "path"` (default) uses the inspected directory, which keeps repeated prefixes out of the output; if the target is a file, the base falls back to the cwd.
- `relativeTo: "cwd"` uses the session cwd, giving paths that paste straight into `read` / `edit`.

Renderers receive `cwd` and `base` as separate arguments: `cwd` is for labels (`repo: src`), `base` is for printed paths. When the base is not the cwd, headers carry `baseNote`, i.e. `(paths relative to src)`, so the model is never guessing.

`grep`, `outline`, `usage` and `data` accept several roots in one call and therefore use the cwd as the base (several roots have no common parent); they say so via `baseNote`. Every other action is deliberately single-root so its output has exactly one unambiguous base.

### 3. `.gitignore` is honored, with one escape hatch

Default behavior:

- walks consult the git-derived `IgnoreIndex` and the built-in `SKIP_DIRS`;
- ripgrep gets `--glob !dir/**` and `--glob !**/dir/**` for each skip name, plus its normal ignore handling;
- fd gets `--exclude dir` per skip name;
- `exclude` patterns are applied in every mode.

`includeIgnored: true` disables the `IgnoreIndex` and `SKIP_DIRS`, and passes `--no-ignore` to rg and fd. It does **not** disable `ALWAYS_SKIP_DIRS` (`.git`, `.hg`, `.svn`): repository metadata is never project content. `exclude` still applies, so a caller can open the ignored tree and narrow it in the same call. Precedence in the walk is `ALWAYS_SKIP_DIRS` -> `SKIP_DIRS` -> `exclude` -> `IgnoreIndex`.

### 4. Hard caps on output and runtime

| Cap | Value | Where | Behavior at the cap |
|---|---|---|---|
| `MAX_OUTPUT_CHARS` | 24,000 chars | `src/constants.ts`, applied by `truncate` in `src/pi/index.ts` | cut on a line boundary, with a "narrow the query" note |
| `PROCESS_TIMEOUT_MS` | 15 s | `createRunner` | `{ ok: false, text: "timed out after 15s" }` |
| `MAX_PROCESS_BYTES` | 32 MiB | `createRunner` | `{ ok: false, text: "output exceeded the subprocess limit..." }` |
| `MAX_WALK_ENTRIES` | 60,000 entries | `walk` | walk stops, `capped` note in `tree` / `overview` / `data` |
| `BINARY_SNIFF_BYTES` | 8,192 bytes | `isBinaryBuffer` | binary files are reported or skipped, not printed |
| `MAX_DOC_BYTES` | 256 KiB | `docs`, `outline`, `data` | file skipped or reported (docs falls back to the file name) |
| `MAX_UNTRACKED_SNIFF_BYTES` | 2 MiB | `countLinesIfText` | no line count for that file |
| `MAX_LINE_COUNT_BYTES` / `MAX_LINE_COUNT_FILES` | 8 MiB / 20,000 files | `src/actions/size.ts` | skipped / stopped, reported in the summary |
| `MAX_DATA_FILES` / `MAX_DATA_KEYS` | 400 files / 200 requested keys | `src/describe/data.ts` | truncated with a note |
| `limit` | per action (see schema) | every renderer | `... N more` line |
| usage names | 60 | `actionUsage` | error text asking to split the list |

A subprocess that dies does not produce a partial render: the runner returns `ok: false` and the action prints an error line instead of half a result. Caps live in `src/constants.ts`; do not inline new ones in an action.

## Deliberate approximations

These are design choices, not defects to be fixed by raising a cap:

- Outlines are regex rule tables plus brace/paren scope tracking, not a parser. They are language-shaped, not language-correct.
- `usage` marks a "best" location with a heuristic and says so in the footer; it does not resolve symbols.
- `.gitignore` semantics come from git, not from a parser, so they are exactly as good as `git ls-files --exclude-standard` and only available inside a git repository.
- Symlinks are listed but never followed.
- The only cross-call cache is the binary version map; file contents and walks are re-read per call, so output is never stale.

## Where to change what

| Change | File |
|---|---|
| An action's text, limits or grouping | `src/actions/<name>.ts` (or the four action entry points under `src/describe/`) |
| A new or changed parameter | `src/pi/schema.ts`, then pass it through `src/pi/index.ts` |
| Which actions walk with an ignore index | `WALK_ACTIONS` in `src/pi/schema.ts` |
| A cap, a skip list or a code-extension list | `src/constants.ts` |
| Manifest detection (new stack or file kind) | `src/describe/manifests.ts` |
| CMake target/link/include parsing | `src/describe/build/cmake.ts` |
| A second build system | `src/describe/build/` plus dispatch in `src/actions/modules.ts` (see `CONTRIBUTING.md`) |
| Ignore behavior | `src/substrate/ignore.ts`, `walk.ts`, and the skip args in `paths.ts` |
| How paths are displayed | `computeBase` / `relPosix` / `rebaseOutput` in `src/substrate/paths.ts` |