#!/usr/bin/env bash
# spawn-peer.sh <tmux-session|-> <dir> <name> [claude|codex] [brief-file]
#
# Start an ABX-connected helper session in a new tmux window.
# <tmux-session> "-" means the tmux session named after <dir>'s folder.
# The pane records who started it (@abx_owner = your ABX address), so you,
# the helper itself or the human can close it with `abx end <name>`.
# - Claude Code is started with the ABX channel, so messages wake it up.
# - Only the ABX development-channel prompt is confirmed automatically;
#   folder-trust prompts are left for you (trust project folders once by hand).
# The session's project comes from <dir> (its repository, or a declared path).
# Env: ABX_SPAWN_PROJECT       force a project name (sets ABX_PROJECT)
#      ABX_SPAWN_TMUX_SOCKET  use another tmux server (tmux -S)
#      ABX_SPAWN_ARGS          extra harness arguments (e.g. "--model sonnet")
#      ABX_SPAWN_OWNER         owner address (default: the ABX session of this pane)
set -euo pipefail

t() { if [[ -n ${ABX_SPAWN_TMUX_SOCKET:-} ]]; then tmux -S "$ABX_SPAWN_TMUX_SOCKET" "$@"; else tmux "$@"; fi; }

session=${1:?tmux session}
dir=${2:?working directory}
name=${3:?session name}
harness=${4:-claude}
brief=${5:-}
project=${ABX_SPAWN_PROJECT:-}
[[ $session == - ]] && session=$(basename "$(cd "$dir" && pwd)")
# tmux turns "." and ":" in a session name into "_" (my.site -> my_site), and in a
# target "." would mean a pane; "=name:" matches that session exactly, never by prefix
session=${session//[.:]/_}
owner=${ABX_SPAWN_OWNER:-$(abx whoami --json 2>/dev/null | sed -n 's/^ *"addr": *"\([^"]*\)".*/\1/p' | head -1)}

[[ $name =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || { echo "bad name: $name" >&2; exit 2; }
t has-session -t "=$session" 2>/dev/null || t new-session -d -s "$session" -c "$dir"

case $harness in
  claude) cmd="claude ${ABX_SPAWN_ARGS:-} --dangerously-load-development-channels server:abx" ;;
  codex) cmd="codex ${ABX_SPAWN_ARGS:-}" ;;
  *) echo "harness must be claude or codex" >&2; exit 2 ;;
esac

pane=$(t new-window -P -F '#{pane_id}' -t "=$session:" -n "$name" -c "$dir" \
  "env ABX_NAME=$name ${project:+ABX_PROJECT=$project} $cmd")
# pane options, and the pane id with them: a pane split off this window later is not this helper
if [[ -n $owner ]]; then
  t set-option -p -t "$pane" @abx_owner "$owner"
  t set-option -p -t "$pane" @abx_owner_pane "$pane"
fi
echo "started $harness as $name${project:+ (project $project)} in $dir, pane $pane${owner:+, helper of $owner}"

# wait for the UI; confirm the ABX dev-channel prompt; stop at anything else
for _ in $(seq 1 60); do
  sleep 0.5
  screen=$(t capture-pane -p -t "$pane" 2>/dev/null || true)
  if grep -q "I am using this for local development" <<<"$screen"; then
    t send-keys -t "$pane" Enter
    continue
  fi
  if grep -qiE "trust this folder|do you trust|New MCP server found" <<<"$screen"; then
    echo "pane $pane is waiting for you to answer a trust prompt; the brief is not sent" >&2
    exit 3
  fi
  if grep -qE "^(❯|›)" <<<"$screen"; then
    break
  fi
done

if [[ -n $brief && -f $brief ]]; then
  # a brief is the first prompt of the session; send it as one line
  t send-keys -t "$pane" -l "$(tr '\n' ' ' <"$brief")"
  sleep 0.3
  t send-keys -t "$pane" Enter
  echo "brief sent"
fi
