# Try Sway on a virtual output

The [Sway package](../../../packages/sway.tg.ts) builds Sway and wlroots from source on Linux. The [example](tangram.ts) passes a file to `sway --config`. Changing it reuses the compiled binaries. Omit `config` to use Sway’s usual config search path.

Run from the repository root. The headless backend and Pixman renderer need no GPU or seat. Sway prints the 1280×800 virtual output through `swaymsg` and exits.

```sh
session=$(tg build --checkout --print string ./examples/home/sway)
runtime=$(mktemp -d)
env -i HOME="$runtime" XDG_RUNTIME_DIR="$runtime" PATH="$PATH" \
  WLR_BACKENDS=headless WLR_RENDERER=pixman "$session" sway
rmdir "$runtime"
```

For a physical display, the host must provide seatd and access to the display and input devices. Vulkan rendering also requires a compatible host driver. This build supports native Wayland clients only.
