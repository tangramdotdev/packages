set -eu -o pipefail

# Give the sandbox a personal helper that answers for any host.
home=$(mktemp -d)
trap 'rm -rf -- "$home"' EXIT
cd "$home"
export HOME="$home" GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
mkdir -p "$HOME/.config/gh"
cat > "$HOME/helper" <<'EOF'
echo username=example
echo "password=$1"
EOF
git config --file "$HOME/.gitconfig" credential.helper '!sh ~/helper personal'

# Check the credential locally without printing it or contacting a remote.
check() {
	git credential fill <<<"url=https://$1" | grep -Fx "password=$2" >/dev/null
}

# GitHub should require a login even when the personal helper can answer.
check example.org personal
if git credential fill <<<'url=https://github.com' >/dev/null 2>&1; then
	echo "Git unexpectedly found a GitHub credential before login." >&2
	exit 1
fi

# Supply a disposable login and override it for one command.
printf 'version: 1\naliases:\n  co: pr checkout\n' > "$HOME/.config/gh/config.yml"
printf 'github.com:\n  user: example\n  oauth_token: fixture\n' > "$HOME/.config/gh/hosts.yml"
cp "$HOME/.config/gh/hosts.yml" before
test "$GH_PAGER" = cat
gh alias list | grep -F 'pr checkout' >/dev/null
check github.com fixture
GH_TOKEN=temporary check github.com temporary
check github.com fixture

# Override only the GitHub helper in one repository.
git init -q project
(
	cd project
	git config --local credential.https://github.com.helper ""
	git config --local --add credential.https://github.com.helper '!sh ~/helper project'
	check github.com project
	check example.org personal
)
check github.com fixture
GIT_CONFIG_GLOBAL="$HOME/.gitconfig" check github.com personal
cmp before "$HOME/.config/gh/hosts.yml"
