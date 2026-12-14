import type { RuntimeMode } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { memo, useRef } from "react";
import { EllipsisIcon } from "lucide-react";
import { Menu, MenuItem, MenuPopup, MenuSeparator as MenuDivider, MenuTrigger } from "../ui/menu";
import { ComposerControl, ComposerControlIcon } from "./ComposerControl";
import { ComposerLoopOptions } from "./ComposerLoopControl";
import { focusRequestedPermission, useComposerMenuProps } from "./composerEventScope";
import { useComposerMenuState } from "./useComposerMenuState";
import { ComposerPermissionsSection, type RuntimeModeOption } from "./ComposerFooterControls";

export const CompactComposerControlsMenu = memo(function CompactComposerControlsMenu(props: {
  runtimeMode: RuntimeMode;
  runtimeModeOptions: ReadonlyArray<RuntimeModeOption>;
  /** Set while the loop control is among the hidden blocks. */
  loopThreadKey?: string | undefined;
  onShowShift?: (() => void) | undefined;
  planModeActive?: boolean;
  onTogglePlanMode?: (() => void) | undefined;
  showPermissions: boolean;
  size?: "sm" | "xs";
  /** Close the portaled popup when its trigger hides. */
  hidden?: boolean;
  onRuntimeModeChange: (mode: RuntimeMode) => void;
}) {
  const gt = useGT();
  const composerFloatingLayerProps = useComposerMenuProps();
  const size = props.size ?? "sm";
  const [open, setOpen] = useComposerMenuState(props.hidden);
  const triggerRef = useRef<HTMLButtonElement>(null);

  return (
    <Menu
      open={open}
      onOpenChange={setOpen}
      onOpenChangeComplete={(isOpen) => focusRequestedPermission(isOpen, triggerRef.current)}
    >
      <MenuTrigger
        render={
          <ComposerControl
            ref={triggerRef}
            size={size}
            className="shrink-0"
            aria-label={gt`More composer controls`}
            data-composer-shortcut={props.showPermissions ? "composer.mode" : undefined}
          />
        }
      >
        <ComposerControlIcon icon={EllipsisIcon} size={size} />
      </MenuTrigger>
      <MenuPopup align="start" {...composerFloatingLayerProps}>
        {props.onTogglePlanMode ? (
          <MenuItem onClick={props.onTogglePlanMode}>
            {props.planModeActive ? gt`Switch to Build mode` : gt`Switch to Plan mode`}
          </MenuItem>
        ) : null}
        {props.loopThreadKey !== undefined && props.onShowShift ? (
          <MenuItem onClick={props.onShowShift}>
            <T>Autopilot</T>
          </MenuItem>
        ) : props.loopThreadKey !== undefined ? (
          <>
            <div className="px-2 py-1.5 font-medium text-muted-foreground text-xs">
              <T>Loop</T>
            </div>
            <ComposerLoopOptions threadKey={props.loopThreadKey} />
            {props.showPermissions ? <MenuDivider /> : null}
          </>
        ) : null}
        {props.showPermissions ? (
          <ComposerPermissionsSection
            runtimeMode={props.runtimeMode}
            runtimeModeOptions={props.runtimeModeOptions}
            onRuntimeModeChange={props.onRuntimeModeChange}
          />
        ) : null}
      </MenuPopup>
    </Menu>
  );
});
