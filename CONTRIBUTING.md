# Contributing

## Setup

Requirements: Node with npm, Bun for the test runner, and the optional binaries the tool shells out to (`rg` for `grep` and `usage`, `fd` for faster `find` and CMake discovery, `git` for `changes` and `diff`). Missing optional binaries are a runtime report, not a build failure.

```
bun install          # devDependencies: typescript, @types/node, plus the host packages for typechecking
bun run typecheck    # tsc --noEmit over src/
bun run test         # the suite; `npm run typecheck` and `npm test` behave the same
```

The host packages are peers, not dependencies (see `package.json` and the rationale in `docs/ARCHITECTURE.md`). After installing, confirm that `node_modules/@earendil-works/*` still resolves to the host's own copies; a registry copy inside the extension tree is the failure mode the peer setup exists to prevent. For the typecheck they have to resolve to those copies; in this checkout `node_modules/@earendil-works/*` are junctions into the local Pi install, and `.gitignore` reserves a `.types/` entry for such junction targets (the directory itself is not checked in). Do not "fix" a missing type by installing a second copy into this repo.

There is no build step. `main`, `types` and `pi.extensions` in `package.json` all point at `src/pi/index.ts`, so the TypeScript you edit is the code Pi runs. To exercise a change, load the extension into Pi and start with `repo({ action: "env" })`: it reports which tools and project markers this machine actually has before you debug a missing result.

`tsconfig.json` includes only `src`. `bun run typecheck` therefore does not check files under `test/`; Bun strips types when it runs them, so a type error in a test will not fail the typecheck.

## Module rules

- **ESM only.** `package.json` sets `"type": "module"`; use `import`/`export` and Node's built-in modules (`node:fs`, `node:path`, `node:buffer`).
- **Relative imports carry the `.ts` extension.** Write `import { relPosix } from "../substrate/paths.ts"`, never `"../substrate/paths"` or `"../substrate/paths.js"`. Nothing rewrites specifiers: the source is executed as TypeScript, so the specifier has to name the file on disk. `tsconfig.json` enables `allowImportingTsExtensions` with `noEmit` for exactly this.
- **Types are imported with `import type`.** `verbatimModuleSyntax` keeps imports verbatim, and `isolatedModules` transpiles each file on its own, so an import that exists only for its types must be marked (`import type { RunBinary } from "../substrate/paths.ts"`). A plain import of a type-only symbol survives into runtime and fails to resolve. The same rules ban `const enum` and require `export type` for type re-exports.
- **Match the file you are in.** Tabs, a `// ----- name -----` banner after the imports, one responsibility per module. `noUnusedLocals` is off, so the compiler will not flag a leftover import; remove it anyway.
- **Respect the dependency direction.** `actions` -> `describe` -> `substrate`; only `src/pi/` may depend on the host (with the single `createRunner` adapter described in `docs/ARCHITECTURE.md`). If you need a helper from a higher tier, move the helper down instead of importing upward.

## Adding an action

An action is one exported function that returns the complete text of one call. The convention, with variations for actions that need no subprocess or no display base:

```ts
export async function actionFoo(
	run: RunBinary,
	cwd: string,
	root: string,
	base: string,
	limit: number,
	options: WalkOptions,
): Promise<string>
```

1. **Write the module** in `src/actions/<name>.ts`, exporting `action<Name>`. Take `run: RunBinary` only if you shell out (import the type from `src/substrate/paths.ts`); then `cwd`, the root or roots, `base`, action options and `limit`. Print every path with `relPosix(base, abs)` and every external tool's output through `rebaseOutput(base, cwd, ...)`. Never call `pi.exec`, never import `@earendil-works/*`.
2. **Add the name to the schema** in `src/pi/schema.ts`: append it to the `StringEnum` list in `repoParameters`, then add the parameters it reads. Write the description as model-facing documentation ("foo: ... default ..."), because the schema is the only place the model learns what a field means. `RepoParams` follows from `Static<typeof repoParameters>`; extend the shared `limit` description if your defaults differ.
3. **Declare how it walks.** If it walks directories, add the action name to `WALK_ACTIONS` in `src/pi/schema.ts` so `buildWalkOptions` hands it an `IgnoreIndex`. If it accepts `paths: [...]`, add it to the `multiRootAction` expression in `src/pi/index.ts` and use `resolveRoots` / `walkRoots` / `rootsPathArgs` from `src/substrate/roots.ts` rather than looping over roots yourself.
4. **Register it** in `src/pi/index.ts`: import the action and add a `case` to the `switch` in `execute`, passing the normalized `target` or `explicitRoots`, the computed `base`, the action's options and `params.limit ?? <default>`. Throw for caller misuse (`path` together with `paths`), return a sentence for conditions the model can act on ("requires ripgrep on PATH").
5. **Make it discoverable.** Update `description`, `promptSnippet` and `promptGuidelines` in `src/pi/index.ts`, and the action table in `README.md`. An action the prompt never mentions is an action the model will not call.
6. **Bound it.** Respect `limit` and print `... N more` when you cut; put new caps in `src/constants.ts`; return text, not a partial dump, when a subprocess fails. The final `truncate` in `execute` is a backstop, not the primary limit.
7. **Test it** under `test/`, mirroring the `src/` layout (`test/actions/` for an action). Actions take `RunBinary` as a parameter, so a test passes a stub and asserts the rendered string; the text is the interface.

## Adding a build system

Build-system introspection sits in `src/describe/build/`. The contract is the parsed record, and `src/describe/build/cmake.ts` is the reference implementation:

```ts
parseX(base: string, file: string): {
	targets: Array<{ kind: string; name: string; links: string[]; includes: string[] }>;
	subdirs: Array<{ raw: string; resolved?: string }>;
	linkOnly: Array<{ name: string; links: string[] }>;
}
```

1. **Add a parser** `src/describe/build/<system>.ts` that produces that record. It is a pure function of the file and `base`: no subprocess, no `limit`, no knowledge of an action. Input paths are absolute; path tokens are resolved to base-relative strings with `relPosix(base, ...)`. Follow `cmake.ts` for the shape of the work (strip comments, read balanced argument lists, split arguments, expand variables, classify targets). Reuse `readJson` from `src/describe/manifests.ts` for JSON manifests.
2. **Wire discovery and dispatch** in `src/actions/modules.ts`. This is the part that is not additive today: `findCmakeLists` is CMake-specific and `actionModules` calls `parseCmake` directly. A second system needs its own finder and a dispatch point there, and `modulesFallback`'s CMake wording needs a neutral branch. The renderer, `renderModuleBlock`, consumes the normalised record and does not change. Keep discovery depth-bounded like the existing code (`maxDepth` 20 for the finder, 8 for the per-file block).
3. **Teach manifest detection** in `src/describe/manifests.ts`: add the manifest filename to `describeManifest` so `overview`, `env` and `modulesFallback` classify the stack instead of reporting nothing.
4. **Treat presets separately.** `presets` renders `CMakePresets.json` / `CMakeUserPresets.json` in `src/describe/build/presets.ts`; another build system's preset file needs its own describer (and either its own action entry point or a generalised renderer).

Keep the parser out of `src/actions/`: an action that parses build syntax is a boundary break even if it works.

## Behavior preservation

The source was migrated out of a single-file Pi extension, and the aim of that migration is behavior preservation, not redesign. Treat the following as the compatibility surface:

- action names and the set of actions;
- parameter names, defaults and the wording of their schema descriptions;
- output wording, ordering, headers and failure sentences;
- `description`, `promptSnippet` and `promptGuidelines`, which steer when the model calls the tool.

A refactor should be output-neutral. If a change has to alter output, make it deliberately, update the tests that pin it and the action table in `README.md`, and say so in the change description. "Cleaner" formatting is still a behavior change.

## Parity harness

`scripts/parity.ts` proves the engine behaves identically to the single-file extension it was extracted from. It needs the pre-split source copied to `test/fixtures/legacy/baseline.ts` (gitignored — put the original `index.ts` there, byte-for-byte):

```
bun scripts/parity.ts --summary        # action x repo verdict table
bun scripts/parity.ts --only usage     # one action or repo
bun scripts/parity.ts --no-freeze-exec # raw subprocess streams
```

Subprocess output is frozen per `(command, args, cwd)` so both sides see identical `git`/`rg`/`fd` bytes. Without that, `usage`'s `at` column is order-dependent, because ripgrep runs unsorted and the first line matching the declaration heuristic wins. A case that cannot reproduce its own output is reported `UNSTABLE`, never `DIFF`.

## Before you send a change

- `bun run typecheck` and `bun run test` both pass.
- No `@earendil-works/*` import below `src/pi/`.
- No upward import: `substrate/` imports neither `actions/`, `describe/` nor `pi/`; `describe/` imports neither `actions/` nor `pi/`. Move the shared helper down instead.
- Every relative import ends in `.ts`; every type-only import uses `import type`.
- New output prints posix paths relative to one `base`, honours `includeIgnored` / `exclude`, and respects `limit`.
- New caps are constants in `src/constants.ts`, not literals in an action.
- If the action list or any rendered text changed, `README.md` and `docs/ARCHITECTURE.md` still describe the code.