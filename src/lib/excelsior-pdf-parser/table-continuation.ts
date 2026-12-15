import { findMod, isRowMatchingColumnFormats } from '@unsonet/js-utils';

import type { ContinuationAxis, ContinuationHint } from './continuation-regions';
import { buildTableJson, HtmlCell, HtmlRow, renderTableHtml } from './table-output';

/** Geometry tolerance in PDF points. */
const TOLERANCE = 1.5;
/** A row that does not fit under a table travels to the next page together with the row after it (orphan control). */
const ORPHAN_ROWS = 2;
const DIMMED_OPACITY = 0.5;
const MIN_MATCHING_ROW_FILLS = 0.8;

export interface PageGeometry {
  pageSize: { width: number; height: number };
  /** Text blocks of the whole page (the `coordinates` of the extractor). */
  pageBlocks: any[];
}

/** Everything the matching rules need to know about one fragment of a table. */
export interface FragmentProfile {
  group: any;
  left: number;
  right: number;
  top: number;
  bottom: number;
  /** Column borders, ascending x. */
  columns: number[];
  /** Row heights, top to bottom. */
  rowHeights: number[];
  rowTexts: string[][];
  /** Dominant fill colour of every row. */
  rowFills: Array<string | null>;
  headerRowCount: number;
  textHeight: number;
  textColor: string | null;
}

export interface ContinuationLink {
  axis: ContinuationAxis;
  /** Leading rows (repeated header) or columns (repeated key columns) of the continuation that are not new. */
  skip: number;
}

export interface MatchInput {
  /** First fragment of the table: owner of the header and of the column formats. */
  first: FragmentProfile;
  /** Fragment the continuation is searched for. */
  last: FragmentProfile;
  next: FragmentProfile;
  previousPage: PageGeometry;
  nextPage: PageGeometry;
  /** Set when the table already continues along one axis. */
  allowedAxis?: ContinuationAxis;
  /** Called with the reason when a candidate is rejected; used for diagnostics. */
  onReject?: (axis: ContinuationAxis, reason: string) => void;
}

export interface ChainFragment {
  page: number;
  profile: FragmentProfile;
  skip: number;
}

export interface LinkedTable {
  id: string;
  axis: ContinuationAxis;
  pages: number[];
  /** The fragment on the page this object belongs to is the beginning of the table. */
  isStart: boolean;
  readonly html: string;
  readonly json: any[];
}

export function normalizeCellText(text: unknown): string {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const isNear = (first: number, second: number, tolerance = TOLERANCE): boolean => Math.abs(first - second) <= tolerance;

function getDominant<T>(values: Array<T | null | undefined>): T | null {
  const counts = new Map<T, number>();

  values.forEach(value => {
    if (value !== null && value !== undefined) {
      counts.set(value, (counts.get(value) || 0) + 1);
    }
  });

  let best: T | null = null;
  let bestCount = 0;

  counts.forEach((count, value) => {
    if (count > bestCount) {
      best = value;
      bestCount = count;
    }
  });

  return best;
}

/**
 * Height of one text line of a block. A cell with wrapped text is a single block as tall as all its lines,
 * so the baselines of its glyphs are subtracted (the same rule the extractor uses to split stacked blocks).
 */
function getLineHeight(block: any): number {
  const baselines: number[] = (Array.isArray(block?.chars) ? block.chars : [])
    .filter(
      (glyph: any) =>
        glyph && typeof glyph === 'object' && typeof glyph.unicode === 'string' && glyph.unicode.trim() && Number.isFinite(glyph.y)
    )
    .map((glyph: any) => glyph.y);

  if (!baselines.length) {
    return block.height;
  }

  return Math.max(block.height - (Math.max(...baselines) - Math.min(...baselines)), 1);
}

export function buildFragmentProfile(group: any): FragmentProfile | null {
  const table = group?.tableData?.table;
  const verticles: Array<{ x: number }> | undefined = group?.verticles;
  const horizons: Array<{ y: number }> | undefined = group?.horizons;

  if (!table?.array?.length || !table.htmlRows || !verticles?.length || !horizons?.length) {
    return null;
  }

  const columns = verticles.map(vertical => vertical.x);
  const ys = horizons.map(horizon => horizon.y);
  const blocks: any[] = (group.coordinates || []).filter((block: any) => block?.str?.trim());

  return {
    group,
    left: columns[0],
    right: columns[columns.length - 1],
    top: ys[0],
    bottom: ys[ys.length - 1],
    columns,
    rowHeights: ys.slice(0, -1).map((y, index) => y - ys[index + 1]),
    rowTexts: table.array.map((row: any[]) => row.map(cell => cell?.str ?? '')),
    rowFills: table.array.map((row: any[]) => getDominant<string>(row.map(cell => cell?.fillColor))),
    headerRowCount: table.headerRowCount || 0,
    textHeight: +findMod(blocks.map(getLineHeight)) || 0,
    textColor: getDominant<string>(blocks.map(block => block.textColor)),
  };
}

function getHeaderTexts(profile: FragmentProfile): string[][] {
  return profile.rowTexts.slice(0, profile.headerRowCount).map(row => row.map(normalizeCellText));
}

/** Texts of the body rows grouped by column: the shape `isRowMatchingColumnFormats` expects. */
function getBodyColumns(profile: FragmentProfile): string[][] {
  const columnCount = profile.rowTexts[0]?.length || 0;

  return Array.from({ length: columnCount }, (_, column) =>
    profile.rowTexts
      .slice(profile.headerRowCount)
      .map(row => row[column])
      .filter(text => !!text?.trim())
  );
}

/* ----------------------------- page level checks ----------------------------- */

const hasText = (block: any): boolean => !!block?.str?.trim() && Number.isFinite(block.x) && Number.isFinite(block.y);
const getBlockTop = (block: any): number => block.y + (block.height || 0);
const getBlockRight = (block: any): number => block.x + (block.width || 0);

const runningLineKeys = new WeakMap<PageGeometry, Set<string>>();

/** Running headers/footers repeat on every page: same text (digits ignored) on the same baseline. */
function getLineKey(block: any): string {
  return `${normalizeCellText(block.str).replace(/\d+/g, '#')}|${Math.round(block.y)}`;
}

function isRunningLine(block: any, otherPage: PageGeometry): boolean {
  let keys = runningLineKeys.get(otherPage);

  if (!keys) {
    keys = new Set(otherPage.pageBlocks.filter(hasText).map(getLineKey));
    runningLineKeys.set(otherPage, keys);
  }

  return keys.has(getLineKey(block));
}

const overlapsVertically = (block: any, profile: FragmentProfile): boolean =>
  block.y < profile.top + TOLERANCE && getBlockTop(block) > profile.bottom - TOLERANCE;

function getBlocksBelow(profile: FragmentProfile, page: PageGeometry): any[] {
  return page.pageBlocks.filter(block => hasText(block) && block.y < profile.bottom - TOLERANCE);
}

function getBlocksAbove(profile: FragmentProfile, page: PageGeometry): any[] {
  return page.pageBlocks.filter(block => hasText(block) && block.y >= profile.top - TOLERANCE);
}

function getBlocksRight(profile: FragmentProfile, page: PageGeometry): any[] {
  return page.pageBlocks.filter(
    block => hasText(block) && block.x >= profile.right - TOLERANCE && overlapsVertically(block, profile)
  );
}

function getBlocksLeft(profile: FragmentProfile, page: PageGeometry): any[] {
  return page.pageBlocks.filter(
    block => hasText(block) && getBlockRight(block) <= profile.left + TOLERANCE && overlapsVertically(block, profile)
  );
}

/** Nothing but running headers/footers lies between the fragment and the page edge it runs into. */
function isOpen(blocks: any[], otherPage: PageGeometry): boolean {
  return blocks.every(block => isRunningLine(block, otherPage));
}

/* --------------------------------- hints --------------------------------- */

/**
 * Cheap pre-filter: can the table continue on the next page at all?
 * Rows: the free space under the table is smaller than the two rows that would travel together.
 * Columns: nothing stands to the right of the table.
 */
export function createContinuationHint(
  first: FragmentProfile,
  last: FragmentProfile,
  page: PageGeometry,
  allowedAxis?: ContinuationAxis
): ContinuationHint | null {
  const bodyHeights = first.rowHeights.slice(first.headerRowCount);
  const tallestRow = Math.max(...(bodyHeights.length ? bodyHeights : first.rowHeights));
  const margin = Math.max(0, Math.min(last.left, page.pageSize.width - last.right));
  const tryRows = allowedAxis !== 'columns' && last.bottom - margin < ORPHAN_ROWS * tallestRow;
  const tryColumns = allowedAxis !== 'rows' && getBlocksRight(last, page).length === 0;

  if (!tryRows && !tryColumns) {
    return null;
  }

  return {
    columns: last.columns,
    rowHeights: first.rowHeights,
    headerRowCount: first.headerRowCount,
    headerTexts: getHeaderTexts(first),
    tryRows,
    tryColumns,
  };
}

/* -------------------------------- matching -------------------------------- */

function hasSameColumns(first: number[], second: number[]): boolean {
  if (first.length !== second.length) {
    return false;
  }

  return first.slice(1).every((x, index) => {
    const firstWidth = x - first[index];
    const secondWidth = second[index + 1] - second[index];

    return isNear(firstWidth, secondWidth, Math.max(TOLERANCE, firstWidth * 0.02));
  });
}

function hasSameTypography(first: FragmentProfile, second: FragmentProfile): boolean {
  const heightDifference = Math.abs(first.textHeight - second.textHeight);
  const sameHeight = heightDifference <= Math.max(0.5, first.textHeight * 0.05);
  const sameColor = !first.textColor || !second.textColor || first.textColor === second.textColor;

  return sameHeight && sameColor;
}

function sharesBodyFill(first: FragmentProfile, next: FragmentProfile, skip: number): boolean {
  const firstFills = new Set(first.rowFills.slice(first.headerRowCount).filter(Boolean));
  const nextFills = next.rowFills.slice(skip).filter((fill): fill is string => !!fill);

  return !firstFills.size || !nextFills.length || nextFills.some(fill => firstFills.has(fill));
}

/** The header of the table is painted with a colour that no body row uses. */
function hasDistinctHeaderFill(first: FragmentProfile): boolean {
  const headerFill = first.headerRowCount ? first.rowFills[0] : null;

  return !!headerFill && !first.rowFills.slice(first.headerRowCount).includes(headerFill);
}

/** The first row of the fragment is painted like the header of the table, but says something else. */
function isStyledAsHeader(first: FragmentProfile, next: FragmentProfile): boolean {
  return hasDistinctHeaderFill(first) && next.rowFills[0] === first.rowFills[0];
}

type MatchResult = { skip: number } | { reason: string };

const reject = (reason: string): MatchResult => ({ reason });
const round = (value: number): number => +value.toFixed(2);

function matchRows(input: MatchInput): MatchResult {
  const { first, last, next, previousPage, nextPage } = input;

  if (!hasSameColumns(last.columns, next.columns)) {
    return reject(`columns differ: ${last.columns.length - 1} vs ${next.columns.length - 1}, or widths differ`);
  }

  const headerTexts = getHeaderTexts(first);
  const repeatsHeader =
    headerTexts.length > 0 &&
    headerTexts.every((texts, index) => {
      const row = next.rowTexts[index];

      return !!row && texts.length === row.length && texts.every((text, column) => text === normalizeCellText(row[column]));
    });
  const skip = repeatsHeader ? headerTexts.length : 0;

  if (!repeatsHeader) {
    const firstRow = next.rowTexts[0];

    if (isStyledAsHeader(first, next)) {
      return reject('the first row is painted like the header of the table but says something else');
    }

    // A header painted differently from the body already tells it from the data: a first row that is not painted
    // like the header is a body row. Only when the style cannot tell, the logical formats of the cells decide.
    if (!hasDistinctHeaderFill(first) && (!firstRow || !isRowMatchingColumnFormats(firstRow, getBodyColumns(first)))) {
      return reject(`the first row does not match the column formats of the table: ${JSON.stringify(firstRow)}`);
    }
  }

  if (next.rowTexts.length <= skip) {
    return reject('no new rows after the repeated header');
  }

  if (!hasSameTypography(first, next)) {
    return reject(
      `typography differs: height ${round(first.textHeight)} vs ${round(next.textHeight)}, colour ${first.textColor} vs ${next.textColor}`
    );
  }

  if (!sharesBodyFill(first, next, skip)) {
    return reject('body fill colours differ');
  }

  const below = getBlocksBelow(last, previousPage);

  if (!isOpen(below, nextPage)) {
    return reject('the table is not the last thing on its page (text below it)');
  }

  if (!isOpen(getBlocksAbove(next, nextPage), previousPage)) {
    return reject('the fragment is not the first thing on its page (text above it)');
  }

  // The moved rows did not fit under the table: free space of the page is smaller than they are.
  const nextTopMargin = nextPage.pageSize.height - next.top;
  const footerTop = below.length ? Math.max(...below.map(getBlockTop)) : 0;
  const freeSpace = last.bottom - Math.max(nextTopMargin, footerTop);
  const movedHeight = next.rowHeights.slice(skip, skip + ORPHAN_ROWS).reduce((total, height) => total + height, 0);

  return freeSpace < movedHeight + TOLERANCE
    ? { skip }
    : reject(`the next rows would have fitted: free ${round(freeSpace)} >= needed ${round(movedHeight)}`);
}

function isColumnRepeated(first: FragmentProfile, next: FragmentProfile, column: number): boolean {
  let hasContent = false;

  for (let row = 0; row < first.rowTexts.length; row++) {
    const firstText = normalizeCellText(first.rowTexts[row][column]);

    if (firstText !== normalizeCellText(next.rowTexts[row]?.[column])) {
      return false;
    }

    hasContent = hasContent || !!firstText;
  }

  return hasContent;
}

function matchColumns(input: MatchInput): MatchResult {
  const { first, last, next, previousPage, nextPage } = input;

  if (
    next.rowHeights.length !== first.rowHeights.length ||
    !first.rowHeights.every((height, index) => isNear(height, next.rowHeights[index], Math.max(1, height * 0.01)))
  ) {
    return reject(`row heights differ: ${first.rowHeights.length} rows vs ${next.rowHeights.length}`);
  }

  // Same grid of columns means the rows go on (or it is just another table), not the columns.
  if (hasSameColumns(last.columns, next.columns)) {
    return reject('the column grid is the same as in the table: rows continue, not columns');
  }

  const matchingFills = first.rowFills.filter((fill, index) => fill === next.rowFills[index]).length;

  if (matchingFills < first.rowFills.length * MIN_MATCHING_ROW_FILLS) {
    return reject(`row fills differ: ${matchingFills} of ${first.rowFills.length} rows match`);
  }

  if (!hasSameTypography(first, next)) {
    return reject(
      `typography differs: height ${round(first.textHeight)} vs ${round(next.textHeight)}, colour ${first.textColor} vs ${next.textColor}`
    );
  }

  const headerTexts = getHeaderTexts(first);
  const repeatsHeader =
    headerTexts.length > 0 &&
    headerTexts.every((texts, index) => texts.join('|') === next.rowTexts[index]?.map(normalizeCellText).join('|'));

  if (repeatsHeader) {
    return reject('the header is repeated as it is: another table');
  }

  const maxSkip = Math.min(first.rowTexts[0]?.length || 0, (next.rowTexts[0]?.length || 0) - 1);
  let skip = 0;

  while (skip < maxSkip && isColumnRepeated(first, next, skip)) {
    skip++;
  }

  if (!isOpen(getBlocksRight(last, previousPage), nextPage)) {
    return reject('the table is not the last thing on its page (text to the right of it)');
  }

  if (!isOpen(getBlocksLeft(next, nextPage), previousPage)) {
    return reject('the fragment is not the first thing on its page (text to the left of it)');
  }

  // The moved column did not fit to the right of the table.
  const margin = Math.min(last.left, next.left);
  const freeSpace = previousPage.pageSize.width - margin - last.right;
  const movedWidth = next.columns[skip + 1] - next.columns[skip];

  return freeSpace < movedWidth + TOLERANCE
    ? { skip }
    : reject(`the next column would have fitted: free ${round(freeSpace)} >= needed ${round(movedWidth)}`);
}

export function matchContinuation(input: MatchInput): ContinuationLink | null {
  const axes: ContinuationAxis[] = input.allowedAxis ? [input.allowedAxis] : ['rows', 'columns'];

  for (const axis of axes) {
    const result = axis === 'rows' ? matchRows(input) : matchColumns(input);

    if ('skip' in result) {
      return { axis, skip: result.skip };
    }

    input.onReject?.(axis, result.reason);
  }

  return null;
}

/* ------------------------------- composition ------------------------------- */

interface ComposedTable {
  array: any[][];
  merges: Record<string, any>;
  htmlRows: HtmlRow[];
  headerRowCount: number;
  width: number;
}

const getWidth = (array: any[][]): number => Math.max(0, ...array.map(row => row.length));

const shiftKey = (key: string, rowShift: number, colShift: number): string => {
  const [row, col] = key.split('-').map(Number);

  return `${row + rowShift}-${col + colShift}`;
};

function addMerges(
  target: Record<string, any>,
  merges: Record<string, any>,
  rowShift: number,
  colShift: number,
  isAccepted: (merge: any) => boolean
): void {
  Object.values(merges).forEach((merge: any) => {
    if (!isAccepted(merge)) {
      return;
    }

    const shift = (keys: string[]): string[] => keys.map(key => shiftKey(key, rowShift, colShift));
    const row = merge.row + rowShift;
    const col = merge.col + colShift;

    target[`${row}-${col}`] = {
      ...merge,
      row,
      col,
      arr: shift(merge.arr),
      widthArr: shift(merge.widthArr || []),
      heightArr: shift(merge.heightArr || []),
    };
  });
}

const dim = (cell: HtmlCell, page: number, currentPage: number): HtmlCell =>
  page === currentPage ? cell : { ...cell, opacity: DIMMED_OPACITY };

function appendRows(composed: ComposedTable, fragment: ChainFragment, currentPage: number): void {
  const { group } = fragment.profile;
  const { array, htmlRows } = group.tableData.table;
  const rowShift = composed.array.length - fragment.skip;

  composed.array = composed.array.concat(array.slice(fragment.skip));
  addMerges(composed.merges, group.merges || {}, rowShift, 0, merge => merge.row >= fragment.skip);

  (htmlRows as HtmlRow[])
    .filter(row => row.row >= fragment.skip)
    .forEach(row => {
      composed.htmlRows.push({
        row: row.row + rowShift,
        isHeader: false,
        cells: row.cells.map(cell => dim({ ...cell, tagName: 'td' }, fragment.page, currentPage)),
      });
    });
}

function appendColumns(composed: ComposedTable, fragment: ChainFragment, currentPage: number): void {
  const { group } = fragment.profile;
  const { array, htmlRows } = group.tableData.table;
  const colShift = composed.width - fragment.skip;
  const rowsByIndex = new Map<number, HtmlRow>(composed.htmlRows.map(row => [row.row, row]));

  composed.array.forEach((row, index) => {
    (array[index] || []).slice(fragment.skip).forEach((cell: any) => row.push(cell));
  });
  addMerges(composed.merges, group.merges || {}, 0, colShift, merge => merge.col >= fragment.skip);

  (htmlRows as HtmlRow[]).forEach(source => {
    let target = rowsByIndex.get(source.row);

    if (!target) {
      target = { row: source.row, isHeader: source.isHeader, cells: [] };
      rowsByIndex.set(source.row, target);
      composed.htmlRows.push(target);
    }

    source.cells
      .filter(cell => cell.col >= fragment.skip)
      .forEach(cell => target!.cells.push(dim({ ...cell, col: cell.col + colShift }, fragment.page, currentPage)));
  });

  composed.htmlRows.sort((a, b) => a.row - b.row);
  composed.width += getWidth(array) - fragment.skip;
}

/**
 * Merges the fragments of a split table into one table model.
 * Cells that belong to pages other than `currentPage` are marked with `opacity`.
 */
export function composeChain(fragments: ChainFragment[], axis: ContinuationAxis, currentPage: number): ComposedTable {
  const [first, ...rest] = fragments;
  const group = first.profile.group;
  const table = group.tableData.table;
  const composed: ComposedTable = {
    array: table.array.map((row: any[]) => [...row]),
    merges: {},
    htmlRows: (table.htmlRows as HtmlRow[]).map(row => ({
      ...row,
      cells: row.cells.map(cell => dim(cell, first.page, currentPage)),
    })),
    headerRowCount: table.headerRowCount || 0,
    width: getWidth(table.array),
  };

  addMerges(composed.merges, group.merges || {}, 0, 0, () => true);
  rest.forEach(fragment => (axis === 'rows' ? appendRows : appendColumns)(composed, fragment, currentPage));

  return composed;
}

/** Lazily composed view of a split table, relative to the page the object is attached to. */
export function createLinkedTable(fragments: ChainFragment[], axis: ContinuationAxis, currentPage: number): LinkedTable {
  const start = fragments[0];
  let composed: ComposedTable | null = null;
  let html: string | null = null;
  let json: any[] | null = null;

  const compose = (): ComposedTable => {
    if (!composed) {
      composed = composeChain(fragments, axis, currentPage);
    }

    return composed;
  };

  return {
    id: `${start.page}:${Math.round(start.profile.left)}:${Math.round(start.profile.top)}`,
    axis,
    pages: fragments.map(fragment => fragment.page),
    isStart: start.page === currentPage,
    get html(): string {
      if (html === null) {
        html = renderTableHtml(compose().htmlRows);
      }

      return html;
    },
    get json(): any[] {
      if (json === null) {
        const { array, merges, headerRowCount } = compose();
        json = buildTableJson(array, merges, headerRowCount);
      }

      return json;
    },
  };
}
