{
  description = "Share Chat - a one-room, account-free chat for sharing text and files between devices";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    home-manager = {
      url = "github:nix-community/home-manager";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    {
      self,
      nixpkgs,
      home-manager,
    }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
    in
    {
      packages = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.callPackage ./nix/package.nix { };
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
            ];
          };
        }
      );

      homeModules.default = import ./nix/home-module.nix;
      homeModules.share-chat = self.homeModules.default;

      checks = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          home = home-manager.lib.homeManagerConfiguration {
            inherit pkgs;
            modules = [
              self.homeModules.default
              {
                home.username = "share-chat-test";
                home.homeDirectory = "/home/share-chat-test";
                home.stateVersion = "24.11";
                services.share-chat.enable = true;
              }
            ];
          };
          service = home.config.systemd.user.services.share-chat;
        in
        {
          package = self.packages.${system}.default;

          home-module = pkgs.runCommand "share-chat-home-module-check" { } ''
            echo "ExecStart: ${toString service.Service.ExecStart}"
            echo "Environment: ${toString service.Service.Environment}"
            test -n "${toString service.Service.ExecStart}"
            test -n "${toString service.Service.Environment}"
            echo ok > $out
          '';
        }
      );
    };
}
