# Add tools when entering a project

[This environment](tangram.ts) adds Just and sets a default build mode. From this directory, run [`just info`](justfile) twice.

```sh
tg run --build . -- just info
BUILD_MODE=release tg run --build . -- just info
```

If `BUILD_MODE` was unset, the first command prints `Building project in debug mode`. The second prints `Building project in release mode`. `tg.Mutation.setIfUnset` keeps a value you have already set.

## Switch on entry

With [shell integration](../minimal/#activate-in-your-current-shell) loaded, register this directory in Bash. Tangram remembers the registration until you remove it. Only register projects you trust. Run each line at a separate prompt.

```bash
tg env directory add "$PWD"
tg env directory list
cd ..
cd project
just info
echo "$ENV_NAME"
cd ..
tg env directory remove "$PWD/project"
```

Inside the directory, the name is `project`. [Your prompt](../settings/#show-the-active-environment-in-your-prompt) can display it. Leaving restores your previous environment, including any [startup tools](../startup.md) set with `--lock`. Run `tg env reload` to pick up edits while inside the project.

## Stack environments

Tangram activates each registered ancestor's `env` in order. To use a different export, give its name after the path, for example `tg env directory add ~/code/backend development`. Use `tg env directory add --no-inherit ~/code/compiler` to start from the host environment and hide earlier entries until you leave.

`tg env` is short for `tg environment`. Both list active environments from bottom to top. Try `tg env --columns reference,locked` or `tg env --json`.

You can also stack environments manually. After removing the registration above, try this from `examples/home/`.

```sh
tg env activate ./minimal#env
tg env activate ./project#env
tg env
tg env deactivate ./minimal#env
just --justfile project/justfile info
tg env deactivate
```

Removing the first entry reapplies the project above it, so Just can still run the project’s `info` command. The last command removes the top entry. Manual activation also accepts `--no-inherit`.
