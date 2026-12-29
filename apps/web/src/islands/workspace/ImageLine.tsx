// One line for a codespace that isn't running on what its repository's devcontainer.json asks for (program#491):
// it runs on githost's standard image, and somebody whose tools are missing should know why. Put away, it stays
// away in this browser for that codespace, until it's a different image that's missing.
import { useState, type ReactNode } from "react";
import type { ImageAsked } from "@githost/lib/devcontainer";
import { Ico } from "./Ico.tsx";

const keyOf = (codespace: string): string =>
  `githost:image-missing:${codespace}`;
const saidOf = (missing: ImageAsked): string =>
  missing.by === "image" ? missing.image : missing.by;

/** Whether this browser was told, and put it away. A browser that keeps nothing shows it again. */
function putAway(codespace: string, missing: ImageAsked): boolean {
  try {
    return localStorage.getItem(keyOf(codespace)) === saidOf(missing);
  } catch {
    return false;
  }
}

export function ImageLine(props: {
  codespace: string;
  missing: ImageAsked;
}): ReactNode {
  const { codespace, missing } = props;
  // Drawn only once the machine has answered, so always in a browser (islands/Machine.tsx `Open`).
  const [away, setAway] = useState(() => putAway(codespace, missing));
  if (away) return null;
  return (
    <div className="mc-note mc-image">
      <p>
        {missing.by === "image" ? (
          <>
            This repository asks for the image <code>{missing.image}</code>.
          </>
        ) : missing.by === "build" ? (
          "This repository builds its own image from a Dockerfile."
        ) : (
          "This repository starts with Docker Compose."
        )}{" "}
        This codespace is on githost's standard image. To start the repository's
        own machine in it, run <code>devcontainer up --workspace-folder .</code>{" "}
        in the repository's folder.{" "}
        <a href="/docs/using/devcontainer#a-machine-of-the-repositorys-own">
          How that works
        </a>
      </p>
      <button
        type="button"
        className="mc-x"
        aria-label="Put this away"
        onClick={() => {
          try {
            localStorage.setItem(keyOf(codespace), saidOf(missing));
          } catch {
            // Nothing kept: it's away until the page is opened again.
          }
          setAway(true);
        }}
      >
        <Ico name="x" />
      </button>
    </div>
  );
}
