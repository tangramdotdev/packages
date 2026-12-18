import * as std from "./tangram.ts";

type Options = std.args.Execution & {
	env?: std.env.Arg | null;
	stripCount?: number;
};

/** Apply one or more patches to a directory. Files and symlinks are assumed to be patchfiles, directories are recursively walked and any patchfiles found are added. */
export async function patch(
	source: tg.Unresolved<tg.Directory>,
	...args: Array<tg.Unresolved<tg.Artifact> | Options>
) {
	function isOptions(arg: (typeof args)[number]): arg is Options {
		return (
			typeof arg === "object" &&
			arg !== null &&
			!tg.Artifact.is(arg) &&
			!("then" in arg)
		);
	}
	const options = args.find(isOptions) ?? {};
	const patches = args.filter(
		(arg): arg is tg.Unresolved<tg.Artifact> => !isOptions(arg),
	);

	const stripCount = (options.stripCount ?? 1).toString();
	// Collect all patchfiles.
	const patchFiles = await Promise.all(
		patches.flatMap(async (patchArtifact) => {
			const patchArtifact_ = await tg.resolve(patchArtifact);
			if (patchArtifact_ instanceof tg.Directory) {
				const ret = [];
				for await (const [path, artifact] of patchArtifact_.walk()) {
					if (artifact instanceof tg.File && /\.(diff|patch)$/.test(path)) {
						ret.push(artifact);
					}
				}
				return ret;
			} else {
				return patchArtifact_;
			}
		}),
	).then((result) => result.flat());

	// Apply the patches.
	const allPatchFiles = tg.Template.join(" ", ...patchFiles);
	return std.phases
		.run({
			...std.args.optional("bootstrap", options.bootstrap),
			...std.args.optional("sandbox", options.sandbox),
			...std.args.optional("env", options.env),
			phases: {
				build: tg`cp -R ${source} ${tg.output} && chmod -R u+w ${tg.output} && cat ${allPatchFiles} | patch -p${stripCount} -d ${tg.output}`,
			},
		})
		.then(tg.Directory.expect);
}
