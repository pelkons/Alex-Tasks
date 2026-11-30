#!/usr/bin/env bash
# Checks that the coding agent you chose is installed and that YOU are logged in, with one tiny headless call (it uses your own account and
# your own quota). Usage: deploy/check-agent.sh claude-code|codex|antigravity|gemini
# (gemini: the old Gemini CLI when Antigravity CLI is not installed, otherwise Antigravity CLI, as in the app)
set -uo pipefail
a="${1:-${MESIMOT_AGENT:-claude-code}}"
case "$a" in
  claude-code) bin=claude; cmd=(claude -p "Reply with the single word OK" --max-turns 1);;
  codex)       bin=codex;  cmd=(codex exec --skip-git-repo-check --sandbox read-only "Reply with the single word OK");;
  antigravity|gemini)
    agy="${MESIMOT_AGY_BIN:-$(command -v agy || echo "$HOME/.local/bin/agy")}"
    if [ "$a" = gemini ] && [ ! -x "$agy" ] && command -v gemini >/dev/null; then bin=gemini; cmd=(gemini -p "Reply with the single word OK")
    else a=antigravity; bin="$agy"; cmd=("$agy" "-p=Reply with the single word OK" --disable-slash-commands --model gemini-4-hydrogen-low); fi;;
  *) echo "usage: $0 claude-code|codex|antigravity|gemini"; exit 2;;
esac
# the long-lived Claude token (claude setup-token) is what the assistant uses when it exists: check that one
tf="${MESIMOT_CLAUDE_TOKEN_FILE:-$HOME/.config/mesimot/claude-token}"; [ "$a" = claude-code ] && [ -z "${CLAUDE_CODE_OAUTH_TOKEN:-}" ] && [ -s "$tf" ] && export CLAUDE_CODE_OAUTH_TOKEN="$(tr -d '[:space:]' < "$tf")" && echo "$a: using the long-lived token in $tf"
command -v "$bin" >/dev/null || { [ "$a" = antigravity ] && echo "$a: install it with: curl -fsSL https://antigravity.google/cli/install.sh | bash"; echo "$a: '$bin' is not installed. Install it from the vendor's official instructions, then run it once to log in."; exit 1; }
echo "$a: running one tiny headless call with your own login..."
out="$(timeout 120 "${cmd[@]}" 2>&1)" && echo "$out" | grep -qi "ok" && { echo "$a: installed and logged in"; exit 0; }
echo "$a: the call did not succeed. Run '$bin' once by hand and log in; then try again. Output:"; echo "$out" | tail -5; exit 1
