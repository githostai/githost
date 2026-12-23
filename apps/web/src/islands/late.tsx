// A part of an island loaded when it's wanted, such as a terminal or the file editor. Its script may not come: the
// connection dropped, or githost was updated since the page was opened and the old file is gone (githost/githost#867).
// Then the part says so in its own place, with Reload, and what's around it stays. Without this, React would take
// the whole island off the page.
import { lazy, type ComponentType, type LazyExoticComponent } from "react";

function NotLoaded() {
  return (
    <div className="ws-note late-missing" role="status">
      <p>
        This part of the page didn't load. githost may have been updated since
        you opened the page.
      </p>
      <button
        type="button"
        className="btn btn-sm"
        onClick={() => {
          location.reload();
        }}
      >
        Reload
      </button>
    </div>
  );
}

/** `lazy`, for a part that says so when its script doesn't come. */
export const late = <P extends object>(
  load: () => Promise<{ default: ComponentType<P> }>,
): LazyExoticComponent<ComponentType<P>> =>
  lazy(() => load().catch(() => ({ default: NotLoaded })));
