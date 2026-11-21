#!/usr/bin/env bash
set -euo pipefail
# This installer matches the Linux x64 Actions runner. Other hosts can supply TEMPORAL_CLI.
case "$(uname -s)/$(uname -m)" in
  Linux/x86_64) ;;
  *) echo '请提供本机可执行的 TEMPORAL_CLI，Linux x64 可用此安装器。' >&2; exit 1;;
esac
version=1.10.1
archive_sha=4c1500e2ce2d4de136e5fe8852d9b7f82eb62f19b6b383b3e0c040519a9d20b1
binary_sha=960afddde142595ea4bf6c74f0213b4634a4ef2ef8778c2e930af2cce30d7c8a
tool_dir="$(git rev-parse --path-format=absolute --git-common-dir)/experiment-tools"
mkdir -p "$tool_dir"
target="$tool_dir/temporal"
verify() { printf '%s  %s\n' "$1" "$2" | sha256sum --check --status; }
if [[ -x "$target" ]] && verify "$binary_sha" "$target"; then
  "$target" --version
  exit 0
fi
stage="$(mktemp -d "$tool_dir/.install.XXXXXX")"
trap 'rm -rf -- "$stage"' EXIT
if [[ -n "${TEMPORAL_CLI:-}" && -f "$TEMPORAL_CLI" ]] && verify "$binary_sha" "$TEMPORAL_CLI"; then
  install -m 755 "$TEMPORAL_CLI" "$stage/temporal"
else
  asset="temporal_cli_${version}_linux_amd64.tar.gz"
  curl --fail --location --retry 3 --silent --show-error "https://github.com/temporalio/cli/releases/download/v$version/$asset" --output "$stage/cli.tgz"
  verify "$archive_sha" "$stage/cli.tgz"
  tar -xzf "$stage/cli.tgz" -C "$stage" temporal
  verify "$binary_sha" "$stage/temporal"
  chmod 755 "$stage/temporal"
fi
mv -f "$stage/temporal" "$target"
"$target" --version
