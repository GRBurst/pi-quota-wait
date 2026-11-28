{
  description = "pi-quota-wait: a pi extension that turns an exhausted subscription quota window into a timed pause and resume";

  inputs.nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";

  outputs = {
    self,
    nixpkgs,
  }: let
    system = "x86_64-linux";
    pkgs = nixpkgs.legacyPackages.${system};
    inherit (nixpkgs) lib;
  in {
    # The extension's sources, tested at build time (package.nix).
    packages.${system}.quota-wait = pkgs.callPackage ./package.nix {};

    formatter.${system} = pkgs.alejandra;

    checks.${system} = import ./checks {inherit self pkgs lib;};
  };
}
