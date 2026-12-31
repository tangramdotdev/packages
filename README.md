# Tangram Packages

This repository contains a collection of community maintained Tangram packages. To learn more about Tangram, [click here](https://www.tangram.dev).

See the [builder guide](BUILDERS.md) for interactive environments, packaged builds, host tools and Cargo target reuse.

See the [home examples](examples/home/) to use Tangram for your own tools and dotfiles.

See the [Starship example](examples/starship/) to display your active Tangram environment and server activity in your prompt.

## Scripts

Run the repository scripts with `tg run` from the repository:

- `tg run .#check` runs one `tg check` with every package.
- `tg run .#format` runs one `tg format` with every package.
- `tg run .#test` builds each package's default export and its `test` export.
- `tg run .#publish` publishes the packages in one `tg publish --force`, which also creates the builds that each package lists in its `builds` metadata.

Each script runs on every package unless arguments after `--` name packages, such as `tg run .#check -- jq ripgrep` or `tg run .#test -- ./packages/jq.tg.ts`. Arguments that start with `-` are passed to the `tg` subcommand, such as `tg run .#publish -- --dry-run` or `tg run .#test -- --retry jq`. Pass a flag's value with `=`, such as `--remote=name`.

## Artifact provenance

Pass artifacts between processes through command inputs and process outcomes. Keep the original handles when following dependencies. An ID can identify a supplied handle, but knowing an ID does not establish access to the artifact.

Run `tg run .#checkProvenance` to list uses of `with_id`, `withId` and their ancestor variants by file and line. It searches tracked and non-ignored untracked Rust and TypeScript files, including tests, and exits unsuccessfully on any match. During migration, `tg run .#check` warns about matches. Targeted package checks skip the scan.

This is a text search. Review each match in context, including local checkins and test fixtures. Review decoders and paths derived from logs or file contents separately.
