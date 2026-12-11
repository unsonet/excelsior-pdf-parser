/**
 * Detection of "suspicious" headers: a header row whose labels repeat as a block,
 * e.g. [TM, M.U$S, TM, M.U$S, TM, M.U$S, ...]. Such repetition almost always means
 * that every block has a higher-level header above it (a year, a region, a period, ...).
 */

export interface RepeatedLabelRun {
  /** Index of the first column of the first repetition. */
  start: number;
  /** Number of columns in one repetition. */
  period: number;
  /** How many times the label sequence is repeated. */
  repeats: number;
}

const MIN_PERIOD = 2;
const MIN_REPEATS = 3;

function normalizeLabel(label: string): string {
  return label.replace(/\s+/g, ' ').trim().toLocaleLowerCase();
}

/** A pattern is informative when every label is filled, at least one has letters and not all are equal. */
function isInformativePattern(pattern: string[]): boolean {
  const hasLetters = pattern.some(label => /\p{L}/u.test(label));
  return pattern.every(label => label.length > 0) && hasLetters && new Set(pattern).size > 1;
}

function isPatternAt(labels: string[], pattern: string[], offset: number): boolean {
  return (
    offset + pattern.length <= labels.length &&
    pattern.every((label, index) => labels[offset + index] === label)
  );
}

/** Finds the widest run of columns whose labels form a repeated sequence. */
export function findRepeatedLabelRun(
  labels: string[],
  minRepeats: number = MIN_REPEATS,
): RepeatedLabelRun | null {
  const normalized = labels.map(normalizeLabel);
  let best: RepeatedLabelRun | null = null;

  for (let period = MIN_PERIOD; period * minRepeats <= normalized.length; period++) {
    for (let start = 0; start + period * minRepeats <= normalized.length; start++) {
      const pattern = normalized.slice(start, start + period);
      if (!isInformativePattern(pattern)) {
        continue;
      }

      let repeats = 1;
      while (isPatternAt(normalized, pattern, start + repeats * period)) {
        repeats++;
      }
      if (repeats < minRepeats) {
        continue;
      }

      // Strict comparison keeps the smaller period / earlier start when two runs cover the same columns.
      if (!best || repeats * period > best.repeats * best.period) {
        best = { start, period, repeats };
      }
    }
  }

  return best;
}

/**
 * The labels of a higher-level header line must map one-to-one onto the repetitions:
 * every repetition (its x-span between column borders) contains exactly one label center.
 */
export function isOneLabelPerRepetition(
  run: RepeatedLabelRun,
  borders: number[],
  labelCenters: number[],
): boolean {
  if (labelCenters.length !== run.repeats) {
    return false;
  }

  for (let index = 0; index < run.repeats; index++) {
    const left = borders[run.start + index * run.period];
    const right = borders[run.start + (index + 1) * run.period];
    if (!Number.isFinite(left) || !Number.isFinite(right)) {
      return false;
    }
    if (labelCenters.filter(center => center >= left && center < right).length !== 1) {
      return false;
    }
  }

  return true;
}