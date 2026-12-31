import * as std from "std" with { source: "../../../packages/std" };
import sway from "sway" with { source: "../../../packages/sway.tg.ts" };

const config = `
swaybg_command -
output * mode 1280x800
exec swaymsg -r -t get_outputs && swaymsg -q exit 2>/dev/null
`;

export function env() {
	return std.env(sway({ config }));
}

export default env;
