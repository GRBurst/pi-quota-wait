# The end-to-end checks: the real pi (the flake input `pi`) against a fake
# Anthropic server on localhost, with quota-wait loaded by `-e`. Each case runs
# twice: as written (it must pass) and with quota-wait off (it must fail, so
# the case proves what quota-wait does). After pi-version: an e2e run on a pi
# the extension does not support says nothing.
{
  pkgs,
  lib,
  pi,
  actor,
  piVersion,
}: let
  # What the cases read: the harness, the extension, package.json ("type": "module").
  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [../package.json ../extensions ../e2e];
  };
in
  name:
    pkgs.runCommand "e2e-${name}" {nativeBuildInputs = [pkgs.nodejs];} ''
      : ${piVersion}
      export HOME=$TMPDIR/home QW_PI=${pi}/bin/pi QW_ACTOR=${actor}
      mkdir -p "$HOME"
      run() { node --experimental-strip-types --no-warnings ${src}/e2e/run.ts ${name} "$@"; }
      run
      if run --disabled; then
        echo "e2e-${name}: passes with quota-wait off, so it shows nothing about quota-wait" >&2
        exit 1
      fi
      touch $out
    ''
