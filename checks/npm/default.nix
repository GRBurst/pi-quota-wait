# The type check's toolchain from the committed lock (./package.json,
# ./package-lock.json): typescript, @types/node and pi's own packages, whose
# declarations the extension is checked against. pi's version here is the
# minimum the extension supports (spec R43); the locked npm package stands in
# for the pi derivation until the end-to-end checks bring one.
{
  lib,
  pkgs,
}: rec {
  nodeModules = pkgs.buildNpmPackage {
    pname = "pi-quota-wait-test-deps";
    version = "0";
    src = lib.fileset.toSource {
      root = ./.;
      fileset = lib.fileset.unions [./package.json ./package-lock.json];
    };
    npmDepsHash = "sha256-Dig2Atl3Yb7xcKsTv7s+llFxMRjegIyuZA8bKTMew1g=";
    npmDepsFetcherVersion = 2;
    dontNpmBuild = true;
    installPhase = ''
      runHook preInstall
      mkdir -p $out
      cp -r node_modules $out/node_modules
      runHook postInstall
    '';
  };

  # The toolchain is what the lock declares.
  check = let
    declared = (lib.importJSON ./package.json).devDependencies;
    pinned = ["typescript" "@types/node" "@earendil-works/pi-coding-agent"];
  in
    pkgs.runCommand "npm-deps" {nativeBuildInputs = [pkgs.jq];} ''
      set -euo pipefail
      ${lib.concatMapStrings (name: ''
          got=$(jq -r .version ${nodeModules}/node_modules/${name}/package.json)
          if [ "$got" != ${lib.escapeShellArg declared.${name}} ]; then
            echo "FAIL ${name}: installed $got, package.json declares ${declared.${name}}" >&2
            exit 1
          fi
          echo "ok ${name} $got"
        '')
        pinned}
      touch $out
    '';
}
