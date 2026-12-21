{
  description = "Fugudrop - a one-room, account-free chat for sharing text and files between devices";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
      mkNpmDeps = pkgs: pkgs.callPackage ./nix/deps.nix { };
    in
    {
      packages = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.callPackage ./nix/package.nix { npmDeps = mkNpmDeps pkgs; };
        }
      );

      devShells = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.mkShell {
            packages = [
              pkgs.nodejs_22
              pkgs.curl
              pkgs.biome
            ];
          };
        }
      );

      nixosModules.default = import ./nix/module.nix;

      checks = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          mkCheck =
            name: command: extraArgs:
            pkgs.callPackage ./nix/check.nix (
              {
                inherit command name;
                npmDeps = mkNpmDeps pkgs;
              }
              // extraArgs
            );
        in
        {
          lint = mkCheck "lint" "npm run lint" { nativeBuildInputs = [ pkgs.biome ]; };
          format = mkCheck "format" "npm run format:check" { nativeBuildInputs = [ pkgs.biome ]; };
          test = mkCheck "test" "npm test" { };
          package = self.packages.${system}.default;
        }
      );

      apps = forAllSystems (
        system:
        let
          mkApp =
            name: description:
            {
              type = "app";
              program = "${self.checks.${system}.${name}}/bin/${name}";
              meta.description = description;
            };
        in
        {
          lint = mkApp "lint" "Biome で lint と整形を検査する";
          format = mkApp "format" "Biome で整形を検査する";
          test = mkApp "test" "テストを実行する";
        }
      );
    };
}
