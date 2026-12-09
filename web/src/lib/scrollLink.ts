// Views whose scrolling follows one another's (the Git diff's two versions
// of a PDF side by side): where one is scrolled to, as a fraction of how far
// it can go down and across, the others go; a view shown later (the other
// version, inline) starts where the last one was.

export class ScrollLink {
  private readonly views = new Set<(top: number, left: number) => void>();
  /** Where a view went last (fractions of its range). */
  last?: { top: number; left: number };

  /** Joins a view, which go moves when another one scrolls: moved tells
   * the others where it went (fractions of its range), leave parts it. */
  join(go: (top: number, left: number) => void): { moved(top: number, left: number): void; leave(): void } {
    this.views.add(go);
    return {
      moved: (top, left) => {
        this.last = { top, left };
        for (const v of this.views) if (v !== go) v(top, left);
      },
      leave: () => this.views.delete(go),
    };
  }
}
