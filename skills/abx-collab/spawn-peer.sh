#!/usr/bin/env bash
# spawn-peer.sh <tmux-session|-> <dir> <name> [claude|codex] [brief-file]
#
# Start an ABX-connected helper session in a new tmux window: a thin wrapper
# around `abx spawn` (see `abx spawn --help`, or `abx spawn ... --dry-run`).
# <tmux-session> "-" lets ABX choose: the project's tmux session (its
# .abx-project, else a session started in the project's folder, else one
# named after it, else a new one). A git worktree counts as its main checkout.
# Env: ABX_SPAWN_PROJECT       force a project name (sets ABX_PROJECT)
#      ABX_SPAWN_TMUX_SOCKET  use another tmux server (tmux -S)
#      ABX_SPAWN_ARGS          extra harness arguments (e.g. "--model sonnet")
#      ABX_SPAWN_OWNER         owner address (default: the ABX session of this pane)
# Exit 3: the new pane waits on a folder-trust prompt; the brief was not sent.
set -euo pipefail

session=${1:?tmux session}
dir=${2:?working directory}
name=${3:?session name}
harness=${4:-claude}
brief=${5:-}

args=(spawn "$dir" "$name" --harness "$harness")
[[ $session != - ]] && args+=(--session "$session")
[[ -n $brief && -f $brief ]] && args+=(--brief "$brief")
exec abx "${args[@]}"
