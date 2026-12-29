import * as bootstrap from "../bootstrap.tg.ts";
import * as elf from "../file/elf.tg.ts";
import * as macho from "../file/macho.tg.ts";
import * as gnu from "../sdk/gnu.tg.ts";
import * as llvm from "../sdk/llvm.tg.ts";
import * as std from "../tangram.ts";
import * as wrapWorkspace from "./workspace.tg.ts";
import source from "../packages/wrapper";
import workspaceSrc from "../" with { type: "directory" };
import auxvSource from "./test/auxv.c" with { type: "file" };
import dependencySource from "./test/libdependency.c" with { type: "file" };
import innerSource from "./test/inner.c" with { type: "file" };
import outerSource from "./test/outer.c" with { type: "file" };
import storeDirSource from "./test/store_dir.c" with { type: "file" };

type WorkspaceArg = {
	host?: string;
	target?: string;
	release?: boolean;
	source?: tg.Directory;
	verbose?: boolean;
};

type BuildArg = {
	host?: string;
	release?: boolean;
	source: tg.Directory;
	target?: string;
	verbose?: boolean;
};

export async function build(unresolved: tg.Unresolved<BuildArg>) {
	const arg = await tg.resolve(unresolved);
	const release = arg.release ?? true;
	let host_ = arg.host ?? std.triple.host();
	const host = standardizeTriple(host_);
	let target_ = arg.target ?? host;
	const target = standardizeTriple(target_);
	const system = std.triple.archAndOs(host);
	const hostOs = std.triple.os(system);
	let verbose = arg.verbose;

	const isCross =
		std.triple.arch(host_) !== std.triple.arch(target_) ||
		std.triple.os(host_) !== std.triple.os(target_);
	let prefix = ``;
	let suffix = tg``;
	if (hostOs === "linux" && isCross) {
		prefix = `${target}-`;
	}

	// Get the appropriate toolchain directory.
	// You need a build toolchian AND a host toolchain. These may be the same.
	let buildToolchain = undefined;
	let hostToolchain = undefined;
	if (hostOs === "linux") {
		if (!isCross) {
			buildToolchain = await bootstrap.sdk.env(host_);
			host_ = bootstrap.toolchainTriple(host_);
			target_ = host_;
		} else {
			buildToolchain = await bootstrap.sdk.env(host_);
			hostToolchain = await tg
				.build(gnu.toolchain, { host: system, target })
				.named("gnu toolchain");
		}
	} else {
		if (isCross && std.triple.os(target) === "linux") {
			buildToolchain = await bootstrap.sdk.env(host_);
			hostToolchain = await tg
				.build(llvm.toolchain, { host, target })
				.named("llvm toolchain")
				.then(tg.Directory.expect);
			const { directory: targetDirectory } = await std.sdk.toolchainComponents({
				env: await std.env.compose(hostToolchain),
				host: host_,
			});
			suffix = tg.Template
				.raw` -target ${target} -fuse-ld=lld --sysroot ${targetDirectory}/${target}/sysroot`;
		} else {
			buildToolchain = await bootstrap.sdk.env(host_);
		}
	}
	let env: tg.Args<std.env.Arg> = [
		buildToolchain,
		hostToolchain ?? null,
		{
			[`AR_${tripleToEnvVar(target)}`]: `${prefix}ar`,
			[`CC_${tripleToEnvVar(target)}`]: tg`${prefix}cc${suffix}`,
			[`LD_${tripleToEnvVar(target)}`]: tg`${prefix}ld${suffix}`,
		},
	];

	// Compile the wrapper binary.
	const os = std.triple.os(target_);
	const releaseArgs = release ? ["-Os"] : [];
	const verboseArgs = verbose ? ["-v"] : [];

	let osArgs: string[] = [];
	if (os === "linux") {
		osArgs = ["-nostdlib", "-static-pie"];
		if (hostOs === "linux") {
			osArgs.push("-nolibc", "-fno-tree-loop-distribute-patterns");
		}
	}
	if (os === "darwin") {
		// The manifest is stored immediately before the code signature.
		osArgs = ["-target", target, "-Wl,-adhoc_codesign"];
		env.push({
			MACOSX_DEPLOYMENT_TARGET: std.sdk.macOsDeploymentTarget,
			SDKROOT: tg`${bootstrap.macOsSdk(undefined, host_)}/MacOSX.sdk`,
		});
	}

	const cc = tg`$CC_${tripleToEnvVar(target)}`;
	const wrapperFlags = [
		"-fno-asynchronous-unwind-tables",
		"-fno-stack-protector",
		"-ffreestanding",
		"-Werror",
		"-fPIC",
		...releaseArgs,
		...verboseArgs,
		...osArgs,
	];
	let buildPhase = tg`
		set +x

		# Create output directory.
		mkdir ${tg.output}

		# Compile the wrapper.
		${cc} ${source}/src/wrapper.c \
					-I${source}/include \
					-o ${tg.output}/wrapper.exe \
					${wrapperFlags.join(" ")}
		if [ ! -e ${tg.output}/wrapper.exe ] ; then
			echo "compile step failed"
			exit 1
		fi
		echo "built wrapper.exe"
	`;

	let bin = std.phases
		.run({
			utils: "bootstrap",
			env: std.env.compose(...env),
			phases: { build: buildPhase },
			host: system,
			network: false,
			processName: "compile wrapper",
		})
		.then(tg.Directory.expect);
	return tg.directory({ bin });
}

export async function testDarwin() {
	const host = std.triple.host();
	if (std.triple.os(host) !== "darwin") {
		console.log("skipped wrap/wrapper.tg.ts#testDarwin: requires Darwin");
		return null;
	}
	for (const arch of ["aarch64", "x86_64"]) {
		const target = `${arch}-apple-darwin`;
		const output = await tg.build(build, { host, target, source });
		const executable = await output.get("bin/wrapper.exe").then(tg.File.expect);
		const metadata = await std.file.executableMetadata(executable);
		tg.assert(metadata.format === "mach-o");
		tg.assert(metadata.arches.length === 1 && metadata.arches[0] === arch);
		const parsed = await macho.parse(executable);
		tg.assert(!("files" in parsed));
		// The manifest reader requires an LC_CODE_SIGNATURE load command.
		tg.assert(parsed.loadCommands.some((command) => command.cmd === 0x1d));
	}
	return true;
}

/** Select the same target for the C wrapper and the Rust workspace. */
export function standardizeTriple(triple: string): string {
	const components = std.triple.components(triple);
	const os = components.os;

	if (os === "darwin") {
		return std.triple.create({
			...components,
			vendor: "apple",
		});
	} else if (os === "linux") {
		// Use the unversioned musl target even when the SDK requests a specific glibc version.
		return std.triple.create({
			arch: components.arch,
			environment: "musl",
			os,
			vendor: "unknown",
		});
	} else {
		return tg.unreachable();
	}
}

export function testVersionedGlibcTarget() {
	for (const arch of ["aarch64", "x86_64"]) {
		const target = `${arch}-unknown-linux-gnu2.37`;
		tg.assert(
			standardizeTriple(target) === `${arch}-unknown-linux-musl`,
			`the wrapper for ${target} must use the unversioned musl target`,
		);
	}

	return true;
}

export async function workspace(arg?: WorkspaceArg) {
	const arg_ = arg ?? {};
	const {
		target: target_,
		host: host_,
		release = true,
		source: source_,
		verbose = false,
	} = await tg.resolve(arg_);
	const host = host_ ?? std.triple.host();

	// Ensure we're only building for Linux.
	const target = target_ ?? host;

	// Get the source.
	const source: tg.Directory = source_ ? source_ : workspaceSrc;
	return build({
		host,
		verbose,
		target,
		source,
		release,
	}).then(tg.Directory.expect);
}

function tripleToEnvVar(triple: string, upcase?: boolean) {
	const allCaps = upcase ?? false;
	let result = triple.replace(/-/g, "_");
	if (allCaps) {
		result = result.toUpperCase();
	}
	return result;
}

export async function test() {
	// Detect the host triple.
	const host = std.triple.host();

	// Determine the target triple with differing architecture from the host.
	const hostArch = std.triple.arch(host);
	tg.assert(hostArch);

	// const buildToolchain = await bootstrap.sdk.env(host);
	return workspace({ host, release: true });
}

const PT_LOAD = 1;
const PT_INTERP = 3;
const ET_EXEC = 2;
const ET_DYN = 3;
const SHT_RELA = 4;
const SHT_REL = 9;
const SHT_RELR = 19;
const SHF_WRITE = 0x1;

type ProgramHeader = elf.File["programHeaders"][number];
type SectionHeader = elf.File["sectionHeaders"][number];

const loadableSegments = (parsed: elf.File) =>
	parsed.programHeaders.filter(
		(programHeader) => programHeader.p_type === PT_LOAD,
	);

const segmentFileEnd = (segment: ProgramHeader) =>
	Number(segment.p_offset) + Number(segment.p_filesz);

const segmentBias = (segment: ProgramHeader) =>
	Number(segment.p_vaddr) - Number(segment.p_offset);

const containingSegment = (parsed: elf.File, address: number, what: string) => {
	const segment = loadableSegments(parsed).find(
		(candidate) =>
			address >= Number(candidate.p_vaddr) &&
			address < Number(candidate.p_vaddr) + Number(candidate.p_filesz),
	);
	tg.assert(segment !== undefined, `expected ${what} in a file-backed PT_LOAD`);
	return segment;
};

const sizedSections = (
	parsed: elf.File,
	predicate: (section: SectionHeader) => boolean,
) =>
	parsed.sectionHeaders.filter(
		(section) => Number(section.sh_size) > 0 && predicate(section),
	);

const relocationSections = (parsed: elf.File) =>
	sizedSections(parsed, (section) =>
		[SHT_REL, SHT_RELA, SHT_RELR].includes(section.sh_type),
	);

const lastLoadableSegment = (parsed: elf.File) => {
	const segments = loadableSegments(parsed);
	const last = segments.reduce<ProgramHeader | undefined>(
		(current, segment) =>
			current === undefined || segmentFileEnd(segment) > segmentFileEnd(current)
				? segment
				: current,
		undefined,
	);
	tg.assert(last !== undefined, "expected a loadable segment");
	return last;
};

export async function testCompile() {
	const toolchain = std.bootstrap.sdk();
	const source = tg.directory({
		"main.c": tg.file(`
			#include <stdio.h>
			extern char** environ;
			int main(int argc, const char** argv) {
				for (int i = 0; i < 2; i++) {
					const char* var = i ? "envp" : "argv";
					const char** s = i ? (const char**)environ : argv;
					int j = 0;
					for (; *s; s++, j++) {
						printf("%s[%d] = %s\\n", var, j, *s);
					}
				}
				return 0;
			}
		`),
	});
	return std
		.run(std.shBootstrap`
		gcc ${source}/main.c -o ${tg.output}
	`)
		.env(toolchain, {
			TANGRAM_WRAPPER_TRACING: "true",
			TANGRAM_LINKER_TRACING: "tangram_ld_proxy=trace",
		})
		.then(tg.File.expect);
}

export async function testWrapperPositionIndependent() {
	const host = std.triple.host();
	if (std.triple.os(host) !== "linux") {
		console.log(
			"skipped wrap/wrapper.tg.ts#testWrapperPositionIndependent: requires Linux",
		);
		return null;
	}
	const output = await workspace({ host, release: true });
	const wrapper = await output.get("bin/wrapper.exe").then(tg.File.expect);
	const parsed = await elf.parse(wrapper);
	tg.assert(
		parsed.header.e_type === ET_DYN,
		"expected the wrapper to be ET_DYN",
	);
	containingSegment(
		parsed,
		Number(parsed.header.e_entry),
		"the wrapper entry point",
	);
	tg.assert(
		relocationSections(parsed).length === 0,
		"expected the wrapper to have no relocations",
	);
	// The static wrapper does not update its dynamic metadata or GOT.
	const exempt = [".dynamic", ".got", ".got.plt"];
	const writable = sizedSections(
		parsed,
		(section) =>
			(Number(section.sh_flags) & SHF_WRITE) !== 0 &&
			!exempt.includes(section.sh_name),
	);
	tg.assert(
		writable.length === 0,
		`expected the wrapper to have nothing it would write to, found ${writable
			.map((section) => section.sh_name)
			.join(", ")}`,
	);
	return true;
}

export async function testStatic() {
	if (std.triple.os(std.triple.host()) !== "linux") {
		console.log("skipped wrap/wrapper.tg.ts#testStatic: requires Linux");
		return null;
	}
	// Use the bootstrap musl compiler for both the export and the embedded wrapper.
	const host = bootstrap.toolchainTriple();
	const { args } = await std.sdk.unwrapped({ target: host });
	const source = tg.file`
		#include <stdio.h>
		int main(void) { puts("hello, world!"); }
	`;
	const toolchain = await bootstrap.sdk();
	for (const [flags, type] of [
		["-static -no-pie", ET_EXEC],
		["-static-pie -fPIE", ET_DYN],
	] as const) {
		const directory = await std
			.run(std.shBootstrap`
				mkdir ${tg.output}
				gcc -dumpmachine | grep -q linux-musl
				gcc ${flags} -x c ${source} -o ${tg.output}/wrapped
				TANGRAM_LINKER_EMBED_WRAPPER=false gcc ${flags} ${tg.Template.join(" ", ...args)} -x c ${source} -o ${tg.output}/raw
			`)
			.env(toolchain)
			.then(tg.Directory.expect);
		const wrapped = await directory.get("wrapped").then(tg.File.expect);
		const raw = await std.unwrap(
			directory.get("raw").then(tg.File.expect),
			host,
		);
		const manifest = await std.wrap.Manifest.read(wrapped);
		tg.assert(manifest?.executable.kind === "address" && !manifest.interpreter);
		tg.assert(!(await std.wrap.Manifest.read(raw)));
		tg.assert(Object.keys(await raw.dependencies).length === 0);

		for (const file of [raw, wrapped]) {
			const parsed = await elf.parse(file);
			tg.assert(
				parsed.header.e_type === type,
				`unexpected ELF type for ${flags}`,
			);
			const metadata = await elf.elfExecutableMetadata(file);
			tg.assert(!metadata.interpreter, `unexpected PT_INTERP for ${flags}`);
			tg.assert(!metadata.needed?.length, `unexpected DT_NEEDED for ${flags}`);
			if (file === wrapped && type === ET_EXEC) {
				await checkStaticLayout(file, parsed);
			}
			const output = await std
				.run(std.shBootstrap`${file} > ${tg.output}`)
				.then(tg.File.expect);
			tg.assert((await output.text) === "hello, world!\n");
		}
	}
	return true;
}

async function checkStaticLayout(executable: tg.File, parsed: elf.File) {
	const loads = loadableSegments(parsed);
	for (let index = 1; index < loads.length; index++) {
		tg.assert(
			Number(loads[index - 1]!.p_vaddr) <= Number(loads[index]!.p_vaddr),
			"expected PT_LOAD entries in ascending p_vaddr order",
		);
	}

	const phoff = Number(parsed.header.e_phoff);
	const phend = phoff + parsed.header.e_phnum * parsed.header.e_phentsize;
	const stub = loads.find(
		(segment) =>
			Number(segment.p_offset) <= phoff &&
			Number(segment.p_offset) + Number(segment.p_filesz) >= phend,
	);
	tg.assert(stub !== undefined, "expected e_phoff inside the stub PT_LOAD");

	// Preserve the load bias used by legacy AT_PHDR calculation.
	tg.assert(
		segmentBias(stub) === segmentBias(loads[0]!),
		"expected the stub segment at the same address-to-offset distance as the image",
	);

	const copiedHeaderOffset = phoff - parsed.header.e_ehsize;
	tg.assert(
		copiedHeaderOffset === Number(stub.p_offset),
		"expected the copied ELF header immediately before the program header table",
	);
	const [header, copiedHeader] = await Promise.all([
		executable.read({ position: 0, length: parsed.header.e_ehsize }),
		executable.read({
			position: copiedHeaderOffset,
			length: parsed.header.e_ehsize,
		}),
	]);
	tg.assert(
		header.every((byte, index) => byte === copiedHeader[index]),
		"copied ELF header does not match the patched ELF header",
	);
	const wrapperSection = parsed.sectionHeaders.find(
		(section) => section.sh_name === ".text.tg-wrapper",
	);
	const manifestSection = parsed.sectionHeaders.find(
		(section) => section.sh_name === ".note.tg-manifest",
	);
	tg.assert(wrapperSection !== undefined, "expected wrapper section");
	tg.assert(manifestSection !== undefined, "expected manifest section");
	const stubEnd = Number(stub.p_offset) + Number(stub.p_filesz);
	tg.assert(
		Number(wrapperSection.sh_offset) >= Number(stub.p_offset) &&
			Number(wrapperSection.sh_offset) + Number(wrapperSection.sh_size) <=
				stubEnd &&
			Number(manifestSection.sh_offset) >= Number(stub.p_offset) &&
			Number(manifestSection.sh_offset) + Number(manifestSection.sh_size) <=
				stubEnd,
		"expected the stub to cover the wrapper, manifest, and footer",
	);
	const entry = Number(parsed.header.e_entry);
	tg.assert(
		entry >= Number(stub.p_vaddr) &&
			entry < Number(stub.p_vaddr) + Number(stub.p_filesz),
		"expected the entry point inside the stub PT_LOAD",
	);
}

export async function testBssManifest() {
	if (std.triple.os(std.triple.host()) !== "linux") {
		console.log("skipped wrap/wrapper.tg.ts#testBssManifest: requires Linux");
		return null;
	}
	const toolchain = std.bootstrap.sdk();
	const source = tg.directory({
		"main.c": tg.file(`
			#include <stdint.h>
			#include <stdio.h>
			volatile uint8_t retained_uninitialized_global[65536];
			int main() {
				if (retained_uninitialized_global[0] != 0 ||
					retained_uninitialized_global[65535] != 0) {
					return 1;
				}
				retained_uninitialized_global[0] = 7;
				printf("bss manifest: ok\\n");
				return 0;
			}
		`),
	});
	const executable = await std
		.run(std.shBootstrap`gcc -static ${source}/main.c -o ${tg.output}`)
		.env(toolchain, { TANGRAM_LINKER_PASSTHROUGH: true })
		.then(tg.File.expect);

	const original = await elf.parse(executable);
	const bssSegment = lastLoadableSegment(original);
	tg.assert(
		Number(bssSegment.p_memsz) > Number(bssSegment.p_filesz),
		"expected the final PT_LOAD to contain a BSS",
	);

	const manifest = {
		executable: {
			kind: "address" as const,
			value: Number(original.header.e_entry),
		},
	};
	const rewritten = await std.wrap.Manifest.write(
		executable,
		manifest,
		new Map(),
	);
	const readManifest = await std.wrap.Manifest.read(rewritten);
	tg.assert(
		JSON.stringify(readManifest) === JSON.stringify(manifest),
		"manifest did not round trip",
	);
	const largerManifest = {
		...manifest,
		args: [
			{
				components: [{ kind: "string" as const, value: "x".repeat(8_192) }],
			},
		],
	};
	const rewrittenAgain = await std.wrap.Manifest.write(
		rewritten,
		largerManifest,
		new Map(),
	);
	const rereadManifest = await std.wrap.Manifest.read(rewrittenAgain);
	tg.assert(rereadManifest !== undefined, "expected a replacement manifest");
	tg.assert(
		JSON.stringify(rereadManifest.executable) ===
			JSON.stringify(largerManifest.executable) &&
			rereadManifest.args?.length === 1 &&
			rereadManifest.args[0]?.components[0]?.kind === "string" &&
			rereadManifest.args[0].components[0].value.length === 8_192,
		"larger replacement manifest did not round trip",
	);

	const parsed = await elf.parse(rewrittenAgain);
	tg.assert(
		parsed.header.e_phnum === original.header.e_phnum + 1,
		"expected a new program header",
	);
	tg.assert(
		Number(parsed.header.e_shoff) % 8 === 0,
		"expected an aligned section header table",
	);
	const loads = loadableSegments(parsed);
	const preservedBss = loads.find(
		(segment) => Number(segment.p_vaddr) === Number(bssSegment.p_vaddr),
	);
	tg.assert(preservedBss !== undefined, "original BSS segment is missing");
	tg.assert(
		Number(preservedBss.p_offset) === Number(bssSegment.p_offset) &&
			Number(preservedBss.p_filesz) === Number(bssSegment.p_filesz) &&
			Number(preservedBss.p_memsz) === Number(bssSegment.p_memsz),
		"original BSS segment changed",
	);
	const manifestSegment = lastLoadableSegment(parsed);
	tg.assert(
		Number(manifestSegment.p_filesz) === Number(manifestSegment.p_memsz),
		"manifest segment unexpectedly contains a BSS",
	);

	// Preserve the load bias used by legacy AT_PHDR calculation.
	tg.assert(
		segmentBias(manifestSegment) === segmentBias(loads[0]!),
		"expected the manifest segment at the same address-to-offset distance as the image",
	);
	const phoff = Number(parsed.header.e_phoff);
	tg.assert(
		phoff >= Number(manifestSegment.p_offset) &&
			phoff + parsed.header.e_phnum * parsed.header.e_phentsize <=
				segmentFileEnd(manifestSegment),
		"expected the program header table inside the manifest segment",
	);

	const output = await std
		.run(std.shBootstrap`${rewrittenAgain} > ${tg.output}`)
		.then(tg.File.expect);
	const text = await output.text;
	tg.assert(
		text === "bss manifest: ok\n",
		`unexpected output ${JSON.stringify(text)}`,
	);
	return true;
}

export async function testStripPreservesManifest() {
	if (std.triple.os(std.triple.host()) !== "linux") {
		console.log(
			"skipped wrap/wrapper.tg.ts#testStripPreservesManifest: requires Linux",
		);
		return null;
	}
	const toolchain = std.bootstrap.sdk();
	const source = tg.directory({
		"main.c": tg.file(`
			#include <stdio.h>
			int main() {
				printf("stripped: ok\\n");
				return 0;
			}
		`),
	});
	const embedded = await std
		.run(std.shBootstrap`gcc ${source}/main.c -o ${tg.output}`)
		.env(toolchain)
		.then(tg.File.expect);
	const standalone = await std.wrap(embedded, {
		buildToolchain: toolchain,
		merge: false,
	});
	const output = await std
		.run(std.shBootstrap`
			cp ${embedded} embedded
			cp ${standalone} standalone
			chmod +w embedded standalone
			strip embedded standalone
			./embedded > ${tg.output}
			./standalone >> ${tg.output}
		`)
		.env(toolchain, { TANGRAM_STRIP_PASSTHROUGH: true })
		.then(tg.File.expect);
	const text = await output.text;
	tg.assert(
		text === "stripped: ok\nstripped: ok\n",
		`unexpected output ${JSON.stringify(text)}`,
	);
	return true;
}

/** Run a dynamically linked program with the auxiliary vectors used by Rosetta and QEMU. */
export async function testAuxiliaryVector() {
	const host = std.triple.host();
	if (std.triple.os(host) !== "linux") {
		console.log(
			"skipped wrap/wrapper.tg.ts#testAuxiliaryVector: requires Linux",
		);
		return null;
	}

	const toolchain = await bootstrap.sdk.env(host);
	// A non-PIE program's entry address can be compared directly with the loader's program headers.
	const program = tg.file`
		#include <elf.h>
		#include <sys/auxv.h>
		int main(void) {
			if (!getauxval(AT_BASE)) return 1;
			const Elf64_Phdr *headers = (const Elf64_Phdr *)getauxval(AT_PHDR);
			unsigned long entry = getauxval(AT_ENTRY);
			for (unsigned long i = 0; i < getauxval(AT_PHNUM); ++i) {
				const Elf64_Phdr *p = &headers[i];
				if (p->p_type == PT_LOAD && p->p_vaddr <= entry && entry < p->p_vaddr + p->p_memsz) return 0;
			}
			return 2;
		}
	`;
	const executable = await std
		.run(std.shBootstrap`gcc -no-pie -xc ${program} -o ${tg.output}`)
		.env(toolchain)
		.then(tg.File.expect);
	const entry = Number((await elf.parse(executable)).header.e_entry);
	const loader = await toolchain.get("lib/libc.so").then(tg.File.expect);
	await loader.store();
	const manifest = tg.file({
		contents: JSON.stringify({
			executable: { kind: "address", value: entry },
			interpreter: {
				kind: "ld-musl",
				path: { components: [{ kind: "artifact", value: loader.id }] },
			},
		}),
		dependencies: { [loader.id]: loader },
	});

	await std
		.run(std.shBootstrap`
			gcc -xc ${auxvSource} -I${source}/src -I${source}/include -o wrapper \
				-nolibc -nostdlib -ffreestanding -fPIC -Os -static-pie \
				-fno-asynchronous-unwind-tables -fno-stack-protector -fno-tree-loop-distribute-patterns
			${wrapWorkspace.wrap({ host })} embed ${executable} \
				--manifest ${manifest} --wrapper-exe wrapper -o wrapped
			./wrapped missing-base
			./wrapped phdr-first
			touch ${tg.output}
		`)
		.env(toolchain);

	return true;
}

export async function testEmbedNonuniformWrapper() {
	const host = std.triple.host();
	if (std.triple.os(host) !== "linux") {
		console.log(
			"skipped wrap/wrapper.tg.ts#testEmbedNonuniformWrapper: requires Linux",
		);
		return null;
	}
	const toolchain = std.bootstrap.sdk();
	const source = tg.directory({
		"wrapper.c": tg.file(`
			__attribute__((visibility("hidden"))) volatile int global = 7;

			__attribute__((noreturn)) static void tg_exit(int code) {
				for (;;) {
			#if defined(__aarch64__)
					register long number __asm__("x8") = 93;
					register long argument __asm__("x0") = code;
					__asm__ volatile("svc #0" : : "r"(number), "r"(argument) : "memory");
			#elif defined(__x86_64__)
					__asm__ volatile("syscall" : : "a"(60), "D"((long)code) : "memory");
			#else
			#error "unsupported architecture"
			#endif
				}
			}

			void _start(void) { tg_exit(global == 7 ? 0 : 1); }
		`),
		"host.c": tg.file(`int main() { return 0; }`),
		"manifest.json": tg.file(`{"executable":{"kind":"address","value":0}}`),
	});
	const wrapperExe = await std
		.run(std.shBootstrap`
			gcc ${source}/wrapper.c -o ${tg.output} \
				-nolibc -nostdlib -ffreestanding -fPIC -Os -static-pie \
				-fno-asynchronous-unwind-tables -fno-stack-protector
		`)
		.env(toolchain, { TANGRAM_LINKER_PASSTHROUGH: true })
		.then(tg.File.expect);

	const parsed = await elf.parse(wrapperExe);
	tg.assert(
		parsed.header.e_type === ET_DYN,
		"expected a position-independent wrapper",
	);
	tg.assert(
		relocationSections(parsed).length === 0,
		"expected no relocations to give the layout away",
	);
	const data = parsed.sectionHeaders.find(
		(section) => section.sh_name === ".data" && Number(section.sh_size) > 0,
	);
	tg.assert(data !== undefined, "expected an initialized global");
	const entrySegment = containingSegment(
		parsed,
		Number(parsed.header.e_entry),
		"the entry point",
	);
	const dataSegment = containingSegment(
		parsed,
		Number(data.sh_addr),
		"the initialized global",
	);
	tg.assert(
		segmentBias(dataSegment) !== segmentBias(entrySegment),
		"expected the global and the code at different address-to-offset distances",
	);

	const wrapped = await std
		.build(std.shBootstrap`
			gcc ${source}/host.c -o host
			${wrapWorkspace.wrap({ host })} embed host \
				--manifest ${source}/manifest.json \
				--wrapper-exe ${wrapperExe} \
				-o ${tg.output}
		`)
		.env(toolchain, { TANGRAM_LINKER_PASSTHROUGH: true })
		.then(tg.File.expect);

	const output = await std
		.run(std.shBootstrap`
			cp ${wrapped} wrapped
			chmod +x wrapped
			if ./wrapped ; then echo "embedded wrapper: ok" ; else echo "embedded wrapper exited $?" ; fi > ${tg.output}
		`)
		.then(tg.File.expect);
	const text = await output.text;
	tg.assert(
		text === "embedded wrapper: ok\n",
		`unexpected output ${JSON.stringify(text)}`,
	);
	return true;
}

/** Embedding a wrapper in a dynamically linked executable must not write its BSS to the file, and the executable must still run. */
export async function testEmbedLargeBss() {
	if (std.triple.os(std.triple.host()) !== "linux") {
		console.log("skipped wrap/wrapper.tg.ts#testEmbedLargeBss: requires Linux");
		return null;
	}
	const toolchain = await bootstrap.sdk();
	const source = await tg.file`
		#include <stdio.h>
		#define SIZE (64 << 20)
		volatile char bss[SIZE];
		int main() {
			if (bss[0] != 0 || bss[SIZE - 1] != 0) {
				return 1;
			}
			bss[SIZE - 1] = 7;
			printf("large bss: ok\\n");
			return 0;
		}
	`;
	const compile = (env: std.env.Arg) =>
		std
			.build(std.shBootstrap`gcc -xc ${source} -o ${tg.output}`)
			.env(toolchain, env)
			.then(tg.File.expect);

	const executable = await compile({ TANGRAM_LINKER_PASSTHROUGH: true });
	const original = await elf.parse(executable);
	tg.assert(
		original.programHeaders.some((segment) => segment.p_type === PT_INTERP),
		"expected a dynamically linked executable",
	);
	const bssSegment = lastLoadableSegment(original);
	const bssEnd = Number(bssSegment.p_offset) + Number(bssSegment.p_memsz);
	tg.assert(
		(await executable.length) < bssEnd,
		"expected the BSS to extend past the end of the file",
	);

	const embedded = await compile({ TANGRAM_LINKER_EMBED_WRAPPER: true });
	const manifest = await std.wrap.Manifest.read(embedded);
	tg.assert(
		manifest?.executable.kind === "address",
		"expected an embedded wrapper",
	);
	const length = await embedded.length;
	tg.assert(
		length < bssEnd,
		`the embedded executable is ${length} bytes, which includes the BSS that ends at ${bssEnd}`,
	);

	// The wrapper's segment follows the BSS in memory, but not in the file.
	const parsed = await elf.parse(embedded);
	const stub = lastLoadableSegment(parsed);
	tg.assert(
		Number(stub.p_vaddr) >=
			Number(bssSegment.p_vaddr) + Number(bssSegment.p_memsz),
		"expected the wrapper's segment after the BSS in memory",
	);
	tg.assert(
		Number(stub.p_offset) % Number(stub.p_align) ===
			Number(stub.p_vaddr) % Number(stub.p_align),
		"expected a loadable alignment for the wrapper's segment",
	);
	const preservedBss = loadableSegments(parsed).find(
		(segment) => Number(segment.p_vaddr) === Number(bssSegment.p_vaddr),
	);
	tg.assert(preservedBss !== undefined, "original BSS segment is missing");
	tg.assert(
		Number(preservedBss.p_filesz) === Number(bssSegment.p_filesz) &&
			Number(preservedBss.p_memsz) === Number(bssSegment.p_memsz),
		"original BSS segment changed",
	);

	await std.assert.stdoutIncludes(embedded, "large bss: ok");
	return true;
}

export async function testFull() {
	const toolchain = std.sdk();
	const source = tg.directory({
		"main.c": tg.file(`
			#include <stdio.h>
			extern char** environ;
			int main(int argc, const char** argv) {
				for (int i = 0; i < 2; i++) {
					const char* var = i ? "envp" : "argv";
					const char** s = i ? (const char**)environ : argv;
					int j = 0;
					for (; *s; s++, j++) {
						printf("%s[%d] = %s\\n", var, j, *s);
					}
				}
				return 0;
			}
		`),
	});
	const file = std.build`
		gcc ${source}/main.c -o ${tg.output}
	`
		.env(toolchain)
		.then(tg.File.expect);
	return std.wrap(file, {
		env: { CUSTOM_ENV: "true", TANGRAM_WRAPPER_SUPPRESS_ENV: "true" },
	});
}

export async function testStrip() {
	if (std.triple.os(std.triple.host()) !== "linux") {
		console.log("skipped wrap/wrapper.tg.ts#testStrip: requires Linux");
		return null;
	}

	const toolchain = std.bootstrap.sdk();
	const source = tg.directory({
		"main.c": tg.file(`
			#include <stdio.h>
			extern char** environ;
			int main(int argc, const char** argv) {
				for (int i = 0; i < 2; i++) {
					const char* var = i ? "envp" : "argv";
					const char** s = i ? (const char**)environ : argv;
					int j = 0;
					for (; *s; s++, j++) {
						printf("%s[%d] = %s\\n", var, j, *s);
					}
				}
				return 0;
			}
		`),
	});
	return std
		.run(std.shBootstrap`
		mkdir -p ${tg.output}
		gcc ${source}/main.c -o ${tg.output}/original
		echo "Compiled ${tg.output}/original"
		cp ${tg.output}/original ${tg.output}/stripped
		strip --keep-section-symbols --verbose ${tg.output}/stripped
		echo "Stripped ${tg.output}/stripped"
	`)
		.env(toolchain, {
			TANGRAM_WRAPPER_TRACING: "true",
			TANGRAM_LINKER_TRACING: "tgld=trace",
			TANGRAM_STRIP_TRACING: "tgstrip=trace",
		});
}

/** The native wrapper implements the shared control grammar and precedence. */
export async function testControls() {
	const toolchain = await bootstrap.sdk();
	const source = await tg.file`
		#include <stdio.h>
		#include <stdlib.h>
		#include <string.h>
		int main(int argc, char **argv) {
			const char *value = getenv("INHERITED");
			printf("%s%c%s%c", value ? value : "unset", 0, getenv("MANIFEST"), 0);
			for (int i = 1; i < argc; i++) fwrite(argv[i], 1, strlen(argv[i]) + 1, stdout);
		}
	`;
	const executable = await std
		.build(std.shBootstrap`cc -xc ${source} -o ${tg.output}`)
		.env(toolchain)
		.then(tg.File.expect);
	const manifestArgs = ["manifest", "--tg-wrapper-suppress-args", "--"];
	const wrapper = await std.wrap(executable, {
		args: manifestArgs,
		env: { MANIFEST: "kept" },
	});
	const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
	const check = async (
		args: string[],
		expected: string[],
		environment: Record<string, string> = {},
		inherited = "incoming",
		file = wrapper,
	) => {
		const env = Object.entries(environment)
			.map(([key, value]) => `${key}=${quote(value)}`)
			.join(" ");
		const output = await std
			.build(std.shBootstrap`
			INHERITED=incoming ${env} ${file} ${args.map(quote).join(" ")} > ${tg.output}
		`)
			.then(tg.File.expect);
		tg.assert(
			(await output.text) === [inherited, "kept", ...expected, ""].join("\0"),
		);
	};
	const words = [
		"",
		"repeat",
		"a b=c,d",
		"repeat",
		"--tg-wrapper-extra=1",
		"--tangram-suppress-args",
	];
	await check(words, [...manifestArgs, ...words]);
	for (const [value, suppress] of [
		["true", true],
		["TrUe", true],
		["1", true],
		["false", false],
		["FaLsE", false],
		["0", false],
	] as const) {
		await check(words, suppress ? manifestArgs : [...manifestArgs, ...words], {
			TANGRAM_WRAPPER_SUPPRESS_ARGS: value,
		});
	}
	for (const alias of ["tg", "tangram"]) {
		await check([`--${alias}-wrapper-suppress-args`, ...words], manifestArgs);
		await check([`--${alias}-wrapper-suppress-env`], manifestArgs, {}, "unset");
		await check(
			[`--${alias}-wrapper-suppress-args=0`, ...words],
			[...manifestArgs, ...words],
			{ TANGRAM_WRAPPER_SUPPRESS_ARGS: "true" },
		);
		await check([`--${alias}-wrapper-suppress-env=false`], manifestArgs, {
			TANGRAM_WRAPPER_SUPPRESS_ENV: "true",
		});
		await check([`--${alias}-wrapper-print-manifest=FALSE`], manifestArgs, {
			TANGRAM_WRAPPER_PRINT_MANIFEST: "true",
		});
		const printed = await std
			.build(std.shBootstrap`
			${wrapper} --${alias}-wrapper-print-manifest > ${tg.output}
		`)
			.then(tg.File.expect);
		tg.assert(
			JSON.stringify(tg.encoding.json.decode(await printed.text)) ===
				JSON.stringify(await std.wrap.Manifest.read(wrapper)),
		);
	}
	await check(
		["--tg-wrapper-suppress-args", "--tangram-wrapper-suppress-args=0", "last"],
		[...manifestArgs, "last"],
	);
	await check([], manifestArgs, { TANGRAM_WRAPPER_SUPPRESS_ENV: "1" }, "unset");
	const printed = await std
		.build(std.shBootstrap`
		TANGRAM_WRAPPER_PRINT_MANIFEST=1 ${wrapper} > ${tg.output}
	`)
		.then(tg.File.expect);
	tg.assert(
		JSON.stringify(tg.encoding.json.decode(await printed.text)) ===
			JSON.stringify(await std.wrap.Manifest.read(wrapper)),
	);
	const traced = await std
		.build(std.shBootstrap`
		TANGRAM_WRAPPER_TRACING=1 ${wrapper} > /dev/null 2> ${tg.output}
	`)
		.then(tg.File.expect);
	tg.assert((await traced.text).includes("enable_tracing:1"));
	await check(
		["--", "--tg-wrapper-suppress-env", ""],
		[...manifestArgs, "--", "--tg-wrapper-suppress-env", ""],
	);
	await check(words, [...manifestArgs, ...words], {
		TANGRAM_SUPPRESS_ARGS: "1",
		TANGRAM_WRAPPER_SUPPRESS_ARGS_EXTRA: "1",
	});
	for (const suffix of [
		"suppress-args",
		"suppress-env",
		"print-manifest",
		"tracing",
	]) {
		const key = `TANGRAM_WRAPPER_${suffix.replaceAll("-", "_").toUpperCase()}`;
		const error = await std
			.build(std.shBootstrap`
			if ${key}=SECRET_MARKER ${wrapper} --tg-wrapper-suppress-args=false > /dev/null 2> ${tg.output}; then exit 1; fi
		`)
			.then(tg.File.expect);
		const text = await error.text;
		tg.assert(text.includes(key) && !text.includes("SECRET_MARKER"));
	}
	for (const value of ["", " true", "false ", "SECRET_MARKER"]) {
		const error = await std
			.build(std.shBootstrap`
			if ${wrapper} ${quote(`--tg-wrapper-suppress-args=${value}`)} --tangram-wrapper-suppress-args=false > /dev/null 2> ${tg.output}; then exit 1; fi
		`)
			.then(tg.File.expect);
		const text = await error.text;
		tg.assert(
			text.includes("--tg-wrapper-suppress-args") &&
				!text.includes("SECRET_MARKER"),
		);
	}
	// The current wrapper's manifest configures its child, and incoming environment controls survive local overrides.
	const inner = await std.wrap(executable, {
		args: ["inner"],
		env: { MANIFEST: "kept" },
	});
	const outer = await std.wrap(inner, {
		args: ["--tg-wrapper-suppress-args"],
		merge: false,
	});
	await check(["ignored"], ["inner"], {}, "incoming", outer);
	const nested = await std.wrap(inner, { merge: false });
	await check(
		["--tg-wrapper-suppress-args=false", "ignored"],
		["inner"],
		{ TANGRAM_WRAPPER_SUPPRESS_ARGS: "true" },
		"incoming",
		nested,
	);
	return true;
}

/** The wrapper uses the store that contains its executable before a default store directory. */
export async function testStoreDir() {
	const toolchain = await bootstrap.sdk();
	const executable = await std
		.build(
			std.shBootstrap`cc -xc ${storeDirSource} -I${source}/include -o ${tg.output}`,
		)
		.env(toolchain)
		.then(tg.File.expect);
	await std
		.build(std.shBootstrap`${executable} && touch ${tg.output}`)
		.then(tg.File.expect);
	return true;
}

export async function testPrintManifest() {
	const toolchain = std.bootstrap.sdk();
	const source = tg.directory({
		"main.c": tg.file(`
			#include <stdio.h>
			int main() {
				printf("hello from main\\n");
				return 0;
			}
		`),
	});
	const executable = await std
		.run(std.shBootstrap`
		gcc ${source}/main.c -o ${tg.output}
	`)
		.env(toolchain)
		.then(tg.File.expect);

	const wrapper = await std.wrap(executable, {
		env: {
			HELLO: "WORLD",
		},
		args: ["--foo"],
	});
	await wrapper.store();
	const wrapperId = wrapper.id;
	console.log("testPrintManifest wrapper ID", wrapperId);

	// Run the wrapper with --tg-wrapper-print-manifest and capture stdout.
	const output = await std
		.build(
			std.shBootstrap`${wrapper} --tg-wrapper-print-manifest > ${tg.output}`,
		)
		.then(tg.File.expect);
	const text = await output.text;
	console.log("manifest output", text);

	// The output should be valid JSON.
	const manifest = tg.encoding.json.decode(text);
	tg.assert(manifest, "Expected manifest to be valid JSON");

	// Verify the manifest contains an executable field.
	tg.assert(
		typeof manifest === "object" &&
			manifest !== null &&
			"executable" in manifest,
		"Expected manifest to contain an executable field",
	);

	// Verify environment mutations are present.
	tg.assert("env" in manifest, "Expected manifest to contain an env field");

	// Verify args are present.
	tg.assert("args" in manifest, "Expected manifest to contain an args field");

	return true;
}

export async function demoModify() {
	let file = await tg.file("nothing to see here\n");
	return std.run(std.shBootstrap`
		ls -al /.tangram/store
		echo 'sandbox modification' > ${file}
		echo 'adfad' > ${tg.output}
	`);
}

export async function testPreloadIsolation() {
	if (std.triple.os(std.triple.host()) !== "linux") {
		console.log(
			"skipped wrap/wrapper.tg.ts#testPreloadIsolation: requires Linux",
		);
		return null;
	}

	const toolchain = await bootstrap.sdk();

	const sources = await tg.directory({
		"libdependency.c": dependencySource,
		"outer.c": outerSource,
		"inner.c": innerSource,
	});

	// Build everything in one shell pass so the test does not pull in the
	// full SDK. Mirrors the lightweight pattern in testCompile above.
	const built = await std
		.run(std.shBootstrap`
		mkdir -p ${tg.output}/outer-lib ${tg.output}/inner-lib

		# Two libdependency.so files with the same SONAME but different MESSAGE.
		cc -fPIC -shared -Wl,-soname,libdependency.so \
			-DMESSAGE='"outer"' ${sources}/libdependency.c \
			-o ${tg.output}/outer-lib/libdependency.so

		cc -fPIC -shared -Wl,-soname,libdependency.so \
			-DMESSAGE='"inner"' ${sources}/libdependency.c \
			-o ${tg.output}/inner-lib/libdependency.so

		# Each binary embeds an rpath to its own libdependency.so so it
		# resolves DT_NEEDED locally.
		cc ${sources}/outer.c -L${tg.output}/outer-lib -ldependency \
			-Wl,-rpath,${tg.output}/outer-lib \
			-o ${tg.output}/outer

		cc ${sources}/inner.c -L${tg.output}/inner-lib -ldependency \
			-Wl,-rpath,${tg.output}/inner-lib \
			-o ${tg.output}/inner
	`)
		.env(toolchain)
		.then(tg.Directory.expect);

	const outerExe = await built.get("outer").then(tg.File.expect);
	const innerExe = await built.get("inner").then(tg.File.expect);
	const outerLibDep = await built
		.get("outer-lib/libdependency.so")
		.then(tg.File.expect);

	// Wrap outer with the "outer" libdependency.so as a preload.
	const wrappedOuter = await std.wrap(outerExe, {
		buildToolchain: toolchain,
		preloads: [outerLibDep],
	});

	// outer prints "outer", then fork/execs inner which prints "inner".
	const output = await std
		.build(std.shBootstrap`${wrappedOuter} ${innerExe} > ${tg.output}`)
		.then(tg.File.expect);

	const text = await output.text;
	tg.assert(
		text === "outerinner",
		`expected "outerinner" but got ${JSON.stringify(text)} (preload may be leaking from outer to inner)`,
	);
	return true;
}
