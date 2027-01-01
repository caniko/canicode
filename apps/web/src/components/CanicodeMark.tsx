import { CANICODE_NAME } from "../branding.logic";

export function CanicodeMark({
  className,
  decorative = false,
}: {
  className?: string;
  decorative?: boolean;
}) {
  return (
    <img src="/canicode-logo.svg" alt={decorative ? "" : CANICODE_NAME} className={className} />
  );
}
