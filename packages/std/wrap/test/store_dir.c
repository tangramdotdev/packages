#define TG_VISIBILITY_STATIC
#define TG_IMPLEMENTATION
#include "manifest.h"

#define DIRECTORY_ID "dir_010123456789abcdefghjkmnpqrstvwxyz0123456789abcdefghjk"
#define FILE_ID "fil_010123456789abcdefghjkmnpqrstvwxyz0123456789abcdefghjk"

static int failures = 0;

// Join a parent path and a name.
static char* path (Arena* arena, const char* parent, const char* name) {
	String components[2] = { STRING_LITERAL(parent), STRING_LITERAL(name) };
	String separator = STRING_LITERAL("/");
	return (char*)join(arena, separator, components, 2).ptr;
}

// Check that the store directory found for an executable is the expected one.
static void check (Arena* arena, const char* executable, const char* defaults, size_t num_defaults, const char* expected) {
	String executable_ = STRING_LITERAL(executable);
	String store = find_store_dir_of_executable(arena, executable_, defaults, num_defaults);
	if (store.ptr && cstreq(store, expected)) {
		return;
	}
	trace("for the executable %s, expected the store %s but found %s\n", executable, expected, store.ptr ? cstr(arena, store) : "none");
	failures++;
}

int main (void) {
	Arena arena;
	create_arena(&arena, (uint64_t)getpagesize());

	// Create a default store directory and a bundled store in a temporary directory.
	const char* tmp = getenv("TMPDIR");
	char* root = path(&arena, tmp && *tmp ? tmp : "/tmp", "store_dir.XXXXXX");
	ABORT_IF(!mkdtemp(root), "failed to create a temporary directory");
	char* bundle = path(&arena, root, "bundle");
	char* dot_tangram = path(&arena, bundle, ".tangram");
	char* bundled_store = path(&arena, dot_tangram, "store");
	ABORT_IF(mkdir(bundle, 0755) || mkdir(dot_tangram, 0755) || mkdir(bundled_store, 0755), "failed to create the bundled store");
	String paths[] = {
		STRING_LITERAL(path(&arena, root, "missing")),
		STRING_LITERAL(path(&arena, root, "absent")),
		STRING_LITERAL(root),
		STRING_LITERAL(bundled_store),
	};
	String nul = { .ptr = (uint8_t*)"", .len = 1 };
	const char* defaults = (char*)join(&arena, nul, paths, 4).ptr;

	// An executable in a store uses that store, even when a default store directory exists.
	check(&arena, "/own/store/" DIRECTORY_ID "/bin/tool", defaults, 4, "/own/store");
	check(&arena, "/own/store/" FILE_ID, defaults, 4, "/own/store");
	check(&arena, "/own/store/" DIRECTORY_ID "/bin/../libexec/tool", defaults, 4, "/own/store");

	// An executable outside a store uses the first default store directory that exists.
	check(&arena, "/own/store/tool", defaults, 4, root);
	check(&arena, path(&arena, bundle, "bin/tool"), defaults, 4, root);

	// An executable outside a store uses a bundled store in an ancestor when no default store directory exists.
	check(&arena, path(&arena, bundle, "bin/tool"), defaults, 2, bundled_store);

	// The path of the current executable has the length of its string.
	String executable = executable_path(&arena);
	if (executable.len != tg_strlen((char*)executable.ptr)) {
		trace("expected the executable path to have length %lu but found %lu\n", tg_strlen((char*)executable.ptr), executable.len);
		failures++;
	}

	// Remove the temporary directory.
	rmdir(bundled_store);
	rmdir(dot_tangram);
	rmdir(bundle);
	rmdir(root);

	return failures == 0 ? 0 : 1;
}
