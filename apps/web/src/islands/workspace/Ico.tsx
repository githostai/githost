import type { ReactNode } from "react";
import { ICONS, type IconName } from "../../components/icons";

/** An icon from githost's set, decorative: the words beside it say the thing. */
export function Ico({ name }: { name: IconName }): ReactNode {
  return (
    <svg
      className="octicon"
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: ICONS[name] }}
    />
  );
}
