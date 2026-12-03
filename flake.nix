{
  description = "pi-quota-wait: a pi extension that turns an exhausted subscription quota window into a timed pause and resume";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";
    # Check-only: the real pi of the end-to-end checks, built by its own flake
    # (not followed, so its build is upstream's). Its version equals the type
    # check's npm package (checks/pi-version.nix).
    pi.url = "github:earendil-works/pi/v1.7.0";
  };

  outputs = {
    self,
    nixpkgs,
    pi,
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
    };
  };
}
