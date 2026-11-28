# The type check: `tsc --noEmit --strict --allowImportingTsExtensions` over
# every .ts file of a source tree, with typescript, @types/node and pi's types
# from the committed npm lock (../npm). The extra flags are for pi's
# declarations (its dependencies' .d.ts import JSON without import attributes
# and name packages that are not installed) and for the "type": "module"
# sources: --skipLibCheck, --module nodenext, --target es2023, --types node.
# Copied from pi-task-router, runner renamed.
{
  lib,
  pkgs,
  nodeModules,
}: rec {
  runner = pkgs.writeShellApplication {
    name = "pi-quota-wait-tsc";
    runtimeInputs = [pkgs.nodejs pkgs.coreutils pkgs.findutils];
    text = ''
      src=''${1:?usage: pi-quota-wait-tsc <source dir>}
      work=$(mktemp -d)
      trap 'rm -rf "$work"' EXIT
      cp -r "$src"/. "$work"/
      chmod -R u+w "$work"
      cd "$work"
      ln -sfn ${nodeModules}/node_modules node_modules
      mapfile -t files < <(find . -path ./node_modules -prune -o -name '*.ts' -print | LC_ALL=C sort)
      if [ "''${#files[@]}" -eq 0 ]; then
        echo "pi-quota-wait-tsc: no .ts files under $src" >&2
        exit 2
      fi
      node node_modules/typescript/bin/tsc --noEmit --strict --allowImportingTsExtensions \
        --skipLibCheck --module nodenext --target es2023 --types node "''${files[@]}"
    '';
  };

  typecheck = {
    name,
    src,
  }:
    pkgs.runCommand "typecheck-${name}" {} ''
      ${lib.getExe runner} ${src}
      touch $out
    '';

  # The runner accepts a clean tree and rejects, each for its reason: an
  # implicit any, a wrong use of pi's declarations (so pi's types do resolve),
  # and a tree without .ts files.
  selftest = pkgs.runCommand "typecheck-harness" {nativeBuildInputs = [pkgs.gnugrep pkgs.nodejs];} ''
    set -euo pipefail
    tsc=${lib.getExe runner}
    fx=${./fixtures}
    want=${lib.escapeShellArg "Version ${(lib.importJSON ../npm/package.json).devDependencies.typescript}"}
    got=$(node ${nodeModules}/node_modules/typescript/bin/tsc --version)
    [ "$got" = "$want" ] || { echo "FAIL version: $got, want $want" >&2; exit 1; }
    echo "ok version $got"

    $tsc "$fx/ok" || { echo "FAIL ok: rejected" >&2; exit 1; }
    echo "ok ok"
    reject() {
      local out st=0
      out=$($tsc "$fx/$1" 2>&1) || st=$?
      [ "$st" -ne 0 ] || { echo "FAIL $1: accepted" >&2; exit 1; }
      grep -qF -- "$2" <<<"$out" || { echo "FAIL $1: rejected without '$2':" >&2; echo "$out" >&2; exit 1; }
      echo "ok $1 rejected with $2"
    }
    reject bad-strict 'error TS7006'
    reject bad-pi 'error TS2322'
    reject no-ts 'no .ts files'
    touch $out
  '';
}
