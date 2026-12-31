# Home examples

Each example stands alone, so you can copy one into your own `tangram.ts`. Run these commands from this directory.

## Run one command

```sh
tg run --build ./minimal -- hx --version
```

## Try a writable home in a sandbox

[The sandbox example](sandbox/tangram.ts) runs a command with a fresh, writable copy of [its files](sandbox/home/). Only the sandbox and its children get this temporary `HOME`. This lets `jq` read `~/.jq` at its usual path and lets `gh` edit its settings for the duration of the session.

```sh
tg run ./sandbox -- jq -n '21 | twice'   # Print 42.
tg run ./sandbox -- bash -ec '
  gh config get editor
  gh config set editor vim
  gh config get editor
'
tg run ./sandbox -- gh config get editor
```

The Bash session prints `hx` and then `vim`. The next sandbox starts at `hx` again. For a lasting change, edit `sandbox/home/.config/gh/config.yml` in the repository.

## Activate an environment

Load the integration in your shell's startup file.

| Shell | Startup file |
| --- | --- |
| Bash | `eval "$(tg shell integration bash)"` |
| Zsh | `eval "$(tg shell integration zsh)"` |
| Fish | `tg shell integration fish \| source` |
| Nushell | `source tangram.nu` |

For Nushell, first run `tg shell integration nu | save -f ($nu.default-config-dir | path join tangram.nu)`.

```sh
tg env activate ./minimal#env
tg env reload
tg env deactivate
```

`tg env reload` picks up edits. To use an environment in every terminal, add `tg env activate --lock ~/dotfiles#env` after the integration.

## Switch by directory

```sh
tg env directory add "$PWD/project"
```

Entering `project` activates its `env`, and leaving restores the previous environment. Undo this with `tg env directory remove "$PWD/project"`.

## Configure an application

Prefer the application's own flag or variable, so that other programs keep their settings.

- [editor](editor/tangram.ts) wraps `hx` to pass `--config`.
- [git](git/tangram.ts) sets `GIT_CONFIG_GLOBAL` to a file that includes your `~/.gitconfig` and adds an alias.

```sh
tg run --build ./editor -- hx --health
tg run --build ./git -- git config --global alias.st
```
