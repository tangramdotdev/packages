import * as std from "std" with { source: "../std" };
import * as cmake from "cmake" with { source: "../cmake" };
import git from "git" with { source: "../git.tg.ts" };
import python from "python" with { source: "../python" };
import zlibNg from "zlib-ng" with { source: "../zlib-ng.tg.ts" };
import { source } from "./tangram.ts";

type Arg = {
	args?: Array<string>;
	cpu?: number;
	jobs?: string;
	memoryMax?: number;
	mode?: "count" | "build";
	tag?: string;
	toolchain?: "gnu" | "llvm";
};

export const probe = async (arg?: Arg) => {
	const {
		args = [],
		cpu,
		jobs,
		memoryMax = 6,
		mode = "count",
		tag = "",
		toolchain,
	} = arg ?? {};
	const host = std.triple.host();
	const sourceDir = source();
	const zlibNgArtifact = await zlibNg();
	const env = await std.env.arg(git(), await python(), zlibNgArtifact);
	const configure = {
		args: [
			"-DCMAKE_BUILD_TYPE=Release",
			"-DLLVM_ENABLE_PROJECTS=clang",
			`-DLLVM_HOST_TRIPLE=${host}`,
			"-DLLVM_PARALLEL_LINK_JOBS=1",
			tg`-DZLIB_ROOT=${zlibNgArtifact}`,
			...args,
		],
	};
	const stats = `echo "probe tag=${tag} nproc=$(nproc) cpu.max=$(cat /sys/fs/cgroup/cpu.max 2>/dev/null) memory.max=$(cat /sys/fs/cgroup/memory.max 2>/dev/null) memtotal=$(grep MemTotal /proc/meminfo)"`;
	const targets = "libclang clang-resource-headers";
	let phases;
	if (mode === "count") {
		phases = {
			configure,
			build: {
				pre: `${stats}; cd build`,
				body: `ninja -t commands ${targets} > commands.txt; echo "probe commands=$(wc -l < commands.txt) compiles=$(grep -c -- ' -c ' commands.txt) llvmlib=$(grep -c -- ' -c .*/llvm/lib/' commands.txt) target=$(grep -c -- ' -c .*/llvm/lib/Target/' commands.txt) clang=$(grep -c -- ' -c .*/clang/' commands.txt) tblgen=$(grep -c -- '-tblgen ' commands.txt)"`,
			},
			install: tg`mkdir -p ${tg.output} && cp commands.txt ${tg.output}/commands.txt`,
		};
	} else {
		const j = jobs !== undefined ? `-j${jobs}` : "";
		phases = {
			configure,
			build: {
				pre: `${stats}; cd build; echo "probe start=$(date +%s)"`,
				body: `ninja ${j} ${targets}`,
				post: `echo "probe end=$(date +%s) cpu.stat=$(head -3 /sys/fs/cgroup/cpu.stat 2>/dev/null | tr '\\n' ' ') memory.peak=$(cat /sys/fs/cgroup/memory.peak 2>/dev/null)"; cp .ninja_log ../ninja_log.txt`,
			},
			install: tg`ninja install-libclang install-clang-resource-headers && cp ../ninja_log.txt ${tg.output}/ninja_log.txt`,
		};
	}
	return await cmake.build({
		host,
		...std.args.optional("cpu", cpu),
		env,
		memory: { min: 4 * 1024 ** 3, max: memoryMax * 1024 ** 3 },
		phases,
		...(toolchain !== undefined ? { sdk: { toolchain } } : {}),
		source: tg`${sourceDir}/llvm`,
	});
};

export default probe;
