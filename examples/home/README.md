# A Tangram home

Define your tools and settings in [tangram.ts](minimal/tangram.ts). This environment puts Helix on `PATH` and sets your editor.

```ts
export function env() {
    return std.env(helix, { EDITOR: "hx" });
}

export default env;
```

Try it from the repository root.

```sh
tg run --build ./examples/home/minimal -- hx --version
```

Tangram builds the default export, then runs the command after `--` with those settings. You should see the Helix version. Your shell stays unchanged. The first build can take a while.

The same function is available as `#env` for shell integration. To keep using the environment, [activate it in your shell](minimal/#activate-in-your-current-shell), [load it at startup](startup.md) or [switch by directory](project/). After an edit, [reload the active environments](startup.md#reload-after-an-edit).

## Pick an example

Open a directory and follow its README. Each example stands alone. To copy one elsewhere, adjust the `source` paths in `tangram.ts` to point at your [packages checkout](../../packages/).

| Example | What to try |
| --- | --- |
| [Minimal](minimal/) | Run one command, activate an environment or use it at startup. |
| [Project](project/) | Switch tools automatically when you enter a directory. |
| [Rust](rust/) | Use a project toolchain and return to rustup when you leave. |
| [Editor](editor/) | Give Helix its own settings without changing other apps. |
| [XDG](xdg/) | Keep Tealdeer settings in the profile and pages in your home. |
| [Git](git/) | Keep your Git identity and add an alias and pager. |
| [Aliases](aliases/) | Activate and restore native aliases in Bash, Zsh, Fish and Nushell. |
| [Writable home](sandbox/) | Edit disposable dotfiles and run a command from `~/.local/bin`. |
| [Secret](secret/) | Give one command a disposable secret. |
| [Full profile](full/) | Combine tools and dotfiles, and try them on a sample project. |

## Check the examples

From the repository root, run the local tests. [Secret](secret/) has a separate manual check.

```sh
tg check ./examples/home/*/
for example in minimal project rust editor xdg git aliases sandbox full; do
    tg build --local "./examples/home/$example#test" || break
done
```
