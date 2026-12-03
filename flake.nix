{
  description = "pi-quota-wait: a pi extension that turns an exhausted subscription quota window into a timed pause and resume";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";
    # Check-only: the real pi of the end-to-end checks, built by its own flake
    # (not followed, so its build is upstream's). Its version equals the type
    # check's npm package (checks/pi-version.nix).
    pi.url = "github:earendil-works/pi/v1.7.0";
    # Check-only: pi-setup's patched actor-subagents (its package
    # `actor-subagents`), the actor of e2e-child. Its own check-only pi is ours.
    pi-setup = {
      url = "github:GRBurst/pi-setup";
      inputs.nixpkgs.follows = "nixpkgs";
      inputs.pi-upstream.follows = "pi";
    };
  };

  outputs = {
    self,
    nixpkgs,
    pi,
    pi-setup,
  }: let
    system = "x86_64-linux";
    pkgs = nixpkgs.legacyPackages.${system};
    inherit (nixpkgs) lib;
  in {
    # The extension's sources, tested at build time (package.nix).
    packages.${system}.quota-wait = pkgs.callPackage ./package.nix {};

    formatter.${system} = pkgs.alejandra;

    checks.${system} = import ./checks {
      inherit self pkgs lib;
      pi = pi.packages.${system}.pi;
      actor = pi-setup.packages.${system}.actor-subagents;
    };
  };
}
