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
