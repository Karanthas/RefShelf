#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sources=(scripts/Check.swift)
flags=(-swift-version 5)
if [[ "${REFSHELF_AGENT:-1}" == 0 ]]; then flags+=(-D DESKTOP_ONLY); fi
input=("$work")
agent_sources=(mac/Index.swift mac/Agent.swift mac/AgentChanges.swift mac/Evidence.swift mac/Research.swift)
if [[ "${REFSHELF_AGENT:-1}" == 0 && ("${1:-}" == agent || "${1:-}" == import || "${1:-}" == research) ]]; then
  echo "该检查需要启用 Agent 兼容构建。" >&2
  exit 2
elif [[ "${1:-}" == sync || "${1:-}" == library-sync || "${1:-}" == attachment-sync || "${1:-}" == webdav-sync ]]; then
  flags+=(-D IMPORT_CHECK)
  if [[ "$1" == webdav-sync ]]; then flags+=(-D WEBDAV_CHECK); fi
  sources+=(mac/Index.swift scripts/SyncCheck.swift)
elif [[ "${1:-}" == metadata ]]; then
  flags+=(-D IMPORT_CHECK)
  sources+=(scripts/MetadataCheck.swift)
elif [[ "${1:-}" == maintenance ]]; then
  sources=(mac/Maintenance.swift scripts/MaintenanceCheck.swift)
elif [[ "${1:-}" == bib ]]; then
  sources=(mac/ProjectBib.swift scripts/ProjectBibCheck.swift)
elif [[ "${1:-}" == word ]]; then
  node scripts/word-check.mjs "$work/fixture.json"
  sources=(mac/Word.swift scripts/WordCheck.swift)
  input=("$work/fixture.json")
elif [[ "${1:-}" == import ]]; then
  flags+=(-D IMPORT_CHECK)
  sources+=("${agent_sources[@]}" scripts/ImportCheck.swift)
elif [[ "${1:-}" == agent || "${1:-}" == research ]]; then
  sources=("${agent_sources[@]}" scripts/AgentCheck.swift)
  if [[ "$1" == research ]]; then input=(--research "$work"); fi
elif [[ "${1:-}" == layout ]]; then
  sources=(mac/Index.swift mac/Evidence.swift scripts/LayoutCheck.swift)
fi
swiftc "${flags[@]}" -target "$(uname -m)-apple-macos26.0" -module-cache-path build/cache mac/Library.swift mac/LibrarySync.swift mac/SyncTransfer.swift mac/WebDAV.swift mac/ReferenceStore.swift mac/Import.swift mac/Lookup.swift "${sources[@]}" -o "$work/check"
if [[ "${1:-}" == sync || "${1:-}" == library-sync || "${1:-}" == attachment-sync || "${1:-}" == webdav-sync ]]; then
  options=(--offline --locked --manifest-path windows/rust/Cargo.toml --test sync)
  if [[ "${REFSHELF_AGENT:-1}" == 0 ]]; then options+=(--no-default-features); fi
  cargo test "${options[@]}" --no-run --message-format=json > "$work/cargo.jsonl"
  node scripts/sync-check.mjs "$work" "$1"
else
  "$work/check" "${input[@]}"
fi
