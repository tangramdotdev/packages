# Use your profile in every terminal

A path is enough. These examples assume your `tangram.ts` is in `~/dotfiles`. Substitute your own checkout, such as `~/code/packages/examples/home/minimal`.

```sh
tg run --build ~/dotfiles#env -- hx --version
```

With a path, new terminals use the latest files. After an edit, run `tg env reload` in any open terminal, from any directory. A [local tag](#optional-saved-snapshot) lets you choose when to pick up changes.

Add the lines for your shell to its startup file after `tg` is on `PATH` and before your prompt starts. Load `tg shell integration` once so Tangram can update your current shell. The activation line makes the profile your base environment. `--lock` prevents accidental deactivation.

`tg shell completion` optionally adds Tab completion for `tg` and `tangram`. To try it, open a new terminal, type `tg env dir` and press **Tab**. You should see `tg env directory`.

To include [aliases](aliases/), source the hook for your shell after the integration and before activation.

## Bash

Add to the interactive part of `~/.bashrc`.

```bash
eval "$(tg shell integration bash)"
eval "$(tg shell completion bash)"
tg env activate --lock ~/dotfiles#env
```

If you use a login shell, make sure your Bash login file loads `~/.bashrc`.

## Zsh

Add to `~/.zshrc`. If your setup already runs `compinit`, skip the first line and put the rest after it.

```zsh
autoload -Uz compinit && compinit
eval "$(tg shell integration zsh)"
eval "$(tg shell completion zsh)"
tg env activate --lock ~/dotfiles#env
```

If you set `extendedglob`, Zsh treats `#` as a pattern. Write `"$HOME/dotfiles#env"` with the quotes instead.

## Fish

Add to `~/.config/fish/config.fish`.

```fish
if status is-interactive
    tg shell integration fish | source
    tg shell completion fish | source
    tg env activate --lock ~/dotfiles#env
end
```

## Nushell

At a Nushell prompt, save the integration and completion files. Repeat these commands after upgrading Tangram.

```nu
tg shell integration nu | save -f ($nu.default-config-dir | path join "tangram.nu")
tg shell completion nu | save -f ($nu.default-config-dir | path join "tg-completions.nu")
```

Add these lines to `config.nu`. Run `$nu.config-path` to find it.

```nu
source tangram.nu
use tg-completions.nu *
tg env activate --lock ~/dotfiles#env
```

## Reload after an edit

Open a new terminal. Run `hx --version` and `tg env --columns reference,locked`. You should see Helix and a locked entry for your checkout.

In the [minimal example](minimal/), edit the return line in `tangram.ts` and save it.

```ts
return std.env(helix, { EDITOR: "hx", ENV_NAME: "home" });
```

From any directory in that terminal, run both commands.

```sh
tg env reload
printenv ENV_NAME
```

Expect `home`. If a [project](project/) overrides the name, leave it to see the base value. Remove the setting and reload again to undo the edit.

Reload rebuilds the stack from bottom to top, removes stale settings and keeps manual additions to `PATH`. If a build fails, your running environment stays unchanged. Fix the edit and reload again. Reopen tools such as Helix to pick up their new settings.

## Optional saved snapshot

To keep a known version while editing, choose an unused local tag. From the directory containing your `tangram.ts`, save the source and its dependencies and check that Helix runs.

```sh
tg tag put --local my-home .
tg run --build my-home#env -- hx --version
```

Replace the activation line in your startup file with this one and open a new terminal.

```sh
tg env activate --lock my-home#env
```

### Update the tag

When using a tag, check your edits in the checkout first. After adding `ENV_NAME` as above, this should print `home`.

```sh
tg run --build .#env -- printenv ENV_NAME
```

Update your tag from that directory. Use `--force` only on the tag you created above.

```sh
tg tag put --local --force my-home .
```

New terminals now use the updated tag. In each open terminal, run `tg env reload` from any directory. A reload alone reads the saved snapshot.

## Stop loading the profile

Remove the activation line from your startup file. Keep the integration for manual activation and directory switching. In an open terminal, run `tg env deactivate --force ~/dotfiles#env` or `tg env deactivate --force my-home#env`, matching the reference you used.

If you no longer need the tag, remove it with `tg tag delete --local my-home`. Your checkout stays in place.
