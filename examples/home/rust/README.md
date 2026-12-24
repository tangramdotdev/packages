# Use a project Rust toolchain

Keep rustup as your default and use [Tangram's Rust tools](tangram.ts) in this project. From this directory, print the compiler version.

```sh
tg run --build . -- rustc --version
```

## Switch on entry

With [shell integration](../minimal/#activate-in-your-current-shell) loaded, start here in `rust/`. Run each line at a separate Bash prompt. The first line moves to the parent directory.

```bash
cd ..
command -v cargo rustc
tg env directory add "$PWD/rust"
cd rust
command -v cargo rustc
cargo --version
rustc --version
cd ..
command -v cargo rustc
tg env directory remove "$PWD/rust"
```

Compare the paths even if both versions match. Inside `rust/`, both commands should come from Tangram. Leaving restores the original paths. The last line removes the saved registration.

## Compile a crate

From `examples/home`, run `tg build --local ./rust#test`. [The test](test.tg.ts) creates and runs a crate offline in a disposable sandbox.

## If Cargo cannot reach Tangram

For native builds, Cargo's compiler proxy looks for `~/.tangram/socket`. If your server uses a different socket, set `TANGRAM_URL` before you activate the environment. For `/var/lib/tangram/socket`, use `http+unix://%2Fvar%2Flib%2Ftangram%2Fsocket`.
