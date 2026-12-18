import * as std from "./tangram.ts";

/** Execution and tool selection are independent. A host run requires a caller with host access. */
export type Execution = {
	/** Use only the tools and dependencies supplied by the caller. */
	bootstrap?: boolean | null;
	/** Run in an isolated sandbox by default. */
	sandbox?: boolean | null;
};

/** Base argument type for packages to extend. Add build-system-specific options (autotools, cmake, cargo, etc.) and package-specific dependencies by intersection. An absent field contributes nothing when arguments merge, and a null field clears whatever an earlier argument set. To forward a field that may be absent, use `std.args.optional`. */
export type BasePackageArg = Execution & {
	build?: string | null;
	dependencies?: DependencyArgs | null;
	env?: std.env.Arg | null;
	host?: string | null;
	/** Top-level phases that merge with builder-specific phases. */
	phases?: std.phases.Arg | null;
	sdk?: std.sdk.Arg | null;
	source?: tg.Directory | null;
	/** Environment to propagate to all dependencies in the subtree. */
	subtreeEnv?: std.env.Arg | null;
	/** SDK configuration to propagate to all dependencies in the subtree. */
	subtreeSdk?: std.sdk.Arg | null;
};

/** Internal constraint type for package arguments. Includes index signature for type system compatibility. */
export type PackageArg = { [key: string]: tg.Value } & BasePackageArg;

export type DependencyArg<T extends BasePackageArg> =
	| Omit<T, "build" | "host">
	| true;

/** A dependency override. `"host"` enables discovery in the caller's environment. `false` disables the dependency, `true` builds it with the defaults, a directory replaces its build with an artifact the caller supplies, and an object supplies arguments for its build. */
export type OptionalDependencyArg<T extends BasePackageArg> =
	| Omit<T, "build" | "host">
	| boolean
	| "host"
	| tg.Directory;

export type DependencyArgs = {
	[key: string]: OptionalDependencyArg<PackageArg>;
};

/** Produce an object carrying `key` when `value` is present, and an empty one otherwise. Spread it into an argument literal to forward a field the caller may not have. A null is dropped alongside `undefined`, as a fresh argument carries nothing for a null to clear. */
export function optional<K extends string, V>(
	key: K,
	value: V | null | undefined,
): { [P in K]?: V } {
	return value === undefined || value === null
		? ({} as { [P in K]?: V })
		: ({ [key]: value } as { [P in K]?: V });
}

/** Determine whether a value is a `tg.Template.Arg`. */
export function isTemplateArg(arg: unknown): arg is tg.Template.Arg {
	return (
		typeof arg === "string" || tg.Artifact.is(arg) || arg instanceof tg.Template
	);
}

/** Merge mutations if possible. By default, it will not merge template or array mutations where one is a prepend and the other is an append. Set `aggressive` to `true` to merge these cases as well. */
export async function mergeMutations(
	a: tg.Mutation,
	b: tg.Mutation,
	aggressive = false,
): Promise<Array<tg.Mutation>> {
	if (a.inner.kind === "unset" && b.inner.kind === "unset") {
		return [b];
	}
	if (a.inner.kind === "unset" && b.inner.kind === "set") {
		return [b];
	}
	if (a.inner.kind === "unset" && b.inner.kind === "set_if_unset") {
		const val = b.inner.value;
		return [await tg.Mutation.set<tg.Value>(val)];
	}
	if (a.inner.kind === "unset" && b.inner.kind === "prefix") {
		return [b];
	}
	if (a.inner.kind === "unset" && b.inner.kind === "suffix") {
		return [b];
	}
	if (a.inner.kind === "unset" && b.inner.kind === "append") {
		return [b];
	}
	if (a.inner.kind === "unset" && b.inner.kind === "prepend") {
		return [b];
	}
	if (a.inner.kind === "set" && b.inner.kind === "unset") {
		return [b];
	}
	if (a.inner.kind === "set" && b.inner.kind === "set") {
		return [b];
	}
	if (a.inner.kind === "set" && b.inner.kind === "set_if_unset") {
		return [a];
	}
	if (a.inner.kind === "set" && b.inner.kind === "prefix") {
		const setVal = a.inner.value;
		if (isTemplateArg(setVal)) {
			return [
				await tg.Mutation.set(
					tg.Template.join(
						b.inner.separator ?? null,
						b.inner.template,
						tg.template(setVal),
					),
				),
			];
		}
		return [a, b];
	}
	if (a.inner.kind === "set" && b.inner.kind === "suffix") {
		const setVal = a.inner.value;
		if (isTemplateArg(setVal)) {
			return [
				await tg.Mutation.set(
					tg.Template.join(
						b.inner.separator ?? null,
						tg.template(setVal),
						b.inner.template,
					),
				),
			];
		}
		return [a, b];
	}
	if (a.inner.kind === "set" && b.inner.kind === "append") {
		return [a, b];
	}
	if (a.inner.kind === "set" && b.inner.kind === "prepend") {
		return [a, b];
	}
	if (a.inner.kind === "set_if_unset" && b.inner.kind === "unset") {
		return [b];
	}
	if (a.inner.kind === "set_if_unset" && b.inner.kind === "set") {
		return [b];
	}
	if (a.inner.kind === "set_if_unset" && b.inner.kind === "set_if_unset") {
		return [a];
	}
	if (a.inner.kind === "set_if_unset" && b.inner.kind === "prefix") {
		return [a, b];
	}
	if (a.inner.kind === "set_if_unset" && b.inner.kind === "suffix") {
		return [a, b];
	}
	if (a.inner.kind === "set_if_unset" && b.inner.kind === "append") {
		return [a, b];
	}
	if (a.inner.kind === "set_if_unset" && b.inner.kind === "prepend") {
		return [a, b];
	}
	if (a.inner.kind === "prefix" && b.inner.kind === "unset") {
		return [b];
	}
	if (a.inner.kind === "prefix" && b.inner.kind === "set") {
		return [b];
	}
	if (a.inner.kind === "prefix" && b.inner.kind === "set_if_unset") {
		return [a];
	}
	if (a.inner.kind === "prefix" && b.inner.kind === "prefix") {
		if (a.inner.separator === b.inner.separator || aggressive) {
			return [
				await tg.Mutation.prefix(
					tg.Template.join(
						a.inner.separator ?? b.inner.separator ?? null,
						b.inner.template,
						a.inner.template,
					),
					a.inner.separator,
				),
			];
		}
		return [a, b];
	}
	if (a.inner.kind === "prefix" && b.inner.kind === "suffix") {
		if (aggressive) {
			return [
				await tg.Mutation.prefix(
					tg.Template.join(
						a.inner.separator ?? b.inner.separator ?? null,
						b.inner.template,
						a.inner.template,
					),
					a.inner.separator,
				),
			];
		}
		return [a, b];
	}
	if (a.inner.kind === "prefix" && b.inner.kind === "append") {
		return [a, b];
	}
	if (a.inner.kind === "prefix" && b.inner.kind === "prepend") {
		return [a, b];
	}
	if (a.inner.kind === "suffix" && b.inner.kind === "unset") {
		return [b];
	}
	if (a.inner.kind === "suffix" && b.inner.kind === "set") {
		return [b];
	}
	if (a.inner.kind === "suffix" && b.inner.kind === "set_if_unset") {
		return [a];
	}
	if (a.inner.kind === "suffix" && b.inner.kind === "prefix") {
		if (aggressive) {
			return [
				await tg.Mutation.suffix(
					tg.Template.join(
						b.inner.separator ?? a.inner.separator ?? null,
						b.inner.template,
						a.inner.template,
					),
					a.inner.separator,
				),
			];
		}
		return [a, b];
	}
	if (a.inner.kind === "suffix" && b.inner.kind === "suffix") {
		if (a.inner.separator === b.inner.separator || aggressive) {
			return [
				await tg.Mutation.suffix(
					tg.Template.join(
						a.inner.separator ?? b.inner.separator ?? null,
						a.inner.template,
						b.inner.template,
					),
					a.inner.separator,
				),
			];
		}
		return [a, b];
	}
	if (a.inner.kind === "suffix" && b.inner.kind === "append") {
		return [a, b];
	}
	if (a.inner.kind === "suffix" && b.inner.kind === "prepend") {
		return [a, b];
	}
	if (a.inner.kind === "append" && b.inner.kind === "unset") {
		return [b];
	}
	if (a.inner.kind === "append" && b.inner.kind === "set") {
		return [b];
	}
	if (a.inner.kind === "append" && b.inner.kind === "set_if_unset") {
		return [a];
	}
	if (a.inner.kind === "append" && b.inner.kind === "append") {
		return [await tg.Mutation.append(a.inner.values.concat(b.inner.values))];
	}
	if (a.inner.kind === "append" && b.inner.kind === "prepend") {
		if (aggressive) {
			return [await tg.Mutation.append(b.inner.values.concat(a.inner.values))];
		}
		return [a, b];
	}
	if (a.inner.kind === "append" && b.inner.kind === "suffix") {
		return [a, b];
	}
	if (a.inner.kind === "append" && b.inner.kind === "prefix") {
		return [a, b];
	}
	if (a.inner.kind === "prepend" && b.inner.kind === "unset") {
		return [b];
	}
	if (a.inner.kind === "prepend" && b.inner.kind === "set") {
		return [b];
	}
	if (a.inner.kind === "prepend" && b.inner.kind === "set_if_unset") {
		return [a];
	}
	if (a.inner.kind === "prepend" && b.inner.kind === "append") {
		if (aggressive) {
			return [await tg.Mutation.prepend(a.inner.values.concat(b.inner.values))];
		}
		return [a, b];
	}
	if (a.inner.kind === "prepend" && b.inner.kind === "prepend") {
		return [await tg.Mutation.prepend(b.inner.values.concat(a.inner.values))];
	}
	if (a.inner.kind === "prepend" && b.inner.kind === "suffix") {
		return [a, b];
	}
	if (a.inner.kind === "prepend" && b.inner.kind === "prefix") {
		return [a, b];
	}
	if (a.inner.kind === "merge" || b.inner.kind === "merge") {
		return [a, b];
	}
	return tg.unreachable();
}
