# Aliases, history, key bindings and the prompt

From this directory, open a disposable Bash with [the tools](tangram.ts) and [startup file](home/.bashrc).

```sh
tg run .
```

The prompt starts with `[dev]`, the name of the active environment. Try these aliases. You should see the versions of Helix, Just and eza.

```bash
e --version
j --version
tree --version
```

Press **Alt+P** at the empty prompt to recall the last command. Press Enter to run it again. On a Mac, Alt is the Option key. If it types a character such as `π`, set Option to act as Meta in your terminal's settings. Type `exit` to leave the sandbox.

## Keep interactive settings in your shell

The preview passes the file to Bash with `--rcfile`. Activating `#env` on your machine only adds the tools and the environment name. To use them everywhere, follow the [startup instructions](../startup.md) with the path to this directory. Copy the aliases and bindings you want into the same startup file.

| Shell | Startup file |
| --- | --- |
| Bash | [`.bashrc`](home/.bashrc) |
| Zsh | [`.zshrc`](home/.zshrc) |
| Fish | [`.config/fish/config.fish`](home/.config/fish/config.fish) |
| Nushell | [`.config/nushell/config.nu`](home/.config/nushell/config.nu) |

Each file defines `e` for Helix, `j` for Just and `tree` for `eza -T`. Each selects Emacs editing and binds Alt+P to recall history. Bash, Zsh and Nushell set a 10,000-entry limit. Fish uses its usual history. The Bash file also starts Starship for the preview.

## Show the active environment in your prompt

[The environment](tangram.ts) sets `ENV_NAME` to `dev`. Any prompt can read it. If you already use Starship, add this section to your `starship.toml`.

```toml
[env_var.ENV_NAME]
format = '[\[$env_value\]](bold cyan) '
```

Then add `${env_var.ENV_NAME}` to the start of your top-level `format`. If you use the default format, put this line above the first section.

```toml
format = '${env_var.ENV_NAME}$all'
```

With [shell integration](../minimal/#activate-in-your-current-shell) loaded, run each command at a separate prompt.

```sh
tg env activate
tg env deactivate
```

The label appears when you activate the environment. When you deactivate it, the label disappears or shows the earlier name. Try [Project](../project/) to see it change on `cd`.
