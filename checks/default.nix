# Every check of the flake. Build them one at a time, capped (AGENTS.md,
# "Commands"); never `nix flake check` without a memory cap. The leak check
# and the type check harness are copied from pi-task-router.
{
  self,
  pkgs,
  lib,
  # The real pi of the end-to-end checks (the flake input `pi`), and the
  # actor of e2e-child (pi-setup's actor-subagents).
  pi,
  actor,
}: let
  system = pkgs.stdenv.hostPlatform.system;
  leakLib = import ./leak {inherit lib pkgs;};
  npm = import ./npm {inherit lib pkgs;};
  typecheck = import ./typecheck {
    inherit lib pkgs;
    inherit (npm) nodeModules;
  };
  # What tsc sees: the extension, its tests, the e2e harness, and package.json
  # ("type": "module").
  typed = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [../package.json ../extensions ../test ../e2e];
  };
  piVersion = import ./pi-version.nix {inherit pkgs lib pi;};
  e2e = import ./e2e.nix {inherit pkgs lib pi actor piVersion;};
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
  # The end-to-end pi: at least the minimum, the type check's version.
  pi-version = piVersion;
  # The real pi against a fake Anthropic server (e2e/, checks/e2e.nix).
  e2e-retry = e2e "retry";
  e2e-continue = e2e "continue";
  e2e-noretry = e2e "noretry";
  e2e-thread = e2e "thread";
  e2e-abort = e2e "abort";
  e2e-steer = e2e "steer";
  e2e-child = e2e "child";
  e2e-restart = e2e "restart";
  # The citations test over every tracked file (the unit build sees only the
  # package's sources): the flake's own source is the git-tracked tree.
  citations = pkgs.runCommand "citations" {nativeBuildInputs = [pkgs.nodejs];} ''
    node --test --experimental-strip-types ${../.}/test/citations.test.ts
    touch $out
  '';
}
