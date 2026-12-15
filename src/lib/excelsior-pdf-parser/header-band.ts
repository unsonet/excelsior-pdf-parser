/**
 * A table header drawn as ONE filled band over several grid rows (a multi-level header with merged cells).
 * Pure geometry: it knows nothing about the rest of the extractor.
 */

export interface BandRect {
  x: number;
  y: number;
  width: number;
  height: number;
  fillColor?: string | null;
}

export interface HeaderBand {
  /** Index of the first grid row of the band (0 is the top row of the grid). */
  firstRow: number;
  /** Index of the last grid row of the band, inclusive. */
  lastRow: number;
}

export interface HeaderBandInput {
  /** Row borders, descending y. */
  rowsDescending: number[];
  rectangles: BandRect[];
  left: number;
  right: number;
  tolerance: number;
}

/** A band must be at least this wide to be the header of the whole table. */
const MIN_WIDTH_SHARE = 0.9;
const MIN_BAND_ROWS = 2;

function findRowIndex(rowsDescending: number[], y: number, tolerance: number): number {
  return rowsDescending.findIndex(row => Math.abs(row - y) <= tolerance);
}

/**
 * The topmost full-width filled rectangle that covers two or more grid rows and whose colour is used by nothing
 * below it. The colour test keeps striped bodies out: their bands repeat the same colour.
 */
export function findHeaderBand(input: HeaderBandInput): HeaderBand | null {
  const { rowsDescending, rectangles, left, right, tolerance } = input;
  const width = right - left;
  const fills = rectangles.filter(
    rect => rect?.fillColor && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)
  );
  let best: HeaderBand | null = null;

  fills
    .filter(rect => rect.width >= width * MIN_WIDTH_SHARE)
    .forEach(rect => {
      const firstRow = findRowIndex(rowsDescending, rect.y + rect.height, tolerance);
      const bottomBorder = findRowIndex(rowsDescending, rect.y, tolerance);

      if (firstRow < 0 || bottomBorder - firstRow < MIN_BAND_ROWS) {
        return;
      }

      const isColourReused = fills.some(
        other => other !== rect && other.fillColor === rect.fillColor && other.y + other.height <= rect.y + tolerance
      );

      if (isColourReused || (best && best.firstRow <= firstRow)) {
        return;
      }

      best = { firstRow, lastRow: bottomBorder - 1 };
    });

  return best;
}
