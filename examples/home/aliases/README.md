# Activate aliases in your shell

[This environment](tangram.ts) gives you `e` for Helix, `j` for Just and `tree` for `eza -T`. Define them alongside the tools in `std.env`.

```ts
home.aliases({
    e: "hx",
    j: "just",
    tree: "eza -T",
})
```

## Set up your shell once

Load [Tangram’s shell integration](../startup.md) and add the line for your shell immediately after it. Adjust `~/code/packages` to match your checkout. You can skip the startup guide’s `tg env activate --lock` line for this example.

| Shell | Add to your startup file |
| --- | --- |
| Bash 5.1+ | `source ~/code/packages/packages/home/aliases.bash` |
| Zsh | `source ~/code/packages/packages/home/aliases.zsh` |
| Fish | `source ~/code/packages/packages/home/aliases.fish` |
| Nushell | `source ~/code/packages/packages/home/aliases.nu` |

Open a new terminal. The [home package](../../../packages/home/) also lets you bundle the hook with a shell executable.

## Try it

From this directory, enter each line at a separate prompt.

```sh
tg env activate
e --version
j --version
tree --version
```

Expect the Helix, Just and eza versions. In [tangram.ts](tangram.ts), change `tree: "eza -T"` to `tree: "eza -T -l"` and save.

```sh
tg env reload
tree .
tg env deactivate
```

The tree now includes file sizes and permissions. Deactivation restores your previous aliases. If you already had a `tree` command, it works as before.

The same aliases work [at startup](../startup.md) and [on directory changes](../project/). A project can override just `e` and keep `j` and `tree` from your base environment.
