# Changelog

## Unreleased

- Add a path-optional changed-file list to `repo diff` with `stat: true`, and support merge-base comparisons between revisions.

## [0.1.0] - 2026-11-30

Initial release, extracted from the single-file `repo` extension.

- Split the single-file `index.ts` into four tiers: `substrate/` (paths, processes, ignore index, walk, multi-root), `describe/` (git, manifests, build systems, source structure, data, docs, size), `actions/` (the action entry points) and `pi/` (schema, adapter, registration).
- Moved `createRunner` from the substrate to `src/pi/runner.ts`, so the engine imports no host types and can run under a plain test runner or a CLI.
- Build-system introspection sits behind a `describe/build/` seam; CMake is the first implementation.
- Tests for the substrate: path algebra, path printing, truncation, the ignore index.
