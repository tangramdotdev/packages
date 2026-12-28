# Home examples

Each example stands alone, so you can copy one into your own `tangram.ts`. Run these commands from this directory.

## Run one command

```sh
tg run --build ./minimal -- hx --version
```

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

## Keep an application's edits

[gh](gh/tangram.ts) sets `GH_CONFIG_DIR` only for the GitHub CLI. It stores settings in `${XDG_CONFIG_HOME:-$HOME/.config}/tangram/examples/gh`. On first use, the wrapper sets the editor to `hx` if the preference is empty. Later edits survive reloads and reactivation.

```sh
tg env activate ./gh#env
gh config get editor  # hx on first use
gh config set editor vim
tg env reload
gh config get editor  # vim
tg env deactivate
tg env activate ./gh#env
gh config get editor  # vim
tg env deactivate
```

After each deactivation, your usual `gh` reads its original settings. These commands work without a GitHub account.

## Configure an application

Prefer the application's own flag or variable, so that other programs keep their settings.

- [editor](editor/tangram.ts) wraps `hx` to pass `--config`.
- [git](git/tangram.ts) sets `GIT_CONFIG_GLOBAL` to a file that includes your `~/.gitconfig` and adds an alias.

```sh
tg run --build ./editor -- hx --health
tg run --build ./git -- git config --global alias.st
```
