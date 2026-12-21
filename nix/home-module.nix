{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.services.share-chat;
in
{
  options.services.share-chat = {
    enable = lib.mkEnableOption "Share Chat";

    package = lib.mkOption {
      type = lib.types.package;
      default = pkgs.callPackage ./package.nix { };
      description = "Share Chat package to use.";
    };

    host = lib.mkOption {
      type = lib.types.str;
      default = "0.0.0.0";
      description = "Address to listen on.";
    };

    port = lib.mkOption {
      type = lib.types.port;
      default = 8080;
      description = "Port to listen on.";
    };

    dataDir = lib.mkOption {
      type = lib.types.str;
      default = "${config.xdg.dataHome}/share-chat";
      description = "Directory for local data and temporary upload files.";
    };

    environmentFile = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = ''
        File with secrets such as S3 credentials.
        Pass it as a string so the file is not copied into the Nix store,
        for example "${config.home.homeDirectory}/.config/share-chat/env" (mode 0600).
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    systemd.user.tmpfiles.rules = [
      "d ${cfg.dataDir} 0700 - - -"
    ];

    systemd.user.services.share-chat = {
      Unit = {
        Description = "Share Chat";
        After = [ "network.target" ];
      };

      Install.WantedBy = [ "default.target" ];

      Service = {
        ExecStart = "${cfg.package}/bin/share-chat";
        WorkingDirectory = cfg.dataDir;

        Environment = [
          "HOST=${cfg.host}"
          "PORT=${toString cfg.port}"
          "DATA_DIR=${cfg.dataDir}"
        ];
        EnvironmentFile = lib.optional (cfg.environmentFile != null) cfg.environmentFile;

        Restart = "on-failure";
        RestartSec = 5;

        NoNewPrivileges = true;
        PrivateTmp = true;
        PrivateDevices = true;
        ProtectSystem = "strict";
        ProtectKernelTunables = true;
        ProtectKernelModules = true;
        ProtectControlGroups = true;
        ReadWritePaths = [ cfg.dataDir ];
        RestrictAddressFamilies = [
          "AF_INET"
          "AF_INET6"
          "AF_UNIX"
        ];
        RestrictSUIDSGID = true;
        LockPersonality = true;
      };
    };
  };
}
