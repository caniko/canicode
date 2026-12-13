import { msg, T, useMessages } from "gt-react";
import { RepeatIcon } from "lucide-react";
import { memo } from "react";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { ComposerControl, ComposerControlIcon, type ComposerControlSize } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import { loopControlLabel, type LoopState } from "./loopMode.logic";
import { useLoopModeStore } from "./loopModeStore";
import { useComposerMenuState } from "./useComposerMenuState";

/** Off, a run count, or until stopped, as the radio value. */
function loopChoiceValue(loop: LoopState | null) {
  if (loop === null) return "off";
  return loop.remaining === null ? "unlimited" : String(loop.remaining);
}

export function ComposerLoopOptions(props: { threadKey: string; onChosen?: () => void }) {
  const { threadKey, onChosen } = props;
  const loop = useLoopModeStore((state) => state.loops[threadKey] ?? null);
  const active = loop !== null && loop.prompt !== null;
  return (
    <MenuRadioGroup
      value={loopChoiceValue(loop)}
      onValueChange={(value) => {
        const { setRuns, disarm } = useLoopModeStore.getState();
        if (value === "off") disarm(threadKey);
        else setRuns(threadKey, value === "unlimited" ? null : Number(value));
        onChosen?.();
      }}
    >
      <MenuRadioItem value="off">
        <T>Off</T>
      </MenuRadioItem>
      <MenuRadioItem value="3">{active ? <T>3 more runs</T> : <T>3 times</T>}</MenuRadioItem>
      <MenuRadioItem value="5">{active ? <T>5 more runs</T> : <T>5 times</T>}</MenuRadioItem>
      <MenuRadioItem value="10">{active ? <T>10 more runs</T> : <T>10 times</T>}</MenuRadioItem>
      <MenuRadioItem value="unlimited">
        <T>Until stopped</T>
      </MenuRadioItem>
    </MenuRadioGroup>
  );
}

export const ComposerLoopControl = memo(function ComposerLoopControl(props: {
  threadKey: string;
  size?: ComposerControlSize;
  hidden?: boolean;
}) {
  const size = props.size ?? "sm";
  const messages = useMessages();
  const composerFloatingLayerProps = useComposerMenuProps();
  const [open, setOpen] = useComposerMenuState(props.hidden);
  const loop = useLoopModeStore((state) => state.loops[props.threadKey] ?? null);
  const label = loop === null ? messages(msg("Loop")) : loopControlLabel(loop, messages);
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger
        render={
          <ComposerControl
            size={size}
            className="shrink-0 whitespace-nowrap"
            aria-label={label}
            aria-pressed={loop !== null}
          />
        }
      >
        <ComposerControlIcon icon={RepeatIcon} size={size} />
        <span data-composer-control-label className="hidden sm:inline">
          {label}
        </span>
      </MenuTrigger>
      <MenuPopup align="start" {...composerFloatingLayerProps}>
        <ComposerLoopOptions threadKey={props.threadKey} onChosen={() => setOpen(false)} />
      </MenuPopup>
    </Menu>
  );
});
