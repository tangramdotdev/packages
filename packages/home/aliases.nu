# Nushell resolves an alias when it parses a line, so queue the definitions as code to run before the next prompt.
let tg_home_aliases = {|before, after|
	let active = $env
		| transpose name value
		| where name =~ '^TG_HOME_ALIAS_[a-z][a-z0-9_]*$'
		| where value =~ '^\w[\w.+-]*( [\w./+-]+)*$'
		| update name {|it| $it.name | str replace TG_HOME_ALIAS_ '' }
	if $active == $env._tg_home_active? { return }

	# Keep the original definition of each alias until the environment stops overriding it.
	let saved = $env._tg_home_saved? | default {}
	let originals = $active.name | reduce --fold {} {|name, originals|
		let current = scope aliases | where name == $name | get -o 0.expansion
		$originals | insert $name (if $name in $saved { $saved | get $name } else { $current })
	}
	let restore = $saved | transpose name value | where name not-in $active.name | each {|it|
		if $it.value == null { $"hide ($it.name)" } else { $"alias ($it.name) = ($it.value)" }
	}
	let apply = $active | each {|it| $"alias ($it.name) = ^($it.value)" }
	$env._tg_home_active = $active
	$env._tg_home_saved = $originals

	# Remove the queued hook once it runs.
	let cleanup = '$env.config.hooks.pre_prompt = ($env.config.hooks.pre_prompt | where {|it| (try { $it.name }) != home-aliases })'
	$env.config.hooks.pre_prompt ++= [{ name: home-aliases, code: ([...$restore ...$apply $cleanup] | str join (char nl)) }]
}

# Tangram can change the environment in its PWD hook, after the hooks for other variables have run.
for variable in [PWD TANGRAM_ENVIRONMENT_STATE] {
	$env.config.hooks.env_change = $env.config.hooks.env_change | upsert $variable {|it| $it | get -o $variable | default [] | append $tg_home_aliases }
}
do --env $tg_home_aliases null null
