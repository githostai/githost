// The replaced packs a running engine has been told to forget. Every grant names them until a push records that
// the engine has (repo's dropForgotten), so on a repository read far more than it's pushed to, each read would tell
// it again. Once is enough: the engine keeps a mark for each, and a pack's key is never used again.
//
// Kept in memory, for one run of the Container: a new one, or a reset of this object, is told again.

export class ToldPacks {
  #run: number | undefined;
  #told: ReadonlySet<string> = new Set();

  /**
   * Those of `forget` this run of the Container hasn't been told of. One that's live again (`live`)
   * was put back, which lifts the engine's mark: it's told anew if it's ever replaced again.
   */
  untold(
    run: number,
    forget: readonly string[],
    live: readonly string[],
  ): string[] {
    if (run !== this.#run) return [...forget];
    if (live.some((k) => this.#told.has(k))) {
      const back = new Set(live);
      this.#told = new Set([...this.#told].filter((k) => !back.has(k)));
    }
    return forget.filter((k) => !this.#told.has(k));
  }

  /** The engine has been told of all of `forget`: what's no longer on the list needn't be kept. */
  tell(run: number, forget: readonly string[]): void {
    this.#run = run;
    this.#told = new Set(forget);
  }
}
