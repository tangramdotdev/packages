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

## Configure an application

Prefer the application's own flag or variable, so that other programs keep their settings.

- [editor](editor/tangram.ts) wraps `hx` to pass `--config`.
- [git](git/tangram.ts) sets `GIT_CONFIG_GLOBAL` to a file that includes your `~/.gitconfig` and adds an alias.

```sh
tg run --build ./editor -- hx --health
tg run --build ./git -- git config --global alias.st
```

## Sign commits and tags

The [launcher](agents/with-agents.sh) points GnuPG at this terminal and reuses your SSH agent or GCR socket. If neither works, it starts an empty agent with `ssh-agent -T`. Only give trusted commands agent access.

```sh
tg run ./agents#testSigning  # Use disposable keys.
tg run --build ./agents -- with-agents
```

In the new shell, use `tg env activate ./agents#project` to [enable signing](agents/gitconfig) and `tg env deactivate` to restore your usual settings.

## Use GitHub CLI for Git over HTTPS

The [Git config](credentials/gitconfig) uses your existing `gh` login for GitHub HTTPS. Other hosts keep their usual helpers.

```sh
tg build ./credentials#test  # Test offline with dummy credentials.
tg env activate ./credentials#env
git config --get credential.https://github.com.helper
tg env deactivate
```
