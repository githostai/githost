// Says when whoever asked goes before they have their answer. A fetch passes git's Worker, repo's and the
// engine's object, and work goes on for as long as one of them still thinks somebody is there: with a line
// from each, the log says which heard late (githost/githost#952).

/** One line once `request`'s client has gone, with how long after it asked. Nothing when the answer goes out whole. */
export function sayWhenLeft(request: Request, what: string): void {
  const began = Date.now();
  request.signal.addEventListener(
    "abort",
    () => {
      const after = ((Date.now() - began) / 1000).toFixed(1);
      console.log(`${what}: its client left after ${after} s`);
    },
    { once: true },
  );
}
