#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sources=(scripts/Check.swift)
flags=(-swift-version 5)
input="$work"
agent_sources=(mac/Index.swift mac/Agent.swift mac/AgentChanges.swift mac/Evidence.swift)
if [[ "${1:-}" == maintenance ]]; then
  sources=(mac/Maintenance.swift scripts/MaintenanceCheck.swift)
elif [[ "${1:-}" == bib ]]; then
  sources=(mac/ProjectBib.swift scripts/ProjectBibCheck.swift)
elif [[ "${1:-}" == word ]]; then
  node scripts/word-check.mjs "$work/fixture.json"
  sources=(mac/Word.swift scripts/WordCheck.swift)
  input="$work/fixture.json"
elif [[ "${1:-}" == import ]]; then
  flags+=(-D IMPORT_CHECK)
  sources+=("${agent_sources[@]}" scripts/ImportCheck.swift)
elif [[ "${1:-}" == agent ]]; then
  sources=("${agent_sources[@]}" scripts/AgentCheck.swift)
elif [[ "${1:-}" == layout ]]; then
  sources=(mac/Index.swift mac/Evidence.swift scripts/LayoutCheck.swift)
fi
swiftc "${flags[@]}" -target "$(uname -m)-apple-macos26.0" -module-cache-path build/cache mac/Library.swift mac/ReferenceStore.swift mac/Import.swift mac/Lookup.swift "${sources[@]}" -o "$work/check"
"$work/check" "$input"
