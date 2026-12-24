# Run Helix with Tangram

[This environment](tangram.ts) adds Helix and sets `EDITOR=hx`. From this directory, print the version once.

```sh
tg run --build . -- hx --version
```

`export default env` lets you use `.` as shorthand for `.#env` here. To open Bash with the same tools in a fresh sandbox, run `tg run --sandbox --build . -- bash`. Type `exit` to leave.

## Activate in your current shell

In Bash, load Tangram's integration once with `eval "$(tg shell integration bash)"`. See [startup](../startup.md) for Tab completion and other shells.

```bash
tg env activate
echo "$EDITOR"
tg env
```

You should see `hx` and the active environment. With no argument, `tg env activate` uses `.#env`. Repeating it reloads that entry in place. Keep it active for the next step.

## Edit and reload

Add `VISUAL` to the return line in `tangram.ts` and save.

```ts
return std.env(helix, { EDITOR: "hx", VISUAL: "hx" });
```

```bash
tg env reload
echo "$VISUAL"
tg env deactivate
```

Expect `hx`. Deactivation restores your previous environment. If you loaded a tag at startup, [update the tag before reloading](../startup.md#update-the-tag).

To use the environment automatically, [add it to your startup file](../startup.md) or [register a project directory](../project/).
