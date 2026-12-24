# Try a development profile

[This profile](tangram.ts) defines its tools once. Run them in a writable sandbox with the included [dotfiles](home/) and [sample project](home/code/hello/), or use selected settings with your existing home.

## Try the sample project

From this directory, open Bash in a fresh sandbox.

```sh
tg run --sandbox .
```

At the `[dev]` prompt, check the project and print a greeting.

```bash
dev-check
cd code/hello
j hello
```

Expect `Project checks passed` and `Hello from dev (debug)`. Try `e hello.sh` to edit the greeting in Helix. Save and quit with `:wq`, then run `dev-check` again. The [check](home/code/hello/justfile) expects the original greeting.

Type `exit` to leave. To run the check in a fresh home, use `tg run --sandbox . -- dev-check`.

[The default command](tangram.ts) copies the home into the sandbox's temporary directory. [Bash](home/.bashrc) loads the aliases, key bindings and [Starship prompt](home/.config/starship.toml).

## Use the same tools on your machine

From this directory, try one command with `#env`.

```sh
tg run --build .#env -- hx --health
```

The wrapper passes [config.toml](home/.config/helix/config.toml) to `hx --config`. Helix reads language settings from its usual location. Your `XDG_CONFIG_HOME` stays unchanged.

With [shell integration](../minimal/#activate-in-your-current-shell) loaded, run each command at a separate prompt.

```sh
tg env activate
git config --global alias.st
hx --health
tg env deactivate
```

Expect `status --short` and the Helix config path in the Tangram store. [Git](../git/) reads your `~/.gitconfig` before [the profile settings](home/.gitconfig). This combined read-only file replaces any custom global or XDG Git config while active. Deactivate before writing global settings.

The same `#env` works [at startup](../startup.md) and [on directory changes](../project/). To show `[dev]` in an existing Starship prompt, add the `env_var.ENV_NAME` module from [starship.toml](home/.config/starship.toml) to your own theme and include `${env_var.ENV_NAME}` in its format.

For lasting changes, edit [the profile](tangram.ts) or [its dotfiles](home/) in the checkout and [reload](../startup.md#reload-after-an-edit).

## Keep edits between commands

Start a sandbox. Pass its ID and `KEEP_HOME=1` to both commands to reuse the same directory inside it. By default each command creates a fresh home.

```sh
sbx=$(tg -q sandbox create --local --time-to-stop 25m --time-to-live 35m --wait)
tg run --sandbox="$sbx" -e KEEP_HOME=1 . -- git config --global alias.st show
tg run --sandbox="$sbx" -e KEEP_HOME=1 . -- git config alias.st
```

The second command prints `show`. The first command sets up the home. Later commands keep your edits, renames and deletions. Start a fresh sandbox to pick up changed dotfiles.

After saving any work you want to keep, discard the sandbox with `tg sandbox destroy --wait "$sbx"`.

## Save the profile under a tag

Use a path such as `~/dotfiles#env` to [reload edits directly](../startup.md). For a snapshot, choose an unused local tag.

```sh
tg tag put --local home-demo .
tg run --build home-demo#env -- hx --version
tg run --sandbox home-demo -- dev-check
```

The tag keeps the source and dependencies as they were when you saved it. Use `.` for newer edits. To [load this profile at startup](../startup.md), use `home-demo#env` in your startup file. When you no longer need the tag, remove it with `tg tag delete --local home-demo`.

## Check the profile

Run `tg build --local .#test` to check the settings and the sample project in disposable homes. To give one command a secret, see [Secret](../secret/).
