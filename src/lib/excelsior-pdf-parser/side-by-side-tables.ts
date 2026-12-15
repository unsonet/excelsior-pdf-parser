/**
 * Tables standing side by side on one line.
 *
 * One table cannot have two columns with the same title (multi-level headers aside: there the whole path
 * "parent > child" is compared). So a header that repeats as a whole, with an empty column between the
 * repetitions, is not one wide table but several narrow ones that share the same rows.
 *
 * The module is pure: it works with column indexes only.
 */

export interface SideBySideInput {
  /** Normalised header texts: [header row][column]. Empty string for an empty cell. */
  headerTexts: string[][];
  /** For every column: nothing of the table overlaps it (header and body). */
  emptyColumns: boolean[];
}

export interface ColumnPart {
  first: number;
  last: number;
}

const PATH_SEPARATOR = '\u0001';
/** A part narrower than this is not worth being a table of its own. */
const MIN_PART_COLUMNS = 2;

export function findSideBySideParts(input: SideBySideInput): ColumnPart[] | null {
  const { headerTexts, emptyColumns } = input;

  if (!headerTexts.length) {
    return null;
  }

  const occupied = emptyColumns.map((isEmpty, index) => (isEmpty ? -1 : index)).filter(index => index >= 0);
  const paths = occupied.map(column => headerTexts.map(row => row[column] ?? '').join(PATH_SEPARATOR));
  const isLabelled = (path: string): boolean => path.split(PATH_SEPARATOR).join('') !== '';

  for (let period = MIN_PART_COLUMNS; period <= paths.length / 2; period++) {
    if (paths.length % period !== 0) {
      continue;
    }

    const isRepeated = paths.every((path, index) => isLabelled(path) && path === paths[index % period]);

    if (!isRepeated) {
      continue;
    }

    const parts = Array.from({ length: paths.length / period }, (_, part) => ({
      first: occupied[part * period],
      last: occupied[part * period + period - 1],
    }));

    // Only an empty gutter column is a physical proof that the repetitions are separate tables.
    const isSeparated = parts.slice(1).every((part, index) => part.first - parts[index].last > 1);

    return isSeparated ? parts : null;
  }

  return null;
}