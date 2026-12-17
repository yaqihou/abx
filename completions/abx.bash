# bash completion for abx (Agent Bridge Exchange).
# The candidates come from the command itself (`abx __complete -- <words>`).
# Registered with: my-apps-cc completions add abx --zsh completions/_abx --bash completions/abx.bash

_abx() {
  local cur=${COMP_WORDS[COMP_CWORD]} line want=
  local -a found=()
  COMPREPLY=()
  while IFS= read -r line; do
    case $line in
      :files | :dirs) want=${line#:} ;;
      ?*) found+=("${line%%$'\t'*}") ;;
    esac
  done < <(abx __complete -- "${COMP_WORDS[@]:1:COMP_CWORD}" 2>/dev/null)
  local IFS=$'\n'
  COMPREPLY=($(compgen -W "${found[*]}" -- "$cur"))
  case $want in
    files) COMPREPLY+=($(compgen -f -- "$cur")); compopt -o filenames 2>/dev/null ;;
    dirs) COMPREPLY+=($(compgen -d -- "$cur")); compopt -o filenames 2>/dev/null ;;
  esac
}
complete -F _abx abx
