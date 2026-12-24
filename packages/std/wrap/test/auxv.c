// Interpose on the wrapper's main function to simulate the emulator's initial stack.
#define main wrapper_main
#include "wrapper.c"
#undef main

int main (void* sp) {
	Stack stack = create_stack(sp);
	ABORT_IF(stack.argc != 2, "expected an auxiliary vector layout");
	String layout = STRING_LITERAL(stack.argv[1]);
	bool missing_base = cstreq(layout, "missing-base");
	ABORT_IF(!missing_base && !cstreq(layout, "phdr-first"), "unknown auxiliary vector layout");
	for (int i = 0; i < stack.auxc; i++) {
		Elf64_auxv_t* entry = &stack.auxv[i];
		if (missing_base && entry->a_type == AT_BASE) {
			entry->a_type = AT_IGNORE;
		}
		if (!missing_base && entry->a_type == AT_PHDR) {
			Elf64_auxv_t phdr = *entry;
			*entry = stack.auxv[0];
			stack.auxv[0] = phdr;
		}
	}

	return wrapper_main(sp);
}
