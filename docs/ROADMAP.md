# Roadmap

Planned changes and known limitations, in the order they are worth fixing.

## Windows: batch shims are invisible to `env`

**Status:** open · **Impact:** cosmetic · **Area:** `src/actions/env.ts`, subprocess port

`env` probes each tool with `<name> --version` and prints `not found` when that fails. On Windows the
probe cannot execute a `.cmd` or `.bat` shim: `pi.exec` spawns with `shell: false`, so CreateProcess
rejects the wrapper outright (`ENOENT`, close code `-4058`). A tool that works perfectly in a shell is
therefore reported as missing.

Concrete case: `clice` ships `~/.pi/agent/bin/clice.cmd`, a batch wrapper that resolves the real
binary and forwards its arguments. `where.exe clice` finds it and `clice --version` prints
`clice version 1.0.0+gfb33421` in PowerShell, yet `repo({ action: "env" })` shows `clice not found`.
Real executables (`git`, `fd`, `rg`, `uv`, `cmake`) are unaffected, so the probe looks correct until a
shim shows up in the list.

**Direction:** resolve the command first (`where.exe` or a PATHEXT scan) and only when the target is a
`.cmd`/`.bat` route it through `cmd.exe /c`. Keeping the `.exe` path byte-identical matters: it confines
the behaviour change to the affected `env` line instead of perturbing every action that spawns a
process.

**Acceptance:**

- `repo({ action: "env" })` reports the version of a `.cmd`/`.bat` shim instead of `not found`
- `git`, `rg` and `fd` invocations spawn exactly as before, so the parity harness still passes
- the new `env` output is re-baselined deliberately, with the CHANGELOG and the action table in
  `README.md` updated in the same change

**Why it is not urgent:** no action invokes a shim today. `clice` is only listed by `env`; the
`clice_query`/`clice_impact`/`clice_modularize` tools come from the separate `pi-clice` package and
spawn on their own path.

## `data` rejects explicit file paths

**Status:** open · **Impact:** low · **Area:** `src/actions/data.ts`

`paths: [...]` means "walk roots" for `data`, matching `grep`, `usage` and `outline`, while `read` and
`diff` treat the same parameter as a list of files. Passing files to `data` yields
`No data files (.json/.ini/.toml) under package.json, tsconfig.json` rather than an inventory of those
two files. Either honour a file root when the path names one, or say so in the parameter description.
