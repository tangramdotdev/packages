import * as ripgrep from "ripgrep" with { source: "./ripgrep.tg.ts" };
import { cargo } from "rust" with { source: "./rust" };

const common = () => ({
	deps: ripgrep.deps,
	features: ["pcre2"],
});

export const source = () => ripgrep.source();

/** Append a comment to the leaf crate when `edit` is not empty. */
const editedSource = async (edit: string) => {
	const source = await ripgrep.source();
	if (edit === "") return source;
	const main = await source.get("crates/core/main.rs").then(tg.File.expect);
	return tg.directory(source, {
		"crates/core/main.rs": tg.file(`${await main.text}\n// ${edit}\n`),
	});
};

export const sandboxPlain = (nonce: string) =>
	cargo.build(common(), {
		source: ripgrep.source(),
		proxy: false,
		timings: true,
		env: { BENCH_NONCE: nonce },
	});

/** `inner` varies every proxied process. `outer` varies only the Cargo process, because the proxy drops variables with the `TGRUSTC_` prefix. */
export const sandboxProxy = (inner: string, outer: string, edit: string) =>
	cargo.build(common(), {
		source: editedSource(edit ?? ""),
		proxy: true,
		captureStderr: true,
		env: { BENCH_NONCE: inner, TGRUSTC_BENCH_OUTER: outer },
	});

export const hostNoProxy = () =>
	cargo.build(common(), { targetDir: true, proxy: false });

export const hostHybrid = () => cargo.build(common(), { targetDir: true });

export const hostHybridNoPassthrough = () =>
	cargo.build(common(), { targetDir: true, passthrough: false });
