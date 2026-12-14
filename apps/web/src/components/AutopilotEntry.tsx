import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { TimerIcon } from "lucide-react";
import { autopilot, openAutopilot } from "../state/autopilot";
import { Button } from "./ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "./ui/popover";

export function AutopilotEntry() {
  const reports = useAtomValue(autopilot.reports);
  const gt = useGT();
  if (!reports.length) return null;
  const active = reports.filter(({ snapshot }) => snapshot.status !== "finished").length;
  const label = active ? gt`Autopilot (${{ active }} active)` : gt`Autopilot report`;
  const button = (
    <Button
      size="icon-sm"
      variant="ghost"
      title={label}
      aria-label={label}
      onClick={reports.length === 1 ? () => openAutopilot(reports[0]!.environmentId) : undefined}
    >
      <TimerIcon className="size-4" />
      {active > 0 && (
        <span className="absolute -top-0.5 -right-0.5 min-w-3.5 rounded-full bg-primary text-3xs/3.5 text-primary-foreground">
          {active}
        </span>
      )}
    </Button>
  );
  return (
    <div className="pointer-events-auto flex shrink-0 items-center">
      {reports.length === 1 ? (
        button
      ) : (
        <Popover>
          <PopoverTrigger render={button} />
          <PopoverPopup align="start">
            {reports.map((server) => (
              <Button
                key={server.environmentId}
                variant="ghost"
                className="w-full justify-start"
                onClick={() => openAutopilot(server.environmentId)}
              >
                {server.label} · {server.snapshot.status}
              </Button>
            ))}
          </PopoverPopup>
        </Popover>
      )}
    </div>
  );
}
