#!/bin/sh
set -eu
rg --version | head -1 | grep '^ripgrep 13\.'
check() {
  matches=$(printf '%s\n' "$1" | rg --json --no-config --hidden --crlf --ignore-case --fixed-strings --word-regexp -- "$2")
  printf '%s\n' "$matches" | grep '"type":"match"'
  starts=$(printf '%s\n' "$matches" | grep -o '"start":[0-9]*' | cut -d: -f2 | paste -sd,)
  test "$starts" = "$3"
}
check 'a,a,a' a 0,2,4
check '+++' + 0,2
