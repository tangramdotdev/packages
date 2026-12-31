# Home examples

Run these commands from this directory. Start with [minimal](minimal/tangram.ts) to try the CLI or jump to [dotfiles](dotfiles/tangram.ts) for a personal environment that combines tools, settings and shell aliases.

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

For Nushell, save the output of `tg shell integration nu` in a file and use its path in the `source` line. Nushell needs to know the path when it parses the line.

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

Entering [project](project/tangram.ts) activates its `env`, and leaving restores the previous environment. Undo this with `tg env directory remove "$PWD/project"`.

## Override a shell alias

The [aliases example](aliases/tangram.ts) pairs `eza` with `home.aliases({ ll: "eza -l" })`. The personal environment uses `home.shell("bash")` to supply only the Bash hook. Source it once at startup. The project overrides only `ll` with `eza -la` to show hidden files.

Try this in a fresh Bash 5.1+ session with the integration above. Run each command at a separate prompt so the hook can apply changes. From this directory, `../..` is the repository root.

```bash
alias ll='echo original'
tg env activate --lock ./aliases#env && source "$TG_HOME_BASH"
ll ../..               # List the visible files.
tg env activate ./aliases#project
ll ../..               # Include .gitignore and other hidden files.
tg env reload
ll ../..               # Keep the project alias.
tg env deactivate
ll ../..               # Use the personal alias again.
tg env deactivate --force
ll                     # Print "original".
```

To try automatic switching, run these commands in place of the manual project activation, reload and deactivation above.

```bash
tg env directory add "$PWD/aliases" project
cd aliases
ll ../../..            # Include hidden files.
cd ..
ll ../..               # Use the personal alias again.
tg env directory remove "$PWD/aliases"
```

For daily use, copy the personal `env` into your dotfiles and use these two lines in `~/.bashrc`.

```bash
eval "$(tg shell integration bash)"
tg env activate --lock ~/dotfiles#env && source "$TG_HOME_BASH"
```

For another shell, change the selection in your personal environment and source the matching hook after activation. If you use several shells, include one `home.shell(...)` call per shell in `std.env`. Projects only need `home.aliases(...)`.

| Shell | Personal environment | After activation |
| --- | --- | --- |
| Bash | `home.shell("bash")` | `source "$TG_HOME_BASH"` |
| Zsh | `home.shell("zsh")` | `source "$TG_HOME_ZSH"` |
| Fish | `home.shell("fish")` | `source "$TG_HOME_FISH"` |
| Nushell | `home.shell("nu")` | Use the literal path printed by `$env.TG_HOME_NU` in your `source` line. |

Nushell needs the path when it parses `source`. If you work from a checkout, you can omit `home.shell("nu")` and run `source ../../packages/home/aliases.nu` from this directory. Use the absolute path to [the hook](../../packages/home/aliases.nu) in your startup file.

Only activate or register environments you trust. Alias names start with a lowercase letter and contain lowercase letters, digits or underscores. The names `tg` and `tangram` are reserved. Use a command with simple arguments, without shell expressions.

## Define a personal profile

Git and Helix take a single file, supplied as text or an imported file. GitHub CLI takes a directory, supplied as a map of filenames to contents or an imported directory. This small version of the [personal profile](dotfiles/tangram.ts) shares one editor choice between GitHub CLI and the shell.

```ts
import gh from "gh" with { source: "../../../packages/gh.tg.ts" };
import git from "git" with { source: "../../../packages/git.tg.ts" };
import helix from "helix" with { source: "../../../packages/helix.tg.ts" };
import * as std from "std" with { source: "../../../packages/std" };
import gitConfig from "./gitconfig" with { type: "file" };

export function env() {
	const editor = "hx";
	return std.env(
		gh({ config: { "config.yml": `editor: ${editor}\n` } }),
		git({ config: gitConfig }),
		helix({ config: '[editor]\nline-number = "relative"\n' }),
		{ EDITOR: editor },
	);
}
```

The [complete example](dotfiles/tangram.ts) configures five programs and adds the alias hook and `eza`.

The only config files it imports are the [Git aliases](dotfiles/gitconfig) and [prompt format](dotfiles/starship.toml). Keep credentials and private state outside the profile. Every program on your `PATH` can still read files you can access.

Activating the profile preserves `HOME` for the shell and its children. The package never installs or edits files there. Programs can still write their own history or state.

| Program | How the config applies |
| --- | --- |
| [Git](../../packages/git.tg.ts) | The example file includes `~/.config/git/config` and `~/.gitconfig` before the managed aliases. An explicit `GIT_CONFIG_GLOBAL` selects a different file. Repository settings and `git -c` still take precedence. |
| [Helix](../../packages/helix.tg.ts) | Helix uses the last selected file as its `--config`. Language settings and the runtime keep their usual lookup paths. |
| [Bat](../../packages/bat.tg.ts) | `bat` uses numbered lines. A caller's `BAT_CONFIG_PATH` takes precedence. |
| [GitHub CLI](../../packages/gh.tg.ts) | `gh` gets a read-only `GH_CONFIG_DIR` with just `config.yml`. It skips your usual `hosts.yml`. Deactivate before managing accounts or editing settings with `gh`. |
| [Starship](../../packages/starship.tg.ts) | `starship prompt` previews the environment name. The example leaves shell initialization to you. An explicit `STARSHIP_CONFIG` takes precedence. Starship uses its usual cache unless you set `STARSHIP_CACHE`. |

## Override preferences in a project

The personal environment and the [project](dotfiles/tangram.ts) each wrap the same original builds of Git and Helix. The project packages come first on `PATH`. Popping the project restores the personal packages. Other programs keep their personal settings throughout.

The project appends one Git alias to the personal file, so `lg` survives when `st` changes. Helix gets a fresh config with absolute line numbers. Each editor receives just one `--config` flag.

```ts
export function project() {
	return std.env(
		aliases({ ll: "eza -la" }),
		git({ config: tg.file(gitConfig, "\n[alias]\n\tst = status\n") }),
		helix({ config: helixConfig("absolute") }),
		{ ENV_NAME: "project" },
	);
}
```

Try the complete example in Bash with the integration loaded. Edit the files in the repository and reload to apply changes. To undo an edit, revert the file and reload again.

```bash
tg env activate --lock ./dotfiles#env && source "$TG_HOME_BASH"
git config alias.st     # Print "status --short".
gh config get editor    # Print "hx".
hx --health             # Show the selected config file.
bat ./dotfiles/gitconfig
starship prompt         # Preview the personal prompt.
tg env activate ./dotfiles#project
git config alias.st     # Print "status".
git config alias.lg     # Print "log --oneline".
hx --health             # Show the project config file.
# Edit lg in dotfiles/gitconfig while the project is active.
tg env reload
git config alias.lg     # Show the edited personal alias.
git config alias.st     # Keep the project alias.
alias ll                # Show "eza -la".
starship prompt         # Preview the project prompt.
tg env deactivate
git config alias.st     # Print "status --short".
hx --health             # Show the personal config file again.
alias ll                # Show "eza -l".
tg env deactivate --force
```

Use `git config --show-origin --get-all alias.st` to inspect the order. The includes are ordinary Git directives in [gitconfig](dotfiles/gitconfig). Edit them if your global config lives elsewhere, for example under a custom `XDG_CONFIG_HOME`. Edit the repository files and reload for lasting changes.

If an imported file is missing, correct the import and run `tg env reload` again. Each program checks its own configuration syntax when it runs.

## Configure an application

**Keep settings specific to the program.** Prefer a command-line flag, an application-specific environment variable or a project file. Even inside a wrapper, changing `HOME` or `XDG_CONFIG_HOME` changes where unrelated child processes look for settings. Reserve those overrides for environments that intentionally manage the whole home.

The [editor example](editor/tangram.ts) pairs Helix with [config.toml](editor/config.toml). Use `std.env(helix)` for the default editor or `std.env(helix({ config }))` to pass a file to `hx --config`.

```ts
import helix from "helix" with { source: "../../../packages/helix.tg.ts" };
import * as std from "std" with { source: "../../../packages/std" };
import config from "./config.toml" with { type: "file" };

export function env() {
	return std.env(helix({ config }), { EDITOR: "hx" });
}
```

The [Git example](git/tangram.ts) uses the same pattern. Git takes its [alias file](git/gitconfig) through `GIT_CONFIG_GLOBAL`. The wrapper sets the variable for Git and its children. The rest of your shell keeps its usual environment.

Git and Helix both expose `self` as their default export. Pass `config` alongside the usual build options. Each package applies the file to the finished executable, so changing only the config reuses the build. Omit `config` to keep the program's normal lookup behavior.

### Edit Tangram TypeScript

Start Helix in the example directory so it finds the project's [.helix/languages.toml](editor/.helix/languages.toml). That file selects the TypeScript grammar and `tg lsp` for `tangram.ts` and `*.tg.ts`. The [tangram export](editor/tangram.ts) passes the editor preferences through `--config` and reuses the packaged TypeScript queries through `HELIX_RUNTIME`. Git and other commands launched from Helix keep their usual config paths.

```sh
cd editor
tg env activate .#tangram
hx --health tangram-typescript
hx tangram.ts
tg env deactivate
cd ..
```

Use `:lang` to check that Helix selected `tangram-typescript`. Saving formats the buffer through `tg lsp`. Helix 25.07.1 does not request inline diagnostics. Run `:sh tg check .` to see any errors in the editor.

### Check the configuration

Look for the selected file in the Helix health report. The Git command prints `status --short`.

```sh
tg run --build ./editor -- hx --health
tg run --build ./git -- git config --global --includes alias.st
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

## Open Firefox windows on Linux

The [Firefox example](firefox/tangram.ts) adds `browse` alongside `firefox`. The project changes `browse` to open private windows. Both layers use the same [Firefox package](../../packages/firefox.tg.ts).

Tangram builds FreeType, libpng, and Pixman from source. The launcher adds them to `LD_LIBRARY_PATH` for Firefox and its children only. Mozilla supplies the browser, and the host still provides GTK and other desktop libraries.

Try it in Bash with shell integration and a fresh profile. Run each command at a separate prompt.

```bash
profile=$(mktemp -d)
tg env activate ./firefox#env
browse about:blank --profile "$profile" &
tg env activate ./firefox#project
browse about:blank --profile "$profile"
tg env deactivate
browse about:blank --profile "$profile"
tg env deactivate
```

Existing windows keep their mode. Firefox owns the writable profile outside the Tangram store. Quit Firefox before discarding the temporary directory.
