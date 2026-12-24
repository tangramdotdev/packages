# Home

Add native aliases to a Tangram environment. See the [working example](../../examples/home/aliases/) for setup, activation and reload.

```ts
export function env() {
    return std.env(helix, just, eza, home.aliases({
        e: "hx",
        j: "just",
        tree: "eza -T",
    }));
}

export default env;
```

Use lowercase names starting with a letter, followed by letters, digits or underscores. `tg` and `tangram` are reserved. Give each alias a command and optional space-separated arguments. Keep quoting, pipes and other shell syntax in your startup file. You can still pass quoted arguments when invoking an alias.

[Each name](tangram.ts) gets its own environment variable, such as `TG_HOME_ALIAS_tree`. Tangram handles stacking, overrides and restoration. Once per environment change, the shell hook restores the aliases it replaced and applies the current definitions before the next prompt. Only activate environments you trust.

## Choose how to load the hook

For an existing shell, [source one file](../../examples/home/aliases/#set-up-your-shell-once) after `tg shell integration`. To get the four files without keeping a checkout, run `tg build --checkout ./packages/home` from the packages repository and use the printed path.

To supply your own shell and startup file, wrap the executable instead. Include Tangram’s shell integration in the startup file for interactive activation.

```ts
import bash from "bash" with { source: "../bash.tg.ts" };
import * as home from "home" with { source: "../home" };
import rc from "./bashrc" with { type: "file" };

export async function shell() {
    const pkg = await tg.build(bash);
    const executable = tg.File.expect(await pkg.get("bin/bash"));
    return home.bash(executable, rc);
}
```

Adjust the import paths to your checkout. Each wrapper takes a shell executable and a startup file, runs the startup file and loads the matching hook.

| Wrapper | Startup behavior |
| --- | --- |
| `home.bash` | Passes `--rcfile` to Bash 5.1 or newer. |
| `home.zsh` | Uses a private `.zshrc` through `ZDOTDIR` and unsets it at startup. |
| `home.fish` | Runs `--init-command` after the usual Fish configuration. |
| `home.nu` | Passes `--config` to Nushell. |

## Test

From the repository root, run `tg run .#test -- home` for the package and `tg build ./examples/home/aliases#test` for the example.

Run `python3 packages/home/test.py` with `pexpect`, the four shells and a running local Tangram server. Set `TANGRAM_DIRECTORY` if the server uses a directory other than `~/.tangram`. The test uses temporary homes and a separate client configuration for each shell.
