import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { useDeadlinePassed } from "../../lib/clock";
import { copyThreadTranscript } from "../../lib/copyThreadTranscript";

export function CopyThreadTranscriptButton(props: {
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | null;
}) {
  const gt = useGT();
  const [copiedUntil, setCopiedUntil] = useState<number | null>(null);
  const expired = useDeadlinePassed(copiedUntil);
  const copied = copiedUntil !== null && !expired;
  const label = gt`Copy thread to clipboard`;

  return (
    <Menu
      accessibilityLabel={copied ? gt`Copied` : label}
      title={label}
      actions={[
        { id: "ai", title: gt`AI-friendly` },
        { id: "human", title: gt`Human-friendly` },
      ]}
      onPressAction={async ({ nativeEvent: { event: format } }) => {
        if (format !== "ai" && format !== "human") return;
        setCopiedUntil(null);
        if (
          await copyThreadTranscript({
            ...props.threadRef,
            format,
            workspaceRoot: props.workspaceRoot,
          })
        ) {
          setCopiedUntil(Date.now() + 1200);
        }
      }}
    >
      <View className="h-9 w-9 items-center justify-center rounded-full bg-screen">
        <SymbolView
          name={
            copied
              ? { ios: "checkmark", android: "check" }
              : { ios: "doc.on.doc", android: "content_copy" }
          }
          size={15}
          tintColorClassName="accent-foreground-muted"
        />
      </View>
    </Menu>
  );
}
