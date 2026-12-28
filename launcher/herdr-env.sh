# Git Bash launchers: source this file before starting the AI.
#   . '<install>/launcher/herdr-env.sh'
# Call herdwarden_exit to restore; not needed when the launcher ends with exec.
_hm_launcher=$(cygpath -m "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)")
if _hm_text=$(node "$_hm_launcher/../bin/herdr-env.mjs" --format sh); then
  eval "$_hm_text"
else
  # Never fall back to the live Herdr: use an address nobody listens on, keep the real one for manager scripts.
  if [ -n "${HERDR_SOCKET_PATH:-}" ] && [ "$HERDR_SOCKET_PATH" != "${HERDWARDEN_GATEWAY:-}" ]; then
    export HERDWARDEN_SOCKET="$HERDR_SOCKET_PATH"
  fi
  export HERDWARDEN_GATEWAY="$_hm_launcher/gateway-unavailable.sock"
  export HERDR_SOCKET_PATH="$HERDWARDEN_GATEWAY"
fi
unset _hm_text _hm_launcher _hm_dir _hm_rest
