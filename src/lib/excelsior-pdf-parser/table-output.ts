import { deepSet, isSequentialIndexRow } from '@unsonet/js-utils';

import { LEADER_TRAILING_RUN } from '../constants';

/**
 * One HTML cell of a table, kept as data until the very last moment.
 * Keeping the model (instead of a ready HTML string) is what allows several fragments of
 * one table that is split across pages to be merged and re-rendered.
 */
export interface HtmlCell {
  /** First logical column the cell occupies in `table.array`. */
  col: number;
  tagName: 'th' | 'td';
  /** Inline CSS without the surrounding quotes. */
  style: string;
  colSpan: number;
  rowSpan: number;
  /** HTML-ready cell content. */
  content: string;
  /** Rendered as `opacity: N;` when set. */
  opacity?: number;
}

export interface HtmlRow {
  /** Row index in `table.array`. */
  row: number;
  isHeader: boolean;
  cells: HtmlCell[];
}

function renderRow(row: HtmlRow): string {
  let html = '<tr>\n';

  row.cells.forEach(cell => {
    const opacity = cell.opacity === undefined ? '' : ` opacity: ${cell.opacity};`;
    let tag = `<${cell.tagName} style="${cell.style}${opacity}"`;

    if (cell.colSpan > 1) {
      tag += ` colspan="${cell.colSpan}"`;
    }

    if (cell.rowSpan > 1) {
      tag += ` rowspan="${cell.rowSpan}"`;
    }

    html += `${tag}>${cell.content}</${cell.tagName}>\n`;
  });

  return `${html}</tr>\n`;
}

export function renderTableHtml(rows: HtmlRow[]): string {
  const header = rows.filter(row => row.isHeader).map(renderRow).join('');
  const body = rows.filter(row => !row.isHeader).map(renderRow).join('');

  return `<table style="border-collapse:collapse;">\n<thead>\n${header}</thead>\n<tbody>\n${body}</tbody>\n</table>`;
}

const PATH_SEP = '>';

function formatHeader(value: unknown): string {
  if (value === undefined || value === null) {
    return '';
  }

  return String(value).replace(/\n/gim, ' ').trim();
}

function generateHeaderPaths(headers: any[][]): string[] {
  // If no header rows were found at all (headerRowCount === 0),
  // headers[0] does not exist—previously, this would cause the entire
  // extractTableData() function to crash. Instead of crashing, we simply do not construct the
  // header paths; the code below is now capable of handling an empty headerPaths
  // (`!headerPaths[colIndex]`—it won’t crash; it just won’t set
  // a value for that column).
  if (!headers.length || !headers[0]?.length) {
    return [];
  }

  const paths: string[] = [];

  for (let column = 0; column < headers[0].length; column++) {
    let path = formatHeader(headers[0][column]?.str);

    for (let row = 1; row < headers.length; row++) {
      const currentHeader = formatHeader(headers[row][column]?.str);
      const previousHeader = formatHeader(headers[row - 1][column]?.str);

      if (currentHeader && currentHeader !== previousHeader) {
        path += `${PATH_SEP}${currentHeader}`;
      }
    }

    paths.push(path);
  }

  return paths;
}

function addDuplicateIndexes(paths: string[], separator = '.'): string[] {
  const counts = new Map<string, number>();

  for (const path of paths) {
    counts.set(path, (counts.get(path) ?? 0) + 1);
  }

  const indexes = new Map<string, number>();

  return paths.map(path => {
    if (counts.get(path) === 1) {
      return path;
    }

    const index = indexes.get(path) ?? 0;
    indexes.set(path, index + 1);

    return `${path}${separator}${index}`;
  });
}

/**
 * Builds the JSON representation of a table: header rows become nested keys, every body row becomes an object.
 * Logic is the one that used to live inline in `extractTableData`.
 * For a table without header rows the column index is used as the key.
 */
export function buildTableJson(array: any[][], merges: Record<string, any>, headerRowCount: number): any[] {
  const PATH_SPLIT_RE = /[^>]+/g;
  const clonedArray: any[][] = JSON.parse(JSON.stringify(array));

  // Process merged cells (clones content in merged cells)
  Object.keys(merges).forEach(key => {
    const { row, col, arr } = merges[key];

    if (!clonedArray[row] || !clonedArray[row][col]) {
      return;
    }

    const mainContent = clonedArray[row][col]['str'] || '';

    arr.forEach((cellKey: string) => {
      const [mergeRow, mergeCol] = cellKey.split('-').map(Number);

      if (clonedArray[mergeRow] && clonedArray[mergeRow][mergeCol]) {
        clonedArray[mergeRow][mergeCol]['str'] = mainContent;
      }
    });
  });

  // A numbering row labels the columns for the reader, it must not leak into the keys
  const headerRowsForPaths = clonedArray
    .slice(0, headerRowCount) //.slice(0, headerRowsKeys.length)
    .filter(row => !isSequentialIndexRow(
      row.map(cell => (cell?.str || '').trim())//!BUGFIX no json data inside colums without titles //old:.filter(Boolean)
    ));
  const headerPaths = addDuplicateIndexes(generateHeaderPaths(headerRowsForPaths), PATH_SEP);

  return clonedArray
    .slice(headerRowCount)
    .map(row => {
      const obj = {};

      row.forEach((cell, columnIndex) => {
        const key = headerPaths[columnIndex] ?? String(columnIndex);
        //if (!headerPaths[colIndex]) { return;} //!BUGFIX no json data inside colums without titles
        const str = cell?.str?.trim()?.replace(LEADER_TRAILING_RUN, '') || '';

        if (str) {
          deepSet(obj, key, str, { create: true, separator: PATH_SEP, customSplitRegExp: PATH_SPLIT_RE });
        }
      });

      return obj;
    })
    .filter(row => Object.keys(row).length > 0);//remove empty rows data
}
