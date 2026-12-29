/** 49.3%, but never a false 0% or 100% while something can still change it. */
export function percent(chance: number) {
  if (chance <= 0) return '0%';
  if (chance >= 1) return '100%';
  if (chance < 0.001) return '<0.1%';
  if (chance > 0.999) return '>99.9%';
  return `${(chance * 100).toFixed(1)}%`;
}
