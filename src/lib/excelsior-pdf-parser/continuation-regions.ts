/**
 * Geometry search for the continuation of a table that was cut by the page edge.
 *
 * A table split between pages keeps its grid: a row-wise break keeps the column borders,
 * a column-wise break keeps the row heights. So, knowing the table of the previous page (the "hint"),
 * the continuation can be located from filled bands and ruling lines only, even when the fragment
 * is too poor to be recognised as a table on its own (for example a single column).
 *
 * The module is pure: it knows nothing about pdf.js or about the rest of the library.
 */

export type ContinuationAxis = 'rows' | 'columns';

/** Description of the table on the previous page that may continue on this one. */
export interface ContinuationHint {
  /** Column borders (ascending x) of the last fragment of the table. */
  columns: number[];
  /** Heights of the rows of the table, top to bottom. */
  rowHeights: number[];
  headerRowCount: number;
  /** Normalised texts of the header rows, one array of cell texts per header row. */
  headerTexts: string[][];
  /** The table may continue with more rows on the next page. */
  tryRows: boolean;
  /** The table may continue with more columns on the next page. */
  tryColumns: boolean;
}

export interface ContinuationRegion {
  axis: ContinuationAxis;
  /** Index of the hint the region was found for. */
  hintIndex: number;
  /** Row borders, ascending y. */
  rows: number[];
  /** Column borders, ascending x. */
  cols: number[];
}

export interface RegionSearchInput {
  hints: ContinuationHint[];
  rectangles: any[];
  edges: any[];
  lineMaxWidth: number;
  /** Tells a real ruling line from an invisible or synthetic one. */
  isRule: (edge: any) => boolean;
}

interface Box {
  left: number;
  right: number;
  bottom: number;
  top: number;
}

interface HorizontalRule {
  y: number;
  left: number;
  right: number;
}

interface VerticalRule {
  x: number;
  bottom: number;
  top: number;
}

interface Rules {
  horizontal: HorizontalRule[];
  vertical: VerticalRule[];
}

interface RowBand {
  bottom: number;
  top: number;
}

interface Grid {
  rows: number[];
  cols: number[];
}

const TOLERANCE = 1.5;
/** Share of the table width a band / rule has to cover to be a row of the table. */
const MIN_COVERAGE = 0.85;
/** Share of the region height a vertical rule has to cover to count as a column border. */
const MIN_RULE_HEIGHT_SHARE = 0.5;
/** Share of the rows that must be backed by a filled band or a ruled pair of lines. */
const MIN_ROW_EVIDENCE = 0.5;

const isNear = (first: number, second: number, tolerance = TOLERANCE): boolean => Math.abs(first - second) <= tolerance;

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);

function uniqueSorted(values: number[], descending = false): number[] {
  const unique = [...new Set(values.map(value => +value.toFixed(2)))].sort((a, b) => a - b);

  return descending ? unique.reverse() : unique;
}

/** Union length of intervals; same idea as `getCoveredLength` inside the extractor. */
function getCoveredLength(intervals: Array<[number, number]>): number {
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  let covered = 0;
  let currentFrom = -Infinity;
  let currentTo = -Infinity;

  for (const [from, to] of sorted) {
    if (from > currentTo) {
      if (currentTo > currentFrom) {
        covered += currentTo - currentFrom;
      }

      currentFrom = from;
      currentTo = to;
    } else {
      currentTo = Math.max(currentTo, to);
    }
  }

  if (currentTo > currentFrom) {
    covered += currentTo - currentFrom;
  }

  return covered;
}

function getFilledBoxes(rectangles: any[]): Box[] {
  return rectangles
    .filter(
      rect =>
        rect?.fillColor &&
        [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) &&
        rect.width > 0 &&
        rect.height > 0
    )
    .map(rect => ({ left: rect.x, right: rect.x + rect.width, bottom: rect.y, top: rect.y + rect.height }));
}

function getRules(edges: any[], lineMaxWidth: number, isRule: (edge: any) => boolean): Rules {
  const rules: Rules = { horizontal: [], vertical: [] };

  edges.forEach(edge => {
    if (![edge?.x, edge?.y, edge?.width, edge?.height].every(Number.isFinite) || !isRule(edge)) {
      return;
    }

    if (edge.height < lineMaxWidth && edge.width > lineMaxWidth) {
      rules.horizontal.push({ y: edge.y + edge.height / 2, left: edge.x, right: edge.x + edge.width });
    } else if (edge.width < lineMaxWidth && edge.height > lineMaxWidth) {
      rules.vertical.push({ x: edge.x + edge.width / 2, bottom: edge.y, top: edge.y + edge.height });
    }
  });

  return rules;
}

/** Row bands made of filled rectangles whose edges sit on the borders of the hinted columns. */
function getFilledRowBands(boxes: Box[], origin: number, offsets: number[]): RowBand[] {
  const width = offsets[offsets.length - 1];
  const right = origin + width;
  const groups: Array<RowBand & { boxes: Box[] }> = [];

  boxes
    .filter(box => box.left >= origin - TOLERANCE && box.right <= right + TOLERANCE)
    .forEach(box => {
      const group = groups.find(item => isNear(item.bottom, box.bottom) && isNear(item.top, box.top));

      if (group) {
        group.boxes.push(box);
      } else {
        groups.push({ bottom: box.bottom, top: box.top, boxes: [box] });
      }
    });

  const isOnColumnBorder = (x: number): boolean => offsets.some(offset => isNear(origin + offset, x));

  return groups
    .filter(group => {
      const coverage = getCoveredLength(group.boxes.map((box): [number, number] => [box.left, box.right]));
      const reachesBothSides =
        group.boxes.some(box => isNear(box.left, origin)) && group.boxes.some(box => isNear(box.right, right));

      return (
        reachesBothSides &&
        coverage >= width * MIN_COVERAGE &&
        group.boxes.every(box => isOnColumnBorder(box.left) && isOnColumnBorder(box.right))
      );
    })
    .map(({ bottom, top }) => ({ bottom, top }));
}

/** Row bands of a ruled grid: two neighbouring wide horizontal rules framed by a vertical rule. */
function getRuledRowBands(rules: Rules, origin: number, width: number): RowBand[] {
  const right = origin + width;
  const levels: Array<{ y: number; intervals: Array<[number, number]> }> = [];

  rules.horizontal.forEach(rule => {
    const from = Math.max(rule.left, origin);
    const to = Math.min(rule.right, right);

    if (to <= from) {
      return;
    }

    const level = levels.find(item => isNear(item.y, rule.y));

    if (level) {
      level.intervals.push([from, to]);
    } else {
      levels.push({ y: rule.y, intervals: [[from, to]] });
    }
  });

  const wideLevels = levels
    .filter(level => getCoveredLength(level.intervals) >= width * MIN_COVERAGE)
    .map(level => level.y)
    .sort((a, b) => b - a);

  const hasFrame = (bottom: number, top: number): boolean =>
    [origin, right].some(x => {
      const intervals = rules.vertical
        .filter(rule => isNear(rule.x, x))
        .map((rule): [number, number] => [Math.max(rule.bottom, bottom), Math.min(rule.top, top)])
        .filter(([from, to]) => to > from);

      return getCoveredLength(intervals) >= (top - bottom) * MIN_COVERAGE;
    });

  const bands: RowBand[] = [];

  for (let index = 0; index < wideLevels.length - 1; index++) {
    const top = wideLevels[index];
    const bottom = wideLevels[index + 1];

    if (hasFrame(bottom, top)) {
      bands.push({ bottom, top });
    }
  }

  return bands;
}

/** Takes the vertically contiguous run of bands that starts at the topmost one. */
function takeTopRun(bands: RowBand[]): RowBand[] {
  const unique: RowBand[] = [];

  bands.forEach(band => {
    if (!unique.some(item => isNear(item.top, band.top) && isNear(item.bottom, band.bottom))) {
      unique.push(band);
    }
  });

  unique.sort((a, b) => b.top - a.top);

  if (!unique.length) {
    return [];
  }

  const run = [unique[0]];
  let next: RowBand | undefined;

  do {
    const last = run[run.length - 1];
    next = unique.find(band => band !== last && !run.includes(band) && isNear(band.top, last.bottom));

    if (next) {
      run.push(next);
    }
  } while (next);

  return run;
}

/** Row-wise break: the grid of the hinted columns starts the page. */
function findRowGrid(hint: ContinuationHint, boxes: Box[], rules: Rules): Grid | null {
  const columns = hint.columns;

  if (columns.length < 2) {
    return null;
  }

  const offsets = columns.map(x => x - columns[0]);
  const width = offsets[offsets.length - 1];

  if (!(width > 0)) {
    return null;
  }

  const origins = uniqueSorted([
    ...boxes.map(box => box.left),
    ...rules.vertical.map(rule => rule.x),
    ...rules.horizontal.map(rule => rule.left),
  ]);

  for (const origin of origins) {
    const run = takeTopRun([...getFilledRowBands(boxes, origin, offsets), ...getRuledRowBands(rules, origin, width)]);

    if (run.length) {
      return {
        rows: uniqueSorted([run[0].top, ...run.map(band => band.bottom)]),
        cols: offsets.map(offset => origin + offset),
      };
    }
  }

  return null;
}

function clusterAscending(values: number[]): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const clusters: number[][] = [];

  sorted.forEach(value => {
    const last = clusters[clusters.length - 1];

    if (last && value - last[0] <= TOLERANCE) {
      last.push(value);
    } else {
      clusters.push([value]);
    }
  });

  return clusters.map(cluster => sum(cluster) / cluster.length);
}

function getRegionColumns(boxes: Box[], rules: Rules, bottom: number, top: number): number[] {
  const xs: number[] = [];

  boxes.forEach(box => {
    if (box.bottom >= bottom - TOLERANCE && box.top <= top + TOLERANCE) {
      xs.push(box.left, box.right);
    }
  });

  rules.vertical.forEach(rule => {
    if (Math.min(rule.top, top) - Math.max(rule.bottom, bottom) >= (top - bottom) * MIN_RULE_HEIGHT_SHARE) {
      xs.push(rule.x);
    }
  });

  rules.horizontal.forEach(rule => {
    if (rule.y >= bottom - TOLERANCE && rule.y <= top + TOLERANCE) {
      xs.push(rule.left, rule.right);
    }
  });

  return clusterAscending(xs);
}

/** Column-wise break: the sequence of the hinted row heights starts the page. */
function findColumnGrid(hint: ContinuationHint, boxes: Box[], rules: Rules): Grid | null {
  const heights = hint.rowHeights;

  if (heights.length < 2) {
    return null;
  }

  const boundaries = uniqueSorted(
    [...boxes.flatMap(box => [box.top, box.bottom]), ...rules.horizontal.map(rule => rule.y)],
    true
  );
  const snap = (y: number): number | null => boundaries.find(boundary => isNear(boundary, y)) ?? null;

  for (const top of boundaries) {
    const expected = heights.reduce((acc, height) => [...acc, acc[acc.length - 1] - height], [top]);
    const snapped = expected.map(snap);

    if (snapped.some(y => y === null)) {
      continue;
    }

    const rows = snapped as number[];
    const bottom = rows[rows.length - 1];
    const backedRows = rows.slice(0, -1).filter((rowTop, index) => {
      const rowBottom = rows[index + 1];
      const hasBand = boxes.some(box => isNear(box.top, rowTop) && isNear(box.bottom, rowBottom));
      const isRuled =
        rules.horizontal.some(rule => isNear(rule.y, rowTop)) && rules.horizontal.some(rule => isNear(rule.y, rowBottom));

      return hasBand || isRuled;
    }).length;

    if (backedRows < (rows.length - 1) * MIN_ROW_EVIDENCE) {
      continue;
    }

    const cols = getRegionColumns(boxes, rules, bottom, top);

    if (cols.length >= 2) {
      return { rows: [...rows].reverse(), cols };
    }
  }

  return null;
}

export function findContinuationRegions(input: RegionSearchInput): ContinuationRegion[] {
  const { hints, rectangles, edges, lineMaxWidth, isRule } = input;

  if (!hints.length) {
    return [];
  }

  const boxes = getFilledBoxes(rectangles);
  const rules = getRules(edges, lineMaxWidth, isRule);

  if (!boxes.length && !rules.horizontal.length) {
    return [];
  }

  const regions: ContinuationRegion[] = [];

  hints.forEach((hint, hintIndex) => {
    const rowGrid = hint.tryRows ? findRowGrid(hint, boxes, rules) : null;
    const columnGrid = hint.tryColumns ? findColumnGrid(hint, boxes, rules) : null;

    if (rowGrid) {
      regions.push({ axis: 'rows', hintIndex, ...rowGrid });
    }

    if (columnGrid) {
      regions.push({ axis: 'columns', hintIndex, ...columnGrid });
    }
  });

  return regions;
}
