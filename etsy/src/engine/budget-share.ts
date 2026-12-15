/**
 * Pages for the next of several targets that share what is left of the day: its part of the budget in proportion to what
 * every waiting target wants, never less than one page while there is one. It is asked again each time a target starts, so
 * pages that an earlier target did not use go to the later ones.
 */
export function nextBudgetShare(remainingPages: number, wantedPages: number[]): number {
  const wanted = wantedPages[0] ?? 0;
  if (remainingPages <= 0 || wanted <= 0) return 0;
  const total = wantedPages.reduce((sum, pages) => sum + pages, 0);
  if (total <= remainingPages) return wanted;
  return Math.max(1, Math.floor((remainingPages * wanted) / total));
}
