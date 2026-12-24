# Nushell parses aliases before running a command. Queue the changes for the next prompt.
let tg_home_aliases = {|before, after|
	let pairs = $env
		| transpose name value
		| where name =~ '^TG_HOME_ALIAS_[a-z][a-z0-9_]*$'
		| update name {|pair| $pair.name | str replace 'TG_HOME_ALIAS_' '' }
		| where {|pair| $pair.name not-in [tg tangram] and $pair.value =~ '^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*( [a-zA-Z0-9_./+-]+)*$' }
	if $pairs == $env._tg_home_active? { return }

	let saved = $env._tg_home_saved? | default {}
	mut originals = {}
	mut code = []
	for pair in $pairs {
		let name = $pair.name
		let original = if $name in $saved {
			$saved | get $name
		} else {
			scope aliases | where name == $name | get expansion | get -o 0
		}
		$originals = ($originals | upsert $name $original)
		$code = ($code | append $"alias ($name) = ^($pair.value)")
	}
	for name in ($saved | columns) {
		if $name in $originals { continue }
		let original = $saved | get $name
		let restore = if $original == null { $"hide ($name)" } else { $"alias ($name) = ($original)" }
		$code = ($code | append $restore)
	}
	$env._tg_home_active = $pairs
	$env._tg_home_saved = $originals
	if ($code | is-empty) { return }
	let cleanup = '$env.config.hooks.pre_prompt = ($env.config.hooks.pre_prompt | where {|h| (try { $h.name }) != "home-aliases" })'
	let hook = {name: home-aliases, code: ($code | append $cleanup | str join (char nl))}
	$env.config.hooks.pre_prompt ++= [$hook]
}

# Run after Tangram's PWD hook even when the state change hook ran first.
for key in [PWD TANGRAM_ENVIRONMENT_STATE] {
	let hooks = $env.config.hooks.env_change | get -o $key | default []
	if ($hooks | any {|h| (try { $h.name }) == 'home-aliases' }) { continue }
	let hook = {name: home-aliases, code: $tg_home_aliases}
	$env.config.hooks.env_change = ($env.config.hooks.env_change | upsert $key ($hooks | append $hook))
}
do --env $tg_home_aliases null null
