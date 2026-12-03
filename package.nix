# The pi package, tested at build time: node --test over test/*.test.ts in
# checkPhase. pi loads the extension uncompiled (type stripping), so node's
# test runner is the whole toolchain.
{
  lib,
  stdenvNoCC,
  nodejs,
}: let
  manifest = lib.importJSON ./package.json;
in
  stdenvNoCC.mkDerivation {
    pname = manifest.name;
    inherit (manifest) version;
    src = lib.fileset.toSource {
      root = ./.;
      fileset = lib.fileset.unions [./package.json ./extensions ./test ./NOTICE ./LICENSE ./AGENTS.md ./README.md ./docs];
    };
    nativeBuildInputs = [nodejs];
    dontBuild = true;
    doCheck = true;
    checkPhase = ''
      runHook preCheck
      export HOME=$TMPDIR/home
      mkdir -p "$HOME"
      node --test --experimental-strip-types test/*.test.ts
      runHook postCheck
    '';
    installPhase = ''
      runHook preInstall
      mkdir -p $out
      cp -r package.json extensions NOTICE LICENSE $out/
      runHook postInstall
    '';
  }
