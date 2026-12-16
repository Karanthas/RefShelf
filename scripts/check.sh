#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sources=(mac/Library.swift scripts/Check.swift)
if [[ "${1:-}" == agent ]]; then
  sources=(mac/Library.swift mac/Index.swift mac/Agent.swift scripts/AgentCheck.swift)
fi
swiftc -swift-version 5 -target "$(uname -m)-apple-macos26.0" -module-cache-path build/cache "${sources[@]}" -o "$work/check"
"$work/check" "$work"
