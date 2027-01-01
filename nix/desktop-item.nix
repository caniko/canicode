{
  pkgs,
  executable,
}:
pkgs.makeDesktopItem {
  name = "canicode-desktop";
  desktopName = "Canicode";
  exec = "${executable} %U";
  icon = "canicode-desktop";
  categories = ["Development"];
  mimeTypes = ["x-scheme-handler/canicode" "x-scheme-handler/t3code"];
}
