/** Standard SUS scoring: odd items contribute (answer − 1), even items (5 − answer); the sum times 2.5 gives 0–100. */
export const susScore = (answers: readonly number[]) => 2.5 * answers.reduce((sum, a, i) => sum + (i % 2 === 0 ? a - 1 : 5 - a), 0);

export const median = (values: readonly number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};
