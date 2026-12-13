import type { ImageSourcePropType } from "react-native";

export const SOURCE_CONTROL_LINK_ICON_SOURCES: Readonly<Record<string, ImageSourcePropType>> = {
  forgejo: require("../../assets/link-icons/forgejo.png"),
  github: require("../../assets/link-icons/github.png"),
  gitlab: require("../../assets/link-icons/gitlab.png"),
};
