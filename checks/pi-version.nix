# The pi of the end-to-end checks (the flake input `pi`) is at least the
# minimum quota-wait supports, and it is the very version whose declarations
# the type check reads (checks/npm): one version of pi, two sources. Every
# end-to-end check depends on this one.
{
  pkgs,
  lib,
  pi,
  # The minimum pi quota-wait supports.
  min ? "1.7.0",
  # The version of pi's npm package in the type check's toolchain.
  npmVersion ? (lib.importJSON ./npm/package.json).devDependencies."@earendil-works/pi-coding-agent",
}:
pkgs.runCommand "pi-version" {} ''
  export HOME=$TMPDIR/home PI_OFFLINE=1
  mkdir -p "$HOME"
  v=$(${pi}/bin/pi --version | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1)
  min=${lib.escapeShellArg min}
  if [ -z "$v" ] || [ "$(printf '%s\n' "$min" "$v" | sort -V | head -n 1)" != "$min" ]; then
    echo "e2e: pi >= $min required (after_provider_response on HTTP errors), found $v" >&2
    exit 1
  fi
  npm=${lib.escapeShellArg npmVersion}
  if [ "$v" != "$npm" ]; then
    echo "e2e: pi $v, but the type check reads pi $npm (checks/npm/package.json): one version of pi" >&2
    exit 1
  fi
  echo "pi $v"
  touch $out
''
