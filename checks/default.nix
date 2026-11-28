# Every check of the flake. Build them one at a time, capped (AGENTS.md,
# "Commands"); never `nix flake check` without a memory cap. The leak check
# and the type check harness are copied from pi-task-router.
{
  self,
  pkgs,
  lib,
}: let
  system = pkgs.stdenv.hostPlatform.system;
  leakLib = import ./leak {inherit lib pkgs;};
  npm = import ./npm {inherit lib pkgs;};
  typecheck = import ./typecheck {
    inherit lib pkgs;
    inherit (npm) nodeModules;
  };
  # What tsc sees: the extension, its tests, and package.json ("type": "module").
  typed = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [../package.json ../extensions ../test];
  };
in {
  # The unit tests run when the package builds (package.nix).
  unit = self.packages.${system}.quota-wait;
  typecheck = typecheck.typecheck {
    name = "quota-wait";
    src = typed;
  };
  typecheck-harness = typecheck.selftest;
  npm-deps = npm.check;
  leak = leakLib.check ../.;
  leak-selftest = leakLib.selftest;
  # The citations test over every tracked file (the unit build sees only the
  # package's sources): the flake's own source is the git-tracked tree.
  citations = pkgs.runCommand "citations" {nativeBuildInputs = [pkgs.nodejs];} ''
    node --test --experimental-strip-types ${../.}/test/citations.test.ts
    touch $out
  '';
}
