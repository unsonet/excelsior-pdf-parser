// import * as Fs from 'fs';
// import * as Path from 'path';
// import { fileURLToPath } from 'url';
// import { dirname } from 'path';
import { getTextDirection, findClosestIndex, parseRGB, getMergedArray, uniqueArr, findMod, findAverage, caseIndependentCompare, splitByIndex, checkRectangleRanges, removeByIndexes, getSplitEdgeRange, getOnePercentOfAbsoluteDifference, typeValue, sortArrayOfObjects, deepSet, stringifyPseudoJson, isSequentialIndexRow, isRowMatchingColumnFormats } from '@unsonet/js-utils'
import { buildDebugReport, DebugOptions } from '../pdftrace-debug-kit/pdf-debug';
import { headerIndicatorWords as _headerIndicatorWords, OPS as _OPS, isLeaderGlyph, isLeaderOnlyText, LEADER_CHARS, LEADER_RUN, LEADER_THEN_CONTENT, LEADER_TRAILING_RUN, LINE_MAX_WIDTH, materializeLeaderGaps, materializeWordGaps } from '../constants';
import {
  applyTransformFn,
  extractArrayLike,
  extractClosedSubpathRectangles,
  getDeviceBBox,
  isBorderAbsorbedByFills,
  normalizeColorArgs,
  normalizeFontArgs,
  normalizeGenericColorArgs,
  normalizeGlyphUnicode,
  normalizeNumericArgs,
  normalizeShowTextArgs,
  transformFn,
} from './pdf-operator-utils';
import {
  getBlockBottomLineRight,
  hasVectorColor,
  isEdgeFilledEvenOdd,
  isFillBandRemnant,
  isSameFillColor,
  isStrictlyContained,
  isVisibleVector,
} from './pdf-vector-utils';
import {
  calculateEdgeToleranceValue,
  calculateToleranceValue,
  getAverageBorderSize,
  mergeCoordinates,
} from './pdf-grid-utils';
import { filterBlocks } from './filter-blocks';
import { isHeaderIndicator } from './header-indicator';
import { createRangeIndex, getBoxRange, getCheckedRange, getTextYRange } from './range-index';
import { DEBUG_LOG, verifySameResult } from './pdf-log';
import { bidiVisualToLogical } from './text-chars';
import { RuleFrame, FrameItems, PanelTable } from './table-group-postprocess';
import { hasInlineWhitespaceBetween, startsWithRealWhitespace, TextBox } from './text-geometry';
import { findRepeatedLabelRun, isOneLabelPerRepetition } from './repeated-headers';
import { buildTextLines, getLineSeparators, getParagraphSeparators, TextLine } from './text-lines';
import { findContinuationRegions, ContinuationHint, ContinuationRegion } from './continuation-regions';
import { createPageLinker, ParsedPage } from './page-linker';
import { normalizeCellText } from './table-continuation';
import { buildTableJson, HtmlCell, HtmlRow, renderTableHtml } from './table-output';
import { findSideBySideParts } from './side-by-side-tables';
import { findHeaderBand } from './header-band';


// const __filename = fileURLToPath(import.meta.url);
// const __dirname = dirname(__filename);
export function init({
  pdfjs,
  workerSrc,
  standardFontDataUrl
}: {
  pdfjs: any,
  workerSrc?: any
  standardFontDataUrl?: any
}): any {

  //let version = 'v3.11.174'; 

  //let pdfjs = await import(`pdfjs-dist/legacy/build/pdf.min.mjs`);//old (local): await import(`./pdf.js/${version}/build/pdf.mjs`);
  //let pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs');
  //var modulePath = __dirname.substring(0, __dirname.lastIndexOf("/"));
  //pdfjs.workerSrc = modulePath + '/pdfjs-dist/build/pdf.worker.js';
  //pdfjs.cMapUrl = modulePath + '/pdfjs-dist/cmaps/';

  if (workerSrc !== undefined) {
    pdfjs.GlobalWorkerOptions.workerSrc = workerSrc;//`pdfjs-dist/legacy/build/pdf.worker.mjs`;;
  }
  pdfjs = {
    ...pdfjs,
    ...(workerSrc !== undefined ? { workerSrc: pdfjs.GlobalWorkerOptions.workerSrc } : {}),// `pdfjs-dist/legacy/build/pdf.worker.mjs`,
    cMapUrl: 'cmaps/',
    cMapPacked: true,
  };

  // Gives control to the browser (paint/input) between pieces of heavy synchronous work.
  // MessageChannel provides minimal latency and works in both the browser and node18 (nodeConfig).
  function yieldToMain(): Promise<void> {
    if (typeof MessageChannel !== 'undefined') {
      return new Promise<void>(resolve => {
        const channel = new MessageChannel();
        channel.port2.onmessage = () => resolve();
        channel.port1.postMessage(null);
      });
    }
    return new Promise<void>(resolve => setTimeout(resolve, 0));
  }

  // Turns the pages option into a specific list of page numbers (1-based).
  // Without pages, the behavior is the same as before: all pages.
  function resolvePagesToProcess(numPages: number, pages?: number[] | { from?: number; to?: number }): number[] {
    if (!pages) {
      return Array.from({ length: numPages }, (_, i) => i + 1);
    }
    if (Array.isArray(pages)) {
      return pages.filter(p => p >= 1 && p <= numPages);
    }
    const from = Math.max(1, pages.from || 1);
    const to = Math.min(numPages, pages.to || numPages);
    const arr: number[] = [];
    for (let p = from; p <= to; p++) arr.push(p);
    return arr;
  }

  function extractor(extractorOptions: {
    doc;
    onProgress?;
    pages?: number[] | { from?: number; to?: number };
    debugOptions?: DebugOptions;
    linkPages?: boolean;
  }) {
    const { doc, onProgress, pages, debugOptions, linkPages } = extractorOptions || {};

    const debugEnabled = typeof debugOptions?.onReport === 'function';
    var numPages = doc.numPages;
    var result: { pageTables: Array<any>, numPages: number, currentPage: number } = { pageTables: [], numPages: numPages, currentPage: 0, };
    var lineMaxWidth = LINE_MAX_WIDTH;


    // === CJK normalization utilities ===
    const CJK_REGEX = /[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\uAC00-\uD7AF\uFF00-\uFFEF]/;

    /** Checks if a single character is CJK/fullwidth */
    function isCJKChar(ch: string): boolean {
      return CJK_REGEX.test(ch);
    }

    /** Removes spaces between CJK characters (pdfjs 6.x artifact) */
    function normalizeCJKText(str: string): string {
      if (!str) return str;
      // Remove the space/tab/non-breaking space if it is between two CJK characters
      return str
        .replace(
          /([ \t\u00A0])(?=[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF\u3040-\u309F\u30A0-\u30FF\uAC00-\uD7AF\uFF00-\uFFEF\u3000-\u303F])/g,
          ''
        )
        .replace(
          /([\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF\u3040-\u309F\u30A0-\u30FF\uAC00-\uD7AF\uFF00-\uFFEF\u3000-\u303F])([ \t\u00A0])(?=[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF\u3040-\u309F\u30A0-\u30FF\uAC00-\uD7AF\uFF00-\uFFEF\u3000-\u303F])/g,
          '$1'
        );
    }


    var pagesToProcess = resolvePagesToProcess(numPages, pages);
    const ADVANCE_TEXT_POSITION_AFTER_SHOW = true;

    const searchContinuationRegions = (hints: ContinuationHint[], rectangles: any[], edges: any[]) =>
      findContinuationRegions({
        hints,
        rectangles,
        edges,
        lineMaxWidth,
        isRule: edge => isVisibleVector(edge) && !edge['_isFakeLine'],
      });

    var loadPage = function (pageNum, continuationHints: ContinuationHint[] = []): Promise<ParsedPage> {
      return doc.getPage(pageNum).then(async function (page) {
        const _defaultTransformMatrix = [1, 0, 0, 1, 0, 0];
        const _fontIdentityMatrix = [0.001, 0, 0, 0.001, 0, 0];
        const debugTrace: Record<string, any> | undefined = debugEnabled
          ? {
            pageNumber: pageNum,
            pdfjsOps: pdfjs.OPS,
            lineMaxWidth,
            options: debugOptions,
            cleanupRoots: [] as unknown[],
          }
          : undefined;
        var transformMatrix = JSON.parse(JSON.stringify(_defaultTransformMatrix));
        var textMatrix = JSON.parse(JSON.stringify(_defaultTransformMatrix));
        var transformStack = [];
        var clipBoxStack: Array<number[] | null> = [];
        var clippedAwayCount = 0;
        let pageTextContent = await page.getTextContent();
        let pageViewport = page.getViewport({ scale: 1 });
        let pageWidth = pageViewport.width;
        let pageHeight = pageViewport.height;

        if (debugTrace) {
          debugTrace.pageSize = {
            width: pageViewport.width,
            height: pageViewport.height,
            rotation: pageViewport.rotation,
          };

          debugTrace.pdfjsItems = pageTextContent.items.map((item: any) => item ? ({
            str: item.str,
            transform: item.transform ? Array.from(item.transform) : item.transform,
            width: item.width,
            height: item.height,
            fontName: item.fontName,
            dir: item.dir,
            hasEOL: item.hasEOL,
          }) : item);
        }

        pageTextContent.items = pageTextContent.items.reduce((prev, cur, index) => {
          if (cur && typeof cur.str === 'string' && cur.str.trim()) {
            //cur.str = normalizeCJKText(cur.str);
            cur.index = prev.length;
            prev.push(cur);
          }
          return prev;
        }, []);

        const textItemsIndex = createRangeIndex(pageTextContent.items, (item: any) =>
          getTextYRange(item.transform, item.width, item.height)
        );

        function getRelatedTextContentItems(element: any, source: { transform: number[]; width: number; height: number }) {
          const isRelated = (item: any): boolean => {
            if (!item) return false;
            const candidateBox = getDeviceBBox(item.transform, item.width, item.height);
            return (
              checkRectangleRanges(element, candidateBox, { axis: ['x', 'y'], strict: false, strictIntersecting: false }) as Array<any>
            ).every(res => res.inRange);
          };

          const range = getTextYRange(source.transform, source.width, source.height);
          const candidates = range
            ? textItemsIndex.query(range[0], range[1]).map(i => pageTextContent.items[i])
            : pageTextContent.items;
          const related = candidates.filter(isRelated);
          verifySameResult('related text items', related, () => pageTextContent.items.filter(isRelated));
          return related;
        }







        return page.getOperatorList().then(async function (opList) {

          if (debugTrace) {
            debugTrace.opList = opList;
          }

          // Get rectangle first
          var edges = [];
          var tableContentItems = [];
          var tableContentItemsCache = {};
          var tableContentItemsCacheSource: Record<string, any> = {};
          var lastActiveCacheKey = null;

          const TRACE_TEXT = 'Acute';

          const traceText = (stage: string): void => {
            if (!DEBUG_LOG) {
              return;
            }

            const compact = (value: any): string => String(value || '').replace(/\s+/g, ' ');
            const hits = (list: any[]): any[] =>
              list
                .filter((item: any) => compact(item?.str).includes(TRACE_TEXT))
                .map((item: any) => ({
                  str: compact(item.str),
                  x: +Number(item.transform?.[4]).toFixed(2),
                  y: +Number(item.transform?.[5]).toFixed(2),
                }));

            console.error('[TRACE TEXT]', stage, {
              items: hits(tableContentItems),
              cached: hits(Object.values(tableContentItemsCache).flat()),
            });
          };

          if (debugTrace) {
            debugTrace.cleanupRoots.push(edges, tableContentItems, tableContentItemsCache);
          }

          function getItemRight(item: any): number {
            const rights = (item?.chars || [])
              .filter(
                (glyph: any) =>
                  glyph && typeof glyph === 'object' && Number.isFinite(glyph.x) && Number.isFinite(glyph.charWidth)
              )
              .map((glyph: any) => glyph.x + glyph.charWidth);
            return rights.length ? Math.max(...rights) : item.transform[4] + (item.width || 0);
          }

          // The item that starts exactly where the flushed text ends, on the same baseline.
          function findContinuationItem(flushed: any): any {
            const height = Math.max(flushed.height || 0, 1);
            const baselineTolerance = Math.max(height * 0.5, 1);
            const maxGap = Math.max(height * 0.75, 2);
            const right = getItemRight(flushed);
            let best: any = null;
            let bestGap = Infinity;

            for (const item of tableContentItems) {
              if (!item?.transform || item.imageName || !item.str?.trim() || !item.chars?.length) continue;
              if (Math.abs(item.transform[5] - flushed.transform[5]) > baselineTolerance) continue;

              const gap = item.transform[4] - right;
              if (gap < -height * 0.25 || gap > maxGap || gap >= bestGap) continue;
              if (hasVerticalSeparatorBetween(flushed, item)) continue;

              best = item;
              bestGap = gap;
            }
            return best;
          }

          function attachToContinuation(target: any, flushed: any): void {
            const isGlyph = (glyph: any) => glyph && typeof glyph === 'object' && typeof glyph.unicode === 'string';
            const lastGlyph = [...flushed.chars].reverse().find(isGlyph);
            const firstGlyph = target.chars.find(isGlyph);
            const right = getItemRight(flushed);
            const gap = target.transform[4] - right;
            const needsSpace = !!lastGlyph?.unicode.trim() &&
              !!firstGlyph?.unicode.trim() &&
              gap >= Math.max((flushed.height || 0) * 0.15, 0.5);

            const spaceGlyph = {
              originalCharCode: 32,
              fontChar: ' ',
              unicode: ' ',
              accent: null,
              width: 250,
              isSpace: true,
              isInFont: true,
              isLineBreak: false,
              x: right,
              y: flushed.transform[5],
              charWidth: Math.max(gap, 0)
            };

            target.chars = [...flushed.chars, ...(needsSpace ? [spaceGlyph] : []), ...target.chars];
            target.str = `${flushed.str}${needsSpace ? ' ' : ''}${target.str}`;
            target.width = Math.max(getItemRight(target), right) - flushed.transform[4];
            target.transform = [
              target.transform[0],
              target.transform[1],
              target.transform[2],
              target.transform[3],
              flushed.transform[4],
              target.transform[5]
            ];
          }

          // Original behaviour, kept for rotated text: fragments of a rotated (multi-line) header lie
          // at different transform[5] values along the reading direction, so the whole bucket is
          // one text item.
          function mergeCachedBucketAsWhole(cachedItems: any[], source: any): any {
            const mergedStr = joinFragmentTexts(
              cachedItems.map((item) => item?.str || ''),
              source?.str
            );

            const mergedChars = cachedItems.reduce(
              (chars, item) => chars.concat(item?.chars || []),
              []
            );

            const first = cachedItems[0];
            const last = cachedItems[cachedItems.length - 1];

            return {
              ...first,
              str: mergedStr,
              chars: mergedChars,
              hasEOT: true,
              hasEOL: last?.hasEOL || false,
              width: Math.max(...cachedItems.map(item => item?.width || 0)),
              height: Math.max(...cachedItems.map(item => item?.height || 0)),
              transform: [
                first.transform[0],
                first.transform[1],
                first.transform[2],
                first.transform[3],
                Math.min(...cachedItems.map(item => item.transform[4])),
                Math.min(...cachedItems.map(item => item.transform[5]))
              ]
            };
          }

          // Fallback: if the showText chain (for example, a
          // multi-line rotated column header) fails to
          // match its “native” pdf.js text element,
          // the fragments get permanently stuck in the tableContentItemsCache and silently
          // disappear from the final table. Instead, we flush them—
          // even if they’re not perfectly concatenated, they’re better than being lost entirely;
          // the subsequent layout into cells in `extractTableData()` will still
          // concatenate the text within a single cell anyway.
          function flushStaleTableContentItemsCache() {
            for (const key of Object.keys(tableContentItemsCache)) {
              const cachedItems = (tableContentItemsCache[key] || []).filter(Boolean);
              const source = tableContentItemsCacheSource[key];
              delete tableContentItemsCache[key];
              delete tableContentItemsCacheSource[key];
              if (!cachedItems.length) continue;

              const isRotatedBucket = cachedItems.some(
                item => item?.transform && (isRotatedTextItem(item) || isRotatedText(item))
              );
              if (isRotatedBucket) {
                tableContentItems.push(mergeCachedBucketAsWhole(cachedItems, source));
                continue;
              }


              // Fragments with text define the line; whitespace-only fragments
              // (possibly attached from a neighbouring line) must not move it.
              const solidItems = cachedItems.filter(item => item.str?.trim());
              const candidates = solidItems.length ? solidItems : cachedItems;
              const reference = candidates[0];
              const referenceHeight = Math.max(reference.height || 0, 1);
              const baselineTolerance = Math.max(referenceHeight * 0.5, 1);

              // The pdf.js item this bucket was waiting for is the ground truth for the baseline.
              const sourceBaseline = Number(source?.transform?.[5]);
              const ownBaseline = reference.transform[5];
              const baselineDifference = Math.abs(sourceBaseline - ownBaseline);

              // The difference due to float noise (pdf.js rounds, while the interpreter stores float32) is the same
              // line: we keep our own baseline so that the entire visual string has the same y-coordinate.
              // Actual shifts (> 0.01) work as before.
              const baselineNoise = 0.01;
              const baseline =
                Number.isFinite(sourceBaseline) && baselineDifference > baselineNoise && baselineDifference <= referenceHeight * 3
                  ? sourceBaseline
                  : ownBaseline;

              const lineItems = candidates.filter(
                item => Math.abs(item.transform[5] - reference.transform[5]) <= baselineTolerance
              );
              const strayItems = candidates.filter(
                item => !lineItems.includes(item) && item.str?.trim()
              );

              const mergedChars = lineItems.reduce((chars, item) => chars.concat(item.chars || []), []);
              mergedChars.forEach((glyph: any) => {
                if (glyph && typeof glyph === 'object' && Number.isFinite(glyph.y)) {
                  glyph.y = baseline;
                }
              });

              const first = lineItems[0];
              const left = Math.min(...lineItems.map(item => item.transform[4]));
              const right = Math.max(...lineItems.map(getItemRight));
              const flushed = {
                ...first,
                str: joinFragmentTexts(lineItems.map((item: any) => item?.str || ''), source?.str),
                chars: mergedChars,
                hasEOT: true,
                hasEOL: lineItems[lineItems.length - 1]?.hasEOL || false,
                // Marker: the item is appended to the END of tableContentItems, so its array
                // neighbours are not its real neighbours in the content stream.
                isStaleFlush: true,
                width: Math.max(0, right - left),
                height: Math.max(...lineItems.map(item => item?.height || 0)),
                transform: [
                  first.transform[0],
                  first.transform[1],
                  first.transform[2],
                  first.transform[3],
                  left,
                  baseline,
                ],
              };

              const continuation = findContinuationItem(flushed);

              if (continuation) {
                attachToContinuation(continuation, flushed);
              } else {
                tableContentItems.push(flushed);
              }
              strayItems.forEach(item => tableContentItems.push({
                ...item,
                hasEOT: true
              }));
            }
          }

          let current = {
            x: null,
            y: null,
            height: 0,
            width: 0,
            lineWidth: .567 / page.userUnit,//BUGFIX
            charSpacing: 0,
            wordSpacing: 0,
            strokeRGBColor: [0, 0, 0],
            fillRGBColor: [0, 0, 0],
            strokeAlpha: 1,
            fillAlpha: 1,
            textRenderingMode: 0,
            pathConstructed: false,
            vectorType: null,
            vectorCache: null,
            fontSpaceWidths: {},
            contentItem: {} as { [key: string]: any },
            fontDirection: null,
            fontName: null,
            fontSize: null,
            colorType: null,
            leading: 0, // string offset for T* in units of text space (= -TL)
            textRunAdvance: 0, // cumulative offset after Tj since the last position update
            clipBox: null as number[] | null,
            pendingClip: false
          };

          let rectangles = [];
          let rectanglesEdges = [];
          let filledRectangles = [];
          // Column boundaries determined by text alignment (tables without vertical lines)
          let pageColumnBorders: Array<{ x: number; yFrom: number; yTo: number }> = [];
          const EMPTY_CLIP: number[] = [Infinity, Infinity, -Infinity, -Infinity];
          const CLIP_TOLERANCE = 1;
          const loggedLineWidthScales = new Set<string>();

          if (debugTrace) {
            debugTrace.cleanupRoots.push(rectangles, rectanglesEdges);
          }


          /**
           * The stroke width is given in user space, so on the page it is scaled by the CTM
           * exactly like the path coordinates are. Returns the width in page units.
           */
          function getEffectiveLineWidth(): number {
            const [a, b, c, d] = transformMatrix;
            const scale = Math.sqrt(Math.abs(a * d - b * c));
            const effectiveWidth = scale > 0 ? current.lineWidth * scale : current.lineWidth;

            if (DEBUG_LOG && Math.abs(scale - 1) > 1e-6) {
              const key = `${current.lineWidth}:${scale.toFixed(6)}`;
              if (!loggedLineWidthScales.has(key)) {
                loggedLineWidthScales.add(key);
                console.error('[LINE WIDTH]', {
                  raw: current.lineWidth,
                  scale: +scale.toFixed(6),
                  effective: +effectiveWidth.toFixed(3),
                });
              }
            }

            return effectiveWidth;
          }

          function intersectBoxes(first: number[], second: number[]): number[] {
            const box = [
              Math.max(first[0], second[0]),
              Math.max(first[1], second[1]),
              Math.min(first[2], second[2]),
              Math.min(first[3], second[3])
            ];
            return box[0] <= box[2] && box[1] <= box[3] ? box : EMPTY_CLIP;
          }

          function boxesIntersect(first: number[], second: number[], tolerance: number): boolean {
            return (
              first[0] <= second[2] + tolerance &&
              first[2] >= second[0] - tolerance &&
              first[1] <= second[3] + tolerance &&
              first[3] >= second[1] - tolerance
            );
          }

          function getTextColor() {
            const mode = Number(
              current.textRenderingMode ?? 0
            );

            const usesFill =
              mode === 0 ||
              mode === 2 ||
              mode === 4 ||
              mode === 6;

            const usesStroke =
              mode === 1 ||
              mode === 2 ||
              mode === 5 ||
              mode === 6;

            if (usesFill) {
              const color = getColor('fill');

              if (color) {
                return color;
              }
            }

            if (usesStroke) {
              const color = getColor('stroke');

              if (color) {
                return color;
              }
            }

            return null;
          }

          function getColor(colorType) {
            let alpha = current[`${colorType}Alpha`];
            let colorArray = alpha == 0 || !current[`${colorType}RGBColor`]?.length ? [] : [...current[`${colorType}RGBColor`], ...(alpha == 1 ? [] : [alpha])];
            if (colorArray.length) {
              let color = colorArray.length ? (colorArray.length > 3 ? 'rgba' : 'rgb') + `(${colorArray.toString()})` : null;
              return color;
            }
            return null;
          }

          function isDefaultTransformMatrix(transformMatrix) {
            return JSON.stringify(transformMatrix) == JSON.stringify(_defaultTransformMatrix);
          }

          function getPathPageBBox(bbox: number[], matrix: number[]): number[] | null {
            if (bbox.length < 4 || !bbox.slice(0, 4).every(Number.isFinite)) {
              return null;
            }
            const [x1, y1, x2, y2] = bbox;
            if (isDefaultTransformMatrix(matrix)) {
              return [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
            }
            const corners = [
              applyTransformFn([x1, y1], matrix),
              applyTransformFn([x2, y1], matrix),
              applyTransformFn([x2, y2], matrix),
              applyTransformFn([x1, y2], matrix)
            ];
            const xs = corners.map((corner: number[]) => corner[0]);
            const ys = corners.map((corner: number[]) => corner[1]);
            return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
          }

          function isRectangleWithinBox(
            x: number,
            y: number,
            width: number,
            height: number,
            box: number[],
            tolerance: number
          ): boolean {
            return (
              x >= box[0] - tolerance &&
              y >= box[1] - tolerance &&
              x + width <= box[2] + tolerance &&
              y + height <= box[3] + tolerance
            );
          }

          function isPageBackgroundRect(x: number, y: number, width: number, height: number): boolean {
            const tolerance = 1;

            const hasPageSize =
              Math.abs(width - pageWidth) < tolerance &&
              Math.abs(height - pageHeight) < tolerance &&
              Math.abs(x) < tolerance &&
              Math.abs(y) < tolerance;

            // The background may extend beyond the page box (bleed), so equality of sizes is not enough.
            const coversWholePage =
              x <= tolerance &&
              y <= tolerance &&
              x + width >= pageWidth - tolerance &&
              y + height >= pageHeight - tolerance;

            return hasPageSize || coversWholePage;
          }

          // Rectangular paths drawn with both fill and stroke (fillStroke / closeFillStroke).
          // They are not included in the rectangles (which are fill-only), so we copy them separately:
          // They are needed only to fill the cells in the output and do not affect the grid in any way.
          function collectFilledRectangles(
            ops: number[],
            coords: number[],
            fillColor: string | null,
            strokeColor: string | null
          ) {
            if (!fillColor) {
              return;
            }

            const coordCountFor = (op: number): number => {
              if (op === OPS.rectangle) return 4;
              if (op === OPS.moveTo || op === OPS.lineTo) return 2;
              if (op === OPS.curveTo) return 6;
              if (op === OPS.curveTo2 || op === OPS.curveTo3) return 4;
              return 0;
            };

            const extracted = extractClosedSubpathRectangles(ops, coords, OPS);
            let coordIdx = 0;

            for (const op of extracted.ops) {
              if (op !== OPS.rectangle) {
                coordIdx += coordCountFor(op);
                continue;
              }

              let rx = extracted.coords[coordIdx++];
              let ry = extracted.coords[coordIdx++];
              const rwidth = extracted.coords[coordIdx++];
              const rheight = extracted.coords[coordIdx++];

              let x2 = rx + rwidth;
              let y2 = ry + rheight;

              if (!isDefaultTransformMatrix(transformMatrix)) {
                [rx, ry] = applyTransformFn([rx, ry], transformMatrix);
                [x2, y2] = applyTransformFn([x2, y2], transformMatrix);
              }

              const x = Math.min(rx, x2);
              const y = Math.min(ry, y2);
              const width = Math.abs(x2 - rx);
              const height = Math.abs(y2 - ry);

              // Thin stripes are lines, not fills
              if (Math.min(width, height) < lineMaxWidth) {
                continue;
              }

              // We do not consider the background of the entire page to be a cell fill
              if (isPageBackgroundRect(x, y, width, height)) {
                continue;
              }

              filledRectangles.push({ x, y, width, height, fillColor, strokeColor });
            }
          }

          // ===== END OF HELPERS =====



          // ===== BULLETPROOF OPS + getOperatorList =====
          const OPS = pdfjs?.OPS || _OPS;

          // Normalize to regular arrays (Node.js can return an Int32Array)
          const _fnArray = Array.from(opList.fnArray || []);
          const _argsArray = Array.from(opList.argsArray || []);

          let constructPathCount = 0;
          let rectOutsideLogged = 0;
          let outlineLogged = 0;

          const DEBUG_DUMP_CONTENT = DEBUG_LOG;
          if (DEBUG_DUMP_CONTENT) {
            let content = opList.fnArray
              .map(item => Object.keys(OPS).find(key => OPS[key] == item))
              .map((item, index) => {
                let args = opList.argsArray[index];
                let operation = item;
                if (operation == "showText") {
                  args = args.map(el => el.map(e => e.unicode).join('')).join('')
                }
                return [operation, args]
              });
            //let outputPath = Path.resolve('./tmp/page-items.json');
            //Fs.writeFileSync(outputPath, JSON.stringify(content), 'utf-8');
            console.log('CONTENT', content);
            // pairArraysToAlignedSegments([oldArr, newArr], { compareKeys: ['0'] }).map(item => {
            //   let isEq = JSON.stringify(item[0]?.[1]) == JSON.stringify(item[1]?.[1]);
            //   return [item[0]?.[0], ...(isEq ? [item[0][1]] : [item[0]?.[1], item[1]?.[1]])]
            // });
          }

          for (let i = 0; i < _fnArray.length; i++) {
            if (i > 0 && i % 500 === 0) {
              await yieldToMain();
            }
            const fn = _fnArray[i];
            const args: any = _argsArray[i];


            //debugging: Object.keys(OPS).find(item=>OPS[item] == opList.fnArray[33])
            //opList.fnArray.map(item=>Object.keys(OPS).find(key=>OPS[key] == item))
            if (fn === OPS.constructPath) {
              constructPathCount++;
              current['pathConstructed'] = true;

              let pathOps: number[] = [];
              let pathCoords: number[] = [];

              // Normalize args to an array (fake worker in Node.js likes Array-like objects)
              var normArgs = Array.isArray(args) ? args : extractArrayLike(args);

              // automatic detection of the constructPath format
              // Old format: normArgs = [opsArray, coordsArray]
              // New format: normArgs = [strokeFillOp<number>, pathSegments<Array|Array-like>, bbox<Object|Array-like>]
              var isNewFormat = typeof normArgs[0] === 'number';
              var paintType = isNewFormat ? normArgs[0] : null;
              const isPaintlessPath = isNewFormat && (
                paintType === OPS.clip ||
                paintType === OPS.eoClip ||
                paintType === OPS.endPath
              );
              let edgesStartIdx = edges.length;
              let rectsStartIdx = rectangles.length;

              if (debugTrace) {
                for (let edgeIndex = edgesStartIdx; edgeIndex < edges.length; edgeIndex++) {
                  edges[edgeIndex].__pdfTraceOpIndex = i;
                }
                for (let rectIndex = rectsStartIdx; rectIndex < rectangles.length; rectIndex++) {
                  rectangles[rectIndex].__pdfTraceOpIndex = i;
                }
              }

              if (isNewFormat) {
                // Automatic detection of the constructPath format
                // pdfjs 4.x: [paintType, segments, bbox] — segments contain new path codes 0-4
                // pdfjs 6.x: [paintType, ops, coords, bbox?] — ops contain old OPS codes (13,14,15,18,19...)
                var rawSecond = extractArrayLike(normArgs[1]);
                var rawThird = extractArrayLike(normArgs[2]);

                var isPdfjs6Format = (
                  rawSecond.length > 0 &&
                  rawSecond.every(v => typeof v === 'number') &&
                  rawThird.length > 0 &&
                  rawThird.every(v => typeof v === 'number') &&
                  rawSecond.some(v => v >= 13 && v <= 19) // old OPS: moveTo=13, lineTo=14, curveTo=15, closePath=18, rectangle=19
                );

                let bboxArr: number[] = []
                if (isPdfjs6Format) {
                  // pdfjs 6.x: [paintType, ops<number[]>, coords<number[]>, bbox?]
                  pathOps = rawSecond;
                  pathCoords = rawThird;
                  bboxArr = normArgs.length >= 4 ? extractArrayLike(normArgs[3]) : [];

                  if (bboxArr.length >= 4) {
                    var rx = bboxArr[0];
                    var ry = bboxArr[1];
                    var rwidth = bboxArr[2] - bboxArr[0];
                    var rheight = bboxArr[3] - bboxArr[1];
                    if (rwidth > 0 && rheight > 0) {
                      pathOps.push(OPS.rectangle);
                      pathCoords.push(rx, ry, rwidth, rheight);
                    }
                  }
                } else {
                  // ===== pdfjs 4.x: [paintType, segments, bbox] =====
                  var segments: any[] = [];
                  if (Array.isArray(normArgs[1])) {
                    segments = normArgs[1];
                  } else if (normArgs[1] && typeof normArgs[1] === 'object') {
                    var seg = extractArrayLike(normArgs[1]);
                    if (seg.length > 0 && typeof seg[0] === 'object') {
                      segments = seg;
                    } else if (seg.length > 0 && typeof seg[0] === 'number') {
                      // flat array [op, x, y, ...] inside args[1]
                      segments = [seg];
                    }
                  }

                  var pathData: number[] = [];
                  for (var s = 0; s < segments.length; s++) {
                    var segArr = extractArrayLike(segments[s]);
                    for (var k = 0; k < segArr.length; k++) {
                      pathData.push(segArr[k]);
                    }
                  }

                  // Mapping pdf.js DrawOPS → old OPS: 0=moveTo, 1=lineTo, 2=curveTo, 3=quadraticCurveTo, 4=closePath
                  var idx = 0;
                  while (idx < pathData.length) {
                    var newOp = pathData[idx++];
                    if (newOp === 0) {// moveTo
                      if (idx + 1 < pathData.length) {
                        pathOps.push(OPS.moveTo);
                        pathCoords.push(pathData[idx++], pathData[idx++]);
                      }
                    } else if (newOp === 1) {// lineTo
                      if (idx + 1 < pathData.length) {
                        pathOps.push(OPS.lineTo);
                        pathCoords.push(pathData[idx++], pathData[idx++]);
                      }
                    } else if (newOp === 2) {
                      // cubic curve — leave this as a real operation so that the current point moves to its end
                      if (idx + 5 < pathData.length) {
                        pathOps.push(OPS.curveTo);
                        pathCoords.push(
                          pathData[idx],
                          pathData[idx + 1],
                          pathData[idx + 2],
                          pathData[idx + 3],
                          pathData[idx + 4],
                          pathData[idx + 5]
                        );
                      }
                      idx += 6;// curveTo — skip (6 coordinates), the old loop can't
                    } else if (newOp === 3) {
                      // quadratic curve (x1, y1, x, y)
                      if (idx + 3 < pathData.length) {
                        pathOps.push(OPS.curveTo2);
                        pathCoords.push(pathData[idx], pathData[idx + 1], pathData[idx + 2], pathData[idx + 3]);
                      }
                      idx += 4;// quadraticCurveTo — skip (4 coordinates)
                    } else if (newOp === 4) {// closePath
                      pathOps.push(OPS.closePath);
                    }
                  }

                  // Restoring rectangle from bbox (args[2])
                  bboxArr = extractArrayLike(normArgs[2]);

                  if (isNewFormat && paintType != null && paintType !== OPS.endPath) {
                    const isFillOnlyPaint = paintType === OPS.fill || paintType === OPS.eoFill;
                    if (isFillOnlyPaint) {
                      const round = (value: any): any => (Number.isFinite(Number(value)) ? +Number(value).toFixed(2) : value);
                      const beforeOps = [...pathOps];
                      const beforeCoords = [...pathCoords];
                      // The cell background is often drawn using a single fill path consisting of dozens of sub‑rectangles;
                      // each represents the geometry of a separate cell (including merged rowspan/colspan). 
                      const extracted = extractClosedSubpathRectangles(pathOps, pathCoords, OPS);
                      pathOps = extracted.ops;
                      pathCoords = extracted.coords;
                    }
                  }

                  // minMax (bbox) — path metadata, not drawn geometry.
                  // Add only if the path itself did not provide any segments
                  // (for example, the path consisted only of skipped curves).
                  if (isNewFormat && bboxArr.length >= 4 && !pathOps.includes(OPS.rectangle) && !pathOps.includes(OPS.lineTo)) {
                    const rx = bboxArr[0];
                    const ry = bboxArr[1];
                    const rw = bboxArr[2] - bboxArr[0];
                    const rh = bboxArr[3] - bboxArr[1];
                    if (rw > 0 && rh > 0) {
                      pathOps.push(OPS.rectangle);
                      pathCoords.push(rx, ry, rw, rh);
                    }
                  }
                }
              } else {
                // Old format (pdfjs 3.x and below)
                pathOps = Array.isArray(normArgs[0]) ? normArgs[0] : extractArrayLike(normArgs[0]);
                pathCoords = Array.isArray(normArgs[1]) ? normArgs[1] : extractArrayLike(normArgs[1]);
              }

              //pdfjs 6.x: emulating the old rectangle behavior ---
              // In pdfjs 6.x, constructPath with paintType=fill sends the path as
              // moveTo + lineTo + closePath + bbox rectangle. lineTo generate
              // extra edges (3 pieces per element), which were not present in pdfjs 3.x.
              // If pathData describes a rectangle and there is a bbox rectangle,
              // replacing it with the old format [rectangle, closePath].
              if (isNewFormat && paintType != null && paintType !== OPS.endPath) {
                let hasRectFromBbox = pathOps.includes(OPS.rectangle);
                let hasLineTo = pathOps.includes(OPS.lineTo);
                if (hasRectFromBbox && hasLineTo) {
                  let rectCoords = pathCoords.slice(-4);
                  pathOps = [OPS.rectangle, OPS.closePath];
                  pathCoords = [...rectCoords];
                }
              }

              const moveCurrentPointTo = (pointX: number, pointY: number): void => {
                let x = pointX;
                let y = pointY;
                if (!isDefaultTransformMatrix(transformMatrix)) {
                  [x, y] = applyTransformFn([x, y], transformMatrix);
                }
                current['x'] = x;
                current['y'] = y;
                current['subpathHasCurve'] = true;
              };

              let coordIdx = 0;

              const pathBBoxSource = isPdfjs6Format ? normArgs[3] : normArgs[2];
              const pathBBox =
                isNewFormat && pathBBoxSource
                  ? getPathPageBBox(Array.from(extractArrayLike(pathBBoxSource)), transformMatrix)
                  : null;

              if (
                !isPaintlessPath &&
                pathBBox &&
                current.clipBox &&
                !boxesIntersect(pathBBox, current.clipBox, CLIP_TOLERANCE)
              ) {
                clippedAwayCount++;
                current.pendingClip = false;
                continue; // The active clip does not allow this path through: there is nothing to draw
              }

              // The path is drawn with a stroke -> the closing segment (closePath) is also visible
              const strokesPath =
                isNewFormat &&
                (paintType === OPS.stroke ||
                  paintType === OPS.closeStroke ||
                  paintType === OPS.fillStroke ||
                  paintType === OPS.eoFillStroke ||
                  paintType === OPS.closeFillStroke ||
                  paintType === OPS.closeEOFillStroke);

              const fillsPath = isNewFormat && (paintType === OPS.fill || paintType === OPS.eoFill);

              for (let j = 0; j < pathOps.length; j++) {
                const op = pathOps[j];
                if (op === OPS.rectangle) {
                  if (coordIdx + 3 >= pathCoords.length) break;
                  let rx = pathCoords[coordIdx++];
                  let ry = pathCoords[coordIdx++];
                  let rwidth = pathCoords[coordIdx++];
                  let rheight = pathCoords[coordIdx++];

                  let x2 = rx + rwidth;
                  let y2 = ry + rheight;
                  // Apply transform matrix to coordinates
                  if (!isDefaultTransformMatrix(transformMatrix)) {//BUGFIX earlier worked only for 07-multi-table, in 10-example the figures were shifted 
                    [rx, ry] = applyTransformFn([rx, ry], transformMatrix);
                    [x2, y2] = applyTransformFn([x2, y2], transformMatrix);
                  }
                  // CTM with reflection along Y (typical “inverted” cm) yields negative width/height
                  // We convert to the canonical bbox; otherwise, containment checks
                  // further down the pipeline silently discard such rectangles.
                  rwidth = Math.abs(x2 - rx);
                  rheight = Math.abs(y2 - ry);
                  rx = Math.min(rx, x2);
                  ry = Math.min(ry, y2);
                  let vector = { y: ry, x: rx, width: rwidth, height: rheight, transform: transformMatrix };

                  const bboxTolerance = Math.max(2, (current.lineWidth || 0) * 2);
                  if (pathBBox && !isRectangleWithinBox(rx, ry, rwidth, rheight, pathBBox, bboxTolerance)) {
                    if (rectOutsideLogged < 5) {
                      rectOutsideLogged++;
                      const round = (value: any): any => (Number.isFinite(Number(value)) ? +Number(value).toFixed(2) : value);
                    }
                    continue; // прямоугольник испорчен реконструкцией
                  }
                  // We skip the full‑size background rectangles/page cropping
                  const isFullPageRect = isPageBackgroundRect(rx, ry, rwidth, rheight);

                  // A WHITE fill covering almost the whole page is a page background. The exact-size
                  // check above misses it when the background is drawn for another paper size
                  // (here 595.45 wide on a 612 wide page). Such a rectangle would otherwise glue
                  // the table to everything else on the page (headers, footers).
                  const fillRGB = current.fillRGBColor || [];
                  const isWhiteFill = fillRGB.length >= 3 && fillRGB.slice(0, 3).every(channel => channel >= 250);
                  const isFillOnly = isNewFormat && (paintType === OPS.fill || paintType === OPS.eoFill);
                  const coversMostOfPage =
                    rwidth >= pageWidth * 0.9 &&
                    rheight >= pageHeight * 0.9 &&
                    Math.abs(rx) <= pageWidth * 0.05 &&
                    Math.abs(ry) <= pageHeight * 0.05;

                  if (isFullPageRect || (coversMostOfPage && isFillOnly && isWhiteFill)) {
                    current['vectorCache'] = vector;
                    current['vectorType'] = 'rectangle';
                    continue;// do not add to rectangles / edges
                  }

                  let vectorType = Math.min(Math.abs(rwidth), Math.abs(rheight)) < lineMaxWidth ? 'edge' : 'rectangle';
                  let vectors = vectorType == 'rectangle' ? rectangles : edges;

                  if (!isPaintlessPath) {
                    if (vectorType == 'rectangle') {
                      //fake edges
                      let borderSize = getAverageBorderSize(edges || [], lineMaxWidth);
                      rectanglesEdges = uniqueArr(
                        [...(rectanglesEdges || []), ...createLinesFromRectangle(vector, borderSize)],
                        ['x', 'y', 'width', 'height']
                      );
                    }

                    vectors.push(vector);
                  }
                  current['vectorCache'] = vector;
                  current['vectorType'] = vectorType;
                } else if (op === OPS.moveTo) {
                  if (coordIdx + 1 >= pathCoords.length) break;
                  let mx = pathCoords[coordIdx++];
                  let my = pathCoords[coordIdx++];
                  if (!isDefaultTransformMatrix(transformMatrix)) {
                    [mx, my] = applyTransformFn([mx, my], transformMatrix);
                  }
                  let vector = { x: mx, y: my };
                  current['vectorCache'] = vector;
                  current['x'] = mx;
                  current['x'] = mx;
                  current['y'] = my;
                  current['subpathStartX'] = mx;
                  current['subpathStartY'] = my;
                  current['subpathHasCurve'] = false;
                } else if (op === OPS.lineTo) {
                  if (coordIdx + 1 >= pathCoords.length) break;
                  let lx = pathCoords[coordIdx++];
                  let ly = pathCoords[coordIdx++];

                  // Apply transform matrix to coordinates
                  if (!isDefaultTransformMatrix(transformMatrix)) {
                    [lx, ly] = applyTransformFn([lx, ly], transformMatrix);
                  }
                  let vector;
                  let lineWidth = getEffectiveLineWidth();
                  if (current['x'] == lx) {
                    vector = { y: Math.min(ly, current['y']), x: lx - lineWidth / 2, width: lineWidth, height: Math.abs(ly - current['y']), transform: transformMatrix };
                  } else if (current['y'] == ly) {
                    vector = { x: Math.min(lx, current['x']), y: ly - lineWidth / 2, height: lineWidth, width: Math.abs(lx - current['x']), transform: transformMatrix };
                  } else {//BUGFIX?
                    vector = { x: Math.min(lx, current['x']), y: Math.min(ly, current['y']), height: Math.abs(ly - current['y']), width: Math.abs(lx - current['x']), transform: transformMatrix };
                  }

                  if (vector) {
                    // In the old format, stroke is a separate operation, so we remember the color immediately.
                    // In the new format, colors are applied centrally via paintType
                    if (!isNewFormat) {
                      let colorType = 'stroke';
                      let color = getColor(colorType);
                      if (color) {
                        Object.assign(vector, { [`${colorType}Color`]: color });
                      }
                    }

                    let isPageBoundary = false;
                    let tol = 1.0;

                    // A horizontal line at the top/bottom edge of the page
                    if (vector.height < lineMaxWidth && vector.width > pageWidth * 0.9) {
                      let centerY = vector.y + vector.height / 2;
                      if (Math.abs(centerY) < tol || Math.abs(centerY - pageHeight) < tol) {
                        isPageBoundary = true;
                      }
                    }
                    // A vertical line at the left/right edge of the page
                    if (vector.width < lineMaxWidth && vector.height > pageHeight * 0.9) {
                      let centerX = vector.x + vector.width / 2;
                      if (Math.abs(centerX) < tol || Math.abs(centerX - pageWidth) < tol) {
                        isPageBoundary = true;
                      }
                    }

                    // A diagonal segment whose bounding box is bigger than a line width in BOTH directions is not
                    // a table rule. It comes from curves / rounded corners (e.g. the drop shadow of a frame), and
                    // such a box can span half of the page and glue unrelated parts of it into one group.
                    const isDiagonal = current['x'] != lx && current['y'] != ly;
                    const isLargeDiagonal = isDiagonal && vector.width > lineMaxWidth && vector.height > lineMaxWidth;

                    if (!isPageBoundary && !isLargeDiagonal) {//&& !isPaintlessPath BUG sales_order.pdf 
                      edges.push(vector);
                    }
                    current['vectorType'] = 'edge';
                    current['x'] = lx;
                    current['y'] = ly;



                  } else {
                    //unexpected behavior
                  }


                } else if (op === OPS.curveTo) {
                  if (coordIdx + 5 >= pathCoords.length) break;
                  moveCurrentPointTo(pathCoords[coordIdx + 4], pathCoords[coordIdx + 5]);
                  coordIdx += 6;// skip the 6 coordinates of the Bezier curve
                } else if (op === OPS.curveTo2 || op === OPS.curveTo3) {
                  if (coordIdx + 3 >= pathCoords.length) break;
                  moveCurrentPointTo(pathCoords[coordIdx + 2], pathCoords[coordIdx + 3]);
                  coordIdx += 4;// skipping 4 coordinates
                } else if (op === OPS.closePath) {
                  // The closing segment of a subpath, drawn with a dashed line.
                  // Only horizontal/vertical segments; we leave fill-only paths untouched.
                  if (
                    (strokesPath || (fillsPath && current['subpathHasCurve'])) &&
                    Number.isFinite(current['subpathStartX']) &&
                    Number.isFinite(current['x'])
                  ) {
                    const startX = current['subpathStartX'];
                    const startY = current['subpathStartY'];
                    const lineWidth = getEffectiveLineWidth();
                    let closingVector: any = null;

                    if (current['x'] == startX && current['y'] != startY) {
                      closingVector = {
                        y: Math.min(startY, current['y']),
                        x: startX - lineWidth / 2,
                        width: lineWidth,
                        height: Math.abs(startY - current['y']),
                        transform: transformMatrix,
                      };
                    } else if (current['y'] == startY && current['x'] != startX) {
                      closingVector = {
                        x: Math.min(startX, current['x']),
                        y: startY - lineWidth / 2,
                        height: lineWidth,
                        width: Math.abs(startX - current['x']),
                        transform: transformMatrix,
                      };
                    }

                    if (closingVector) {
                      // The same protection against lines at the edge of the page as in `lineTo`
                      const boundaryTolerance = 1.0;
                      let isPageBoundary = false;

                      if (closingVector.height < lineMaxWidth && closingVector.width > pageWidth * 0.9) {
                        const centerY = closingVector.y + closingVector.height / 2;
                        if (
                          Math.abs(centerY) < boundaryTolerance ||
                          Math.abs(centerY - pageHeight) < boundaryTolerance
                        ) {
                          isPageBoundary = true;
                        }
                      }
                      if (closingVector.width < lineMaxWidth && closingVector.height > pageHeight * 0.9) {
                        const centerX = closingVector.x + closingVector.width / 2;
                        if (
                          Math.abs(centerX) < boundaryTolerance ||
                          Math.abs(centerX - pageWidth) < boundaryTolerance
                        ) {
                          isPageBoundary = true;
                        }
                      }

                      if (!isPageBoundary) {
                        edges.push(closingVector);
                      }

                      current['x'] = startX;
                      current['y'] = startY;
                    }
                  }

                  current['vectorCache'] = null;
                }
              }



              // applying colors from paintType (pdfjs 4.x+) ---
              if (isNewFormat && paintType != null) {
                let shouldFill = (
                  paintType === OPS.fill ||
                  paintType === OPS.eoFill ||
                  paintType === OPS.fillStroke ||
                  paintType === OPS.eoFillStroke ||
                  paintType === OPS.closeFillStroke ||
                  paintType === OPS.closeEOFillStroke
                );
                let shouldStroke = (
                  paintType === OPS.stroke ||
                  paintType === OPS.closeStroke ||
                  paintType === OPS.fillStroke ||
                  paintType === OPS.eoFillStroke ||
                  paintType === OPS.closeFillStroke ||
                  paintType === OPS.closeEOFillStroke
                );

                if (shouldFill) {
                  let color = getColor('fill');
                  if (color) {
                    for (let vi = rectsStartIdx; vi < rectangles.length; vi++) {
                      rectangles[vi].fillColor = color;
                    }
                    for (let vi = edgesStartIdx; vi < edges.length; vi++) {
                      if (!edges[vi].fillColor) edges[vi].fillColor = color;
                    }
                  }
                }
                if (shouldStroke) {
                  let color = getColor('stroke');
                  if (color) {
                    for (let vi = edgesStartIdx; vi < edges.length; vi++) {
                      edges[vi].strokeColor = color;
                    }
                    for (let vi = rectsStartIdx; vi < rectangles.length; vi++) {
                      if (!rectangles[vi].strokeColor) rectangles[vi].strokeColor = color;
                    }
                  }
                }
                // Closed rectangular path with fill and stroke
                if (shouldFill && shouldStroke) {
                  collectFilledRectangles(
                    pathOps,
                    pathCoords,
                    getColor('fill'),
                    getColor('stroke')
                  );
                }
              }


              if (current.pendingClip) {
                if (pathBBox) {
                  current.clipBox = current.clipBox ? intersectBoxes(current.clipBox, pathBBox) : pathBBox;
                }
                current.pendingClip = false;
              }

            } else if (fn === OPS.save || fn === OPS.beginAnnotation) {
              transformStack.push({
                transformMatrix: [...transformMatrix],
                fillRGBColor: [...(current.fillRGBColor || [])],
                strokeRGBColor: [...(current.strokeRGBColor || [])],
                fillAlpha: current.fillAlpha,
                strokeAlpha: current.strokeAlpha,
                lineWidth: current.lineWidth,
                colorType: current.colorType,
                // text state — a part of the graphics state; q/Q saves/restores it
                charSpacing: current.charSpacing,
                wordSpacing: current.wordSpacing,
                textRenderingMode: current.textRenderingMode,
                leading: current.leading,
                fontName: current.fontName,
                fontSize: current.fontSize,
                fontDirection: current.fontDirection,
                contentItem: JSON.parse(JSON.stringify(current.contentItem || {})),
                clipBox: current.clipBox ? [...current.clipBox] : null,
              });
              current['vectorType'] = null;
              current['vectorCache'] = null;

              if (fn === OPS.beginAnnotation) {
                // args = [id, rect, transform, matrix, hasOwnCanvas]. pdf.js draws an annotation on top of the page
                // content in the initial state: transform (appearance bbox -> rect), then matrix.
                const [, , annotationTransform, annotationMatrix] = args as any[];
                const toMatrix = (value: any): number[] => {
                  const matrix = normalizeNumericArgs(value);

                  return matrix.length >= 6 ? matrix : [..._defaultTransformMatrix];
                };

                transformMatrix = transformFn(
                  transformFn([..._defaultTransformMatrix], toMatrix(annotationTransform)),
                  toMatrix(annotationMatrix)
                );
                current.clipBox = null;
                current.pendingClip = false;
                DEBUG_LOG && console.error('[ANNOTATION]', { id: args?.[0], rect: args?.[1] });
              }

            } else if (fn === OPS.restore || fn === OPS.endAnnotation) {
              const savedState = transformStack.pop();
              if (savedState) {
                transformMatrix = [...savedState.transformMatrix];
                current.fillRGBColor = [...(savedState.fillRGBColor || [])];
                current.strokeRGBColor = [...(savedState.strokeRGBColor || [])];
                current.fillAlpha = savedState.fillAlpha;
                current.strokeAlpha = savedState.strokeAlpha;
                current.lineWidth = savedState.lineWidth;
                current.colorType = savedState.colorType;
                current.charSpacing = savedState.charSpacing;
                current.wordSpacing = savedState.wordSpacing;
                current.textRenderingMode = savedState.textRenderingMode;
                current.leading = savedState.leading;
                current.clipBox = savedState.clipBox;
                current.pendingClip = false;
                // We restore the font only if it had already been set at the time of `q`:
                // PDF, which (incorrectly) relies on Tf inside q..Q, will continue to work as before.
                if (savedState.fontName != null && savedState.fontSize != null) {
                  current.fontName = savedState.fontName;
                  current.fontSize = savedState.fontSize;
                  current.fontDirection = savedState.fontDirection;
                  if (savedState.contentItem?.transform) {
                    current.contentItem = savedState.contentItem;
                  }
                }
              }
              current['vectorType'] = null;
              current['vectorCache'] = null;
            } else if (fn === OPS.clip || fn === OPS.eoClip) {
              // pdf.js places the clip operation BEFORE constructPath, which completes it
              current.pendingClip = true;
            } else if (fn === OPS.paintFormXObjectBegin) {
              clipBoxStack.push(current.clipBox ? [...current.clipBox] : null);
              DEBUG_LOG && console.error('[FORM BEGIN]', args?.[0], args?.[1]);
            } else if (fn === OPS.paintFormXObjectEnd) {
              current.clipBox = clipBoxStack.length ? clipBoxStack.pop() ?? null : current.clipBox;
            } else if (fn === OPS.transform) {
              var normTransformArgs = normalizeNumericArgs(args);
              transformMatrix = transformFn(transformMatrix, normTransformArgs);
            } else if (fn === OPS.beginText) {
              // According to the PDF specification (ISO 32000, §9.4.1), at the beginning of each text
              // object (BT), the text matrix (Tm) must be reset to
              // one—regardless of what remains from the previous
              // text object. Previously, this statement was not processed at all,
              // so textMatrix simply inherited the value from the last
              // BT/ET on the page (which broke watermark.pdf, where the table appears in its own
              // BT immediately after the rotated/scaled watermark BT).
              //
              // IMPORTANT: We’re only modifying textMatrix here. current[‘pathConstructed’]
              // does not need to be added here—this variable has nothing to do with
              // the boundaries of text objects as specified in the spec, but is used in
              // showText by a separate narrow heuristic (suppressing hasEOT for
              // duplicate text between the same pair of elements).
              // Resetting it on every BT caused this heuristic to trigger almost
              // on every cell in files where each table cell has its own
              // separate BT without a vector-path inside (sales_order.pdf)—adjacent
              // cells in different columns began to be incorrectly merged with
              // each other.
              textMatrix = JSON.parse(JSON.stringify(_defaultTransformMatrix));
              current.textRunAdvance = 0; // NEW
              //current['pathConstructed'] = false;
            } else if (fn === OPS.setTextMatrix) {
              // This reset of the text matrix marks the natural end
              // of the previous string chain (a new Td block indicates that the previous
              // rotated/wrapped header has ended), so here
              // it is safe to flush everything that is stuck in the cache.
              //flushStaleTableContentItemsCache();

              let norm = normalizeNumericArgs(args);
              if (norm.length >= 6) {
                textMatrix = norm;

                // In PDF, textMatrix(Tm) sets the position/orientation without font size.
                // We combine Tm with the current fontSize so that the transform includes full scaling.
                let fs = current.fontSize || 1;
                current.contentItem.transform = [
                  norm[0] * fs, norm[1] * fs,
                  norm[2] * fs, norm[3] * fs,
                  norm[4], norm[5]
                ];

                current['pathConstructed'] = true;
                current.textRunAdvance = 0;
              }
            } else if (fn === OPS.stroke) {
              let vectorType = current['vectorType'];
              let vectors = vectorType == 'rectangle' ? rectangles : edges;
              let vector = vectors[vectors.length - 1];
              if (vector) {
                let colorType = 'stroke';
                let color = getColor(colorType);
                if (color) {
                  Object.assign(vector, { [`${colorType}Color`]: color });
                }
              }
            } else if (fn === OPS.fill) {
              let vectorType = current['vectorType'];
              let vectors = vectorType == 'rectangle' ? rectangles : edges;
              let vector = vectors[vectors.length - 1];

              if (vector) {
                let colorType = 'fill';
                let color = getColor(colorType);
                if (color) {
                  Object.assign(vector, { [`${colorType}Color`]: color });
                }
              }
            } else if (fn === OPS.setTextRenderingMode) {
              current.textRenderingMode =
                normalizeNumericArgs(args)[0] ?? 0;
            } else if (fn === OPS.setStrokeRGBColor) {
              current.strokeRGBColor = normalizeColorArgs(args);
              current.colorType = 'stroke';
            } else if (fn === OPS.setFillRGBColor) {
              current.fillRGBColor = normalizeColorArgs(args);
              current.colorType = 'fill';
            } else if (fn === OPS.setStrokeGray) {
              const color = normalizeGenericColorArgs(args);

              if (color.length === 3) {
                current.strokeRGBColor = color;
              }

              current.colorType = 'stroke';
            } else if (fn === OPS.setFillGray) {
              const color = normalizeGenericColorArgs(args);

              if (color.length === 3) {
                current.fillRGBColor = color;
              }

              current.colorType = 'fill';
            } else if (fn === OPS.setStrokeCMYKColor) {
              const color = normalizeGenericColorArgs(args);

              if (color.length === 3) {
                current.strokeRGBColor = color;
              }

              current.colorType = 'stroke';
            } else if (fn === OPS.setFillCMYKColor) {
              const color = normalizeGenericColorArgs(args);

              if (color.length === 3) {
                current.fillRGBColor = color;
              }

              current.colorType = 'fill';
            } else if (fn === OPS.setStrokeColor) {
              const color = normalizeGenericColorArgs(args);

              if (color.length === 3) {
                current.strokeRGBColor = color;
              }

              current.colorType = 'stroke';
            } else if (fn === OPS.setFillColor) {
              const color = normalizeGenericColorArgs(args);

              if (color.length === 3) {
                current.fillRGBColor = color;
              }

              current.colorType = 'fill';

            } else if (fn === OPS.setGState) {
              // pdf.js transmits args in different formats: [Map], [[name, {ca:0.2}]], [{ca:0.2}], etc.
              // Doing brute-force: recursively searching for ca/CA in ANY structure.
              function extractAlpha(val) {
                if (val == null || typeof val === 'number' || typeof val === 'boolean') return;
                if (typeof val === 'string') {
                  if (val === 'ca') lastKey = 'ca';
                  if (val === 'CA') lastKey = 'CA';
                  return;
                }
                if (val instanceof Map) {
                  val.forEach((v, k) => {
                    if (k === 'ca' || k === 'CA') {
                      let target = k === 'ca' ? 'fillAlpha' : 'strokeAlpha';
                      current[target] = v;
                    }
                  });
                  return;
                }
                if (Array.isArray(val)) {
                  val.forEach((item) => {
                    if (typeof item === 'string' && (item === 'ca' || item === 'CA')) {
                      lastKey = item;
                    } else if (lastKey != null && typeof item === 'number') {
                      let target = lastKey === 'ca' ? 'fillAlpha' : 'strokeAlpha';
                      current[target] = item;
                      lastKey = null;
                    } else {
                      extractAlpha(item);
                    }
                  });
                  return;
                }
                if (typeof val === 'object') {
                  for (let k in val) {
                    if (k === 'ca') current['fillAlpha'] = val[k];
                    if (k === 'CA') current['strokeAlpha'] = val[k];
                  }
                  return;
                }
              }
              let lastKey = null;
              args.forEach((arg) => extractAlpha(arg));
            } else if (fn === OPS.setLineWidth) {
              current['lineWidth'] = args[0];
            } else if (fn === OPS.eoFill) {
              let vectorType = current['vectorType'];
              let vectors = vectorType == 'rectangle' ? rectangles : edges;
              let vector = vectors[vectors.length - 1];
              let isFilled = isEdgeFilledEvenOdd(current.vectorCache, vector, edges);
              if (vector && isFilled) {
                let savedAlpha = vector._fillAlpha !== undefined ? vector._fillAlpha : current.fillAlpha;
                let originalAlpha = current.fillAlpha;
                current.fillAlpha = savedAlpha;
                let colorType = 'fill';
                let color = getColor(colorType);
                current.fillAlpha = originalAlpha;
                if (color) {
                  Object.assign(vector, { [`${colorType}Color`]: color });
                }
              }
            } else if (fn === OPS.paintImageXObject) {
              tableContentItems.push({ width: transformMatrix[0], height: transformMatrix[3], transform: transformMatrix, imageName: args[0], hasEOT: true });
            } else if (fn === OPS.setCharSpacing) {
              current.charSpacing = args[0];
            } else if (fn === OPS.setWordSpacing) {
              current.wordSpacing = args[0];
            } else if (fn === OPS.setFont) {
              //flushStaleTableContentItemsCache();

              let [fontName, fontSize] = normalizeFontArgs(args);

              // The old reset always constructed a transform from [fontSize, 0, 0, fontSize]
              // + a translation from CTM (transformMatrix)—that is, it discarded the scale
              // and rotation already contained in the current Tm (textMatrix). This
              // goes unnoticed almost everywhere, because it’s almost always followed by
              // a real `setTextMatrix` call, which recalculates everything from scratch.
              // But when a font change is accompanied only by `Td`/`TD` without a new `Tm`
              // (as in the bold final line “ODISHA,” which continues to
              // be rendered at the scale of the previous numeric line)—resetting to CTM
              // would reset the scale to 1, effectiveHeight would collapse to ~1, and the entire
              // glyph width distribution (including the spacing between numbers)
              // would break.
              //
              // We construct the transform from the textMatrix (as setTextMatrix itself does)
              // instead of using CTM—this preserves any current scale/rotation, and
              // the subsequent actual setTextMatrix call will, as before, completely
              // overwrite it.
              let contentItem = {
                height: fontSize,
                transform: [
                  textMatrix[0] * fontSize,
                  textMatrix[1] * fontSize,
                  textMatrix[2] * fontSize,
                  textMatrix[3] * fontSize,
                  textMatrix[4],
                  textMatrix[5]
                ],
                fontName: fontName
              };
              current.contentItem = contentItem;
              if (fontSize < 0) {
                fontSize = -fontSize;
                current.fontDirection = -1;
              } else {
                current.fontDirection = 1;
              }

              current.fontName = fontName;
              current.fontSize = fontSize;
            } else if (fn === OPS.setLeadingMoveText) {
              // TD: like Td, plus the leading
              current.textRunAdvance = 0;
              // TD should behave exactly like Td (moveText) in terms of positioning—
              // the only difference is that TD also sets the leading. The old code
              // simply overrode the tail of the textMatrix with raw operator deltas instead of
              // combining them with the current absolute text matrix. As a result,
              // the textMatrix became a hybrid: scale/rotation came from the last Tm,
              // while the offset was a tiny relative delta. Further on in `showText`, this
              // was multiplied by the (correct) `contentItem.transform` and produced wild
              // coordinates for any text passing through the TD chain
              // (wrapped/rotated multi-line headings—this is exactly that case).
              var normLeadArgs = normalizeNumericArgs(args);
              current.leading = normLeadArgs[1] ?? 0;

              let textMatrixChanged = true;//old:textMatrix.toString() != _defaultTransformMatrix.toString();//!BUG without OPS.beginText watermark.pdf (no table)
              if (textMatrixChanged) {
                textMatrix = [
                  ...textMatrix.slice(0, 4),
                  ...applyTransformFn(normLeadArgs, textMatrix)
                ];
              } else {
                textMatrix = [...textMatrix.slice(0, 4), ...normLeadArgs];
              }

              let contentItem = current.contentItem;
              Object.assign(contentItem, {
                transform: [
                  ...(contentItem?.transform || textMatrix).slice(0, 4),
                  ...(textMatrixChanged ? [textMatrix[4], textMatrix[5]] : normLeadArgs)
                ]
              });
            } else if (fn === OPS.moveText) {//BUG:|| OPS.setLeadingMoveText == fn
              // Td: Tlm = translate(tx, ty) × Tlm, also while textMatrix is still the identity
              current.textRunAdvance = 0;
              var normMoveArgs = normalizeNumericArgs(args);
              let textMatrixChanged = true;//old:textMatrix.toString() != _defaultTransformMatrix.toString();
              if (textMatrixChanged) {//BUGFIX?
                textMatrix = [...textMatrix.slice(0, 4), ...applyTransformFn(normMoveArgs, textMatrix)];
              }
              let contentItem = current.contentItem;
              Object.assign(contentItem, {
                transform: [
                  ...(contentItem?.transform || textMatrix).slice(0, 4),
                  ...(textMatrixChanged ? [textMatrix[4], textMatrix[5]] : normMoveArgs)
                ]
              });
            } else if (fn === OPS.setLeading) {
              // TL: pdf.js stores leading with a “downward shift” sign
              current.leading = -(normalizeNumericArgs(args)[0] ?? 0);

            } else if (fn === OPS.nextLine) {
              // T*: move down by the leading
              current.textRunAdvance = 0;
              // T* (as well as “line breaks” in ' and “ statements”): the same as TD(0, -TL),
              // but the leading value does not change.
              const lineShift = [0, current.leading || 0];
              let textMatrixChanged = true;//old:textMatrix.toString() != _defaultTransformMatrix.toString();

              if (textMatrixChanged) {
                textMatrix = [
                  ...textMatrix.slice(0, 4),
                  ...applyTransformFn(lineShift, textMatrix),
                ];
              }

              let contentItem = current.contentItem;
              Object.assign(contentItem, {
                transform: [
                  ...(contentItem?.transform || textMatrix).slice(0, 4),
                  ...(textMatrixChanged ? [textMatrix[4], textMatrix[5]] : lineShift),
                ],
              });
            } else if (OPS.showText === fn) {

              var fontName = current.fontName;
              var fontSize = current.fontSize;
              var charSpacing = current.charSpacing;
              var wordSpacing = current.wordSpacing;
              var fontDirection = current.fontDirection;

              var _widthAdvanceScale = fontSize * _fontIdentityMatrix[0];
              var _vertical = pageTextContent.styles[fontName]?.vertical || false; //BUG Sometimes fonts are missing
              var _spacingDir = _vertical ? 1 : -1;


              function handleCharsArgs(options) {
                let {
                  charsArr,
                  rangeArr,
                  x,
                  y,
                  setCoordinates,
                  setCharWidth,
                  pageTransform,
                  setPageGeometry,
                  wordSpacing = current.wordSpacing,
                  charSpacing = current.charSpacing,
                  spacingDir = _spacingDir,
                  fontSize = current.fontSize,

                } = options;
                x = x || 0;
                let currentX = x;
                let str;
                let charsRangesArrays = [[], [], []];
                let widthRangesArrays = [[], [], []];
                let fontSpaceWidths = {};

                let widthAdvanceScale = fontSize * _fontIdentityMatrix[0];

                let charsArrFiltered = charsArr.filter(item => item && typeof item == 'object');

                let widthsObj = charsArr.reduce((acc, glyph, glyphIndex) => {
                  let currentWidth = 0;

                  if (glyph && typeof glyph === 'object') {
                    let width = glyph.width;
                    let character = glyph.unicode;
                    let spacing = (glyph.isSpace ? wordSpacing : 0) + charSpacing;
                    let charWidth = width * widthAdvanceScale + spacing * fontDirection;

                    if (setCoordinates) {
                      if (x) {
                        glyph['x'] = currentX;
                      }
                      if (y) {
                        glyph['y'] = y;
                      }
                    }

                    if (setCharWidth) {
                      glyph['charWidth'] = charWidth;

                      // Visible advance of the glyph: without char spacing (Tc), with word spacing (Tw)
                      // A large Tc that pushes glyphs into different table cells must show up as a gap between them.
                      glyph['advanceWidth'] =
                        width * widthAdvanceScale + (glyph.isSpace ? wordSpacing : 0) * fontDirection;

                      // The word spacing alone (scaled like everything else), see getVisibleAdvance()
                      glyph['wordSpacingWidth'] = glyph.isSpace ? wordSpacing * fontDirection : 0;
                    }

                    if (setPageGeometry && Array.isArray(pageTransform) && pageTransform.length >= 6) {
                      const [a, b, , , e, f] = pageTransform;
                      const axisLength = Math.hypot(a, b) || 1;
                      const advance = currentX - x;

                      // Actual glyph origin in the PDF page frame. `glyph.x` is an advance
                      // coordinate; for rotated text it is not the page's X coordinate.
                      glyph._pageX = e + advance * a / axisLength;
                      glyph._pageY = f + advance * b / axisLength;
                    }

                    // Add the width of the current character to the current line
                    acc.currentLineWidth += charWidth;
                    currentX += charWidth;
                    currentWidth += charWidth;

                    // If the character is a line break, add the current width to the array and reset it
                    if (glyph.isLineBreak) {
                      acc.lineWidths.push(acc.currentLineWidth);
                      acc.currentLineWidth = 0; // Reset the width for a new line
                      currentX = x;
                    }

                    // Add a character to a string and a character array
                    str = (str || '') + character;

                    if (glyph.isSpace) {
                      fontSpaceWidths[fontName] = width;
                    }
                  } else if (typeof glyph === 'number') {
                    let spaceWidth = spacingDir * glyph * fontSize / 1000;
                    acc.currentLineWidth += spaceWidth;
                    currentX += spaceWidth;
                    currentWidth += spaceWidth;
                  }

                  let charRangeIndex = (() => {
                    if (
                      rangeArr?.length &&
                      !(
                        (glyph.isSpace || glyph.isLineBreak) &&
                        (charsArrFiltered[charsArrFiltered.length - 1] == glyph)
                      )//if the last element is a space, it is taken into account
                    ) {
                      let tolerance = 0.05;
                      let start = rangeArr[0];
                      let end = rangeArr[1] + tolerance;

                      let charRangeIndexes = {
                        0: currentX < start,
                        1: (currentX >= start) && (currentX <= end),
                        2: currentX > end,
                      };

                      return Object.keys(charRangeIndexes).find(
                        item => charRangeIndexes[item]
                      );
                    } else {
                      return 1;
                    }
                  })();

                  charsRangesArrays[charRangeIndex].push(glyph);
                  widthRangesArrays[charRangeIndex].push(currentWidth);

                  return acc;
                }, {
                  lineWidths: [],
                  currentLineWidth: 0
                });

                // After completion, add the last line if it is not empty
                if (widthsObj.currentLineWidth > 0) {
                  widthsObj.lineWidths.push(widthsObj.currentLineWidth);
                }

                // Total array of row widths
                let lineWidths = widthsObj.lineWidths;
                let maxlineWidth = Math.max(...lineWidths);
                let widthRanges: Array<number> = widthRangesArrays.map(item => item.reduce((acc, val) => acc + val, 0));

                return {
                  widthRanges,
                  lineWidths,
                  maxlineWidth,
                  str,
                  charsRangesArrays,
                  fontSpaceWidths
                }
              }

              function spaceNeeded(newItem, lastItem) {
                let startSpecialCharsRegExp = /[\[\(\<\‹\'\"\`\{\«\„\‘～]/i;
                let endSpecialCharsRegExp = /[\]\)\>\›\'\"\`\}\»\”\’～,:%]/i;
                let firstWordRegExp = /^[\p{L}\w]+/gu;

                let newItemChars = clearChars({ chars: newItem?.chars || [] });
                let lastItemChars = clearChars({ chars: lastItem?.chars || [] });

                // CJK/Fullwidth text never needs spaces between characters
                let lastChar = lastItemChars?.[lastItemChars.length - 1]?.unicode || '';
                let newChar = newItemChars?.[0]?.unicode || '';
                if (isCJKChar(lastChar) && isCJKChar(newChar)) {
                  return false;
                }

                // Арабские буквы нарисованы отдельными Tj и могут касаться или перекрываться
                // (соединительные формы). Между такими соседями пробел не нужен.
                const ARABIC_SCRIPT = /[\u0600-\u06ff\u0750-\u077f\u08a0-\u08ff\ufb50-\ufdff\ufe70-\ufeff]/;

                if (ARABIC_SCRIPT.test(lastChar) && ARABIC_SCRIPT.test(newChar)) {
                  const lastLeft = lastItem.transform[4];
                  const lastRight = getItemRight(lastItem);
                  const newLeft = newItem.transform[4];
                  const newRight = getItemRight(newItem);

                  // зазор в сторону, куда идёт чтение потока (поток может идти и вправо, и влево)
                  const gap = newLeft >= lastLeft ? newLeft - lastRight : lastLeft - newRight;
                  const touching = Math.max((newItem.height || 0) * 0.12, 0.5);

                  if (gap <= touching) {
                    return false;
                  }
                }

                return !newItemChars?.[0]?.isSpace &&
                  ((newItem?.str?.match(firstWordRegExp)?.[0]?.length || 0) > 1) &&
                  (
                    lastItem?.transform ?
                      !lastItem['hasEOL'] &&
                      !lastItem['hasEOT'] &&
                      !(
                        lastItemChars.length ? (
                          (lastItemChars[lastItemChars.length - 1]?.isSpace || !lastItemChars[lastItemChars.length - 1].unicode.trim()) ||
                          lastItemChars[lastItemChars.length - 1]?.isLineBreak
                        ) : false
                      ) &&
                      (() => {
                        let startCondition = (lastItemChars?.length ? startSpecialCharsRegExp.test(lastItemChars[lastItemChars.length - 1].unicode) : false);
                        let endCondition = (newItemChars?.length ? endSpecialCharsRegExp.test(newItemChars[0].unicode) : false);
                        return newItemChars?.length ?
                          (
                            lastItemChars?.length ? !(startCondition || endCondition) : !endCondition
                          ) :
                          lastItemChars?.length ? !startCondition : true;
                      })() :
                      false
                  );
              }

              function getTextContentItemId(textContentItem) {
                return textContentItem ? [textContentItem.transform[5], textContentItem.transform[4]].join('-') : null;
              }

              function trimCoordinate(item) {
                if (!item || item.imageName || !item.chars?.length) return item;
                return trimTableContentItem(item, true, true);
              }

              function getBoundaryGlyph(chars: any[], fromEnd: boolean): any | null {
                const list = Array.isArray(chars) ? chars : [];
                const step = fromEnd ? -1 : 1;

                for (let index = fromEnd ? list.length - 1 : 0; index >= 0 && index < list.length; index += step) {
                  if (list[index] && typeof list[index] === 'object') {
                    return list[index]; // We skip the TJ numbers
                  }
                }

                return null;
              }

              /**
               * There is a gap between two leader glyphs on the same line—return a space glyph with this geometry.
               * If the boundary is already a space or a line break, or if there is no gap, return null.
               */
              function createLeaderGapGlyph(previousChars: any[], nextChars: any[], fontHeight: number): any | null {
                const previous = getBoundaryGlyph(previousChars, true);
                const next = getBoundaryGlyph(nextChars, false);

                if (!isLeaderGlyph(previous) || !isLeaderGlyph(next)) return null;
                if (![previous.x, previous.charWidth, next.x].every(Number.isFinite)) return null;

                const height = Math.max(fontHeight || 0, 1);
                if (Number.isFinite(previous.y) && Number.isFinite(next.y) && Math.abs(previous.y - next.y) > height * 0.5) {
                  return null;
                }

                const gap = next.x - (previous.x + previous.charWidth);
                if (gap < Math.max(Math.abs(previous.charWidth) * 0.5, 0.3)) return null;

                // A gap wider than the cell threshold is the cell boundary, not the leader
                if (gap > Math.max(height * 0.6, 2)) return null;

                return {
                  originalCharCode: 32,
                  fontChar: ' ',
                  unicode: ' ',
                  accent: null,
                  width: gap / (height * 0.001),
                  isSpace: false,
                  isInFont: true,
                  isLineBreak: false,
                  x: previous.x + previous.charWidth,
                  y: Number.isFinite(previous.y) ? previous.y : next.y,
                  charWidth: gap,
                  advanceWidth: gap,
                  wordSpacingWidth: 0,
                };
              }

              function trimTableContentItem(item, clearStart = true, clearEnd = true) {
                item = { ...item }// old: item = JSON.parse(JSON.stringify(item));
                let chars = clearChars({
                  chars: item.chars,
                  fullClear: true,
                  clearStart,
                  clearEnd
                });
                chars = chars.length ? chars : item.chars;

                let fontSize = Math.abs(item.transform[3]) || item.height || 1;

                let handledValues = handleCharsArgs({
                  charsArr: chars,
                  x: item.transform[4],
                  fontSize: fontSize
                });

                Object.assign(item, {
                  str: item?.str?.trim(),
                  chars: chars,
                  width: Math.max(...handledValues.widthRanges),
                  transform: [
                    item.transform[0],
                    item.transform[1],
                    item.transform[2],
                    item.transform[3],
                    chars.find(item => item?.x)?.x || item.transform[4],
                    item.transform[5],
                  ],
                });
                return item;
              }

              let preliminaryItem = JSON.parse(JSON.stringify(current.contentItem));

              const textMatrixTail = textMatrix.slice(-2).toString();
              const contentItemTail = preliminaryItem.transform.slice(-2).toString();
              const tailsMatch = textMatrixTail === contentItemTail;

              let finalTransform = tailsMatch
                ? preliminaryItem.transform
                : transformFn(textMatrix, preliminaryItem.transform);

              // Text must be converted to page coordinates in the same way as lines and
              // rectangles (Trm = Tm × CTM). Previously, CTM was not
              // applied to text at all. In background_lines_2.pdf, the first page operation
              // `1 0 0 1 0 792 cm` shifts the entire coordinate system: lines and fills
              // (CTM applied) ended up at y ≈ 297–719, while text (CTM not applied)
              // at y≈-534...-31—they never overlapped.


              if (!isDefaultTransformMatrix(transformMatrix)) {
                finalTransform = transformFn(transformMatrix, finalTransform);
              }

              // The next Tj in the same text object begins where the previous one ended
              if (ADVANCE_TEXT_POSITION_AFTER_SHOW && current.textRunAdvance) {
                const readingLength = Math.hypot(finalTransform[0], finalTransform[1]) || 1;
                finalTransform = [
                  finalTransform[0],
                  finalTransform[1],
                  finalTransform[2],
                  finalTransform[3],
                  finalTransform[4] + (current.textRunAdvance * finalTransform[0]) / readingLength,
                  finalTransform[5] + (current.textRunAdvance * finalTransform[1]) / readingLength,
                ];
              }

              // pdfjs 6.x sometimes reports fontSize=1 while the actual scale is stored in textMatrix
              // matrixScaleY used to only look at finalTransform[3], which
              // for text rotated by 90° (a matrix of the form [0, s, -s, 0]),
              // is always equal to 0—which is why rotated text always fell short of
              // `fontSize` (often 1, while the actual scale of 11pt is stored in the matrix).
              let matrixScaleX = Math.hypot(finalTransform[0], finalTransform[1]);
              let matrixScaleY = Math.hypot(finalTransform[2], finalTransform[3]);
              let matrixScale = Math.max(matrixScaleX, matrixScaleY);

              let fontSizeIsNotSet =
                (fontSize <= 1 && matrixScale > 1.5) ||
                (matrixScale > fontSize * 1.5);

              let effectiveHeight = fontSizeIsNotSet ? matrixScale : fontSize;

              if (fontSizeIsNotSet) {
                _widthAdvanceScale = effectiveHeight * _fontIdentityMatrix[0];
                current.contentItem.height = effectiveHeight;

                // We scale the existing 2x2 portion of the matrix rather than blurring it
                // with a flat [h,0,0,h]—which would imperceptibly “straighten out” any
                // rotated text.
                if (matrixScale > 0) {
                  current.contentItem.transform[0] = (finalTransform[0] / matrixScale) * effectiveHeight;
                  current.contentItem.transform[1] = (finalTransform[1] / matrixScale) * effectiveHeight;
                  current.contentItem.transform[2] = (finalTransform[2] / matrixScale) * effectiveHeight;
                  current.contentItem.transform[3] = (finalTransform[3] / matrixScale) * effectiveHeight;
                }
              }

              Object.assign(preliminaryItem, {
                transform: finalTransform,
                height: effectiveHeight
              });

              let normalizedShowText = normalizeShowTextArgs(args);
              normalizedShowText = normalizeGlyphUnicode(normalizedShowText);
              // Tc and Tw are given in unscaled text space units. With a Tf size of 1 and the
              // scale carried by Tm (here 9) they must be scaled just like the font size.
              const spacingScale = fontSize > 0 ? effectiveHeight / fontSize : 1;

              normalizedShowText = materializeLeaderGaps(normalizedShowText, {//!Bug in column_span_2.pdf (wrong leader detect?)
                fontSize: effectiveHeight,
                charSpacing: charSpacing * spacingScale,
                fontDirection,
                vertical: _vertical,
              });

              // Spaces encoded by offset within TJ
              normalizedShowText = materializeWordGaps(normalizedShowText, {
                fontSize: effectiveHeight,
                charSpacing: charSpacing * spacingScale,
                fontDirection,
                vertical: _vertical,
              });

              let { widthRanges, str, charsRangesArrays, fontSpaceWidths } = handleCharsArgs({
                charsArr: JSON.parse(JSON.stringify(normalizedShowText)),//JSON.parse(JSON.stringify(args[0])), //clearChars({chars:args[0], fullClear:false, clearStart:true, clearEnd:false}),
                x: preliminaryItem.transform[4],
                y: preliminaryItem.transform[5],
                setCoordinates: true,
                setCharWidth: true,
                fontSize: effectiveHeight,
                charSpacing: charSpacing * spacingScale,
                wordSpacing: wordSpacing * spacingScale,
                pageTransform: preliminaryItem.transform,
                setPageGeometry: true,
              });
              fontSpaceWidths = Object.assign(current.fontSpaceWidths, fontSpaceWidths);

              if (ADVANCE_TEXT_POSITION_AFTER_SHOW && !_vertical && Number.isFinite(widthRanges[1])) {
                current.textRunAdvance += widthRanges[1];
              }

              //removeByIndexes(tableContentItems, [tableContentItems.length - 1]);

              current['str'] = str;

              Object.assign(preliminaryItem, {
                str: str,
                chars: charsRangesArrays.flat(),//need to update
                fontName: fontName,
                height: effectiveHeight,
                dir: ['rtl', 'ltr'][fontDirection] || getTextDirection(str),
                width: widthRanges[1],
                textColor: getTextColor(),

                //transform: (textMatrix.slice(-2).toString() == preliminaryItem.transform.slice(-2).toString()) ? preliminaryItem.transform : transformFn(textMatrix, preliminaryItem.transform),
                //hasEOL: hasEOL(str)//BUGFIX there are no line breaks in the text
              });

              if (debugTrace) {
                preliminaryItem.__pdfTraceOpIndex = i;
                preliminaryItem.__pdfTraceOpIndexes = [i];
              }

              let relatedTextContentItems = getRelatedTextContentItems(
                getDeviceBBox(preliminaryItem.transform, preliminaryItem.width, preliminaryItem.height),
                preliminaryItem
              ).filter(item => {
                if (!item) return false;

                //A candidate from another line is never a pair (vertical fonts and rotated text—as before)
                if (!_vertical && !isOnSameTextLine(item, preliminaryItem)) {
                  return false;
                }

                // 1. String matching
                let parseStr = (str) => {
                  return str ? [...(str.match(/\p{L}+|\p{N}+|\w|\W/gmu) || [])] : [];
                };
                let [str1, str2] = [item?.str || '', str || ''];
                let hasStrOverlap = parseStr(str1).some(i => str2.includes(i)) || parseStr(str2).some(i => str1.includes(i));
                if (hasStrOverlap) return true;

                // 2. Geometric adjacency: the element is in contact or has a gap of up to 2*fontSize.
                let itemRight = item.transform[4] + item.width;
                let itemLeft = item.transform[4];
                let prelimRight = preliminaryItem.transform[4] + preliminaryItem.width;
                let prelimLeft = preliminaryItem.transform[4];
                let gapThreshold = Math.max(preliminaryItem.height * 2, 3);

                let xAdjacent = (itemRight >= prelimLeft - gapThreshold && itemRight <= prelimLeft + gapThreshold) ||
                  (itemLeft >= prelimRight - gapThreshold && itemLeft <= prelimRight + gapThreshold) ||
                  (itemLeft <= prelimRight && itemRight >= prelimLeft); // intersection

                let sameY = Math.abs(item.transform[5] - preliminaryItem.transform[5]) < preliminaryItem.height * 1.5;

                let hasMainStrOverlap = parseStr(str1).some(i => preliminaryItem.str.includes(i)) || parseStr(preliminaryItem.str).some(i => str1.includes(i));

                return xAdjacent && sameY && hasMainStrOverlap;
              });
              relatedTextContentItems = relatedTextContentItems.length ? relatedTextContentItems : [undefined];

              // Advance of a glyph as it is seen on the page.
              //  - Char spacing (Tc) is never part of it.
              //  - A very wide word spacing (Tw >= 1.5 text heights) is not part of it either:
              //    such a Tw pushes the next word into another table cell ("1." + Tw + "1967").
              //    A small Tw (justified text) stays in the advance, so words are not split.
              function getVisibleAdvance(glyph: any, textHeight: number): number {
                const advance = (glyph.advanceWidth ?? glyph.charWidth) || textHeight * 0.5;
                const wordSpacingWidth = glyph.wordSpacingWidth || 0;
                const wideWordSpacing = Math.max(textHeight * 1.5, 6);
                if (wordSpacingWidth < wideWordSpacing) {
                  return advance;
                }
                // Trim only the word-spacing part of a huge space advance; never let the
                // "visible" advance cross back before the glyph's own start (that would
                // inflate the next gap and split segments the old logic kept whole).
                const visible = advance - wordSpacingWidth;
                return visible > 0 ? visible : advance;
              }

              // ============================================================
              // FUNCTIONS OF SEGMENTATION preliminaryItem BASED ON GLYPH GEOMETRY
              // ============================================================


              function segmentPreliminaryItem(item: any): any[] {
                if (!item?.chars?.length) return [item];
                const glyphs = item.chars.filter((ch: any) =>
                  ch && typeof ch === 'object' && typeof ch.unicode === 'string' && ch.x !== undefined
                );
                if (glyphs.length <= 1) return [item];
                const threshold = Math.max(item.height * 0.6, 2);
                // FIX: a run of plain single spaces (total ≈ 0.5em for 2 spaces) must NOT
                // act as a cell gap — that regressed twotables_1.pdf (wrong line break after
                // "outbreak." and a stray space inside "done."). Only a genuinely wide
                // space run (> 1.5em, same heuristic as wideWordSpacing) separates cells.
                const spaceRunThreshold = Math.max(item.height * 1.5, 6);
                const isSpace = (glyph: any) => !glyph.unicode.trim();
                const segments: any[] = [];
                let currentGlyphs: any[] = [glyphs[0]];
                let currentStartX = glyphs[0].x;
                let lastEndX = glyphs[0].x + getVisibleAdvance(glyphs[0], item.height);
                let spaceRunCount = isSpace(glyphs[0]) ? 1 : 0;
                let spaceRunWidth = isSpace(glyphs[0]) ? glyphs[0].charWidth || 0 : 0;

                for (let i = 1; i < glyphs.length; i++) {
                  const g = glyphs[i];
                  const gap = g.x - lastEndX;
                  const hasTextBeforeRun = currentGlyphs.length > spaceRunCount
                    && currentGlyphs.slice(0, currentGlyphs.length - spaceRunCount).some((ch: any) => !isSpace(ch));
                  const isCellGapBySpaces = !isSpace(g)
                    && spaceRunCount >= 2
                    && spaceRunWidth >= spaceRunThreshold
                    && hasTextBeforeRun;
                  if (isCellGapBySpaces || gap > threshold) {
                    const body = isCellGapBySpaces ? currentGlyphs.slice(0, currentGlyphs.length - spaceRunCount) : currentGlyphs;
                    segments.push(buildSegment(item, body, currentStartX));
                    currentGlyphs = [g];
                    currentStartX = g.x;
                    spaceRunCount = 0;
                    spaceRunWidth = 0;
                  } else {
                    currentGlyphs.push(g);
                  }
                  lastEndX = g.x + getVisibleAdvance(g, item.height);
                  if (isSpace(g)) {
                    spaceRunCount++;
                    spaceRunWidth += g.charWidth || 0;
                  } else {
                    spaceRunCount = 0;
                    spaceRunWidth = 0;
                  }
                }
                if (currentGlyphs.length) {
                  segments.push(buildSegment(item, currentGlyphs, currentStartX));
                }
                return segments.length > 0 ? segments : [item];
              }

              // Splits the fragments of a single element in pdf.js into cells: on a single line, with a spacing of at least 0.5 times the font height.
              function splitFragmentsIntoCells(fragments: any[]): any[][] {
                if (fragments.length < 2) {
                  return [fragments];
                }
                const [a, b] = fragments[0].transform;
                const length = Math.hypot(a, b) || 1;
                const ux = a / length;
                const uy = b / length;
                const along = (item: any) => item.transform[4] * ux + item.transform[5] * uy;
                const across = (item: any) => -item.transform[4] * uy + item.transform[5] * ux;

                const runs: any[][] = [[fragments[0]]];
                for (let i = 1; i < fragments.length; i++) {
                  const previous = fragments[i - 1];
                  const current = fragments[i];
                  const height = Math.max(previous.height || 0, current.height || 0, 1);
                  const sameLine = Math.abs(across(current) - across(previous)) < height * 0.5;
                  const gap = along(current) - (along(previous) + (previous.width || 0));

                  if (sameLine && gap >= Math.max(height * 0.5, 2)) {
                    runs.push([current]);
                  } else {
                    runs[runs.length - 1].push(current);
                  }
                }
                return runs;
              }

              function buildSegment(baseItem: any, glyphs: any[], startX: number): any {
                const lastGlyph = glyphs[glyphs.length - 1];
                const endX = lastGlyph.x + getVisibleAdvance(lastGlyph, baseItem.height);
                const width = Math.max(0, endX - startX);
                const str = glyphs.map((g: any) => g.unicode).join('');

                // startX/endX are measured along the glyph accumulation axis — handleCharsArgs
                // always writes the distance traveled to the `x` field, as if
                // the reading direction were always the device’s X-axis. For
                // horizontal text, this is true, but for rotated text (matrix
                // of the form [0,s,-s,0]), the actual reading direction is a different axis.
                // Previously, the offset was unconditionally written to transform[4], which is why
                // different “words” in a single rotated line received the SAME
                // X value instead of the same Y value (this is exactly why the subtitles
                // “1975-79”/“1988-90”/“2011-12” and the line numbers in rotated.pdf were broken).
                // We project the offset onto the element’s actual reading direction.
                const [ba, bb] = baseItem.transform;
                const readingLength = Math.hypot(ba, bb) || 1;
                const readingUnit = [ba / readingLength, bb / readingLength];
                const offset = startX - (baseItem.transform[4] ?? 0);

                return {
                  ...baseItem,
                  str,
                  chars: glyphs,
                  width,
                  transform: [
                    baseItem.transform[0],
                    baseItem.transform[1],
                    baseItem.transform[2],
                    baseItem.transform[3],
                    baseItem.transform[4] + offset * readingUnit[0],
                    baseItem.transform[5] + offset * readingUnit[1]
                  ]
                };
              }

              function isSegmentContainedByRelatedItem(
                segment: any,
                relatedItem: any
              ): boolean {
                if (
                  !segment?.transform ||
                  !relatedItem?.transform
                ) {
                  return false;
                }

                const tolerance = Math.max(
                  segment.height * 0.5,
                  1
                );

                const segmentLeft =
                  segment.transform[4];

                const segmentRight =
                  segmentLeft + segment.width;

                const relatedLeft =
                  relatedItem.transform[4];

                const relatedRight =
                  relatedLeft + relatedItem.width;

                const segmentTop =
                  Math.min(
                    segment.transform[5],
                    segment.transform[5] +
                    segment.height
                  );

                const segmentBottom =
                  Math.max(
                    segment.transform[5],
                    segment.transform[5] +
                    segment.height
                  );

                const relatedTop =
                  Math.min(
                    relatedItem.transform[5],
                    relatedItem.transform[5] +
                    relatedItem.height
                  );

                const relatedBottom =
                  Math.max(
                    relatedItem.transform[5],
                    relatedItem.transform[5] +
                    relatedItem.height
                  );

                return (
                  segmentLeft >=
                  relatedLeft - tolerance &&
                  segmentRight <=
                  relatedRight + tolerance &&
                  segmentTop >=
                  relatedTop - tolerance &&
                  segmentBottom <=
                  relatedBottom + tolerance
                );
              }

              function findRelatedTextContentSpan(
                segment: any,
                relatedItems: any[]
              ) {
                if (
                  !segment?.str ||
                  !relatedItems?.length
                ) {
                  return undefined;
                }

                const items = relatedItems
                  .filter(item => item?.transform)
                  .slice()
                  .sort((a, b) => {
                    const yDiff =
                      b.transform[5] - a.transform[5];

                    if (Math.abs(yDiff) > 0.5) {
                      return yDiff;
                    }

                    return (
                      a.transform[4] -
                      b.transform[4]
                    );
                  });

                if (!items.length) {
                  return undefined;
                }

                const normalize = (value: any) =>
                  normalizeCJKText(
                    String(value || '')
                  )
                    .replace(/\s+/g, '')
                    .trim();

                const segmentNormalized =
                  normalize(segment.str);

                if (!segmentNormalized) {
                  return undefined;
                }

                function createSpan(
                  spanItems: any[]
                ) {
                  const first = spanItems[0];
                  const last =
                    spanItems[spanItems.length - 1];

                  const x1 = Math.min(
                    ...spanItems.map(item =>
                      item.transform[4]
                    )
                  );

                  const x2 = Math.max(
                    ...spanItems.map(item =>
                      item.transform[4] +
                      item.width
                    )
                  );

                  const y1 = Math.min(
                    ...spanItems.map(item =>
                      item.transform[5]
                    )
                  );

                  const y2 = Math.max(
                    ...spanItems.map(item =>
                      item.transform[5] +
                      item.height
                    )
                  );

                  return {
                    ...first,

                    str: spanItems
                      .map(item => item.str || '')
                      .join(''),

                    width: x2 - x1,

                    height: Math.max(
                      y2 - y1,
                      segment.height || 0
                    ),

                    transform: [
                      first.transform[0],
                      first.transform[1],
                      first.transform[2],
                      first.transform[3],
                      x1,
                      y1,
                    ],

                    hasEOL:
                      last?.hasEOL || false,

                    hasEOT:
                      last?.hasEOT || false,

                    relatedItems: spanItems,

                    relatedItemIds:
                      spanItems.map(item =>
                        getTextContentItemId(item)
                      ),

                    isRelatedTextContentSpan: true,
                  };
                }

                /*
                 * First, we look for an exact match:
                 * segment
                 *     ==
                 * combined related elements
                 */
                for (
                  let start = 0;
                  start < items.length;
                  start++
                ) {
                  let accumulated = '';

                  for (
                    let end = start;
                    end < items.length;
                    end++
                  ) {
                    const current = items[end];

                    /*
                     * Don't mix different lines.
                     *
                     * For a single line, baseline should be
                     * practically the same.
                     */
                    if (
                      end > start &&
                      Math.abs(
                        current.transform[5] -
                        items[start].transform[5]
                      ) > 0.75
                    ) {
                      break;
                    }

                    accumulated +=
                      current.str || '';

                    const normalized =
                      normalize(accumulated);

                    if (normalized === segmentNormalized) {
                      return createSpan(
                        items.slice(start, end + 1)
                      );
                    }

                    /*
                     * Further on, it’s definitely more segment,
                     * so continuing is pointless.
                     */
                    if (
                      !segmentNormalized.startsWith(
                        normalized
                      ) &&
                      !normalized.startsWith(
                        segmentNormalized
                      )
                    ) {
                      break;
                    }
                  }
                }

                return undefined;
              }

              function findBestRelatedTextContentItem(segment: any, relatedItems: any[]): any {
                if (!relatedItems?.length) return undefined;
                if (relatedItems.length === 1 && !relatedItems[0]) return undefined;

                const segX1 = segment.transform[4];
                const segX2 = segX1 + segment.width;
                const segY1 = segment.transform[5];
                const segY2 = segY1 + segment.height;
                const segCenterX = (segX1 + segX2) / 2;
                const segCenterY = (segY1 + segY2) / 2;

                let bestMatch: any = undefined;
                let bestScore = -Infinity;
                const adjacencyThreshold = Math.max(segment.height * 0.5, 1);

                for (const related of relatedItems) {
                  if (!related) continue;
                  const relX1 = related.transform[4];
                  const relX2 = relX1 + related.width;
                  const relY1 = related.transform[5];
                  const relY2 = relY1 + related.height;

                  // Intersection along X and Y
                  const xOverlap = Math.max(0, Math.min(segX2, relX2) - Math.max(segX1, relX1));
                  const yOverlap = Math.max(0, Math.min(segY2, relY2) - Math.max(segY1, relY1));

                  if (xOverlap > 0 && yOverlap > 0) {
                    const score = xOverlap * yOverlap;
                    if (score > bestScore) {
                      bestScore = score;
                      bestMatch = related;
                    }
                  } else if (yOverlap > 0) {
                    // Adjacency along X (small gap = virtual intersection)
                    const xGap = Math.min(Math.abs(segX1 - relX2), Math.abs(relX1 - segX2));
                    if (xGap <= adjacencyThreshold) {
                      const virtualOverlap = adjacencyThreshold - xGap;
                      const score = virtualOverlap * yOverlap;
                      if (score > bestScore) {
                        bestScore = score;
                        bestMatch = related;
                      }
                    }
                  } else if (bestScore <= 0) {
                    // Fallback: the closest one in terms of center.
                    const dist = Math.sqrt(
                      Math.pow(segCenterX - (relX1 + relX2) / 2, 2) +
                      Math.pow(segCenterY - (relY1 + relY2) / 2, 2)
                    );
                    const fallbackScore = -dist;
                    if (fallbackScore > bestScore) {
                      bestScore = fallbackScore;
                      bestMatch = related;
                    }
                  }
                }
                return bestMatch;
              }

              function getMergedCoordinatePaddingObj(lastItem, newItem, gridItemsType) {
                if (!Array.isArray(lastItem) && !lastItem?.transform) {
                  lastItem = newItem;
                }
                let lastItemArray = Array.isArray(lastItem) ? lastItem : [lastItem];
                let newItemArray = Array.isArray(newItem) ? newItem : [newItem];
                let mergedCoordinatePaddingObj = gridItemsType == 'cols' ? {
                  'x': getCoordinateFromObj(lastItemArray).x[0] < getCoordinateFromObj(newItemArray).x[0] ? [
                    Math.max(...lastItemArray.map(item => item.transform[4] + item.width)),
                    Math.min(...newItemArray.map(item => item.transform[4]))
                  ] : [
                    Math.max(...newItemArray.map(item => item.transform[4] + item.width)),
                    Math.min(...lastItemArray.map(item => item.transform[4]))
                  ],
                  'y': [
                    Math.min(...lastItemArray.map(item => item.transform[5]), ...newItemArray.map(item => item.transform[5])),
                    Math.max(...lastItemArray.map(item => item.transform[5] + item.height), ...newItemArray.map(item => item.transform[5] + item.height))
                  ]
                } : {
                  'x': [
                    Math.min(...lastItemArray.map(item => item.transform[4]), ...newItemArray.map(item => item.transform[4])),
                    Math.max(...lastItemArray.map(item => item.transform[4] + item.width), ...newItemArray.map(item => item.transform[4] + item.width))
                  ],
                  'y': getCoordinateFromObj(lastItemArray).y[0] < getCoordinateFromObj(newItemArray).y[0] ? [
                    Math.max(...lastItemArray.map(item => item.transform[5] + item.height)),
                    Math.min(...newItemArray.map(item => item.transform[5]))
                  ] : [
                    Math.max(...newItemArray.map(item => item.transform[5] + item.height)),
                    Math.min(...lastItemArray.map(item => item.transform[5]))
                  ]
                };
                return mergedCoordinatePaddingObj;
              }

              function getCoordinateFromObj(obj) {
                let array = Array.isArray(obj) ? obj : [obj];
                return {
                  x: [
                    Math.min(...array.map(item => item.transform[4])),
                    Math.max(...array.map(item => item.transform[4] + item.width))
                  ],
                  y: [
                    Math.min(...array.map(item => item.transform[5])),
                    Math.max(...array.map(item => item.transform[5] + item.height))
                  ]
                }
              }

              function intersectsEdges(options) {
                let { first, second, targetGrids, edges, tolerance = 0 } = options || {};
                return targetGrids.some(key => {
                  if (first.length && second.length) {
                    let paddingObj = getMergedCoordinatePaddingObj(first, second, key);

                    // We expand paddingObj by the tolerance to catch edges at the boundary.
                    let expandedPadding = {
                      x: [paddingObj.x[0] - tolerance, paddingObj.x[1] + tolerance],
                      y: [paddingObj.y[0] - tolerance, paddingObj.y[1] + tolerance]
                    };

                    let visibleEdges = edges.filter(item => isVisibleVector(item));
                    return filterBlocks(visibleEdges, { ...expandedPadding, strictIntersecting: false })
                      .filter(item => !paddingObj.x.includes(item.x) && !paddingObj.y.includes(item.y))
                      .length;
                  } else {
                    return false;
                  }
                });
              }

              // ============================================================
              // MAIN CYCLE BY SEGMENTS
              // ============================================================
              const segments = segmentPreliminaryItem(preliminaryItem);

              for (let segIndex = 0; segIndex < segments.length; segIndex++) {
                const segment = segments[segIndex];
                const segmentStr = segment.str || '';
                const normSegmentStr = normalizeCJKText(segmentStr);
                const normSegmentStrTrimmed = normSegmentStr.trim();

                let relatedTextContentSpan =
                  findRelatedTextContentSpan(
                    segment,
                    relatedTextContentItems
                  );

                let relatedTextContentItem =
                  relatedTextContentSpan ||
                  findBestRelatedTextContentItem(
                    segment,
                    relatedTextContentItems
                  );
                if (!relatedTextContentItem && relatedTextContentItems.length === 1 && !relatedTextContentItems[0]) {
                  relatedTextContentItem = undefined;
                }

                let relatedTextContentId =
                  relatedTextContentItem?.isRelatedTextContentSpan
                    ? relatedTextContentItem.relatedItemIds.join('|')
                    : getTextContentItemId(
                      relatedTextContentItem
                    );
                let skippedLastTextContentItem = false;
                let normRelatedStr = normalizeCJKText(relatedTextContentItem?.str || '');
                let normStr = normSegmentStr;
                let normStrCompare = normSegmentStrTrimmed;
                let identicalToRelated = normRelatedStr == normStrCompare;
                let similarToRelated = normRelatedStr.trim() == normStrCompare;

                let reachedEnd = (() => {
                  if (relatedTextContentItem ? normRelatedStr : false) {
                    let subStrIndex = normRelatedStr.indexOf(normStrCompare);
                    skippedLastTextContentItem = (subStrIndex != -1) && (subStrIndex != 0) && !tableContentItemsCache[relatedTextContentId]?.length;
                    let reachedSubStrEnd = (subStrIndex + normStrCompare.length) == normRelatedStr.length;
                    if (
                      (
                        (segment.transform[4] <= (relatedTextContentItem.transform[4] + relatedTextContentItem.width)) &&
                        ((segment.transform[4] + segment.width) >= (relatedTextContentItem.transform[4] + relatedTextContentItem.width))
                      ) || reachedSubStrEnd
                    ) {
                      return true;
                    } else {
                      return false;
                    }
                  } else {
                    return false;
                  }
                })();

                // Текст сегмента совпал со всем pdf.js-элементом (с точностью до пробелов
                // по краям): значит, элемент покрыт целиком и достиг конца, даже если
                // геометрия короче ширины pdf.js на доли пункта. Раньше такой сегмент
                // не попадал ни в tableContentItems, ни в кэш и терялся.
                if (!reachedEnd && relatedTextContentItem && similarToRelated) {
                  DEBUG_LOG &&
                    console.error('[RELATED END BY TEXT]', {
                      str: normSegmentStrTrimmed,
                      segmentRight: +(segment.transform[4] + segment.width).toFixed(3),
                      relatedRight: +(relatedTextContentItem.transform[4] + relatedTextContentItem.width).toFixed(3),
                    });

                  reachedEnd = true;
                }

                // if (skippedLastTextContentItem) {
                //     let removedIndexes = [];
                //     let removedItems = [];
                //     let subStrIndexHistory = [];
                //     for (let index = lastItemIndex; index >= 0; index--) {
                //         let item = tableContentItems?.[index];
                //         let subStrIndex = relatedTextContentItem.str.trim().indexOf(item?.str);
                //         let isUnexpectedIndex = subStrIndexHistory.length ? subStrIndexHistory.every(i => subStrIndex < i) : false;
                //         if (subStrIndex == -1 || isUnexpectedIndex) {
                //             break;
                //         } else {
                //             removedIndexes.unshift(index);
                //             removedItems.unshift(item);
                //             subStrIndexHistory.push(subStrIndex);
                //         }
                //     }
                //     removeByIndexes(tableContentItems, removedIndexes);
                //     tableContentItemsCache[relatedTextContentId] = [...removedItems, ...(tableContentItemsCache[relatedTextContentId] || [])];
                // }

                //update indexes
                let newItemIndex;
                // (()=>{
                //     let newIndex = tableContentItems.findLastIndex(item=>getTextContentItemId(item) == relatedTextContentId);
                //     return newIndex == -1 ? tableContentItems.length - 1 : newIndex;
                // })();
                let newItem;
                let lastItemIndex = tableContentItems.length - 1;
                let lastItem = tableContentItems?.[lastItemIndex] || {};
                let reservedLastItemEOT = null;

                if (relatedTextContentItem && !similarToRelated && reachedEnd) {

                  let intersectLast = (checkRectangleRanges(preliminaryItem, lastItem, {
                    axis: ['x', 'y']
                  }) as Array<any>).every(item => item.inRange);
                  let currentCacheItems = segment?.str?.includes(relatedTextContentItem?.str) ||
                    (
                      intersectLast &&
                      !tableContentItemsCache[relatedTextContentId]
                    ) ? [segment] : [...(tableContentItemsCache[relatedTextContentId] || []), segment];

                  const mergeFragments = (fragments: any[]) => {
                    return fragments.reduce((prev, cur) => {
                      let newPrev;
                      // Get the actual scale from the `transform` property (using `fontSize` as a fallback).
                      // 1) Height: use `cur.height` instead of `fontSize` (=1)
                      // Previously: let curEffectiveHeight = Math.abs(cur.transform[3]) || fontSize;
                      let curEffectiveHeight = Math.abs(cur.transform[3]) || cur.height || fontSize;

                      if (prev?.str) {
                        let symbolsBetween = getSymbolsBetween(
                          relatedTextContentItem.str,
                          prev.str,
                          cur.str
                        );
                        updateChars({
                          item: cur,
                          spaceNeeded: symbolsBetween ? spaceNeeded(cur, prev) : false,
                          fontSpaceWidth: fontSpaceWidths[fontName]
                        });
                        updateChars({
                          item: prev,
                          lineBreakNeeded: !isSameBaseline(prev, cur, curEffectiveHeight),
                          fontSpaceWidth: fontSpaceWidths[fontName],
                        });
                      }

                      /*
                      * Preliminary glyph geometry is the primary source of truth.
                      *
                      * A textContentItem may correspond to only a fragment of the
                      * preliminary item in N:N matching, therefore its horizontal
                      * range must not be used to clip glyphs unless the relationship
                      * range must not be used to clip glyphs unless the relationship
                      * is unambiguously 1:1.
                      */
                      const useRelatedRange =
                        relatedTextContentItems.length === 1 &&
                        isSegmentContainedByRelatedItem(
                          cur,
                          relatedTextContentItem
                        );

                      let {
                        str,
                        charsRangesArrays
                      } = handleCharsArgs({
                        charsArr: cur.chars,
                        x: cur.transform[4],
                        rangeArr: useRelatedRange
                          ? [
                            relatedTextContentItem.transform[4],
                            relatedTextContentItem.transform[4] +
                            relatedTextContentItem.width
                          ]
                          : undefined,
                        fontSize: curEffectiveHeight
                      });

                      const normalizeText = (value: string) =>
                        (value || '').replace(/\s+/g, ' ').trim();

                      const range1Str = charsRangesArrays[1]
                        ?.map(g => g?.unicode || '')
                        .join('');

                      const range2Str = charsRangesArrays[2]
                        ?.map(g => g?.unicode || '')
                        .join('');

                      const recoverRange2 =
                        useRelatedRange &&
                        !!range2Str &&
                        normalizeText(`${range1Str}${range2Str}`) ===
                        normalizeText(cur.str) &&
                        normalizeText(cur.str) ===
                        normalizeText(relatedTextContentItem.str);

                      // the gap between leader segments (tail points) — a geometric gap
                      const leaderGapGlyph = createLeaderGapGlyph(prev?.['chars'], charsRangesArrays[1], curEffectiveHeight);

                      let chars = [
                        ...(prev?.['chars'] || []),
                        ...(leaderGapGlyph ? [leaderGapGlyph] : []),
                        ...charsRangesArrays[1],
                        ...(recoverRange2 ? charsRangesArrays[2] : []),
                      ];
                      let handledValues = handleCharsArgs({
                        charsArr: chars,
                        fontSize: curEffectiveHeight
                      });

                      chars = clearChars({
                        chars: handledValues.charsRangesArrays[1],
                        fullClear: false,
                        clearStart: true
                      });

                      let mergedChars = handledValues.charsRangesArrays.flat();

                      let actualRight = Math.max(
                        ...mergedChars
                          .filter(char => char && typeof char === 'object' && Number.isFinite(char.x))
                          .map(char => char.x + (char.charWidth || 0))
                      );

                      let actualLeft = Math.min(
                        ...mergedChars
                          .filter(char => char && typeof char === 'object' && Number.isFinite(char.x))
                          .map(char => char.x)
                      );

                      let hasRealPrev = !!prev?.str;
                      let prevTransform = hasRealPrev ? prev.transform : _defaultTransformMatrix;

                      // chars[0].x is the accumulated distance along the READING DIRECTION
                      // (handleCharsArgs always writes it to the `x` field, regardless of
                      // which device axis it actually corresponds to). The old code definitely wrote
                      // this value to transform[4] (X)—which is correct for horizontal
                      // text, but for rotated text, the actual reading direction is on a different
                      // axis. We project the offset onto the actual direction, taking it from
                      // cur.transform (the same matrix already used in readingUnit
                      // elsewhere in the file). We change the behavior ONLY when the text is actually
                      // rotated—for horizontal text, the formula remains exactly
                      // the same, so as not to alter the already-verified path.
                      let firstMergedChar = mergedChars[0];
                      let [readA, readB] = cur.transform;
                      let readingLength = Math.hypot(readA, readB) || 1;
                      let readingUnit = [readA / readingLength, readB / readingLength];
                      let isRotatedReading = Math.abs(readingUnit[1]) > 0.5;

                      let mergedAnchorX, mergedAnchorY;
                      let rotatedWidth: number | null = null;
                      // if (isRotatedReading && firstMergedChar && typeof firstMergedChar.x === 'number') {
                      //   let offset = firstMergedChar.x - cur.transform[4];
                      //   mergedAnchorX = cur.transform[4] + offset * readingUnit[0];
                      //   mergedAnchorY = cur.transform[5] + offset * readingUnit[1];
                      // } 
                      if (isRotatedReading) {
                        // position on the reading axis = projection of the fragment's origin onto the reading direction
                        const readingPosition = (matrix: number[]) =>
                          matrix[4] * readingUnit[0] + matrix[5] * readingUnit[1];

                        const curStart = readingPosition(cur.transform);
                        const prevStart = hasRealPrev ? readingPosition(prevTransform) : curStart;

                        // start of the concatenated element = start of the EARLIEST fragment
                        const anchorSource = hasRealPrev && prevStart <= curStart ? prevTransform : cur.transform;
                        mergedAnchorX = anchorSource[4];
                        mergedAnchorY = anchorSource[5];

                        const start = Math.min(prevStart, curStart);
                        const end = Math.max(
                          hasRealPrev ? prevStart + (prev.width || 0) : -Infinity,
                          curStart + (cur.width || 0)
                        );
                        rotatedWidth = end - start;
                      } else {
                        mergedAnchorX = firstMergedChar?.x || (hasRealPrev ? Math.min(prevTransform[4], cur.transform[4]) : cur.transform[4]);
                        mergedAnchorY = hasRealPrev ? Math.max(prevTransform[5], cur.transform[5]) : cur.transform[5];
                      }

                      newPrev = mergedChars.length ? {
                        str: handledValues?.str,
                        chars: mergedChars,
                        fontName: fontName,
                        textColor: prev?.textColor || cur?.textColor || null,
                        height: Math.max(
                          hasRealPrev ? (Math.abs(prevTransform[3]) || prev.height || curEffectiveHeight) : curEffectiveHeight,
                          Math.abs(cur.transform[3]) || cur.height || curEffectiveHeight,
                        ),
                        dir: ['rtl', 'ltr'][fontDirection] || getTextDirection(handledValues.str),
                        width: rotatedWidth !== null
                          ? rotatedWidth
                          : (Number.isFinite(actualRight) && Number.isFinite(actualLeft)
                            ? actualRight - actualLeft
                            : Math.max(...handledValues.widthRanges)),
                        transform: [
                          hasRealPrev ? Math.max(prevTransform[0], cur.transform[0]) : cur.transform[0],
                          hasRealPrev ? Math.max(prevTransform[1], cur.transform[1]) : cur.transform[1],
                          hasRealPrev ? Math.max(prevTransform[2], cur.transform[2]) : cur.transform[2],
                          hasRealPrev ? Math.max(prevTransform[3], cur.transform[3]) : cur.transform[3],
                          mergedAnchorX,
                          mergedAnchorY,
                        ],
                      } : null;
                      // } else {
                      //     newPrev = cur;
                      // }
                      return newPrev;
                    }, null);
                  }


                  const cellRuns = splitFragmentsIntoCells(currentCacheItems);

                  // All cells except the last one are complete
                  cellRuns.slice(0, -1).forEach((run) => {
                    const cellItem = mergeFragments(run);
                    if (cellItem) {
                      cellItem['hasEOT'] = true;
                      cellItem['hasEOL'] = false;
                      cellItem['altStr'] = relatedTextContentItem?.str;
                      tableContentItems.push(cellItem);
                    }
                  });

                  newItem = mergeFragments(cellRuns[cellRuns.length - 1]);



                } else {
                  newItem = segment;
                }

                if (newItem) {
                  newItem['altStr'] = relatedTextContentItem?.str;
                }

                // A fragment that does not match a native pdf.js text element
                // (for example, a standalone ligature like “ﬁ,” drawn with a DIFFERENT
                // built-in font right in the middle of a word) used to always be pushed
                // into `tableContentItems` immediately—bypassing the queue, even if at that
                // moment another, earlier fragment of the SAME word was still patiently
                // waiting for its continuation in `tableContentItemsCache`. Because of this,
                // the order of characters in the resulting line could become jumbled (“ﬁ Surplus/De
                // cit“ instead of ”Surplus/Deﬁ cit"). If there is currently
                // an unfinished “pending” fragment on the same line (the same
                // Y-coordinate with a small margin of error)—we append the new fragment
                // there, instead of forcing it to the front of its queue.
                if (newItem && !relatedTextContentItem && lastActiveCacheKey) {
                  const pendingBucket = tableContentItemsCache[lastActiveCacheKey];
                  const pendingLastFragment = pendingBucket?.[pendingBucket.length - 1];

                  const looksLikeInlineContinuation =
                    pendingLastFragment &&
                    Math.abs(
                      (pendingLastFragment.transform?.[5] ?? 0) -
                      (newItem.transform?.[5] ?? 0)
                    ) < Math.max(newItem.height || 1, pendingLastFragment.height || 1) * 2;

                  if (looksLikeInlineContinuation) {
                    tableContentItemsCache[lastActiveCacheKey] = [...pendingBucket, newItem];
                    newItem = null;
                  }
                }

                if (newItem && (reachedEnd || !relatedTextContentItem)) {
                  tableContentItems.push(newItem);
                  if (tableContentItemsCache?.[relatedTextContentId]) {
                    delete tableContentItemsCache[relatedTextContentId];
                  }
                  if (relatedTextContentId === lastActiveCacheKey) {
                    lastActiveCacheKey = null;
                  }
                }

                newItemIndex = tableContentItems.length - 1;
                lastItemIndex = newItemIndex - 1;
                lastItem = tableContentItems?.[lastItemIndex] || {};

                if ((relatedTextContentItem && !similarToRelated && !reachedEnd) || !newItem) {
                  if (newItem) {
                    //removeByIndexes(tableContentItems, [newItemIndex]);
                    tableContentItemsCache[relatedTextContentId] = [
                      ...(tableContentItemsCache[relatedTextContentId] || []),
                      newItem
                    ];
                    tableContentItemsCacheSource[relatedTextContentId] = relatedTextContentItem;
                    lastActiveCacheKey = relatedTextContentId;
                  }
                } else {
                  //let combinedTextContentItem = identicalToRelated ? false : reachedEnd;

                  let hasEOTCondition;
                  newItem['hasEOT'] = true;
                  newItem['hasEOL'] = (() => {
                    let hasEOL = relatedTextContentItem?.['hasEOL'] || false;
                    return identicalToRelated ? hasEOL ? lastItem.hasEOL ? false : hasEOL : false : false; //old:!combinedTextContentItem ? hasEOL : false; 
                  })();
                  newItem['altStr'] = relatedTextContentItem?.str;

                  let visibleEdges = edges.filter(item => isVisibleVector(item));
                  let isIntersectsEdges = intersectsEdges({
                    first: clearEmptyCoordinateItems([lastItem]).map(trimCoordinate),
                    second: clearEmptyCoordinateItems([newItem]).map(trimCoordinate),
                    targetGrids: ['cols', 'rows'],
                    edges: visibleEdges
                  });

                  //newItem will be guaranteed to be combined with lastItem; newItem is likely to be a space with a line break.
                  if (
                    (lastItem?.str || lastItem?.imageName) &&
                    !current['pathConstructed'] &&
                    ((newItem.str == current['str'])) && //!BUGFIX (combined text items/coordinates ) table.pdf 
                    !isIntersectsEdges
                  ) {
                    reservedLastItemEOT = lastItem['hasEOT'];
                    lastItem['hasEOT'] = false;
                  }

                  // if (tableContentItems.length == 93) {//214//275//278//216//29//47//83//37//55//tableContentItems.length == 47// 334//329 //34//opListIndex == 1028//1100
                  //     console.log(111);
                  // }

                  if (
                    lastItem.transform //lastItem exists
                    //&& lastItem.chars //lastItem is text
                    // && (
                    //     ((lastItem?.transform?.[4] != newItem?.transform?.[4]) && (!lastItem.hasEOT || true)) || //BUGFIX
                    //     ((lastItem?.transform?.[5] != newItem?.transform?.[5]) && !lastItem.hasEOL)
                    // )
                  ) { //BUGFIX for watermark.pdf

                    function getCoordinateData(newItemIndex, ignoreFirstSplitItem?) {
                      let lastItemIndex = newItemIndex - 1;
                      //let newItem = tableContentItems?.[newItemIndex];
                      let lastItem = tableContentItems?.[lastItemIndex];

                      let tableContentItemsRange = tableContentItems.slice(0, newItemIndex);
                      let eolObj = getSplitEdgeRange({
                        arr: tableContentItemsRange,
                        splitConditionFn: (item, index) => item.hasEOL,
                        ignoreFirstSplitItem: false,
                        includeFirstSplitItem: true,
                        getLast: true
                      });
                      let eotObj = getSplitEdgeRange({
                        arr: tableContentItemsRange,
                        splitConditionFn: (item, index) => item.hasEOT,
                        ignoreFirstSplitItem: ignoreFirstSplitItem,
                        includeFirstSplitItem: true,
                        getLast: true
                      });
                      let eotIndex = eotObj.index;
                      let eolIndex = eotIndex > eolObj.index ? -1 : eolObj.index;
                      let lastCoordinateEdge, coordinateItems = [], firstCoordinateEdge;
                      if (lastItem) {
                        let eotRange = eotObj.range;
                        coordinateItems = eotIndex == -1 ? [lastItem] : eotRange;
                        firstCoordinateEdge = coordinateItems[0] || lastItem;
                        lastCoordinateEdge = coordinateItems[coordinateItems.length - 1] || lastItem;
                      }
                      return { eolIndex, eotIndex, firstCoordinateEdge, lastCoordinateEdge, coordinateItems }
                    }



                    function intersectsTop(firstItem, secondItem, strict) {
                      let firstArray = Array.isArray(firstItem) ? firstItem : firstItem ? [firstItem] : [];
                      let secondArray = Array.isArray(secondItem) ? secondItem : secondItem ? [secondItem] : [];
                      if (firstArray.length && secondArray.length) {
                        let inRange = (
                          checkRectangleRanges(
                            getCoordinateFromObj(firstArray),
                            getCoordinateFromObj(secondArray),
                            { strict: strict, strictIntersecting: strict, axis: ['x'], tolerance: maxWidth / 2 }
                          ) as Array<any>
                        ).every(item => item.inRange);
                        return inRange;
                      } else {
                        return false;
                      }
                    };


                    function checkPreviousCoordinate() {
                      let previousCoordinate = getCoordinateData(currentCoordinate.eotIndex, false);
                      let previousItem = tableContentItems[currentCoordinate.eotIndex];
                      let previousPaddingTop = tableContentItems[previousCoordinate.eolIndex]?.['paddingTop'];
                      let currentMergedObj = [...currentCoordinate.coordinateItems, ...(lastItem && !currentCoordinate.coordinateItems.includes(lastItem) ? [lastItem] : [])];
                      let previousMergedObj = [...previousCoordinate.coordinateItems, ...(previousItem ? [previousItem] : [])];
                      let currentPaddingTop = getCoordinateFromObj(previousMergedObj).y[0] - getCoordinateFromObj(currentMergedObj).y[1];
                      let verticleIntersects = false;
                      let verticleSiblings = false;
                      let isPreviousIntersectsEdges = intersectsEdges({
                        first: clearEmptyCoordinateItems(previousMergedObj),
                        second: clearEmptyCoordinateItems(currentMergedObj),
                        targetGrids: ['cols', 'rows'], //old: previousIntersectsX ? ['cols'] : ['rows']
                        edges: visibleEdges
                      });
                      let previousIsLastItem = previousItem == lastItem;
                      let previousItemChanged = false;
                      let doubleIntersectXCheck = false;
                      let isCompletedParagraph = false;

                      // Find the paragraph boundary: go back from lastItem, skipping lastItem itself.
                      let paragraphStartIndex = 0;
                      for (let i = lastItemIndex; i >= 0; i--) {
                        if (i !== lastItemIndex && tableContentItems[i]?.hasEOL) {
                          paragraphStartIndex = i + 1;
                          break;
                        }
                      }
                      let paragraphItems = tableContentItems.slice(paragraphStartIndex, lastItemIndex + 1);

                      if (paragraphItems.length > 0 && newItem && newItem.transform && lastItem && lastItem.transform) {
                        let isUniformParagraph = paragraphItems.every(item => isSameFont(item, paragraphItems[0]));

                        if (isUniformParagraph) {
                          let sameY = Math.abs(lastItem.transform[5] - newItem.transform[5]) < 0.5;
                          let sameFont = isSameFont(newItem, paragraphItems[0]);

                          // We consider a paragraph to be finished only if BOTH conditions are violated:
                          // the current element is on a different line AND in a different font
                          if (!sameY && !sameFont) {
                            isCompletedParagraph = true;
                          }
                        }
                      }
                      // ============================================================

                      if (previousItem?.['hasEOT'] && !isPreviousIntersectsEdges) {
                        let trim = (obj) => obj.map(trimCoordinate);
                        let previousIntersectsX = intersectsTop(trim(previousMergedObj), trim(currentMergedObj), false);

                        if (!previousIntersectsX) {
                          previousIntersectsX = intersectsTop(trim(previousMergedObj), trim([...currentMergedObj, newItem]), false);
                          doubleIntersectXCheck = true;
                        }

                        if (
                          (lastItem.transform[5] == previousItem.transform[5]) &&
                          (newItem.transform[5] != lastItem.transform[5])
                        ) {
                          verticleSiblings = true;
                        }

                        verticleIntersects = previousIntersectsX;
                        let maxHeight = Math.min(previousItem.height, lastItem.height) / 2;

                        if (
                          previousIntersectsX &&
                          uniqueArr(currentMergedObj.map(item => item.fontName)).includes(previousItem.fontName) &&
                          uniqueArr(currentMergedObj.map(item => item.height)).includes(previousItem.height) &&
                          (previousPaddingTop ? currentPaddingTop == previousPaddingTop : currentPaddingTop <= maxHeight)
                        ) {
                          let sameY = Math.abs(previousItem.transform[5] - tableContentItems[currentCoordinate.eotIndex + 1].transform[5]) < 0.5;
                          previousItem['hasEOT'] = false;
                          if (doubleIntersectXCheck && verticleIntersects && verticleSiblings) {
                            previousItem['hasEOL'] = false;
                            removeLineBreak(previousItem);
                          } else {
                            previousItem['hasEOL'] = sameY ? false : true;
                          }

                          if (!previousPaddingTop && previousItem['hasEOL']) {
                            previousItem['paddingTop'] = previousItem.transform[5] - previousItem.height - ((doubleIntersectXCheck && verticleIntersects) || (lastItem == previousItem) ? newItem : lastItem)?.transform?.[5];
                          }
                          updateChars({
                            item: previousItem,
                            lineBreakNeeded: previousItem['hasEOL'],
                            spaceNeeded: false,
                            fontSpaceWidth: fontSpaceWidths[fontName]
                          });
                          previousItemChanged = true;
                        }
                      }
                      return {
                        verticleIntersects,
                        verticleSiblings,
                        previousIsLastItem,
                        previousItemChanged,
                        doubleIntersectXCheck,
                        isCompletedParagraph
                      }
                    }



                    function getProperty(axisItem) {
                      let properties = {
                        'x': 'width',
                        'y': 'height'
                      }
                      return properties[axisItem];
                    };

                    function getEdgesOnSameAxis(gridItemsType) {
                      return visibleEdges.filter((edge) => {
                        let axis = gridItemsType == 'cols' ? 'y' : 'x';
                        let axisValue = getProperty(axis);
                        let transformIndex = axis == 'x' ? 4 : 5;

                        let condition = gridItemsType == 'cols' ? ((edge.width < lineMaxWidth) && (edge.height > lineMaxWidth)) : ((edge.height < lineMaxWidth) && (edge.width > lineMaxWidth));

                        if (condition) {
                          let res: any = checkRectangleRanges(
                            edge,
                            { [axis]: [newItem.transform[transformIndex], newItem.transform[transformIndex] + newItem[axisValue]] },
                            { axis, strict: true, strictIntersecting: true }
                          );
                          return res?.isContained || !res?.biggestArgument && res?.isIntersecting;
                        } else {
                          return false;
                        }
                      });
                    }

                    let currentCoordinate = getCoordinateData(newItemIndex, false);
                    let currentMergedObj = [...currentCoordinate.coordinateItems, ...(lastItem && !currentCoordinate.coordinateItems.includes(lastItem) ? [lastItem] : [])];

                    let maxWidth = Math.max(...([...currentMergedObj, newItem]).map(item => {
                      return item.chars ? Math.max(...item.chars.map(glyph => {
                        var charWidth = 0;
                        if (typeof glyph == 'object') {
                          var width = glyph.width;
                          var spacing = (glyph.isSpace ? wordSpacing : 0) + charSpacing;
                          charWidth = width * _widthAdvanceScale + spacing * fontDirection;
                        }

                        return charWidth;
                      })) : 0;
                    }).flat());
                    maxWidth = (maxWidth + (maxWidth * 0.05)); // old : 0.001//need to add an additional threshold because the width of letters varies in the font
                    let maxHeight = Math.min(lastItem.height, newItem.height) / 2;
                    let intersectsX = intersectsTop(newItem, currentMergedObj, true);
                    let targetGrids = (() => {
                      let conditions = {
                        'cols': (lastItem?.transform?.[5] == newItem?.transform?.[5]) || !intersectsX, //false
                        'rows': (lastItem?.transform?.[5] != newItem?.transform?.[5]),
                      };
                      return Object.keys(conditions).filter(key => conditions[key]);
                    })();

                    let visibleEdges = [...(edges || []), ...(rectanglesEdges || [])].filter(item => isVisibleVector(item));
                    //let isIntersectsEdges = lastItem?.transform ? intersectsEdges({ first: clearEmptyCoordinateItems(currentMergedObj), second: clearEmptyCoordinateItems(newItem), targetGrids, edges: visibleEdges }) : false;
                    let borderSize = getAverageBorderSize(visibleEdges || [], lineMaxWidth);
                    let isIntersectsEdges = lastItem?.transform ? intersectsEdges({
                      first: clearEmptyCoordinateItems(currentMergedObj).map(trimCoordinate),
                      second: clearEmptyCoordinateItems([newItem]).map(trimCoordinate),
                      targetGrids,
                      edges: visibleEdges,
                      tolerance: borderSize * 2,
                    }) : false;
                    // let topEdges = filterBlocks(visibleEdges, {
                    //   'x': [newItem.transform[4], newItem.transform[4] + newItem.width],
                    //   'y': [newItem.y, Infinity],
                    //   strict: false,
                    //   withoutOverlap: false,
                    //   strictIntersecting: true
                    // });

                    let intersectingGridItemsObj = (() => {
                      let obj = {};
                      for (let index = 0; index < targetGrids.length; index++) {
                        const gridItem = targetGrids[index];
                        let edgesOnSameAxis = getEdgesOnSameAxis(gridItem);
                        obj[gridItem] = uniqueArr(edgesOnSameAxis, gridItem == 'cols' ? 'x' : 'y');
                      }
                      return obj;
                    })();

                    hasEOTCondition = (() => {
                      let getResults = (obj, gridItemsType) => {
                        return {
                          'cols': obj.x[1] - obj.x[0] > maxWidth,
                          'rows': obj.y[1] - obj.y[0] > maxHeight
                        }[gridItemsType]
                      };

                      return targetGrids.some(key => {
                        let paddingObj = getMergedCoordinatePaddingObj(
                          key == 'cols'
                            ? currentCoordinate.lastCoordinateEdge
                            : lastItem,
                          newItem,
                          key
                        );

                        let jumps = lastItem?.transform ? (
                          ((lastItem.transform[5] < newItem.transform[5]) && (key == 'cols')) ||
                          ((lastItem.transform[4] < newItem.transform[4]) && (key == 'rows'))
                        ) : false;

                        let returnOriginalValue = key == 'cols'
                          ? intersectingGridItemsObj[key].length > 2
                          : intersectingGridItemsObj[key].length > 3; //the table has enough edges (if rows then 3 (+header bottom line))

                        return returnOriginalValue
                          ? lastItem['hasEOT']
                          : jumps
                            ? true
                            : getResults(paddingObj, key); //BUG?
                      });
                    })();

                    let skip = false;

                    if (
                      !lastItem['hasEOL'] &&
                      (lastItem?.transform?.[5] != newItem?.transform?.[5]) &&
                      ((lastItem?.transform?.[5] + lastItem?.height) - newItem.transform?.[5]) > maxHeight &&
                      intersectsX &&
                      !isIntersectsEdges &&
                      uniqueArr(currentMergedObj.map(item => item.fontName)).includes(newItem.fontName) &&
                      uniqueArr(currentMergedObj.map(item => item.height)).includes(newItem.height) &&
                      !( //hasEOT condition
                        (lastItem?.transform?.[4] != newItem?.transform?.[4]) &&
                        hasEOTCondition
                      )
                      // (
                      //     tableContentItems?.[currentCoordinate.eolIndex]?.['paddingTop'] ?
                      //         (lastItem.transform[5] - lastItem.height - newItem?.transform?.[5]) == tableContentItems[currentCoordinate.eolIndex]['paddingTop']
                      //         : true
                      // )
                    ) {
                      //let res = checkPreviousCoordinate();
                      let newCurrentCoordinate = getCoordinateData(newItemIndex);
                      let newPaddingTop = lastItem.transform[5] - lastItem.height - newItem?.transform?.[5];
                      if (
                        (currentCoordinate.eolIndex == newCurrentCoordinate.eolIndex) &&
                        (currentCoordinate.eotIndex == newCurrentCoordinate.eotIndex)
                      ) {
                        lastItem['paddingTop'] = newPaddingTop;
                        lastItem['hasEOL'] = true;
                        updateChars({
                          item: lastItem,
                          lineBreakNeeded: lastItem['hasEOL'],
                          spaceNeeded: false,
                          fontSpaceWidth: fontSpaceWidths[fontName]
                        });
                      } else {
                        currentCoordinate = newCurrentCoordinate;
                        let paddingTop = tableContentItems?.[currentCoordinate.eolIndex]?.['paddingTop'];
                        if (paddingTop) {

                          let paddingTopTolerance = 0.005;
                          if (
                            getOnePercentOfAbsoluteDifference(newPaddingTop, paddingTop) <= paddingTopTolerance
                          ) {
                            lastItem['paddingTop'] = newPaddingTop;
                            let lastItemChars = clearChars({
                              chars: lastItem.chars
                            });
                            if (!lastItem['hasEOL'] || !lastItemChars[lastItemChars.length - 1].isLineBreak) {
                              lastItem['hasEOL'] = true;
                              updateChars({
                                item: lastItem,
                                lineBreakNeeded: lastItem['hasEOL'],
                                spaceNeeded: false,
                                fontSpaceWidth: fontSpaceWidths[fontName]
                              });
                            }
                          } else {
                            lastItem['hasEOT'] = true;
                            skip = true;
                          }
                        }
                      }
                    }

                    if (!skip) {
                      if ((
                        (
                          !lastItem['hasEOL'] &&
                          // chars?.every(char => {
                          //     return char?.isSpace && !char?.isInFont
                          // }) &&
                          (lastItem?.transform?.[4] != newItem?.transform?.[4]) &&
                          hasEOTCondition
                        ) || isIntersectsEdges
                      ) && Object.keys(intersectingGridItemsObj).some(key => !(key == 'rows' ? intersectingGridItemsObj[key].length > 2 : intersectingGridItemsObj[key].length > 3))
                        //old:((newItem.width / chars.length) > maxWidth) 
                        //old: && (((newItem.transform?.[4] + newItem.width) - lastItem?.transform?.[4]) > maxWidth
                      ) {
                        //if (Object.keys(intersectingGridItemsObj).some(key => !(key == 'rows' ? intersectingGridItemsObj[key].length > 2 : intersectingGridItemsObj[key].length > 3))) {
                        let res = checkPreviousCoordinate();
                        //}

                        if (
                          //res ?
                          !(
                            res.verticleIntersects == true &&
                            res.verticleSiblings == true &&
                            res.previousIsLastItem == true &&
                            res.previousItemChanged == true &&
                            res.doubleIntersectXCheck == false &&
                            !isIntersectsEdges &&
                            hasEOTCondition &&
                            intersectsX &&
                            (targetGrids[0] == 'rows') &&
                            (targetGrids.length == 1)
                          )
                          //: false
                        ) {

                          let isTrailingWhitespaceSeparator =
                            !lastItem?.str?.trim() &&
                            newItem?.hasEOT &&
                            lastItem?.transform?.[5] != newItem?.transform?.[5] &&
                            !intersectsX;

                          //if (!(res.previousItemChanged && res.previousIsLastItem)) {
                          if (
                            (
                              res &&
                              res.doubleIntersectXCheck &&
                              res.verticleIntersects &&
                              res.verticleSiblings &&
                              !res.isCompletedParagraph &&
                              !isTrailingWhitespaceSeparator
                            ) //from checkPreviousCoordinate
                            //(topEdges.length ? !isIntersectsEdges : false)
                          ) {
                            lastItem['hasEOL'] = true;
                            updateChars({
                              item: lastItem,
                              lineBreakNeeded: true,
                              spaceNeeded: false,
                              fontSpaceWidth: fontSpaceWidths[fontName]
                            });
                          } else {
                            lastItem['hasEOT'] = true;
                            let hasLineBreak = removeLineBreak(lastItem);
                            if (hasLineBreak) {
                              lastItem['hasEOL'] = false;
                            }
                          }
                        }

                      } else {
                        let sameY = Math.abs(lastItem.transform[5] - newItem.transform[5]) < 0.5;
                        let sameFont = isSameFont(lastItem, newItem);
                        let heightDiff = Math.abs(lastItem.height - newItem.height);
                        let similarHeight = heightDiff < 0.5 || heightDiff / Math.max(lastItem.height, newItem.height) < 0.05;

                        let isSmallXGap = ((a, b) => {
                          a = trimCoordinate(a);
                          b = trimCoordinate(b);

                          let xGap = Math.max(
                            0,
                            Math.max(a.transform[4], b.transform[4]) -
                            Math.min(
                              a.transform[4] + a.width,
                              b.transform[4] + b.width
                            )
                          );

                          let xGapMaxSympolsLength = 1.5;
                          let xGapMaxWidth = Math.max(maxWidth, lineMaxWidth) * xGapMaxSympolsLength;

                          return xGap <= xGapMaxWidth;
                        })(lastItem, newItem);

                        let condition = (() => {
                          let lastItemCopy = lastItem?.chars ? trimTableContentItem(lastItem, false) : lastItem;
                          let newItemCopy = newItem?.chars ? trimTableContentItem(newItem) : newItem;

                          // Strict stop: the gap in X is greater than 1.5 average symbols — definitely different cells.
                          if (!isSmallXGap) { return false; }

                          let sameType = typeof typeValue(lastItem?.str) === typeof typeValue(newItem?.str);
                          for (let gridItem of targetGrids) {
                            let axis = gridItem === 'rows' ? 'y' : 'x';
                            let max = gridItem === 'rows' ? maxHeight : maxWidth;
                            let paddingObj = getMergedCoordinatePaddingObj(
                              normalizeRotatedAnchor(lastItemCopy),
                              normalizeRotatedAnchor(newItemCopy),
                              gridItem
                            );
                            let paddingDiff = Math.abs(paddingObj[axis][0] - paddingObj[axis][1]);

                            // 1. The spacing between elements is within the allowed tolerance.
                            if (paddingDiff > max) {
                              return false;
                            }
                            // 2. For strings, we additionally check the type and font.
                            if (gridItem === 'rows' && (!sameType || !sameFont)) {
                              return false;
                            }
                            // 3. The height of the elements should be comparable.
                            if (!similarHeight) {
                              return false;
                            }
                            // 4. Special case: many columns and no intersection with edges — we require strict matching of Y
                            if (gridItem === 'cols') {
                              let hasManyGridLines = (intersectingGridItemsObj['cols']?.length > 2) && !isIntersectsEdges;
                              if (hasManyGridLines && !sameY) {
                                return false;
                              }
                            }
                          }

                          return !isIntersectsEdges;
                        })();

                        let shouldMerge = false;

                        if (condition) {
                          shouldMerge = true;
                        } else {
                          // Soft merge: one font, similar height, in one line, no borders
                          if (
                            sameY &&
                            sameFont &&
                            similarHeight &&
                            //!isIntersectsEdges && 
                            isSmallXGap &&
                            !hasEOTCondition
                          ) {
                            shouldMerge = true;
                          }
                        }

                        if (shouldMerge) {
                          lastItem['hasEOT'] = false;
                          if (!lastItem['hasEOL']) {
                            if ((lastItem?.transform?.[5] != newItem?.transform?.[5])) {
                              lastItem['hasEOL'] = true;
                            }
                          }
                          if (lastItem['hasEOL']) {
                            lastItem['hasEOL'] = (lastItem?.transform?.[5] != newItem?.transform?.[5]);
                          }
                        } else {
                          if (
                            isIntersectsEdges ||            // the visible boundary between cells
                            hasEOTCondition ||             // grid logic requires separation
                            (lastItem.transform[5] != newItem.transform[5] && !intersectsX) // different lines without intersection along X
                          ) {
                            lastItem['hasEOT'] = true;
                          }
                        }
                      }
                    }
                  }

                  if (newItem) {
                    if (hasEOTCondition || reservedLastItemEOT) {
                      // Separation confirmed: newItem — the start of a new text block
                      newItem['hasEOT'] = true;
                    } else {
                      // No conditions for separation: newItem continues the current block
                      // hasEOL controls line wrapping, but not the end of the block
                      newItem['hasEOT'] = false;
                    }

                    let lineBreakNeeded = newItem['hasEOL'];

                    // The trailing period of the leader's name, which appears as a separate Tj, is separated by a space according to the same rule
                    const needsLeaderGap = !!createLeaderGapGlyph(lastItem?.chars, newItem.chars, newItem.height);

                    updateChars({
                      item: newItem,
                      lineBreakNeeded,
                      spaceNeeded: spaceNeeded(newItem, lastItem) || needsLeaderGap,
                      fontSpaceWidth: fontSpaceWidths[fontName],
                    });
                  }
                  current['pathConstructed'] = false;
                }

              }
              //index++; //BUG no synchronization with pageTextContent.items
              // RESET ONLY AFTER ALL SEGMENTS
              //current['pathConstructed'] = false;
            }
          }

          // Final safety net: catches anything that isn't followed by
          // either `setFont` or `setTextMatrix` (for example, the very last block
          // of text on the page before `endText`).

          flushStaleTableContentItemsCache();
          traceText('A: after ops');

          recoverTruncatedTails();
          traceText('B: after flush/recover');
          /**
           * Repairs items that lost their last glyph(s) while the interpreter built them
           * ("73,980,669" -> "73,980,66"). pdf.js getTextContent() is an independent source of
           * the full string, so an item is repaired only when ALL of these hold:
           *   - the item text (without spaces) is a STRICT PREFIX of a pdf.js item that starts at
           *     the same x and baseline;
           *   - at most 3 glyphs are missing and they are letters / digits / . , % );
           *   - the width pdf.js reports beyond our right edge matches those glyphs;
           *   - no other item already occupies that tail (a legitimate split into two cells).
           */
          function recoverTruncatedTails(): void {
            const references = (pageTextContent.items || []).filter(
              (reference: any) =>
                reference &&
                typeof reference.str === 'string' &&
                reference.str.trim() &&
                reference.transform &&
                reference.transform.length >= 6 &&
                Number.isFinite(reference.width),
            );
            if (!references.length) {
              return;
            }

            const compact = (text: string) => String(text || '').replace(/\s+/g, '');
            const isVisibleGlyph = (glyph: any) =>
              !!glyph &&
              typeof glyph === 'object' &&
              typeof glyph.unicode === 'string' &&
              glyph.unicode.trim().length > 0 &&
              Number.isFinite(glyph.x) &&
              Number.isFinite(glyph.charWidth);

            const getExtent = (item: any) => {
              const glyphs = (item?.chars || []).filter(isVisibleGlyph);
              if (!glyphs.length) {
                return null;
              }
              const rightmost = glyphs.reduce(
                (best: any, glyph: any) => (glyph.x + glyph.charWidth > best.x + best.charWidth ? glyph : best),
                glyphs[0],
              );
              return {
                left: Math.min(...glyphs.map((glyph: any) => glyph.x)),
                right: rightmost.x + rightmost.charWidth,
                rightmost,
              };
            };

            const skipped: any[] = [];

            tableContentItems.forEach((item: any) => {
              if (!item?.transform || item.imageName || !Array.isArray(item.chars) || !item.chars.length) {
                return;
              }
              if (!isHorizontalText(item) || /\n/.test(String(item.str || '').trim())) {
                return;
              }
              const visibleText = compact(item.str);
              const extent = getExtent(item);
              if (!visibleText || !extent) {
                return;
              }

              const height = Math.max(Math.abs(item.transform[3]) || item.height || 1, 1);
              const baselineTolerance = Math.max(height * 0.3, 0.5);

              const reference = references.find((candidate: any) => {
                if (Math.abs(candidate.transform[5] - item.transform[5]) > baselineTolerance) {
                  return false;
                }
                if (Math.abs(candidate.transform[4] - extent.left) > 1) {
                  return false;
                }
                const referenceText = compact(candidate.str);
                return referenceText.length > visibleText.length && referenceText.startsWith(visibleText);
              });
              if (!reference) {
                return;
              }

              const missing = compact(reference.str).slice(visibleText.length);
              const referenceRight = reference.transform[4] + reference.width;
              const tailWidth = referenceRight - extent.right;
              const reject = (reason: string) =>
                skipped.push({ reason, text: item.str, reference: reference.str, tailWidth: +tailWidth.toFixed(2) });

              if (missing.length > 3 || !/^[\p{L}\p{N}.,%)]+$/u.test(missing)) {
                return reject('tail is not a short word/number');
              }
              if (tailWidth < height * 0.1 * missing.length || tailWidth > height * 0.9 * missing.length) {
                return reject('tail width does not match the missing glyphs');
              }

              const occupied = tableContentItems.some((other: any) => {
                if (other === item || !other?.transform || other.imageName || !String(other.str || '').trim()) {
                  return false;
                }
                if (Math.abs(other.transform[5] - item.transform[5]) > baselineTolerance) {
                  return false;
                }
                const otherLeft = getExtent(other)?.left ?? other.transform[4];
                return otherLeft >= extent.right - 0.5 && otherLeft <= referenceRight + 0.5;
              });
              if (occupied) {
                return reject('tail is already a separate item');
              }

              const glyphWidth = tailWidth / missing.length;
              const em = height * 0.001; // glyph.width is stored in 1/1000 em
              const readingLength = Math.hypot(item.transform[0], item.transform[1]) || 1;
              const last = extent.rightmost;

              const glyphs = Array.from(missing).map((character: string, index: number) => {
                const x = extent.right + glyphWidth * index;
                const glyph: any = {
                  originalCharCode: character.charCodeAt(0),
                  fontChar: character,
                  unicode: character,
                  accent: null,
                  width: glyphWidth / em,
                  isSpace: false,
                  isInFont: true,
                  isLineBreak: false,
                  x,
                  y: Number.isFinite(last.y) ? last.y : item.transform[5],
                  charWidth: glyphWidth,
                  advanceWidth: glyphWidth,
                  wordSpacingWidth: 0,
                };
                if (Number.isFinite(last._pageX) && Number.isFinite(last._pageY)) {
                  glyph._pageX = last._pageX + ((x - last.x) * item.transform[0]) / readingLength;
                  glyph._pageY = last._pageY + ((x - last.x) * item.transform[1]) / readingLength;
                }
                return glyph;
              });

              const before = item.str;
              item.chars.splice(item.chars.lastIndexOf(last) + 1, 0, ...glyphs);
              const textEnd = String(item.str).replace(/\s+$/, '').length;
              item.str = String(item.str).slice(0, textEnd) + missing + String(item.str).slice(textEnd);
              item.width = Math.max(item.width || 0, extent.right + tailWidth - item.transform[4]);
            });
          }

          function isRotatedText(item) {
            const transform = item?.transform;

            if (!transform || transform.length < 4) {
              return false;
            }

            const [a, b, c, d] = transform;

            return (
              Math.abs(b) > Math.abs(a) * 2 &&
              Math.abs(c) > Math.abs(d) * 2
            );
          }

          function getTextAnchor(item) {
            return {
              x: Number(item?.transform?.[4] || 0),
              y: Number(item?.transform?.[5] || 0)
            };
          }

          function getTextTransformDirection(item) {
            const transform = item?.transform;

            if (!transform || transform.length < 4) {
              return [1, 0];
            }

            const length = Math.hypot(
              transform[0],
              transform[1]
            );

            if (!length) {
              return [1, 0];
            }

            return [
              transform[0] / length,
              transform[1] / length
            ];
          }

          function getTextNormal(item) {
            const [x, y] = getTextTransformDirection(item);

            return [
              -y,
              x
            ];
          }

          function getTextLineDistance(firstItem, secondItem) {
            const first = getTextAnchor(firstItem);
            const second = getTextAnchor(secondItem);

            const normal = getTextNormal(firstItem);

            const dx = second.x - first.x;
            const dy = second.y - first.y;

            return Math.abs(
              dx * normal[0] +
              dy * normal[1]
            );
          }

          function getVisibleGlyphEdge(item: any, fromEnd: boolean): { left: number; right: number; y: number } | null {
            const chars = Array.isArray(item?.chars) ? item.chars : [];
            const step = fromEnd ? -1 : 1;

            for (let index = fromEnd ? chars.length - 1 : 0; index >= 0 && index < chars.length; index += step) {
              const glyph = chars[index];
              const isVisible =
                glyph && typeof glyph === 'object' && typeof glyph.unicode === 'string' && glyph.unicode.trim().length > 0;

              if (isVisible && Number.isFinite(glyph.x) && Number.isFinite(glyph.charWidth)) {
                return {
                  left: glyph.x,
                  right: glyph.x + glyph.charWidth,
                  y: Number.isFinite(glyph.y) ? glyph.y : item.transform[5],
                };
              }
            }

            return null;
          }

          /**
           * The last glyph of the first word and the first glyph of the second word are flush against each other on the same baseline,
           * and there is no visible vertical line between them—this is a single word or number (11,062 | . | 6).
           */
          function areGlyphsTouchingOnSameLine(first: any, second: any): boolean {
            if (!first?.transform || !second?.transform || first.imageName || second.imageName) return false;
            if (!isHorizontalText(first) || !isHorizontalText(second)) return false;

            const firstEnd = getVisibleGlyphEdge(first, true);
            const secondStart = getVisibleGlyphEdge(second, false);
            if (!firstEnd || !secondStart) return false;

            const height = Math.max(Math.abs(second.transform[3]) || second.height || 1, 1);
            if (Math.abs(firstEnd.y - secondStart.y) > Math.max(height * 0.15, 0.3)) return false;

            const tolerance = Math.max(height * 0.08, 0.3);
            if (Math.abs(secondStart.left - firstEnd.right) > tolerance) return false;

            const junctionX = (firstEnd.right + secondStart.left) / 2;
            const hasRuleBetween = [...(edges || []), ...(rectanglesEdges || [])].some((edge) => {
              if (!isVisibleVector(edge)) {
                return false;
              }

              const isVertical = edge.width < lineMaxWidth * 2 && edge.height > lineMaxWidth;

              if (!isVertical) {
                return false;
              }

              const isAtJunction =
                edge.x + edge.width >= junctionX - tolerance && edge.x <= junctionX + tolerance;

              // A rule that passes between the glyph origins separates the glyphs even when
              // it crosses the glyph box itself (text overflowing into the next cell).
              const ruleCenter = edge.x + edge.width / 2;
              const passesBetweenOrigins = ruleCenter > firstEnd.left && ruleCenter < secondStart.left;

              const isOnTextLine =
                secondStart.y >= edge.y - tolerance &&
                secondStart.y <= edge.y + edge.height + tolerance;

              return (isAtJunction || passesBetweenOrigins) && isOnTextLine;
            });

            return !hasRuleBetween;
          }

          function hasVerticalSeparatorBetween(firstItem, secondItem) {
            const first = getTextAnchor(firstItem);
            const second = getTextAnchor(secondItem);

            const minX = Math.min(first.x, second.x);
            const maxX = Math.max(first.x, second.x);

            if (maxX - minX < lineMaxWidth) {
              return false;
            }

            return [
              ...edges,
              ...(rectanglesEdges || [])
            ].some(edge => {
              if (!isVisibleVector(edge)) {
                return false;
              }

              const isVertical =
                edge.width < lineMaxWidth * 2 &&
                edge.height > lineMaxWidth;

              if (!isVertical) {
                return false;
              }

              // Text is usually positioned very close to the border of its
              // cell (with a small internal indent, often less than
              // lineMaxWidth)—so requiring a gap of an entire
              // lineMaxWidth on BOTH sides is too strict and may
              // overlook the actual border between two adjacent
              // colspan cells. A small epsilon is sufficient
              // to avoid confusing the border with the anchor coordinate itself.
              const edgeMargin = 0.5;

              if (
                edge.x <= minX + edgeMargin ||
                edge.x >= maxX - edgeMargin
              ) {
                return false;
              }

              const edgeTop = edge.y;
              const edgeBottom = edge.y + edge.height;

              const y1 = first.y;
              const y2 = second.y;

              const minY = Math.min(y1, y2);
              const maxY = Math.max(y1, y2);

              return (
                edgeBottom >= minY - lineMaxWidth &&
                edgeTop <= maxY + lineMaxWidth
              );
            });
          }

          /**
           * The boundary of a filled cell between two fragments of the same line.
           *
           * If the vertical side of the fill lies exactly between the end of the first
           * fragment and the beginning of the second, the fragments are in different cells—
           * even when there are no actual lines between them.
           *
           * Safeguards against false positives:
           *  - only fragments within the same line (based on the baseline);
           *  - the gap must be at least half the font height: a regular space within
           *    a sentence (e.g., a highlighted word) is not considered a boundary;
           *  - only filled rectangles are taken into account.
           */
          function hasFillBoundaryBetween(firstItem: any, secondItem: any): boolean {
            if (
              !firstItem?.transform ||
              !secondItem?.transform ||
              firstItem.imageName ||
              secondItem.imageName
            ) {
              return false;
            }

            if (!isHorizontalText(firstItem) || !isHorizontalText(secondItem)) {
              return false;
            }

            const firstEnd = getVisibleGlyphEdge(firstItem, true);
            const secondStart = getVisibleGlyphEdge(secondItem, false);

            if (!firstEnd || !secondStart) {
              return false;
            }

            const height = Math.max(
              Math.abs(secondItem.transform[3]) || secondItem.height || 1,
              1
            );

            // only one line of text
            if (Math.abs(firstEnd.y - secondStart.y) > Math.max(height * 0.15, 0.3)) {
              return false;
            }

            // A regular space between words is not the same as the gap between cells
            const gap = secondStart.left - firstEnd.right;

            if (gap < height * 0.5) {
              return false;
            }

            const margin = 0.5;
            const baseline = secondStart.y;

            const isBetweenFragments = (x: number): boolean =>
              x > firstEnd.right + margin && x < secondStart.left - margin;

            return rectangles.some((rect: any) => {
              if (!rect?.fillColor || !isVisibleVector(rect)) {
                return false;
              }

              const rectLeft = Math.min(rect.x, rect.x + rect.width);
              const rectRight = Math.max(rect.x, rect.x + rect.width);
              const rectBottom = Math.min(rect.y, rect.y + rect.height);
              const rectTop = Math.max(rect.y, rect.y + rect.height);

              // The fill should cover the baseline of the text
              if (baseline < rectBottom - margin || baseline > rectTop + margin) {
                return false;
              }

              return isBetweenFragments(rectLeft) || isBetweenFragments(rectRight);
            });
          }

          /** Topmost filled rectangle painted under the text item (the band the text sits in). */
          function findFillBand(item: any): any | null {
            const box = getTextBox(item);
            const tolerance = 0.5;

            for (let index = rectangles.length - 1; index >= 0; index--) {
              const rect = rectangles[index];

              if (!rect?.fillColor) {
                continue;
              }

              const holdsText =
                box.left >= rect.x - tolerance &&
                box.left <= rect.x + rect.width &&
                box.bottom >= rect.y - tolerance &&
                box.top <= rect.y + rect.height + tolerance;

              if (holdsText) {
                return rect;
              }
            }

            return null;
          }

          /**
           * Two text lines lie in different filled bands of the same width that are stacked on top of each other:
           * these are rows of a striped table, so the lines belong to different cells even without any ruling line.
           */
          function hasRowBandBoundaryBetween(firstItem: any, secondItem: any): boolean {
            if (!isPlainHorizontalText(firstItem) || !isPlainHorizontalText(secondItem)) {
              return false;
            }

            const firstBox = getTextBox(firstItem);
            const secondBox = getTextBox(secondItem);

            if (Math.abs(firstBox.bottom - secondBox.bottom) <= Math.max(firstBox.h, secondBox.h) * 0.5) {
              return false;
            }

            const firstBand = findFillBand(firstItem);
            const secondBand = findFillBand(secondItem);

            if (!firstBand || !secondBand || isSameFillColor(firstBand, secondBand)) {
              return false;
            }

            const tolerance = 1;
            const hasSameSpan =
              Math.abs(firstBand.x - secondBand.x) <= tolerance && Math.abs(firstBand.width - secondBand.width) <= tolerance;
            const [upper, lower] = firstBand.y >= secondBand.y ? [firstBand, secondBand] : [secondBand, firstBand];

            return hasSameSpan && lower.y + lower.height <= upper.y + tolerance;
          }

          function hasHorizontalSeparatorBetween(firstItem, secondItem) {
            const first = getTextAnchor(firstItem);
            const second = getTextAnchor(secondItem);

            const minY = Math.min(first.y, second.y);
            const maxY = Math.max(first.y, second.y);

            if (maxY - minY < lineMaxWidth) {
              return false;
            }

            return [
              ...edges,
              ...(rectanglesEdges || [])
            ].some(edge => {
              if (!isVisibleVector(edge)) {
                return false;
              }

              const isHorizontal =
                edge.height < lineMaxWidth * 2 &&
                edge.width > lineMaxWidth;

              if (!isHorizontal) {
                return false;
              }

              // Same logic as in `hasVerticalSeparatorBetween`.
              const edgeMargin = 0.5;

              if (
                edge.y <= minY + edgeMargin ||
                edge.y >= maxY - edgeMargin
              ) {
                return false;
              }

              const edgeLeft = edge.x;
              const edgeRight = edge.x + edge.width;

              const x1 = first.x;
              const x2 = second.x;

              const minX = Math.min(x1, x2);
              const maxX = Math.max(x1, x2);

              return (
                edgeRight >= minX - lineMaxWidth &&
                edgeLeft <= maxX + lineMaxWidth
              );
            });
          }

          function isHorizontalText(item: any) {
            const transform = item?.transform;

            if (!transform || transform.length < 4) {
              return true;
            }

            const [a, b, c, d] = transform;

            return (
              Math.abs(b) <= Math.abs(a) * 0.2 &&
              Math.abs(c) <= Math.abs(d) * 0.2
            );
          }

          // Do all overlapping elements appear on the same text line with the same font size?
          // This is not a watermark, but an overlay of a duplicate text layer (OCR + original).
          function isOverlayOnSameTextLine(item: any, others: any[]): boolean {
            if (!item?.transform || item.imageName || !isHorizontalText(item)) {
              return false;
            }
            const height = Math.max(Math.abs(item.transform[3]) || item.height || 1, 1);
            const baselineTolerance = Math.max(height * 0.3, 0.5);
            return others.every((other: any) => {
              if (!other?.transform || other.imageName || !isHorizontalText(other)) {
                return false;
              }
              const otherHeight = Math.max(Math.abs(other.transform[3]) || other.height || 1, 1);
              return (
                Math.abs(other.transform[5] - item.transform[5]) <= baselineTolerance &&
                Math.abs(otherHeight - height) <= Math.max(height, otherHeight) * 0.15
              );
            });
          }

          // From elements that overlap (same line, same font size, overlap >= 60%
          // of the width of the narrower one), it keeps only one—the best one.
          function removeOverlaidDuplicateItems(items: any[]): any[] {
            const OVERLAP_RATIO = 0.6;
            let loggedRemovals = 0;
            const compact = (value: any): string => String(value || '').replace(/\s+/g, '');

            const isSpacedGarbage = (value: any): boolean => {
              const tokens = String(value || '').trim().split(/\s+/).filter(Boolean);
              return tokens.length >= 4 && tokens.filter(token => token.length === 1).length >= tokens.length * 0.7;
            };

            const getInfo = (item: any, index: number): any => {
              if (!item?.transform || item.imageName || !isHorizontalText(item)) {
                return null;
              }
              const text = String(item.str || '').trim();
              if (!text || /\n/.test(text)) {
                return null;
              }
              const glyphs = (item.chars || []).filter(
                (glyph: any) =>
                  glyph &&
                  typeof glyph === 'object' &&
                  typeof glyph.unicode === 'string' &&
                  glyph.unicode.trim() &&
                  Number.isFinite(glyph.x) &&
                  Number.isFinite(glyph.charWidth)
              );
              const left = glyphs.length ? Math.min(...glyphs.map((glyph: any) => glyph.x)) : item.transform[4];
              const right = glyphs.length
                ? Math.max(...glyphs.map((glyph: any) => glyph.x + glyph.charWidth))
                : item.transform[4] + (item.width || 0);
              return {
                item,
                index,
                left,
                right,
                boxLeft: item.transform[4],
                boxRight: item.transform[4] + (item.width || 0),
                compactText: compact(text),
                baseline: item.transform[5],
                height: Math.max(Math.abs(item.transform[3]) || item.height || 1, 1)
              };
            };

            const overlapRatio = (aLeft: number, aRight: number, bLeft: number, bRight: number): number => {
              const narrower = Math.min(aRight - aLeft, bRight - bLeft);
              return narrower > 0 ? (Math.min(aRight, bRight) - Math.max(aLeft, bLeft)) / narrower : 0;
            };

            const isSubsequence = (needle: string, haystack: string): boolean => {
              const wanted = Array.from(needle.toLocaleLowerCase());
              if (!wanted.length) {
                return true;
              }
              let position = 0;
              for (const character of Array.from(haystack.toLocaleLowerCase())) {
                if (character === wanted[position]) {
                  position++;
                  if (position === wanted.length) {
                    return true;
                  }
                }
              }
              return false;
            };

            // A duplicate is the same text, possibly with some characters missing. Different texts with overlapping frames
            // (index strings, superscript characters) are not considered duplicates.
            const isSameTextLayer = (a: any, b: any): boolean => {
              const [shorter, longer] = a.compactText.length <= b.compactText.length ? [a, b] : [b, a];
              return isSubsequence(shorter.compactText, longer.compactText);
            };

            // A fragment of the OCR layer: its text is part of a longer element's text,
            // and it lies within that element's bounding box. The bounding box is more reliable than glyph positions.
            const isFragmentOf = (piece: any, whole: any): boolean =>
              piece.compactText.length < whole.compactText.length &&
              whole.compactText.includes(piece.compactText) &&
              overlapRatio(piece.boxLeft, piece.boxRight, whole.boxLeft, whole.boxRight) >= OVERLAP_RATIO;

            const isOverlay = (a: any, b: any): boolean => {
              if (Math.abs(a.baseline - b.baseline) > Math.max(Math.min(a.height, b.height) * 0.3, 0.5)) {
                return false;
              }
              if (Math.abs(a.height - b.height) > Math.max(a.height, b.height) * 0.2) {
                return false;
              }

              if (!isSameTextLayer(a, b)) {
                return false;
              }
              return (
                overlapRatio(a.left, a.right, b.left, b.right) >= OVERLAP_RATIO ||
                isFragmentOf(a, b) ||
                isFragmentOf(b, a)
              );
            };

            // true, если a лучше b
            const isBetter = (a: any, b: any): boolean => {
              const garbageA = isSpacedGarbage(a.item.str);
              const garbageB = isSpacedGarbage(b.item.str);
              if (garbageA !== garbageB) {
                return garbageB;
              }
              const visibleA = !!a.item.textColor;
              const visibleB = !!b.item.textColor;
              if (visibleA !== visibleB) {
                return visibleA;
              }
              // Text completeness: “$731” is better than “$31”, “K2-1901” is better than ‘K21901’, “1.9” is better than “1 9”
              const compactDifference = a.compactText.length - b.compactText.length;
              if (compactDifference !== 0) {
                return compactDifference > 0;
              }
              // “19RA02 §” is better than “19RA02§”
              const rawDifference = String(a.item.str || '').trim().length - String(b.item.str || '').trim().length;
              if (rawDifference !== 0) {
                return rawDifference > 0;
              }
              return a.index < b.index;
            };

            const infos = items
              .map(getInfo)
              .filter(Boolean)
              .sort((a: any, b: any) => a.baseline - b.baseline);
            const maxShift = Math.max(0.5, ...infos.map((info: any) => info.height * 0.3));
            const removed = new Set<number>();

            for (let i = 0; i < infos.length; i++) {
              if (removed.has(infos[i].index)) {
                continue;
              }
              for (let j = i + 1; j < infos.length; j++) {
                if (infos[j].baseline - infos[i].baseline > maxShift) {
                  break;
                }
                if (removed.has(infos[j].index) || !isOverlay(infos[i], infos[j])) {
                  continue;
                }
                const loser = isBetter(infos[i], infos[j]) ? infos[j] : infos[i];
                removed.add(loser.index);

                if (loser === infos[i]) {
                  break;
                }
              }
            }

            if (!removed.size) {
              return items;
            }

            const result: any[] = [];
            items.forEach((item: any, index: number) => {
              if (!removed.has(index)) {
                result.push(item);
                return;
              }
              // The end of the cell has been removed—the cell border should remain on the previous element
              if (item.hasEOT && result.length) {
                result[result.length - 1].hasEOT = true;
              }
            });
            return result;
          }

          function areInSameRotatedCell(firstItem, secondItem) {
            if (
              !isRotatedText(firstItem) &&
              !isRotatedText(secondItem)
            ) {
              return false;
            }

            if (hasVerticalSeparatorBetween(firstItem, secondItem)) {
              return false;
            }

            if (hasHorizontalSeparatorBetween(firstItem, secondItem)) {
              return false;
            }

            return true;
          }

          /**
 * Items created by flushStaleTableContentItemsCache() live at the end of
 * tableContentItems, so two neighbouring array entries are not necessarily
 * neighbours in the document. If such items are stacked in one column and the
 * line pitch is tight (gap < 1.25 * height), the "chain" pass glues them into
 * one multi-line cell.
 *
 * Two stacked flushed items are independent rows when BOTH of them have a
 * "row mate": a regular (not flushed), already finished text cell (hasEOT) on
 * the same baseline in another column, and the row mates of the two lines
 * overlap horizontally (i.e. they sit in the same column).
 *
 * Regular items are located before the flushed ones in the array, so their
 * hasEOT flags are already final when the chain pass reaches the flushed items.
 */
          function areStaleItemsOnSeparateRows(firstItem: any, secondItem: any): boolean {
            if (!firstItem?.isStaleFlush || !secondItem?.isStaleFlush) {
              return false;
            }

            const getRowMates = (item: any): any[] => {
              const baseline = item.transform[5];
              const itemHeight = Math.max(Math.abs(item.transform[3]) || item.height || 1, 1);
              const baselineTolerance = Math.max(itemHeight * 0.5, 1);
              const itemLeft = item.transform[4];
              const itemRight = itemLeft + (item.width || 0);

              return tableContentItems.filter((candidate: any) => {
                if (!candidate?.transform || candidate === item || candidate.imageName) {
                  return false;
                }
                if (candidate.isStaleFlush || candidate.hasEOT !== true) {
                  return false;
                }
                if (!candidate.str?.trim() || !isHorizontalText(candidate)) {
                  return false;
                }
                if (Math.abs(candidate.transform[5] - baseline) > baselineTolerance) {
                  return false;
                }

                // The mate must live in another column (to the left or to the right).
                const candidateLeft = candidate.transform[4];
                const candidateRight = candidateLeft + (candidate.width || 0);
                return (
                  candidateLeft >= itemRight - baselineTolerance ||
                  candidateRight <= itemLeft + baselineTolerance
                );
              });
            };

            const firstMates = getRowMates(firstItem);
            if (!firstMates.length) {
              return false;
            }
            const secondMates = getRowMates(secondItem);
            if (!secondMates.length) {
              return false;
            }

            const getRange = (item: any): [number, number] => {
              const left = item.transform[4];
              return [left, left + (item.width || 0)];
            };

            return firstMates.some(firstMate => {
              const [firstLeft, firstRight] = getRange(firstMate);
              return secondMates.some(secondMate => {
                const [secondLeft, secondRight] = getRange(secondMate);
                return Math.min(firstRight, secondRight) - Math.max(firstLeft, secondLeft) > 0;
              });
            });
          }

          // === Support for fully rotated (landscape, “sideways”) pages ===
          //
          // In agstat.pdf, the 90° rotation applied only to the column header text
          // (to fit into a narrow column)—the table body remained as regular
          // horizontal text. In rotated.pdf, the 90° rotation is applied to
          // the ENTIRE table—headers, body, and numbers—because the table
          // is physically wider than the page and the document’s author rotated it sideways.
          //
          // Instead of rewriting every function for constructing
          // grid, we “unrotate” the entire page geometry back to
          // its normal orientation BEFORE it enters the rest of the pipeline—
          // then all subsequent logic (which already works perfectly for
          // normal orientation) runs without any changes.

          function isRotatedTextItem(item) {
            const t = item?.transform;
            if (!t || t.length < 4) return false;
            return (
              Math.abs(t[0]) < 0.01 &&
              Math.abs(t[3]) < 0.01 &&
              (Math.abs(t[1]) > 0.01 || Math.abs(t[2]) > 0.01)
            );
          }

          /**
         * A pdf.js element can be considered a fragment pair only if it appears on the same line:
         * A match of tokens (periods, spaces, numbers) without this condition is not considered “the same text.”
         */
          function isOnSameTextLine(candidate: any, fragment: any): boolean {
            if (!candidate?.transform || !fragment?.transform) return true;
            if (isRotatedTextItem(candidate) || isRotatedTextItem(fragment)) return true;

            const tolerance = Math.max(Math.max(candidate.height || 0, fragment.height || 0) * 0.75, 1);
            return Math.abs(candidate.transform[5] - fragment.transform[5]) <= tolerance;
          }

          function detectGlobalPageRotation() {
            const realTextItems = tableContentItems.filter(
              item => item && typeof item.str === 'string' && item.str.trim()
            );

            if (realTextItems.length < 5) return null;

            const rotatedItems = realTextItems.filter(isRotatedTextItem);

            if (rotatedItems.length < realTextItems.length * 0.9) {
              // A standard page where only part of the text is rotated (such as
              // the headings in agstat.pdf)—a global rotation isn't needed here.
              return null;
            }

            // The sign b (transform[1]) determines the direction of rotation:
            // [0, +s, -s, 0, ...] — a +90° rotation (counterclockwise),
            // [0, -s, +s, 0, ...] — a -90° rotation (clockwise).
            let positiveCount = 0;
            let negativeCount = 0;
            for (const item of rotatedItems) {
              if (item.transform[1] > 0) positiveCount++;
              else if (item.transform[1] < 0) negativeCount++;
            }

            const direction = positiveCount >= negativeCount ? 1 : -1;

            return direction;
          }

          function isPlainHorizontalText(item: any): boolean {
            return (
              !!item?.transform &&
              !item.imageName &&
              (item.str || '').trim().length > 0 &&
              isHorizontalText(item) &&
              !isRotatedText(item)
            );
          }

          /** A stray space between fragments: it has no geometry that could decide anything. */
          function isBlankText(item: any): boolean {
            return !!item?.transform && !item.imageName && typeof item.str === 'string' && item.str.trim().length === 0;
          }

          function getLastNonBlankBefore(index: number): any {
            for (let position = index - 1; position >= 0; position--) {
              if (!isBlankText(tableContentItems[position])) {
                return tableContentItems[position];
              }
            }

            return null;
          }

          function getTextBox(item: any): TextBox {
            const transform = item.transform;
            const h = Math.abs(transform[3]) || item.height || 1;

            return {
              left: transform[4],
              right: transform[4] + (item.width || 0),
              bottom: transform[5],
              top: transform[5] + h,
              h,
            };
          }

          /**
           * Same criteria as the superscript lookup of extractTableData (keep them in sync):
           * a smaller fragment, raised above the baseline of the host and standing right at its end.
           */
          function isSuperscriptOf(candidate: any, host: any, normalHeight: number): boolean {
            const candidateBox = getTextBox(candidate);
            const hostBox = getTextBox(host);
            const raised = candidateBox.bottom - hostBox.bottom;

            return (
              candidateBox.h < normalHeight * 0.75 &&
              hostBox.h >= candidateBox.h * 1.25 &&
              raised > 0.5 &&
              raised <= hostBox.h * 0.7 &&
              Math.abs(candidateBox.left - getItemRight(host)) <= Math.max(candidateBox.h * 0.75, 1)
            );
          }

          /**
           * A superscript ("st" of "1st") must be a fragment of its own: it is neither glued to the
           * text before it with a space nor followed by a line break, and the table stage attaches it
           * to its host as <sup>. When the main pass merged it into the cell of its host, it is cut
           * out with a boundary on both sides. A superscript that is already separated is left alone.
           */
          function isolateSuperscriptItems(): void {
            const normalHeight =
              +findMod(tableContentItems.filter(isPlainHorizontalText).map((item: any) => getTextBox(item).h)) || 0;

            if (!(normalHeight > 0)) {
              return;
            }

            let hostIndex = -1;

            for (let index = 0; index < tableContentItems.length; index++) {
              const item = tableContentItems[index];

              if (isBlankText(item)) {
                continue;
              }

              if (!isPlainHorizontalText(item)) {
                hostIndex = -1;
                continue;
              }

              if (hostIndex >= 0 && isSuperscriptOf(item, tableContentItems[hostIndex], normalHeight)) {
                // The host, the blank items after it and nothing else: they must still be one cell.
                const run = tableContentItems.slice(hostIndex, index);

                if (!run.some((fragment: any) => fragment.hasEOT)) {
                  run[run.length - 1].hasEOT = true;
                  item.hasEOT = true;
                  DEBUG_LOG && console.error('[SUPERSCRIPT ISOLATED]', { text: String(item.str).trim() });
                }
              }

              hostIndex = index;
            }
          }

          /**
           * Line breaks between fragments are decided while the page is still in its
           * unrotated frame, where words of one visual line are stacked along the glyph
           * axis and look like separate lines. The decision is usually stored on the empty
           * spacer fragments between words (hasEOL); the watermark step later turns it into
           * a "\n" on the preceding word. After the global rotation the real geometry is
           * known: if the words around such a break lie on the same baseline inside one
           * cell, the break is dropped and the words are joined with a normal space.
           */
          function restoreSameLineFragments(items: any[]): void {
            const hasTrailingLineBreakGlyph = (item: any): boolean => {
              const lastGlyph = item?.chars?.[item.chars.length - 1];
              return !!lastGlyph && typeof lastGlyph === 'object' && !!lastGlyph.isLineBreak;
            };

            const carriesLineBreak = (item: any): boolean =>
              !!item?.hasEOL || hasTrailingLineBreakGlyph(item);

            const dropLineBreak = (item: any): void => {
              if (hasTrailingLineBreakGlyph(item)) {
                removeLineBreak(item);
              }
              item.hasEOL = false;
            };

            // Words of one line are separated by a word space (a quarter of the text height, a little more in
            // justified text). A gap of several text heights is a column gap: the fragments belong to different cells.
            const MAX_WORD_GAP_RATIO = 1;

            let joined = 0;
            let skippedByCellBoundary = 0;
            let skippedByGeometry = 0;
            let skippedByGap = 0;

            for (let index = 0; index < items.length - 1; index++) {
              const source = items[index];
              const isSpacer = isBlankText(source);

              if (!carriesLineBreak(source) || (!isSpacer && !isPlainHorizontalText(source))) {
                continue;
              }

              // The words the break sits between: the source itself (or the closest text
              // fragment before a spacer) and the closest text fragment after it.
              let previousIndex = index;
              while (previousIndex >= 0 && isBlankText(items[previousIndex])) {
                previousIndex--;
              }

              let nextIndex = index + 1;
              while (nextIndex < items.length && isBlankText(items[nextIndex])) {
                nextIndex++;
              }

              const previous = items[previousIndex];
              const next = items[nextIndex];

              if (!isPlainHorizontalText(previous) || !isPlainHorizontalText(next)) {
                continue;
              }

              // A fragment or spacer that closes a cell (hasEOT) means the neighbour
              // belongs to another cell: the break there is not ours to remove.
              const spacers = items.slice(previousIndex + 1, nextIndex);

              if (previous.hasEOT || spacers.some((spacer: any) => spacer.hasEOT)) {
                skippedByCellBoundary++;
                continue;
              }

              const textHeight = Math.max(Math.abs(previous.transform[3]) || previous.height || 1, 1);
              const isSameLine =
                isSameBaseline(previous, next, textHeight) && next.transform[4] >= previous.transform[4];

              if (!isSameLine) {
                skippedByGeometry++;
                continue;
              }

              if (carriesLineBreak(previous)) {
                dropLineBreak(previous);
              }
              spacers.forEach(dropLineBreak);

              // The spacers are removed later, so the word space has to be explicit.
              const gap = next.transform[4] - getItemRight(previous);

              if (gap > textHeight * MAX_WORD_GAP_RATIO) {
                skippedByGap++;
                continue;
              }

              // if (carriesLineBreak(previous)) {
              //   dropLineBreak(previous);
              // }
              // spacers.forEach(dropLineBreak);

              // The break stood between two separate words, so it is replaced by exactly one
              // word space. The measured gap is not used: the right edge of a fragment includes
              // its trailing spacing, which makes a touching pair look overlapped.
              // The spacers are removed later, so the word space has to be explicit.
              const endsWithSpace = /\s$/.test(String(previous.str || ''));
              const startsWithSpace = /^\s/.test(String(next.str || ''));

              if (!endsWithSpace && !startsWithSpace) {//old: gap >= Math.max(textHeight * 0.15, 0.5) && !endsWithSpace && !startsWithSpace
                updateChars({ item: next, spaceNeeded: true, lineBreakNeeded: false });
              }

              joined++;
            }

            DEBUG_LOG &&
              console.error('[SAME-LINE FRAGMENTS]', { joined, skippedByCellBoundary, skippedByGeometry });
          }

          const globalRotationDirection = detectGlobalPageRotation();

          if (globalRotationDirection) {
            // direction === 1  → the content is rotated by +90°; rotate it by -90°: (x,y) → (y,-x)
            // direction === -1 → the content is rotated by -90°; rotate it by +90°: (x,y) → (-y,x)
            const rotatePoint = (x, y) =>
              globalRotationDirection === 1 ? [y, -x] : [-y, x];

            // Calculate the bounding box AFTER rotation (but before translation), so that we can then
            // translate everything into the usual positive coordinate range of the page.
            let minX = Infinity, minY = Infinity;
            const allRawPoints = [];

            for (const e of edges) {
              allRawPoints.push([e.x, e.y], [e.x + e.width, e.y + e.height]);
            }
            for (const r of rectangles) {
              allRawPoints.push([r.x, r.y], [r.x + r.width, r.y + r.height]);
            }
            for (const item of tableContentItems) {
              if (!item?.transform) continue;
              allRawPoints.push([item.transform[4], item.transform[5]]);

              for (const glyph of item.chars || []) {
                if (Number.isFinite(glyph?._pageX) && Number.isFinite(glyph?._pageY)) {
                  allRawPoints.push([glyph._pageX, glyph._pageY]);
                }
              }
            }

            for (const [x, y] of allRawPoints) {
              const [rx, ry] = rotatePoint(x, y);
              if (rx < minX) minX = rx;
              if (ry < minY) minY = ry;
            }

            const shiftX = Number.isFinite(minX) ? -minX : 0;
            const shiftY = Number.isFinite(minY) ? -minY : 0;

            function transformPoint(x, y) {
              const [rx, ry] = rotatePoint(x, y);
              return [rx + shiftX, ry + shiftY];
            }

            function transformRect(rect) {
              const [x1, y1] = transformPoint(rect.x, rect.y);
              const [x2, y2] = transformPoint(rect.x + rect.width, rect.y + rect.height);
              rect.x = Math.min(x1, x2);
              rect.y = Math.min(y1, y2);
              rect.width = Math.abs(x2 - x1);
              rect.height = Math.abs(y2 - y1);
            }

            edges.forEach(transformRect);
            rectangles.forEach(transformRect);

            for (const item of tableContentItems) {
              if (!item?.transform) continue;

              const [a, b, c, d, e, f] = item.transform;

              // Transform each character from its own source fragment. This matters
              // when one extractor item was merged from multiple PDF.js text operations.
              let firstGlyphPoint: [number, number] | undefined;

              for (const glyph of item.chars || []) {
                if (!Number.isFinite(glyph?._pageX) || !Number.isFinite(glyph?._pageY)) {
                  continue;
                }

                const [gx, gy] = transformPoint(glyph._pageX, glyph._pageY);
                glyph.x = gx;
                glyph.y = gy;

                if (!firstGlyphPoint && typeof glyph.unicode === 'string' && glyph.unicode.trim()) {
                  firstGlyphPoint = [gx, gy];
                }

                delete glyph._pageX;
                delete glyph._pageY;
              }

              let newA: number;
              let newB: number;
              let newC: number;
              let newD: number;

              if (globalRotationDirection === 1) {
                newA = b;
                newB = -a;
                newC = d;
                newD = -c;
              } else {
                newA = -b;
                newB = a;
                newC = -d;
                newD = c;
              }

              // Use the actual first glyph position, not the merged item's possibly
              // incorrect anchor (which may have come from a later fragment).
              const [newE, newF] = firstGlyphPoint || transformPoint(e, f);

              item.transform = [newA, newB, newC, newD, newE, newF];

              const positioned = (item.chars || []).filter((glyph: any) =>
                glyph &&
                typeof glyph === 'object' &&
                typeof glyph.unicode === 'string' &&
                glyph.unicode.trim() &&
                Number.isFinite(glyph.x) &&
                Number.isFinite(glyph.charWidth)
              );

              if (positioned.length) {
                const left = Math.min(...positioned.map((glyph: any) => glyph.x));
                const right = Math.max(...positioned.map((glyph: any) => glyph.x + (glyph.charWidth || 0)));
                item.width = Math.max(0, right - left);
                item.height = Math.max(item.height || 0, Math.hypot(newC, newD) || 0, 1);
              }
            }
          } else if (!globalRotationDirection) {
            for (const item of tableContentItems) {
              for (const glyph of item.chars || []) {
                if (glyph && typeof glyph === 'object') {
                  delete glyph._pageX;
                  delete glyph._pageY;
                }
              }
            }
          }

          tableContentItems = separateBorderlessColumns(tableContentItems);
          traceText('C: after separateBorderless');
          tableContentItems = splitItemsAtVerticalRules(tableContentItems);

          for (let index = 1; index < tableContentItems.length; index++) {
            const previousItem = tableContentItems[index - 1];
            const currentItem = tableContentItems[index];

            if (!previousItem || !currentItem) {
              continue;
            }

            // A blank item has no position worth judging: look at the visible fragment before it.
            const visibleItem = isBlankText(previousItem) ? getLastNonBlankBefore(index) || previousItem : previousItem;

            /*
            * A physical table separator has priority over any text-flow
            * heuristic. If it exists between two adjacent fragments,
            * they belong to different cells.
            */
            const hasSeparator =
              hasVerticalSeparatorBetween(visibleItem, currentItem) ||
              hasHorizontalSeparatorBetween(visibleItem, currentItem) ||
              hasFillBoundaryBetween(visibleItem, currentItem) ||
              hasRowBandBoundaryBetween(visibleItem, currentItem);


            if (hasSeparator) {
              previousItem.hasEOT = true;
              continue;
            }

            /*
             * Rotated fragments that belong to the same cell.
             */
            if (
              areInSameRotatedCell(
                previousItem,
                currentItem
              )
            ) {
              const lineDistance = getTextLineDistance(
                previousItem,
                currentItem
              );

              const previousHeight =
                Math.abs(previousItem?.transform?.[3]) ||
                previousItem?.height ||
                1;

              const currentHeight =
                Math.abs(currentItem?.transform?.[3]) ||
                currentItem?.height ||
                1;

              const lineTolerance = Math.max(Math.min(previousHeight, currentHeight) * 0.6, 2);

              // Previously, the decision on "whether a line break is needed BETWEEN previousItem and
              // currentItem" was stored in currentItem.hasEOL. However,
              // when concatenating text, extractCoordinates() checks hasEOL
              // of the PREVIOUS element (data[index-1].hasEOL), meaning
              // the line break was actually applied only to the NEXT
              // pair—the first line break in each multi-line cell
              // was lost, while the rest “shifted” one position and
              // appeared correct only because the line spacing
              // is almost the same everywhere. We’ll implement the solution where
              // extractCoordinates actually uses it.
              previousItem.hasEOT = false;
              previousItem.hasEOL = lineDistance > lineTolerance;

              continue;
            }

            if (areGlyphsTouchingOnSameLine(previousItem, currentItem)) {
              previousItem.hasEOT = false;
              previousItem.hasEOL = false;
              continue;
            }

            /*
             * Ordinary horizontal text belonging to the same cell.
             *
             * Overlapping X ranges without a physical separator mean
             * that the fragments are inside one cell, even if the old
             * EOT heuristic decided otherwise.
             */
            if (
              isHorizontalText(previousItem) &&
              isHorizontalText(currentItem) &&
              // A bare space stub (a trailing space from the previous
              // cell/column) — an extremely narrow fragment whose X position
              // may coincidentally align with the start of the NEXT line from
              // a completely different row in the table (as here: “West Bengal”
              // and “Bihar” in twotables_1.pdf—the Y difference is ~23pt, meaning
              // it’s an entirely different row, but the narrow space coincidentally overlaps
              // along the X axis). Any positive xOverlap was previously considered
              // sufficient proof that “this is a single cell”—for
              // real text, this is normal (its boundaries are stable), but
              // for a bare space, this is not a reliable signal at all. If
              // previousItem is just a space, we leave its hasEOT as
              // determined by the main, verified algorithm,
              // rather than redefining it here.
              (previousItem.str || '').trim().length > 0
            ) {
              const previousX = previousItem.transform?.[4] ?? 0;
              const previousRight = previousX + (previousItem.width || 0);
              const currentX = currentItem.transform?.[4] ?? 0;
              const currentRight = currentX + (currentItem.width || 0);
              const xOverlap = Math.min(previousRight, currentRight) - Math.max(previousX, currentX);

              const lineDistance = getTextLineDistance(previousItem, currentItem);
              const previousHeight = Math.abs(previousItem?.transform?.[3]) || previousItem?.height || 1;
              const currentHeight = Math.abs(currentItem?.transform?.[3]) || currentItem?.height || 1;
              const lineTolerance = Math.max(Math.min(previousHeight, currentHeight) * 0.6, 2);
              const isSameLine = lineDistance <= lineTolerance;

              // “Touching” at the edges (0.001 pt, float noise) does not constitute an overlap.
              const touchTolerance = Math.max(Math.min(previousHeight, currentHeight) * 0.1, 0.1);

              // A leader character cannot be the beginning or continuation
              // of a wrapped cell line—it always ends its own line.
              const isLeaderOnLineBreak =
                !isSameLine &&
                (isLeaderOnlyText(previousItem.str) || isLeaderOnlyText(currentItem.str));

              if (xOverlap > touchTolerance && !isLeaderOnLineBreak) {
                // For a pair on a SINGLE line, the overlap should be only
                // a slight “touch” (due to measurement error in the width
                // of the glyphs), not significant—otherwise it is almost certainly
                // simply two adjacent cells in different columns with a slightly
                // overestimated width (such as “8297 ” and “2161” in
                // rotated.pdf, an overlap of 14pt out of a 24–27pt width), rather than
                // a single logical unit broken into fragments. For a pair
                // on DIFFERENT lines (a true line break within
                // a single cell), a large overlap is normal: the column
                // must align horizontally between its own
                // wrapped lines, so we do not
                // apply this condition there.
                const narrowerWidth = Math.min(previousItem.width || 0, currentItem.width || 0);
                const overlapIsSubstantial = narrowerWidth > 0 && xOverlap > narrowerWidth * 0.3;

                if (isSameLine && overlapIsSubstantial) {
                  // Different adjacent cells—we'll leave `hasEOT` as determined
                  // by the main pipeline; we won't change it.
                } else {
                  previousItem.hasEOT = false;
                  previousItem.hasEOL = lineDistance > lineTolerance;
                }
              }
            }



          }

          if (globalRotationDirection) {
            restoreSameLineFragments(tableContentItems);
          }

          const tableContentItemsStr = stringifyPseudoJson(
            tableContentItems,
            {
              // 1. Property mapping
              keyMap: {
                index: 'i',
                str: 's',
                width: 'w',
                height: 'h',
                fillColor: 'fc',
                textColor: 'tc',
                fontName: 'fn',
                strokeColor: 'sc',
                transform: 't',
              },

              // 3. Value mapping by property path
              valueMap: {
                textColor: {
                  'rgb(255,255,255)': '#fff',
                  'rgb(0,0,0)': '#000',
                },

                fillColor: {
                  'rgb(255,255,255)': '#fff',
                  'rgb(0,0,0)': '#000',
                },
              },

              // 4. Quote only values of `str`
              quoteValues: new Set([
                'str',
              ]),

              // 5. Remove properties at any nesting depth
              exclude: new Set([
                'chars',
                'altStr',
                'dir',
              ]),

              // 6. Truncate decimal digits without rounding
              numberDigits: 3,
            }
          );

          // Geometric cell boundary for horizontal text.
          // Does not depend on drawn lines: two adjacent fragments cannot
          // be a single cell if the space between them on the same line is greater than
          // 1.5 times the font height, and the fragment on the new line does not have a horizontal
          // overlap with the already accumulated block, or if there is an empty space between them
          // greater than 1.25 times the font height.

          isolateSuperscriptItems();

          {
            const extendChain = (chain: TextBox, box: TextBox, maxHeight: number): TextBox => ({
              left: Math.min(chain.left, box.left),
              right: Math.max(chain.right, box.right),
              bottom: Math.min(chain.bottom, box.bottom),
              top: Math.max(chain.top, box.top),
              h: maxHeight,
            });

            // One line: the baselines differ by less than 0.6 of the smaller height
            // (this tolerance also keeps super- and subscripts on the line of their host).
            const isSameLine = (previousBox: TextBox, currentBox: TextBox): boolean =>
              Math.abs(currentBox.bottom - previousBox.bottom) <= Math.max(Math.min(previousBox.h, currentBox.h) * 0.6, 2);

            // The current fragment starts a lower line: it is below the previous one by more than
            // 0.6 of the larger height.
            const isNextLine = (previousBox: TextBox, currentBox: TextBox): boolean =>
              previousBox.bottom - currentBox.bottom > Math.max(previousBox.h, currentBox.h) * 0.6;

            const isSeparateCell = (
              previousItem: any,
              currentItem: any,
              previousBox: TextBox,
              currentBox: TextBox,
              chain: TextBox
            ): boolean => {
              const maxHeight = Math.max(previousBox.h, currentBox.h);

              if (isSameLine(previousBox, currentBox)) {
                const horizontalGap = Math.max(
                  0,
                  currentBox.left - previousBox.right,
                  previousBox.left - currentBox.right
                );
                // Spaces may be included in `str`, but not in `width`.
                // In this case, the geometric spacing is not empty.
                const hasInlineWhitespace = hasInlineWhitespaceBetween(previousItem, currentItem);

                return !hasInlineWhitespace && horizontalGap > maxHeight * 1.5;
              }

              const horizontalOverlap = Math.min(chain.right, currentBox.right) - Math.max(chain.left, currentBox.left);
              const verticalGap =
                currentBox.bottom >= chain.top
                  ? currentBox.bottom - chain.top
                  : currentBox.top <= chain.bottom
                    ? chain.bottom - currentBox.top
                    : 0;
              // A wide line in a clearly larger font above a smaller, narrower one is a title above a cell, not a wrapped line.
              const isTitleOverSmallerText =
                previousBox.h >= currentBox.h * 1.25 &&
                previousBox.right - previousBox.left > currentBox.right - currentBox.left;

              return (
                horizontalOverlap < 0 ||
                verticalGap > maxHeight * 1.25 ||
                isTitleOverSmallerText ||
                areStaleItemsOnSeparateRows(previousItem, currentItem)
              );
            };


            let chain: TextBox | null = null;// combined bounding box of fragments with the last boundary hasEOT

            // The last plain fragment before a run of blank items and the chain that ended on it.
            let bridge: { index: number; chain: TextBox } | null = null;

            for (let index = 1; index < tableContentItems.length; index++) {
              const previousItem = tableContentItems[index - 1];
              const currentItem = tableContentItems[index];

              if (isBlankText(currentItem)) {
                if (isPlainHorizontalText(previousItem)) {
                  bridge = { index: index - 1, chain: chain || getTextBox(previousItem) };
                }

                chain = null;
                continue;
              }

              if (!isPlainHorizontalText(currentItem)) {
                bridge = null;
                chain = null;
                continue;
              }

              if (isBlankText(previousItem)) {
                // The pair "fragment, blank items, fragment" is judged by the same geometry as a direct pair.
                if (bridge) {
                  const run = tableContentItems.slice(bridge.index, index);
                  const anchorItem = run[0];

                  if (!run.some((item: any) => item.hasEOT)) {
                    const anchorBox = getTextBox(anchorItem);
                    const currentBox = getTextBox(currentItem);

                    if (isSeparateCell(anchorItem, currentItem, anchorBox, currentBox, bridge.chain)) {
                      previousItem.hasEOT = true;
                      DEBUG_LOG &&
                        console.error('[BLANK-BRIDGED CELL SPLIT]', {
                          before: String(anchorItem.str).trim(),
                          after: String(currentItem.str).trim(),
                        });
                    } else if (isNextLine(anchorBox, currentBox) && !run.some((item: any) => item.hasEOL)) {
                      previousItem.hasEOL = true;
                      DEBUG_LOG &&
                        console.error('[LINE BREAK BETWEEN FRAGMENTS]', {
                          before: String(anchorItem.str).trim(),
                          after: String(currentItem.str).trim(),
                        });
                    }
                  }
                }

                bridge = null;
                chain = null;
                continue;
              }

              if (!isPlainHorizontalText(previousItem)) {
                bridge = null;
                chain = null;
                continue;
              }

              bridge = null;

              const previousBox = getTextBox(previousItem);
              const currentBox = getTextBox(currentItem);

              if (previousItem.hasEOT) {
                chain = { ...currentBox };
                continue;
              }

              if (!chain) {
                chain = { ...previousBox };
              }

              if (isSeparateCell(previousItem, currentItem, previousBox, currentBox, chain)) {
                previousItem.hasEOT = true;
                chain = { ...currentBox };
                continue;
              }

              // Fragments of one cell on different lines must not be glued into one line,
              // whatever their fonts are.
              if (isNextLine(previousBox, currentBox) && !previousItem.hasEOL) {
                previousItem.hasEOL = true;
                DEBUG_LOG &&
                  console.error('[LINE BREAK BETWEEN FRAGMENTS]', {
                    before: String(previousItem.str).trim(),
                    after: String(currentItem.str).trim(),
                  });
              }

              chain = extendChain(chain, currentBox, Math.max(previousBox.h, currentBox.h));
            }
          }


          function getSymbolsBetween(relatedStr: string, prevStr: string, curStr: string): string | null {
            if (!relatedStr || !prevStr || !curStr) {
              return null;
            }

            const prevIndex = relatedStr.indexOf(prevStr);

            if (prevIndex === -1) {
              return null;
            }

            const prevEnd = prevIndex + prevStr.length;
            // Spaces at the boundaries of a preliminary fragment are not
            // necessarily present in the related text item.
            const curContent = curStr.trim();

            if (!curContent) {
              return null;
            }

            const curIndex = relatedStr.indexOf(curContent, prevEnd);

            if (curIndex === -1) {
              return null;
            }

            return relatedStr.slice(prevEnd, curIndex);
          }

          /**
           * Joins text fragments cut from one PDF.js text item. A word space is inserted
           * unless the PDF.js text proves that the fragments were adjacent, otherwise
           * "10/10/201" + "2" turns into "10/10/201 2". Without a source text the previous
           * behaviour (always a space) is kept.
           */
          function joinFragmentTexts(parts: string[], sourceText?: string): string {
            return parts
              .filter((part) => part.trim().length)
              .reduce((joined, part, index, textParts) => {
                if (index === 0) {
                  return part;
                }

                const between = getSymbolsBetween(sourceText || '', textParts[index - 1], part);

                return `${joined}${between === '' ? '' : ' '}${part}`;
              }, '');
          }

          function updateChars(options) {
            let { item, lineBreakNeeded, spaceNeeded, fontSpaceWidth } = options;
            if (!item) return;
            lineBreakNeeded = item['chars']?.[item['chars'].length - 1]?.isLineBreak ? false : lineBreakNeeded;
            item['chars'] = [
              ...(spaceNeeded ? [
                {
                  originalCharCode: 32,
                  fontChar: " ",
                  unicode: " ",
                  accent: null,
                  width: fontSpaceWidth || ((findMod(item['chars'].reduce((prev, cur) => {
                    if (cur.width) {
                      prev.push(cur?.width);
                    }
                    return prev;
                  }, [])) || 0) / 2),
                  isSpace: true,
                  isInFont: true,
                  isLineBreak: false,
                },
                ...(item['chars'] || [])
              ] : (item['chars'] || [])),
              ...(lineBreakNeeded ? [
                {
                  originalCharCode: 10,
                  fontChar: "\n",
                  unicode: "\n",
                  accent: null,
                  width: 0,
                  isSpace: false,
                  isInFont: true,
                  isLineBreak: true,
                }
              ] : [])
            ];

            item['str'] = (spaceNeeded ? ' ' : '') + (item['str'] || '') + (lineBreakNeeded ? "\n" : '');
          }

          function removeLineBreak(lastItem) {
            if (lastItem) {
              if (lastItem?.['chars']?.length) {
                if (
                  lastItem['chars'][lastItem['chars'].length - 1]?.isLineBreak &&
                  (lastItem['templateStr'] ? lastItem['templateStr'][lastItem['templateStr'].length - 1] == '\n' : true)
                ) {//remove unnecessary line break in the texts
                  lastItem['chars'].splice(-1);
                  lastItem['str'] = lastItem['str'] ? lastItem['str'].substring(0, lastItem['str'].length - 1) : '';
                  if (lastItem['templateStr']) {
                    lastItem['templateStr'] = lastItem['templateStr']?.substring(0, lastItem['templateStr'].length - 1) || '';
                  }
                  return true;
                }
              }
            }
            return false;
          }

          // Columns without lines. We consider the start of a cell to be the column boundary if it is located at the same x
          // in at least 6 rows and almost no text crosses this x. Elements are split exactly there,
          // and adjacent elements on the same row are assigned hasEOT = true if the second one starts at that x.
          function separateBorderlessColumns(items: any[]): any[] {
            const MIN_ROWS = 6;
            const MIN_RATIO = 0.7;           // proportion of lines in which the column is intact
            const START_TOLERANCE = 0.6;     // x-axis drift between lines (≈0.0085 per line)
            const BASELINE_TOLERANCE = 0.6;
            const MIN_INNER_GAP_EM = 0.15;   // gap without spaces inside an element
            const MIN_SPACE_RUN = 2;         // two or more consecutive spaces also mark the start of a cell
            const MAX_ITEMS = 6000;
            const ROW_TOLERANCE = 1.5;
            const MAX_CANDIDATES = 3000;
            const ROW_PAD_PITCHES = 0.5;
            // An item that holds several cells starts on the column grid itself. A phrase that merely has one word
            // on a column start (a title above the table) is not a row of cells and is not cut.
            const MIN_ALIGNED_CELLS = 2;
            pageColumnBorders = [];

            if (!items?.length || items.length > MAX_ITEMS) {
              return items;
            }

            const analyse = (item: any) => {
              if (!item?.transform || item.imageName || !Array.isArray(item.chars)) return null;

              const [a, b] = item.transform;
              // This pass runs after global page rotation. Leave separately rotated
              // text alone; it must not influence the horizontal table-column model.
              if (!(a > 0) || Math.abs(b) > Math.abs(a) * 0.2) return null;

              const glyphs = item.chars
                .map((glyph: any, sourceIndex: number) => ({ glyph, sourceIndex }))
                .filter(({ glyph }: any) =>
                  glyph &&
                  typeof glyph === 'object' &&
                  typeof glyph.unicode === 'string' &&
                  Number.isFinite(glyph.x)
                )
                .map((ref: any, glyphIndex: number) => ({ ...ref, glyphIndex }));

              if (!glyphs.some(({ glyph }: any) => glyph.unicode.trim())) return null;

              const em = Math.max(Math.hypot(a, b), item.height || 0, 1);
              const lines: any[] = [];

              for (const ref of glyphs) {
                const y = Number.isFinite(ref.glyph.y) ? ref.glyph.y : item.transform[5];
                let line = lines[lines.length - 1];

                if (!line || Math.abs(y - line.baseline) > BASELINE_TOLERANCE) {
                  line = { baseline: y, refs: [], left: Infinity, right: -Infinity, innerStarts: [] };
                  lines.push(line);
                }

                line.refs.push(ref);
              }

              const innerStarts: any[] = [];

              for (const line of lines) {
                let previous: any = null;
                let spaceCount = 0;
                let spaceWidth = 0;
                let firstTextRef: any;

                for (const ref of line.refs) {
                  const glyph = ref.glyph;
                  const value = glyph.unicode;

                  if (glyph.isLineBreak || value === '\n') {
                    previous = null;
                    spaceCount = 0;
                    spaceWidth = 0;
                    continue;
                  }

                  if (!value.trim()) {
                    if (previous) {
                      spaceCount++;
                      spaceWidth += Math.abs(glyph.charWidth || 0);
                    }
                    continue;
                  }

                  if (!firstTextRef) firstTextRef = ref;
                  line.left = Math.min(line.left, glyph.x);
                  line.right = Math.max(line.right, glyph.x + (glyph.charWidth || em * 0.5));

                  if (previous) {
                    const gap = glyph.x - (previous.glyph.x + (previous.glyph.charWidth || em * 0.5));
                    const gapWithoutSpaces = spaceCount === 0 && gap >= em * MIN_INNER_GAP_EM;
                    // 0.45 em deliberately covers the ~4.24 pt two-space gap in m27
                    // (0.5 em was 4.26 pt and missed it by about 0.02 pt).
                    const gapBySpaces = spaceCount >= MIN_SPACE_RUN && spaceWidth >= Math.max(em * 0.45, 2);

                    if (gapWithoutSpaces || gapBySpaces) {
                      // The space between two leader glyphs (dot ... dot) represents the rhythm of the leader itself,
                      // not the column boundary. The “last dot → number” boundary remains.
                      const isInsideLeaderRun = isLeaderGlyph(glyph) && isLeaderGlyph(previous.glyph);

                      if (!isInsideLeaderRun) {
                        const boundary = { glyphIndex: ref.glyphIndex, sourceIndex: ref.sourceIndex, x: glyph.x, y: line.baseline };
                        line.innerStarts.push(boundary);
                        innerStarts.push(boundary);
                      }
                    }
                  }

                  previous = ref;
                  spaceCount = 0;
                  spaceWidth = 0;
                }

                if (firstTextRef) {
                  line.startGlyphIndex = firstTextRef.glyphIndex;
                  line.startSourceIndex = firstTextRef.sourceIndex;
                  line.left = Math.min(line.left, firstTextRef.glyph.x);
                }
              }

              return {
                item,
                glyphs,
                lines: lines.filter((line: any) => Number.isFinite(line.left) && Number.isFinite(line.right)),
                innerStarts,
                em,
              };
            };

            const runs: any[] = items.map(analyse);
            const valid = runs.filter(Boolean);
            if (!valid.length) return items;

            const baselines = [...new Set<number>(valid.flatMap((info: any) =>
              info.lines.map((line: any) => line.baseline)
            ))].sort((a, b) => a - b);

            const rowOf = new Map<number, number>();
            let rowId = -1;
            let rowStart = -Infinity;
            for (const baseline of baselines) {
              if (baseline - rowStart > ROW_TOLERANCE) {
                rowId++;
                rowStart = baseline;
              }
              rowOf.set(baseline, rowId);
            }

            const candidates: Array<{ x: number; row: number; y: number }> = [];
            for (const info of valid) {
              for (const line of info.lines) {
                const row = rowOf.get(line.baseline);
                if (row === undefined) continue;
                candidates.push({ x: line.left, row, y: line.baseline });
                for (const boundary of line.innerStarts) {
                  candidates.push({ x: boundary.x, row, y: boundary.y });
                }
              }
            }

            if (!candidates.length || candidates.length > MAX_CANDIDATES) return items;
            candidates.sort((a, b) => a.x - b.x);

            const clusters: Array<{ xs: number[]; rows: Set<number>; ys: number[] }> = [];
            for (const candidate of candidates) {
              const last = clusters[clusters.length - 1];
              if (last && candidate.x - last.xs[0] <= START_TOLERANCE) {
                last.xs.push(candidate.x);
                last.rows.add(candidate.row);
                last.ys.push(candidate.y);
              } else {
                clusters.push({ xs: [candidate.x], rows: new Set([candidate.row]), ys: [candidate.y] });
              }
            }

            const starts: Array<{ x: number; yFrom: number; yTo: number; yPad: number }> = [];
            for (const cluster of clusters) {
              if (cluster.rows.size < MIN_ROWS) continue;
              const xs = [...cluster.xs].sort((a, b) => a - b);
              const center = xs[Math.floor(xs.length / 2)];
              const crossingRows = new Set<number>();

              for (const info of valid) {
                for (const line of info.lines) {
                  const row = rowOf.get(line.baseline);
                  if (row === undefined) continue;

                  const startsHere =
                    Math.abs(line.left - center) <= START_TOLERANCE ||
                    line.innerStarts.some((boundary: any) => Math.abs(boundary.x - center) <= START_TOLERANCE);
                  const crosses = line.left < center - START_TOLERANCE && line.right > center + START_TOLERANCE;

                  if (crosses && !startsHere) crossingRows.add(row);
                }
              }

              // A row with a confirmed start is not also counted as a conflicting row.
              const conflictingRows = [...crossingRows].filter(row => !cluster.rows.has(row));
              const ratio = cluster.rows.size / Math.max(cluster.rows.size + conflictingRows.length, 1);

              if (ratio >= MIN_RATIO) {
                const yFrom = Math.min(...cluster.ys);
                const yTo = Math.max(...cluster.ys);
                const rowPitch = (yTo - yFrom) / Math.max(cluster.rows.size - 1, 1);

                starts.push({ x: center, yFrom, yTo, yPad: rowPitch * ROW_PAD_PITCHES });
              }
            }

            starts.sort((a, b) => a.x - b.x);
            if (!starts.length) return items;

            // A column start is set by the rows that share it, so it holds only next to those rows:
            // a title that happens to begin at the same x far above them is not a cell of that column.
            const findColumnStart = (x: number) => {
              return starts.find((start) => Math.abs(start.x - x) <= START_TOLERANCE)
            };
            const isColumnStart = (x: number) => !!findColumnStart(x);
            //  const isColumnStart = (x: number, y?: number): boolean =>
            //   starts.some(
            //     (start) =>
            //       Math.abs(start.x - x) <= START_TOLERANCE &&
            //       (!Number.isFinite(y) || (y! >= start.yFrom - start.yPad && y! <= start.yTo + start.yPad))
            //   );


            const result: any[] = [];
            for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
              const item = items[itemIndex];
              const info = runs[itemIndex];
              if (!info) {
                result.push(item);
                continue;
              }

              const cutMap = new Map<number, number>();// sourceIndex -> geometric X
              for (const boundary of info.innerStarts) {
                if (isColumnStart(boundary.x)) {
                  cutMap.set(boundary.sourceIndex, boundary.x);
                }
              }

              // A word that starts exactly on a column start right after ONE space ("... GRILL 19 INC").
              // No gap is wide enough to be recorded in innerStarts, yet the text visibly continues in
              // the next column. The cut is made only when the column start is already confirmed by
              // other rows (isColumnStart) and the glyph before the space is a visible one.
              const isVisibleRef = (ref: any) => !!ref.glyph.unicode.trim();

              const lineOfGlyph = new Map<number, any>();
              info.lines.forEach((line: any) => line.refs.forEach((ref: any) => lineOfGlyph.set(ref.glyphIndex, line)));

              // The word boundary the second loop cuts at: a visible glyph after spaces, standing on a column start.
              const isColumnStartAfterSpace = (current: any, space: any, before: any): boolean => {
                if (!current || !space || !before) return false;
                if (!isVisibleRef(current) || isVisibleRef(space) || !isVisibleRef(before)) return false;
                if (space.glyph.isLineBreak || space.glyph.unicode === '\n') return false;
                if (!isColumnStart(current.glyph.x)) return false;
                if (
                  Number.isFinite(current.glyph.y) &&
                  Number.isFinite(before.glyph.y) &&
                  Math.abs(current.glyph.y - before.glyph.y) > BASELINE_TOLERANCE
                ) {
                  return false;
                }
                if (isLeaderGlyph(current.glyph) && isLeaderGlyph(before.glyph)) return false;
                return true;
              };

              // Everything on the line that sits on a column start: gap boundaries and word boundaries alike.
              const getAlignedCuts = (line: any): Map<number, number> => {
                const cuts = new Map<number, number>();

                line.innerStarts.forEach((boundary: any) => {
                  if (isColumnStart(boundary.x)) cuts.set(boundary.sourceIndex, boundary.x);
                });

                for (let refIndex = 2; refIndex < line.refs.length; refIndex++) {
                  const current = line.refs[refIndex];

                  if (isColumnStartAfterSpace(current, line.refs[refIndex - 1], line.refs[refIndex - 2])) {
                    cuts.set(current.sourceIndex, current.glyph.x);
                  }
                }

                return cuts;
              };

              // A line is a row of the grid when it starts on a column start, holds several aligned cells, or lies inside
              // the vertical extent of the column it is aligned with (a row in the middle of the table).
              const gridRowCache = new Map<any, boolean>();
              const isGridRow = (line: any): boolean => {
                let result = gridRowCache.get(line);

                if (result === undefined) {
                  const cuts = getAlignedCuts(line);

                  result =
                    isColumnStart(line.left) ||
                    cuts.size >= MIN_ALIGNED_CELLS ||
                    [...cuts.values()].some((x) => {
                      const start = findColumnStart(x);

                      return (
                        !!start &&
                        line.baseline >= start.yFrom - ROW_TOLERANCE &&
                        line.baseline <= start.yTo + ROW_TOLERANCE
                      );
                    });

                  gridRowCache.set(line, result);
                }

                return result;
              };

              for (let glyphIndex = 2; glyphIndex < info.glyphs.length; glyphIndex++) {
                const current = info.glyphs[glyphIndex];

                if (!isColumnStartAfterSpace(current, info.glyphs[glyphIndex - 1], info.glyphs[glyphIndex - 2])) {
                  continue;
                }

                const line = lineOfGlyph.get(current.glyphIndex);

                if (line && !isGridRow(line)) {
                  continue;
                }

                cutMap.set(current.sourceIndex, current.glyph.x);
              }

              // A source text item can encode different cells separated by a PDF line move.
              // Split at a repeated column start when the next visual line starts in another column;
              // do not split ordinary multiline cell content whose lines start at the same X.
              for (let lineIndex = 1; lineIndex < info.lines.length; lineIndex++) {
                const line = info.lines[lineIndex];
                const previousLine = info.lines[lineIndex - 1];
                if (
                  line.startGlyphIndex > 0 &&
                  isColumnStart(line.left) &&
                  Math.abs(line.left - previousLine.left) > START_TOLERANCE
                ) {
                  const ref = info.glyphs[line.startGlyphIndex];
                  if (ref) cutMap.set(ref.sourceIndex, line.left);
                }
              }

              const cuts = [...cutMap.keys()].filter(index => index > 0 && index < item.chars.length).sort((a, b) => a - b);
              const uniqueCuts = cuts.filter((cut, index) => index === 0 || cut !== cuts[index - 1]);
              if (!uniqueCuts.length) {
                result.push(item);
                continue;
              }

              const pieceStarts = [0, ...uniqueCuts];
              const pieceEnds = [...uniqueCuts, item.chars.length];

              for (let pieceIndex = 0; pieceIndex < pieceStarts.length; pieceIndex++) {
                const isFirst = pieceIndex === 0;
                const isLast = pieceIndex === pieceStarts.length - 1;
                let chars = item.chars.slice(pieceStarts[pieceIndex], pieceEnds[pieceIndex]);

                while (!isFirst && chars.length && typeof chars[0]?.unicode === 'string' && !chars[0].unicode.trim()) {
                  chars = chars.slice(1);
                }
                while (!isLast && chars.length && typeof chars[chars.length - 1]?.unicode === 'string' && !chars[chars.length - 1].unicode.trim()) {
                  chars = chars.slice(0, -1);
                }
                while (!isLast && chars.length && chars[chars.length - 1]?.isLineBreak) {
                  chars = chars.slice(0, -1);
                }

                const solid = chars.filter((glyph: any) =>
                  glyph && typeof glyph === 'object' &&
                  typeof glyph.unicode === 'string' && glyph.unicode.trim() &&
                  Number.isFinite(glyph.x) && Number.isFinite(glyph.y)
                );
                if (!solid.length) continue;

                const first = solid[0];
                const left = Math.min(...solid.map((glyph: any) => glyph.x));
                const right = Math.max(...solid.map((glyph: any) => glyph.x + (glyph.charWidth || 0)));
                const str = chars.map((glyph: any) =>
                  typeof glyph === 'object' ? glyph.unicode || '' : ''
                ).join('');

                result.push({
                  ...item,
                  chars,
                  str,
                  width: Math.max(0, right - left),
                  transform: [item.transform[0], item.transform[1], item.transform[2], item.transform[3], first.x, first.y],
                  hasEOT: isLast ? item.hasEOT : true,
                  hasEOL: isLast ? item.hasEOL : false,
                });
              }
            }

            const getExtent = (item: any) => {
              const solid = (item.chars || []).filter((glyph: any) =>
                glyph && typeof glyph === 'object' &&
                typeof glyph.unicode === 'string' && glyph.unicode.trim() &&
                Number.isFinite(glyph.x) && Number.isFinite(glyph.charWidth)
              );
              if (!solid.length) {
                return item.transform
                  ? { left: item.transform[4], right: item.transform[4] + (item.width || 0) }
                  : null;
              }
              return {
                left: Math.min(...solid.map((glyph: any) => glyph.x)),
                right: Math.max(...solid.map((glyph: any) => glyph.x + (glyph.charWidth || 0))),
              };
            };

            for (let i = 1; i < result.length; i++) {
              const previous = result[i - 1];
              const current = result[i];
              if (!previous?.transform || !current?.transform || previous.hasEOT) continue;

              const previousExtent = getExtent(previous);
              const currentExtent = getExtent(current);
              if (!previousExtent || !currentExtent) continue;

              const sameLine = Math.abs(previous.transform[5] - current.transform[5]) <= BASELINE_TOLERANCE;
              if (
                sameLine &&
                previousExtent.right <= currentExtent.left + START_TOLERANCE &&
                isColumnStart(currentExtent.left)
              ) {
                previous.hasEOT = true;
              }
            }

            const sortedStarts = [...starts].sort((a, b) => a.x - b.x);
            const extents = result.map(getExtent);

            pageColumnBorders = sortedStarts
              .map((start, index) => {
                const previousStart = index > 0 ? sortedStarts[index - 1].x : -Infinity;
                let previousRight = -Infinity;

                extents.forEach(extent => {
                  if (!extent) {
                    return;
                  }
                  if (!(extent.left < start.x - START_TOLERANCE && extent.right <= start.x + START_TOLERANCE)) {
                    return;
                  }
                  // Text of the previous column. A header is usually centred over its column, so it may begin
                  // LEFT of the column start (the data below) and still end inside the column: it belongs here too.
                  const startsInColumn = extent.left >= previousStart - START_TOLERANCE;
                  const endsInColumn = extent.right > previousStart + START_TOLERANCE;
                  if (startsInColumn || endsInColumn) {
                    previousRight = Math.max(previousRight, extent.right);
                  }
                });

                const limit = start.x - 0.3;
                return {
                  x: Number.isFinite(previousRight) ? Math.min(limit, previousRight + 0.3) : limit,
                  hasContentOnTheLeft: Number.isFinite(previousRight),
                  yFrom: start.yFrom,
                  yTo: start.yTo,
                };
              })
              // Nothing lies left of the first column start: the table edge is its border, not a column boundary.
              .filter((border, index) => index > 0 || border.hasContentOnTheLeft)
              .map(({ x, yFrom, yTo }) => ({ x, yFrom, yTo }));
            return result;
          }

          function splitItemsAtVerticalRules(items: any[]): any[] {
            const bandRectangles = rectangles.filter(
              (rect: any) => rect?.fillColor && isVisibleVector(rect) && rect.width > 0 && rect.height > 0,
            );
            const rules = edges.filter(
              (edge: any) =>
                [edge.x, edge.y, edge.width, edge.height].every(Number.isFinite) &&
                isVisibleVector(edge) &&
                edge.width < lineMaxWidth * 2 &&
                edge.height > lineMaxWidth &&
                !isFillBandRemnant(edge, bandRectangles),
            );
            if (!rules.length) {
              return items;
            }

            const isWhitespaceGlyph = (glyph: any): boolean =>
              !!glyph && typeof glyph === 'object' && typeof glyph.unicode === 'string' && !glyph.unicode.trim();

            const isVisibleGlyph = (glyph: any): boolean =>
              !!glyph &&
              typeof glyph === 'object' &&
              typeof glyph.unicode === 'string' &&
              glyph.unicode.trim().length > 0 &&
              Number.isFinite(glyph.x) &&
              Number.isFinite(glyph.charWidth);

            /** Indexes of the glyphs that start a new cell: a rule passes strictly between them and the previous glyph. */
            const findCutIndexes = (item: any): number[] => {
              const cuts: number[] = [];
              const height = Math.max(Math.abs(item.transform[3]) || item.height || 1, 1);
              const baselineTolerance = Math.max(height * 0.15, 0.3);
              let previous: any = null;

              item.chars.forEach((glyph: any, index: number) => {
                if (!isVisibleGlyph(glyph)) {
                  return;
                }
                const isSameLine =
                  !!previous &&
                  Number.isFinite(previous.y) &&
                  Number.isFinite(glyph.y) &&
                  Math.abs(previous.y - glyph.y) <= baselineTolerance;

                if (isSameLine) {
                  const gapLeft = previous.x + previous.charWidth;
                  const gapRight = glyph.x;
                  const isCrossedByRule = rules.some((rule: any) => {
                    const center = rule.x + rule.width / 2;
                    return (
                      center > gapLeft &&
                      center < gapRight &&
                      glyph.y >= rule.y - lineMaxWidth &&
                      glyph.y <= rule.y + rule.height + lineMaxWidth
                    );
                  });
                  if (isCrossedByRule) {
                    cuts.push(index);
                  }
                }
                previous = glyph;
              });

              return cuts;
            };

            const buildPieces = (item: any, cuts: number[]): any[] => {
              const bounds = [0, ...cuts, item.chars.length];
              const pieces: any[] = [];

              for (let index = 0; index < bounds.length - 1; index++) {
                const isFirst = index === 0;
                const isLast = index === bounds.length - 2;
                let chars = item.chars.slice(bounds[index], bounds[index + 1]);

                // The whitespace of the gap belongs to neither neighbour.
                while (!isFirst && chars.length && isWhitespaceGlyph(chars[0])) {
                  chars = chars.slice(1);
                }
                while (!isLast && chars.length && isWhitespaceGlyph(chars[chars.length - 1])) {
                  chars = chars.slice(0, -1);
                }

                const solid = chars.filter((glyph: any) => isVisibleGlyph(glyph) && Number.isFinite(glyph.y));
                if (!solid.length) {
                  continue;
                }

                const left = Math.min(...solid.map((glyph: any) => glyph.x));
                const right = Math.max(...solid.map((glyph: any) => glyph.x + glyph.charWidth));
                pieces.push({
                  ...item,
                  chars,
                  str: chars.map((glyph: any) => (glyph && typeof glyph === 'object' ? glyph.unicode || '' : '')).join(''),
                  width: Math.max(0, right - left),
                  transform: [item.transform[0], item.transform[1], item.transform[2], item.transform[3], solid[0].x, solid[0].y],
                  hasEOT: isLast ? item.hasEOT : true,
                  hasEOL: isLast ? item.hasEOL : false,
                });
              }

              return pieces;
            };

            return items.flatMap((item: any) => {
              const isSplittable =
                !!item?.transform &&
                !item.imageName &&
                Array.isArray(item.chars) &&
                item.chars.length > 1 &&
                isHorizontalText(item) &&
                !/\n/.test(String(item.str || '').trim());
              if (!isSplittable) {
                return [item];
              }

              const cuts = findCutIndexes(item);
              if (!cuts.length) {
                return [item];
              }

              DEBUG_LOG && console.error('[ITEM SPLIT BY RULE]', { text: String(item.str).trim(), cuts: cuts.length });
              return buildPieces(item, cuts);
            });
          }

          function clearChars(options) {
            let { chars, fullClear, clearStart, clearEnd } = options;
            let conditionFn = glyph => glyph && (typeof glyph == 'object') && (fullClear ? !glyph.isSpace && glyph?.unicode?.trim() : true);
            if (clearStart || clearEnd) {
              let start, end;
              if (clearStart) {
                start = getSplitEdgeRange({
                  arr: chars,
                  getLast: false,
                  splitConditionFn: conditionFn,
                  ignoreFirstSplitItem: false,
                  includeLastSplitItem: false,
                  includeFirstSplitItem: false,
                });
              }
              if (clearEnd) {
                end = getSplitEdgeRange({
                  arr: chars,
                  getLast: true,
                  splitConditionFn: conditionFn,
                  ignoreFirstSplitItem: false,
                  includeLastSplitItem: false,
                  includeFirstSplitItem: false,
                });
              }

              return chars.slice(clearStart ? start.index : 0, clearEnd ? end.index + 1 : undefined);
            } else {
              return chars?.filter(conditionFn);
            }
          }

          function isEmptyCoordinate(item) {
            return !(clearChars({ chars: item.chars, fullClear: true })?.length || item?.imageName)
          }

          function clearEmptyCoordinateItems(array) {
            array = Array.isArray(array) ? array : [array];
            return array.filter(item => {
              return !isEmptyCoordinate(item);
            })
          }

          function compositeCellColors(colorStrings) {
            let layers = colorStrings
              .map(c => parseRGB(c))
              .filter(c => c && c.length >= 3)
              .map(c => ({ r: c.r, g: c.g, b: c.b, a: c.a !== undefined ? c.a : 1 }));

            if (!layers.length) return null;
            if (layers.length === 1) {
              let l = layers[0];
              return l.a >= 0.999 ? `rgb(${l.r},${l.g},${l.b})` : `rgba(${l.r},${l.g},${l.b},${l.a})`;
            }

            let r = layers[0].r, g = layers[0].g, b = layers[0].b, a = layers[0].a;
            for (let i = 1; i < layers.length; i++) {
              let l = layers[i];
              let outA = l.a + a * (1 - l.a);
              if (outA > 0.001) {
                r = (l.r * l.a + r * a * (1 - l.a)) / outA;
                g = (l.g * l.a + g * a * (1 - l.a)) / outA;
                b = (l.b * l.a + b * a * (1 - l.a)) / outA;
              }
              a = outA;
            }

            r = Math.round(Math.max(0, Math.min(255, r)));
            g = Math.round(Math.max(0, Math.min(255, g)));
            b = Math.round(Math.max(0, Math.min(255, b)));
            a = Math.min(1, Math.max(0, a));

            if (a >= 0.999) return `rgb(${r},${g},${b})`;
            return `rgba(${r},${g},${b},${parseFloat(a.toFixed(3))})`;
          }

          /**
 * Fill colour of every table cell, taken from the filled rectangles of the page
 * in paint order (a later rectangle covers an earlier one).
 *
 * The text based fill (extractCoordinates) only exists for cells with text, and
 * only when the text block lies completely inside the rectangle. Empty cells and
 * header cells that stick out of the band got no fill that way.
 */
          function computeCellFills(options: {
            verticles: any[];
            horizons: any[];
            merges: Record<string, any>;
            mergeAlias: Record<string, string>;
            rectangles: any[];
          }): Record<string, string> {
            const { verticles, horizons, merges, mergeAlias, rectangles } = options;
            const fills: Record<string, string> = {};

            const painted = (rectangles || []).filter(rect =>
              rect?.fillColor
              && isVisibleVector(rect)
              && Number(rect.width) > 0
              && Number(rect.height) > 0
            );

            if (!painted.length) {
              return fills;
            }

            const MIN_COVERAGE = 0.4;       // share of the cell area covered by the rectangle
            const CENTER_TOLERANCE = 0.15;  // share of the cell height

            for (let row = 0; row < horizons.length - 1; row++) {
              for (let col = 0; col < verticles.length - 1; col++) {
                const key = `${row}-${col}`;

                if (mergeAlias[key]) {
                  continue;
                }

                const span = merges[key];
                const rowSpan = span?.height || 1;
                const colSpan = span?.width || 1;

                const left = verticles[col]?.x;
                const right = verticles[col + colSpan]?.x;
                const top = horizons[row]?.y;
                const bottom = horizons[row + rowSpan]?.y;

                if (![left, right, top, bottom].every(Number.isFinite)) {
                  continue;
                }

                const x1 = Math.min(left, right);
                const x2 = Math.max(left, right);
                const y1 = Math.min(top, bottom);
                const y2 = Math.max(top, bottom);
                const area = (x2 - x1) * (y2 - y1);

                if (!(area > 0)) {
                  continue;
                }

                const centerX = (x1 + x2) / 2;
                const centerY = (y1 + y2) / 2;
                const tolerance = (y2 - y1) * CENTER_TOLERANCE;
                const layers: string[] = [];

                for (const rect of painted) {
                  const rectRight = rect.x + rect.width;
                  const rectTop = rect.y + rect.height;

                  const overlapX = Math.max(0, Math.min(x2, rectRight) - Math.max(x1, rect.x));
                  const overlapY = Math.max(0, Math.min(y2, rectTop) - Math.max(y1, rect.y));

                  const centerInside =
                    centerX >= rect.x
                    && centerX <= rectRight
                    && centerY >= rect.y - tolerance
                    && centerY <= rectTop + tolerance;

                  if (overlapX * overlapY / area >= MIN_COVERAGE && centerInside) {
                    layers.push(rect.fillColor);
                  }
                }

                if (!layers.length) {
                  // Shading drawn piece by piece (a rectangle per text line plus side pads): no single piece
                  // covers MIN_COVERAGE of a tall merged cell, but the pieces of one colour together do.
                  const byColor = new Map<string, { area: number; hasCenter: boolean }>();
                  for (const rect of painted) {
                    const rectRight = rect.x + rect.width;
                    const rectTop = rect.y + rect.height;
                    const overlapX = Math.max(0, Math.min(x2, rectRight) - Math.max(x1, rect.x));
                    const overlapY = Math.max(0, Math.min(y2, rectTop) - Math.max(y1, rect.y));
                    if (!(overlapX * overlapY > 0)) {
                      continue;
                    }
                    const centerInside =
                      centerX >= rect.x &&
                      centerX <= rectRight &&
                      centerY >= rect.y - tolerance &&
                      centerY <= rectTop + tolerance;
                    const entry = byColor.get(rect.fillColor) || { area: 0, hasCenter: false };
                    entry.area += overlapX * overlapY;
                    entry.hasCenter = entry.hasCenter || centerInside;
                    byColor.set(rect.fillColor, entry);
                  }

                  let bestColor: string | null = null;
                  let bestArea = 0;
                  for (const [color, entry] of Array.from(byColor.entries())) {
                    if (entry.hasCenter && entry.area / area >= MIN_COVERAGE && entry.area > bestArea) {
                      bestArea = entry.area;
                      bestColor = color;
                    }
                  }
                  if (bestColor) {
                    layers.push(bestColor);
                  }
                }

                if (layers.length) {
                  const color = compositeCellColors(layers);
                  if (color) {
                    fills[key] = color;
                  }
                }
              }
            }

            return fills;
          }

          // Function for extracting text coordinates
          function extractCoordinates(data) {

            let hasContent = (item) => item && (item['str']?.trim() || item['images']?.length);

            let coordinates = JSON.parse(JSON.stringify(data))
              .reduce((prev, item, index, arr) => {
                if (!item) return prev;
                let lastItem = prev[prev.length - 1];
                let hasEOT = data?.[index - 1]?.hasEOT;
                let hasEOL = data?.[index - 1]?.hasEOL;
                let [a, b, c, d, x, y] = item.transform;

                function getItemHeight(item) {
                  return Math.abs(item?.transform?.[3]) || item?.height || 1;
                }
                function getItemWidth(item) {
                  if (!item) return 0;
                  if (item.width > 1) return item.width;
                  return item.chars?.reduce((sum, ch) => {
                    if (typeof ch === 'number') return sum;
                    return sum + (ch?.charWidth || 0);
                  }, 0) || 0;
                }

                // A blank item with a line break normally ends the line of the block it follows. After the end of a
                // cell (hasEOT) there is no such block: a blank item with a break that does not end the cell is the
                // first, empty line of the next cell and has to open it.
                const opensNextCell = hasEOT && item.hasEOL && !item.hasEOT;
                //Remove unnecessary spaces
                if (!opensNextCell && !item.imageName && !item.str?.trim() && (item.hasEOL || item.hasEOT)) {
                  if (item.hasEOL && lastItem) {
                    lastItem.hasEOL = true;
                    updateChars({ item: lastItem, lineBreakNeeded: lastItem.hasEOL, spaceNeeded: false });
                  } else if (item.hasEOT && lastItem) {
                    lastItem.hasEOT = true;
                  }
                  return prev;
                }

                // A coordinate that so far holds only whitespace must not swallow the next item: the merged
                // block would start at the whitespace and pull the text into the wrong column.
                const startsAfterBlankLead =
                  !!lastItem && !item.imageName && !lastItem.imageName && !hasContent(lastItem);

                if (hasEOT || index == 0 || startsAfterBlankLead) {
                  // A synthetic “spacing” space is not needed at the cell border. It has no coordinates,
                  // unlike a real space from a PDF, so the real spaces are not affected.
                  const leadingGlyph = item.chars?.[0];
                  if (leadingGlyph?.isSpace && !Number.isFinite(leadingGlyph.x) && /^\s/.test(item.str || '')) {
                    item.chars = item.chars.slice(1);
                    item.str = item.str.slice(1);
                  }
                  let newItem = {
                    index: index,
                    str: item?.str || '',
                    x,
                    y,
                    width: getItemWidth(item),
                    height: getItemHeight(item),
                    chars: item.chars || [],
                    templateStr: item?.str || '',
                    transform: item.transform,
                    textColor: item.textColor || null,
                  };

                  if (item.imageName) {
                    newItem['images'] = [];
                    newItem['images'].push({ ...item });
                    newItem['templateStr'] = `[-${item.imageName}-]`;
                  }

                  // Find ALL rectangles that contain a text block.
                  // A cell's background can consist of several overlapping translucent layers.
                  // --- START: Searching for the background of a cell with a composition of overlapping layers ---
                  let matchingRects = rectangles.filter(item => {
                    let inRange = (checkRectangleRanges(item, newItem, { strict: true, strictIntersecting: true, axis: ['x', 'y'] }) as Array<any>).every(item => item.inRange);
                    return inRange;
                  });

                  // let matchingEdgeFills = edges.filter(e => {
                  //   if (!e.fillColor) return false;
                  //   if (e.width < lineMaxWidth * 2 && e.height < lineMaxWidth * 2) return false;
                  //   let inRange = (checkRectangleRanges(e, newItem, { strict: true, strictIntersecting: true, axis: ['x', 'y'] }) as Array<any>).every(item => item.inRange);
                  //   return inRange;
                  // });

                  let visibleRects = matchingRects.filter(r => isVisibleVector(r));

                  let allFills = visibleRects.map(r => r.fillColor).filter(Boolean);

                  let fillColor = allFills.length > 1 ? compositeCellColors(allFills) : (allFills[0] || null);
                  let rectangle = visibleRects[0];
                  let strokeColor = rectangle?.strokeColor || null;
                  // --- END: Search for cell background ---

                  removeLineBreak(lastItem);
                  if (lastItem && !hasContent(lastItem)) {
                    removeByIndexes(prev, [prev.length - 1]);
                  }

                  if (index == arr.length - 1) {
                    removeLineBreak(newItem);
                  }

                  if (!(!hasContent(newItem) && (index == arr.length - 1))) {
                    prev.push(Object.assign(newItem, {
                      fontName: item.fontName,
                      fillColor: fillColor,
                      strokeColor: strokeColor
                    }));
                  }

                } else {
                  if (!lastItem) return prev;

                  // --- Protection against merging elements from different cells ---
                  // If the current element (especially an image) is far from lastItem,
                  // do not merge, but start a new coordinate block.
                  if (item.imageName || lastItem.imageName) {
                    let xOverlap = !(lastItem.x + lastItem.width < x || x + item.width < lastItem.x);
                    let yOverlap = !(lastItem.y + lastItem.height < y || y + item.height < lastItem.y);
                    if (!xOverlap && !yOverlap) {
                      // There is no intersection in terms of coordinates — these are different cells.
                      let newItem = {
                        index: index,
                        str: item?.str || '',
                        x, y,
                        width: getItemWidth(item),
                        height: getItemHeight(item),
                        chars: item.chars || [],
                        templateStr: item?.str || '',
                        transform: item.transform
                      };
                      if (item.imageName) {
                        newItem['images'] = [];
                        newItem['images'].push({ ...item });
                        newItem['templateStr'] = `[-${item.imageName}-]`;
                      }
                      removeLineBreak(lastItem);
                      if (lastItem && !hasContent(lastItem)) {
                        removeByIndexes(prev, [prev.length - 1]);
                      }
                      if (index == arr.length - 1) {
                        removeLineBreak(newItem);
                      }
                      prev.push(Object.assign(newItem, {
                        fontName: item.fontName,
                        fillColor: null,
                        strokeColor: null
                      }));
                      return prev;
                    }
                  }
                  // --- END OF PROTECTION ---

                  let itemHeight = getItemHeight(item);
                  let itemWidth = getItemWidth(item);
                  let lastItemHeight = getItemHeight(lastItem);
                  let lastItemWidth = getItemWidth(lastItem);

                  // For text rotated by 90°, adjacent “lines” of a single logical
                  // cell are arranged along page-X (rather than along page-Y, as with regular
                  // horizontal text), and the length of each individual line extends
                  // along page-Y (rather than page-X). The formulas below were written with
                  // horizontal text in mind, where itemHeight is the “Y-direction contribution,” and
                  // itemWidth is the “X-axis contribution.” For the rotated case, it’s literally
                  // the opposite: itemHeight (line thickness, ~font) is the X-axis contribution, and
                  // itemWidth (line length) is the Y-axis contribution. The old formula confused these
                  // roles, causing the resulting bounding box to no longer match the
                  // actual position on the page (confirmed by direct measurement
                  // of coordinates) and breaking the element’s alignment with the column/row grids further
                  // down the pipeline.
                  let mergingRotated =
                    lastItem.__isRotatedMerge ||
                    isRotatedText(lastItem) ||
                    isRotatedText(item);

                  let height, width;

                  if (mergingRotated) {
                    // We construct the bounding box of a line using its actual direction
                    // vectors from the transform (reading direction and ascent direction),
                    // rather than rigidly assuming that “height is always along the +X axis, width is always along the +Y axis.”
                    // Previously, this happened to give the correct WIDTH of the resulting block (both
                    // errors canceled each other out), but it shifted the X position itself exactly by
                    // the value of `height` in the wrong direction—which was confirmed by measurements in
                    // Photoshop. Using vectors, the position remains correct regardless of
                    // which way the text is rotated (+90° or -90°).
                    const rotationSource = (item.transform && item.transform.length >= 4)
                      ? item.transform
                      : lastItem.transform;

                    const [srcA, srcB, srcC, srcD] = rotationSource;

                    const readingLength = Math.hypot(srcA, srcB) || 1;
                    const ascentLength = Math.hypot(srcC, srcD) || 1;

                    const readingUnit = [srcA / readingLength, srcB / readingLength];
                    const ascentUnit = [srcC / ascentLength, srcD / ascentLength];

                    function getLineCorners(anchorX, anchorY, lineWidth, lineHeight) {
                      const corners = [];
                      for (const t of [0, lineWidth]) {
                        for (const s of [0, lineHeight]) {
                          corners.push([
                            anchorX + readingUnit[0] * t + ascentUnit[0] * s,
                            anchorY + readingUnit[1] * t + ascentUnit[1] * s,
                          ]);
                        }
                      }
                      return corners;
                    }

                    let prevBounds = lastItem.__rotatedBounds;
                    if (!prevBounds) {
                      const ownCorners = getLineCorners(lastItem.x, lastItem.y, lastItemWidth, lastItemHeight);
                      prevBounds = {
                        minX: Math.min(...ownCorners.map(corner => corner[0])),
                        maxX: Math.max(...ownCorners.map(corner => corner[0])),
                        minY: Math.min(...ownCorners.map(corner => corner[1])),
                        maxY: Math.max(...ownCorners.map(corner => corner[1])),
                      };
                    }

                    const newCorners = getLineCorners(x, y, itemWidth, itemHeight);

                    let bounds = {
                      minX: Math.min(prevBounds.minX, ...newCorners.map(corner => corner[0])),
                      maxX: Math.max(prevBounds.maxX, ...newCorners.map(corner => corner[0])),
                      minY: Math.min(prevBounds.minY, ...newCorners.map(corner => corner[1])),
                      maxY: Math.max(prevBounds.maxY, ...newCorners.map(corner => corner[1])),
                    };

                    x = bounds.minX;
                    y = bounds.minY;
                    width = Math.max(bounds.maxX - bounds.minX, 1);
                    height = Math.max(bounds.maxY - bounds.minY, 1);

                    lastItem.__rotatedBounds = bounds;
                  } else {
                    height = Math.max(lastItem.y + lastItemHeight, y + itemHeight) - Math.min(lastItem.y, y);
                    width = lastItem.y == y
                      ? (((x + itemWidth) < (lastItem.x + lastItemWidth)) ? lastItemWidth : ((x + itemWidth) - lastItem.x))
                      : Math.max(itemWidth, lastItemWidth);
                    x = Math.min(lastItem.x, x);
                  }

                  // Sometimes the PDF renders several lines of a single logical cell NOT in
                  // the visual top-to-bottom order (the narrow column “I”/‘UI’/“T” in
                  // background_lines_2.pdf is rendered in the order “UI”, “T”, ‘I’, even though “I”
                  // is physically located above “UI,” which is above “T”). Previously, a new
                  // fragment was always appended to the END of the accumulated line—that is,
                  // strictly in the order of appearance in the content stream, rather than in the order
                  // of its actual position on the page. We track the topmost Y value
                  // that has already been included in the accumulated cell, and if the new fragment is physically
                  // above it—we insert it at the beginning rather than at the end.
                  let accumulatedTopY = lastItem.__mergedTopY ?? lastItem.y;
                  let newItemIsAboveAccumulated = y > accumulatedTopY + 0.5;

                  let lastStr = lastItem?.str || '';
                  let itemStr = item?.str || '';
                  let str, chars;

                  if (newItemIsAboveAccumulated) {
                    let needsLeadingBreak = hasEOL && !itemStr.endsWith('\n');
                    if (needsLeadingBreak) { itemStr += '\n'; }
                    str = itemStr + lastStr;
                    let leadingBreakChar = needsLeadingBreak ? [{ originalCharCode: 10, fontChar: "\n", unicode: "\n", accent: null, width: 0, isSpace: false, isInFont: true, isLineBreak: true, }] : [];
                    chars = [...(item.chars || []), ...leadingBreakChar, ...(lastItem.chars || [])];
                  } else {
                    let needsSyntheticLineBreak = hasEOL && !lastStr.endsWith('\n');
                    if (needsSyntheticLineBreak) { lastStr += '\n'; }
                    str = [lastStr, itemStr].join('');
                    let syntheticBreakChar = needsSyntheticLineBreak ? [{ originalCharCode: 10, fontChar: "\n", unicode: "\n", accent: null, width: 0, isSpace: false, isInFont: true, isLineBreak: true, }] : [];
                    chars = [...(lastItem.chars || []), ...syntheticBreakChar, ...(item.chars || [])];
                  }

                  lastItem.__mergedTopY = Math.max(accumulatedTopY, y);
                  x = Math.min(lastItem.x, x);

                  Object.assign(lastItem, {
                    str: str,
                    x: x,
                    y: y,
                    width: width,
                    height: height,
                    chars: chars,
                    textColor: lastItem.textColor || item.textColor || null,
                    transform: [height, 0, 0, height, x, y],
                    __isRotatedMerge: mergingRotated,
                  });

                  if (lastItem['images'] || item.imageName) {
                    lastItem['images'] = [...(lastItem['images'] || []), ...(item.imageName ? [item] : [])];
                  }
                  if (lastItem['templateStr'] || lastItem['images'] || item.imageName) {
                    lastItem['templateStr'] = (lastItem['templateStr'] ? lastItem['templateStr'] : str) + (item.imageName ? `[-${item.imageName}-]` : (item?.str || ''));
                  }

                  if (index == arr.length - 1) {
                    removeLineBreak(lastItem);
                  }
                }

                return prev;
              }, []);

            return coordinates;
          }

          function countProperties(arr) {
            const result = {};

            arr.forEach(obj => {
              for (const key in obj) {
                if (obj.hasOwnProperty(key)) {
                  if (!result[key]) {
                    result[key] = {};
                  }
                  const value = obj[key];
                  if (!result[key][value]) {
                    result[key][value] = 0;
                  }
                  result[key][value]++;
                }
              }
            });

            return result;
          }

          function isSameFont(a, b) {
            return typeof a?.fontName == 'string' &&
              typeof b?.fontName == 'string' &&
              a?.fontName === b?.fontName;
          }


          /**
           * Fragments of one pdf.js text item lie on one line. Their baselines are compared with a tolerance:
           * the content stream is scaled by the CTM and positions are printed with a limited precision, so
           * bit-identical y values cannot be expected. Without it every fragment boundary became a line break.
           */
          function isSameBaseline(first: any, second: any, textHeight: number): boolean {
            const getFragmentHeight = (item: any): number => Math.abs(item?.transform?.[3]) || item?.height || 0;

            // The shift is measured across the reading direction, so rotated text is judged like horizontal text.
            const distance = getTextLineDistance(first, second);

            // A super- or subscript may be shifted by up to ~0.6 of the height of the text it belongs to,
            // while the next real line is at least one font size away.
            const referenceHeight = Math.max(textHeight, getFragmentHeight(first), getFragmentHeight(second));
            const tolerance = Math.max(0.05, referenceHeight * 0.6);

            DEBUG_LOG &&
              distance > Math.max(0.05, textHeight * 0.5) &&
              distance <= tolerance &&
              console.error('[SAME BASELINE: SHIFTED FRAGMENT]', { distance: +distance.toFixed(2), tolerance: +tolerance.toFixed(2) });

            return distance <= tolerance;
          }

          // Numeric cell of a data row: decimals/thousands ("5,664"), a Japanese negative ("△747")
          // or a dash used as an empty value ("―"). Plain integers are NOT numeric here: a row of
          // years ("2012 2013") is a header.
          function isNumericDataText(text: string): boolean {
            return /^(?:[-+]?\d+[.,]\d+|[△▲]\d+(?:[.,]\d+)*|[―—–])$/u.test(text.trim());
          }

          function isRotated90(item) {
            const t = item?.transform;
            if (!t || t.length < 4) return false;
            // a ≈ 0, d ≈ 0, and b/c are real nonzero values—a matrix of the form
            // [0, s, -s, 0] or [0, -s, s, 0], that is, a rotation of ±90°.
            return (
              Math.abs(t[0]) < 0.01 &&
              Math.abs(t[3]) < 0.01 &&
              (Math.abs(t[1]) > 0.01 || Math.abs(t[2]) > 0.01)
            );
          }

          function normalizeRotatedAnchor(item) {
            // All of the geometry below (getMergedCoordinatePaddingObj and everything that
            // depends on it) strictly treats transform[4] as the “column coordinate”
            // and transform[5] as the “row coordinate.” This is true only for
            // unrotated text. For text rotated by 90°, the axis along
            // which the lines of a single cell actually follow one another is
            // transform[4], not [5] (and vice versa). There’s no need to change
            // width/height—they already correctly represent “line length” and
            // “line thickness” regardless of rotation.
            if (!item || !isRotated90(item)) return item;
            const t = item.transform;
            return { ...item, transform: [t[0], t[1], t[2], t[3], t[5], t[4]] };
          }


          function isCaptionBlock(options) {
            const {
              block,
              edges,
              coordinates,
              lineMaxWidth,
            } = options;

            if (!block || !edges?.length || !coordinates?.length) {
              return false;
            }

            const verticalEdges = edges.filter(edge => {
              return (
                isVisibleVector(edge) &&
                edge.width < lineMaxWidth &&
                edge.height > lineMaxWidth
              );
            });

            if (!verticalEdges.length) {
              return false;
            }

            // Exclude the candidate itself when calculating the content bounds.
            const otherCoordinates = coordinates.filter(item => {
              if (!item?.str?.trim()) {
                return false;
              }

              if (item === block) {
                return false;
              }

              if (
                block.index != null &&
                item.index === block.index
              ) {
                return false;
              }

              return true;
            });

            if (!otherCoordinates.length) {
              return false;
            }

            const getVerticalBounds = item => {
              const y1 = item.y;
              const y2 = item.y + item.height;

              return {
                minY: Math.min(y1, y2),
                maxY: Math.max(y1, y2),
              };
            };

            const otherBounds = otherCoordinates.map(getVerticalBounds);

            const contentMinY = Math.min(
              ...otherBounds.map(bounds => bounds.minY)
            );

            const contentMaxY = Math.max(
              ...otherBounds.map(bounds => bounds.maxY)
            );

            const blockBounds = getVerticalBounds(block);
            const verticalGapTolerance = Math.max(
              lineMaxWidth * 0.5,
              Math.min(Math.abs(block.height || 0), 10) * 0.5
            );

            // A caption below or above the table must be separated from
            // the remaining text, not merely aligned with its outer border.
            const outsideContentRange =
              blockBounds.maxY < contentMinY - verticalGapTolerance ||
              blockBounds.minY > contentMaxY + verticalGapTolerance;

            const horizontalEdges = edges.filter(edge => {
              return (
                isVisibleVector(edge) &&
                edge.height < lineMaxWidth &&
                edge.width > lineMaxWidth
              );
            });

            const overlapsBlockX = edge => {
              return (
                edge.x <= block.x + block.width &&
                edge.x + edge.width >= block.x
              );
            };

            // Preserve the previous behaviour for blocks inside the
            // content range. A single nearby border must not, however,
            // prevent an outside caption from being detected.
            const blockHasHorizontalBorder = horizontalEdges.some(edge => {
              const yMatchTop =
                Math.abs(edge.y - block.y) < lineMaxWidth * 2;

              const yMatchBottom =
                Math.abs(
                  edge.y - (block.y + block.height)
                ) < lineMaxWidth * 2;

              return (
                (yMatchTop || yMatchBottom) &&
                overlapsBlockX(edge)
              );
            });

            const dividersInBlock = filterBlocks(
              verticalEdges,
              {
                x: [
                  block.x + 1,
                  block.x + block.width - 1,
                ],
                y: [
                  contentMinY,
                  contentMaxY,
                ],
                strictIntersecting: true,
              }
            );

            // Count distinct column separators, not their Y coordinates.
            // Several line segments at the same X represent one separator.
            const uniqueDividerXs = [
              ...new Set(
                dividersInBlock.map(edge => {
                  return Math.round(edge.x * 10) / 10;
                })
              ),
            ];

            if (outsideContentRange) {
              const blockCenterY =
                (blockBounds.minY + blockBounds.maxY) / 2;

              const borderSideTolerance = Math.max(
                1,
                Math.min(
                  lineMaxWidth * 0.5,
                  Math.abs(block.height || 0) * 0.25
                )
              );

              const hasHorizontalBorderAbove = horizontalEdges.some(edge => {
                const edgeCenterY = edge.y + edge.height / 2;

                return (
                  overlapsBlockX(edge) &&
                  edgeCenterY > blockCenterY + borderSideTolerance
                );
              });

              const hasHorizontalBorderBelow = horizontalEdges.some(edge => {
                const edgeCenterY = edge.y + edge.height / 2;

                return (
                  overlapsBlockX(edge) &&
                  edgeCenterY < blockCenterY - borderSideTolerance
                );
              });

              // A genuine table cell is enclosed by boundaries on both
              // sides. A caption outside the table usually has only the
              // nearby outer table boundary on one side.
              if (
                hasHorizontalBorderAbove &&
                hasHorizontalBorderBelow
              ) {
                return false;
              }

              // A detached text block crossing multiple columns is a
              // caption, not content for the cell containing its left edge.
              return uniqueDividerXs.length >= 2;
            }

            if (blockHasHorizontalBorder) {
              return false;
            }

            // Keep the original heuristic for candidates within the content
            // range to avoid changing existing table-header behaviour.
            const uniqueY = [
              ...new Set(
                dividersInBlock.map(edge => edge.y)
              ),
            ];

            return uniqueY.length >= 2;
          }

          function determineHeaderRows(options) {
            let {
              coordinates,
              rows,
              edges,
              rectangles,
              lineMaxWidth,
              customConditionFn,
              cols,
              separatorRows = [],
            } = options;

            let allPropertiesCounter = countProperties(coordinates?.filter(item => item?.str) || []);

            let targetPropertiesWeight = {
              'fillColor': 1,
              'strokeColor': 1,
              'fontName': 1,
              'height': 0.9
            };

            let targetProperties = Object.keys(targetPropertiesWeight).filter(prop => Object.keys(allPropertiesCounter?.[prop] || {})?.length > 1);
            let headerContinuationClosed = false;
            let modeProperties = targetProperties.reduce((prev, cur) => {
              let keys = Object.keys(allPropertiesCounter[cur]);
              let values = Object.values(allPropertiesCounter[cur]) as Array<any>;
              prev[cur] = keys.find(item => allPropertiesCounter[cur][item] == Math.max(...values));
              return prev;
            }, {});

            let headersCombo: Array<any> = [];
            let defaultHeaderRows = {};

            let setDefaultHeaderRows = (headersCombo) => {
              for (let index = 0; index < headersCombo.length; index++) {
                const item = headersCombo[index];
                if (index == 0) {
                  defaultHeaderRows[item.rangeStr] = item.textBlocks;
                } else {
                  //The number of text items in the current row is greater than the number of items in the previous row (merged headers indicator)
                  if (headersCombo[index - 1] && item?.textBlocks?.length > headersCombo?.[index - 1]?.textBlocks?.length) {
                    defaultHeaderRows[item.rangeStr] = item.textBlocks;
                  } else {
                    break;
                  }
                }
              }
            };

            function getOccupiedColumnBins(blocks, colsArr) {
              const sortedCols = [...(colsArr || [])].sort((a, b) => a - b);
              const bins = new Set();
              (blocks || []).forEach(block => {
                if (!block) return;
                const centerX = (block.x ?? 0) + (block.width || 0) / 2;
                for (let ci = 0; ci < sortedCols.length - 1; ci++) {
                  if (centerX >= sortedCols[ci] && centerX < sortedCols[ci + 1]) {
                    bins.add(ci);
                    break;
                  }
                }
              });
              return bins;
            }

            let cumulativeOccupiedCols = new Set();

            const maxVerticalBorderWidth = (edges || []).reduce(
              (max, edge) =>
                isVisibleVector(edge) && edge.width < lineMaxWidth && edge.height > lineMaxWidth
                  ? Math.max(edge.width, max)
                  : max,
              0
            );

            const taggedElements = [
              ...(coordinates || []).map(item => Object.assign({}, item, { vectorType: 'coordinate' })),
              ...(edges || []).map(item => Object.assign({}, item, { vectorType: 'edge' })),
              ...(rectangles || []).map(item => Object.assign({}, item, { vectorType: 'rectangle' }))
            ];

            const TOP_ROW_UNIFORM_SHARE = 0.75;

            // Index of the first row range that has several cells. A thin empty sliver above the header
            // or a one-cell title must not take the "top row" role away from the real header row.
            let firstTableRowIndex = -1;

            // A row may continue the header only if it looks like the header: same fill or same font.
            // Two rows without any fill say nothing about each other, so an empty fill is not a match.
            const getDominantValue = (blocks: any[], property: string) => {
              const counts = new Map<any, number>();
              blocks.forEach(block => {
                const value = block?.[property] ?? null;
                counts.set(value, (counts.get(value) || 0) + 1);
              });
              return [...counts.entries()].sort((first, second) => second[1] - first[1])[0]?.[0];
            };

            const modalTextHeight = +findMod((coordinates || []).filter(item => item?.str?.trim()).map(item => item.height)) || 0;

            let headerRows = rows.sort((a, b) => b - a).reduce((prev, item, index, arr) => {
              let nextItem = arr[index + 1];
              if (nextItem) {
                let range = [item, nextItem];
                let rangeStr = range.join('-');

                const medianBorderWidth = maxVerticalBorderWidth;

                const rangeMargin = Math.max(medianBorderWidth * 2, 0.5);//old:(medianBorderWidth * 2)

                const rowBlocks = filterBlocks(coordinates, {//!BUGFIX no json data inside colums without titles //old:.filter(item => item?.str)
                  y: range.map((r, i) => (i == 0 ? r - rangeMargin : r + rangeMargin)),
                  strictIntersecting: true
                });

                // An image cell (without text) can be a column header, but only when placed next to
                // actual text headers. A row consisting solely of images or of a single
                // text block with an image is considered decoration (a banner, frame, or logo), not a header.
                // Furthermore, an image would make the row length 2 and bypass the check
                // for “a single block at the edge—caption” below.
                const MIN_TITLES_NEXT_TO_IMAGE = 2;
                const rowTextBlocks = rowBlocks.filter((item: any) => item?.str);

                let textBlocks =
                  rowTextBlocks.length >= MIN_TITLES_NEXT_TO_IMAGE ? rowBlocks : rowTextBlocks;

                DEBUG_LOG &&
                  rowBlocks.length !== rowTextBlocks.length &&
                  console.error('[HEADER IMAGE CELLS]', {
                    range: range.map((value: number) => +value.toFixed(2)),
                    titles: rowTextBlocks.length,
                    images: rowBlocks.length - rowTextBlocks.length,
                    imagesAccepted: textBlocks === rowBlocks,
                  });

                if (firstTableRowIndex === -1 && textBlocks.length >= 3) {
                  firstTableRowIndex = index;
                }
                const isTopTableRow = index === firstTableRowIndex;

                // GUARD: single-block line at the edge of the table = caption?
                if (textBlocks.length === 1 && edges?.length) {
                  let isFirstOrLastRow = (index === 0) || (index >= arr.length - 2);
                  if (!isFirstOrLastRow) return prev;

                  let tb = textBlocks[0];

                  if (isCaptionBlock({
                    block: tb,
                    edges,
                    coordinates,
                    lineMaxWidth
                  })) {
                    return prev;
                  }
                } else if (
                  textBlocks.length === 1 &&
                  modalTextHeight > 0 &&
                  textBlocks[0].height >= modalTextHeight * 1.3
                ) {
                  // A lone block in a noticeably larger font above a table without any rules is its title.
                  return prev;
                }
                // --- END GUARD ---

                let currentHeaderCombo = headersCombo[headersCombo.length - 1];
                let lastTruthHeaderCombo = headersCombo?.findLast(item => item.isHeader == true);
                let hasDuplicateCopies = currentHeaderCombo ? textBlocks.some(item => currentHeaderCombo.textBlocks.map(item => JSON.stringify(item)).includes(JSON.stringify(item))) : false;//contains duplicate header values

                // The number of text blocks in a row is an unreliable indicator that the “header”
                // has ended: a rowspan cell (e.g., “State”) may fall within
                // the textBlocks of only ONE of its rows—depending on where
                // the text is physically rendered within the tall merged cell.
                // Therefore, adjacent header rows sometimes have FEWER raw elements
                // than the data row following them, and the old “count
                // is increasing” check erroneously continued to treat the data row as part of the header.
                //
                // Instead of the number of elements, we compare which GRID COLUMNS are occupied:
                // if the already confirmed part of the header (cumulatively) covers ALL
                // columns, and the next row BY ITSELF (without taking previous rows into account)
                // also covers ALL columns—then there is nothing left to split; this is
                // data. The exception is an enumeration row (1,2,3... / a,b,c... /
                // i,ii,iii...), which is often used simply for navigating
                // columns and should not conclude the header.
                let hasColsInfo = Array.isArray(cols) && cols.length > 1;
                let rowOccupiedCols = hasColsInfo ? getOccupiedColumnBins(textBlocks, cols) : null;
                let fullColsCount = hasColsInfo ? (cols.length - 1) : 0;

                let isSequential = isSequentialIndexRow(
                  [...textBlocks]
                    .sort((a, b) => a.x - b.x)
                    .map(block => (block?.str || '').trim())
                    .filter(Boolean)
                )

                const followsHeader =
                  currentHeaderCombo != undefined
                  && !!lastTruthHeaderCombo
                  && currentHeaderCombo == lastTruthHeaderCombo;

                // A numbering row ("1 | 2= (3 to 6)+14 | 3 | ...") labels the columns.
                // Blocks are sorted left to right: the Tj order of such rows is not spatial.
                const isIndexRow =
                  hasColsInfo
                  && textBlocks.length > 1
                  && isSequential;

                // Directly under the header and spanning most of the columns: part of the header,
                // even though it has no more blocks than the header row above it.
                const continuesHeaderAsIndexRow =
                  isIndexRow
                  && followsHeader
                  && rowOccupiedCols.size >= Math.ceil(fullColsCount * 0.7);


                let columnsSignalHeaderEnded = !!(
                  hasColsInfo &&
                  followsHeader &&
                  cumulativeOccupiedCols.size >= fullColsCount &&
                  rowOccupiedCols.size >= fullColsCount &&
                  !isIndexRow
                );





                // A row below the header continues it only if it looks like the header: same fill or same font.
                // Two rows without fills say nothing about each other, so an empty fill is not a match.
                // A one-cell row above (a title) is not a header to compare with: no check, as before.
                const looksLikeHeaderRow =
                  followsHeader &&
                  ['fillColor', 'fontName'].some(property => {
                    const headerValue = getDominantValue(currentHeaderCombo.textBlocks, property);
                    const rowValue = getDominantValue(textBlocks, property);
                    return headerValue === rowValue && !(property === 'fillColor' && headerValue == null);
                  });

                // Header cells of a ruled table are separated by visible vertical rules running through the row.
                // Stacked lines of a paragraph (footnotes, captions) have none.
                let rowHasColumnRules = false;
                if (isTopTableRow && textBlocks.length >= 4) {
                  const rowLeft = Math.min(...textBlocks.map(block => block.x));
                  const rowRight = Math.max(...textBlocks.map(block => block.x + block.width));
                  const rowHeight = range[0] - range[1];
                  const dividerXs = new Set<number>();

                  for (const edge of edges || []) {
                    const isVerticalRule =
                      isVisibleVector(edge) && !edge['_isFakeLine'] && edge.width < lineMaxWidth && edge.height > lineMaxWidth;
                    if (!isVerticalRule) {
                      continue;
                    }
                    const center = edge.x + edge.width / 2;
                    const overlap = Math.min(edge.y + edge.height, range[0]) - Math.max(edge.y, range[1]);
                    if (overlap >= rowHeight * 0.5 && center > rowLeft + 1 && center < rowRight - 1) {
                      dividerXs.add(Math.round(center));
                    }
                  }
                  // A table drawn with horizontal rules only has no column dividers. A first row of several cells
                  // that a rule closes above and below it is as much a table row as one split by vertical rules.
                  const HEADER_ROW_RULE_COVERAGE = 0.8;
                  const isRuleAt = (y: number): boolean =>
                    getHorizontalRuleCoverage(edges || [], y, rowLeft, rowRight) >= HEADER_ROW_RULE_COVERAGE;
                  const isSeparatorAt = (y: number): boolean =>
                    (separatorRows || []).some((separator: number) => Math.abs(separator - y) < 0.01);

                  // A first row of several cells that is closed above and below is as much a table row as one split
                  // by vertical rules. A boundary drawn by the extractor itself (a title line cut off from the
                  // sub-header line under it) closes the row as well, but at least one boundary has to be a real rule.
                  const closingBoundaries = [range[0], range[1]];
                  const isClosedByRules =
                    closingBoundaries.every((y: number) => isRuleAt(y) || isSeparatorAt(y)) &&
                    closingBoundaries.some(isRuleAt);

                  rowHasColumnRules = dividerXs.size >= 3 || isClosedByRules;
                }

                if (
                  textBlocks?.length &&
                  !columnsSignalHeaderEnded &&
                  (//The number of text items in the current row is greater than the number of items in the previous row (merged headings indicator)
                    continuesHeaderAsIndexRow ||
                    (followsHeader
                      ? hasDuplicateCopies || (currentHeaderCombo.textBlocks.length < textBlocks.length && looksLikeHeaderRow)
                      : true)
                  )
                ) {

                  let propertiesCounter = countProperties(textBlocks);
                  let currentTargetProperties = targetProperties.filter(prop => Object.keys(propertiesCounter?.[prop] || {})?.length > 1);
                  let headerConditions = [];

                  // A plain integer (for example, the year “2010” or a column
                  // number) is a typical form for a HEADER, not for data. A fractional
                  // number (23.65, 0.86), on the other hand, is a typical form for actual table values.
                  // Previously, the regular expression treated both variants as “numbers,” which caused a string
                  // with year headers (“2010 | 2009 | 2008”) to be mistakenly classified under
                  // the same heuristic as an actual data string, and it was moved from
                  // the header to the body of the table.
                  let numericBlocksCount = textBlocks.filter(textBlock =>
                    isNumericDataText(String(textBlock?.str || '')),
                  ).length;

                  let isMajorityNumericRow =
                    textBlocks.length > 0 &&
                    numericBlocksCount > textBlocks.length / 2;

                  textBlocks?.forEach(textBlock => {


                    const boundaryY = (element: any) =>
                      element.vectorType === 'rectangle' && element.y + element.height <= textBlock.y + 0.5
                        ? element.y + element.height
                        : element.y;

                    let bottomElementsCache: any[] | null = null;
                    const getBottomElements = (): any[] => {
                      if (!bottomElementsCache) {
                        bottomElementsCache = filterBlocks(taggedElements, {
                          x: [textBlock.x, textBlock.x + textBlock.width],
                          y: [textBlock.y, 0],
                          strictIntersecting: true
                        })
                          .filter((item: any) => (item.vectorType == 'coordinate' ? true : isVisibleVector(item)))//old:item.strokeColor || item.fillColor
                          .sort((a: any, b: any) => boundaryY(b) - boundaryY(a));//old:  (b.y - a.y)
                      }
                      return bottomElementsCache;
                    };


                    if (customConditionFn) {
                      let customCondition = customConditionFn({
                        textBlock, item, nextItem
                      });
                      headerConditions.push(customCondition);
                    }

                    let hasUniformStr = Object.values(propertiesCounter?.['str'] || {})
                      .reduce((prev, cur) => Number(prev) + Number(cur), 0) === textBlocks?.length;

                    let hasDistinctStyle = true;
                    if (targetProperties.length) {
                      let styleChecks = targetProperties.map(prop => {
                        let propExceptions = ['height'];
                        if (propExceptions.includes(prop)) return true;
                        return textBlock?.[prop] !== modeProperties[prop];
                      });
                      hasDistinctStyle = styleChecks.length > 2
                        ? findMod(styleChecks) === 'true'
                        : styleChecks.some(item => item);
                    }

                    // Rowspan cells (for example, rotated column headers that span
                    // both rows of the header) will always be “unique” in height within
                    // the range of a SINGLE sub-row—their own height (~100+) is much
                    // greater than the height of the range itself (~45–70), and cannot
                    // coincide with any other element within it. The check “most elements share this
                    // height" essentially checks for typicality WITHIN a single row, not whether
                    // “an element spans multiple rows”—and the absolute threshold
                    // (total * 0.1) also depends on the total number of
                    // elements that fell within the range, which is why the same rowspan block
                    // could pass the check in a narrow range but fail in a wider one.
                    // If the block’s own height is significantly greater than the height of the current
                    // range—this is a structural indicator of a rowspan—and we simply skip this check
                    // for it.
                    let rowRangeHeight = Math.abs(range[0] - range[1]);
                    let spansBeyondThisRow = (textBlock?.height || 0) > rowRangeHeight * 1.1;

                    let hasMajorityStyle = true;

                    if (!spansBeyondThisRow) {
                      if (currentTargetProperties.length) {
                        hasMajorityStyle = currentTargetProperties.every(prop => {
                          // Cell height depends on the number of text lines in the cell, so it
                          // says nothing about the cell style (hasDistinctStyle already makes the
                          // same exception). Without it a header cell whose height is unique in
                          // the row fails once the row has 11+ cells: the threshold is
                          // total * 0.1, which is > 1 for 11 blocks.
                          if (prop === 'height') {
                            return true;
                          }

                          const weight = 1 - targetPropertiesWeight[prop];
                          const counts = Object.values(propertiesCounter?.[prop] || {}) as number[];
                          const total = counts.reduce((sum, value) => sum + Number(value), 0);
                          const count = Number(propertiesCounter?.[prop]?.[textBlock?.[prop]] || 0);

                          // Top row only: a minority of cells may use another font/fill (here "вес кг/м2" in a larger,
                          // different font) as long as the bulk of the row shares one style.
                          const topRowIsMostlyUniform =
                            isTopTableRow &&
                            textBlocks.length >= 4 &&
                            rowHasColumnRules &&
                            total > 0 &&
                            Math.max(...counts) / total >= TOP_ROW_UNIFORM_SHARE;

                          return count > total * (weight || 1) //the number of cells with target properties exceeds the number of cells with other properties
                            || topRowIsMostlyUniform;


                        });
                      } else if (targetProperties.length) {
                        // currentTargetProperties is empty: within THIS line, none of the
                        // globally variable properties (font/height/...) change—
                        // the line is completely uniform. Previously, this left hasMajorityStyle
                        // set to true “by default” (there was nothing to check), which meant
                        // that ANY uniform line of DATA (and most of them are—one
                        // font and one height for all its cells) automatically passed
                        // this check, as if it were typical for a header. Instead of the default,
                        // we compare the row’s single style against the GLOBAL trend across the
                        // entire table: if the row’s style matches the most frequent style in
                        // the entire table—this is a sign of regular data, not a header.
                        hasMajorityStyle = targetProperties.some(
                          prop => textBlock?.[prop] !== modeProperties[prop]
                        );
                      }
                    }

                    let hasBottomBorder = true;
                    const needsBottomBorder = !isMajorityNumericRow && hasMajorityStyle && hasDistinctStyle && hasUniformStr;

                    if (needsBottomBorder) {
                      if (edges || rectangles) {
                        const bottomElements = getBottomElements();
                        hasBottomBorder = [bottomElements[0], bottomElements[1]].some(item =>
                          ['rectangle', 'edge'].includes(item?.vectorType)
                        );
                        // Multi-line header cell. The second line of this
                        // cell appears below the first line (text within the current table row), and the border follows it.

                        if (!hasBottomBorder) {
                          const rowBottom = range[1] - medianBorderWidth * 2;

                          const isCurrentRowText = (item: any) =>
                            item?.vectorType === 'coordinate' &&
                            (item.index === textBlock.index || item.y >= rowBottom);

                          const hasStackedLines = bottomElements.some(
                            (item: any) => isCurrentRowText(item) && item.index !== textBlock.index
                          );

                          if (hasStackedLines) {
                            const firstOutsideRow = bottomElements.find(
                              (item: any) => !isCurrentRowText(item)
                            );
                            hasBottomBorder = ['rectangle', 'edge'].includes(firstOutsideRow?.vectorType);
                          }
                        }
                      }
                      // A row boundary synthesized from a full-width text gap separates this row
                      // from the one below as reliably as a drawn line, even though no line exists.
                      if (!hasBottomBorder && separatorRows.some(y => Math.abs(y - range[1]) < 0.01)) {
                        hasBottomBorder = true;
                      }
                      // Text-only table: no visible rule or fill anywhere in the group, so a header has nothing to
                      // rest on. The topmost range counts as a header when ALL hold:
                      //   - it has at least 3 blocks and its font/colour differs from the body's dominant one;
                      //   - at least 3 of the following ranges are populated and their typical block count
                      //     (median) is not smaller than 80% of the header's, i.e. the body has the same columns.
                      // A page of plain text (uniform style, few blocks per line) does not pass this.
                      if (!hasBottomBorder && index === 0 && textBlocks.length >= 3 && arr.length >= 5) {
                        const hasVisibleVectors = [...(edges || []), ...(rectangles || [])].some(vector =>
                          isVisibleVector(vector),
                        );
                        const differsFromBody = ['fontName', 'fillColor', 'strokeColor'].some(
                          prop => modeProperties[prop] !== undefined && textBlock?.[prop] !== modeProperties[prop],
                        );

                        if (!hasVisibleVectors && differsFromBody) {
                          const bodyBlockCounts: number[] = [];
                          for (let next = 1; next < Math.min(arr.length - 1, 13); next++) {
                            bodyBlockCounts.push(
                              coordinates.filter(
                                (block: any) => block?.str?.trim() && block.y <= arr[next] && block.y > arr[next + 1],
                              ).length,
                            );
                          }
                          const populated = bodyBlockCounts.filter(count => count > 0).sort((a, b) => a - b);
                          const median = populated[Math.floor(populated.length / 2)] || 0;

                          if (populated.length >= 3 && median >= textBlocks.length * 0.8) {
                            hasBottomBorder = true;
                          }
                        }
                      }
                    }

                    let isIndicator = isHeaderIndicator(textBlock?.['str']);//cell value corresponds to a word in the indicator

                    // A row consisting mostly of numeric values is a data row,
                    // not a table header.
                    let condition =
                      !isMajorityNumericRow &&
                      (
                        (hasMajorityStyle &&
                          hasDistinctStyle &&
                          hasUniformStr &&
                          hasBottomBorder) ||
                        isIndicator
                      );

                    DEBUG_LOG &&
                      console.error('[HEADER FIRST ROW]', {
                        range,
                        isTopTableRow,
                        rowHasColumnRules,
                        cell: textBlock.str,
                        hasMajorityStyle,
                        hasDistinctStyle,
                        hasUniformStr,
                        hasBottomBorder,
                        condition
                      });

                    headerConditions.push(condition);
                  });

                  let isHeader = continuesHeaderAsIndexRow || headerConditions.every(item => item);

                  if (isHeader) {
                    prev[rangeStr] = textBlocks;
                    if (headersCombo.length) {
                      headersCombo.forEach(item => { prev[item.rangeStr] = item.textBlocks; item.isHeader = true; });
                    }
                    headersCombo.push({ rangeStr, textBlocks, isHeader });
                    if (hasColsInfo && rowOccupiedCols) {
                      rowOccupiedCols.forEach(c => cumulativeOccupiedCols.add(c));
                    }
                  }

                  //old:headersCombo.push({ rangeStr, textBlocks, isHeader });//BUG 06-sales-order
                } else {
                  if (!textBlocks?.length) {
                    setDefaultHeaderRows(headersCombo);
                    headersCombo = [];
                    cumulativeOccupiedCols = new Set();
                  }
                }
              }

              if (index == arr.length) {
                setDefaultHeaderRows(headersCombo);
              }

              return prev;
            }, {});

            return headerRows;
          }

          function isNumericLikeText(value: any): boolean {
            return /^[\s$€£]?[-−]?\d[\d\s.,]*%?$/.test(String(value || '').trim());
          }


          // Are there any lines that pass through the interior of the area
          // (the table border and the fill border along the edge are not counted)?
          function hasRulesInsideRegion(
            group: any,
            region: { left: number; right: number; top: number; bottom: number },
            margin: number,
            lineMaxWidth: number
          ): boolean {
            const fillRectangles = (group?.rectangles || []).filter((rect: any) => rect?.fillColor);
            const width = region.right - region.left;
            const height = region.top - region.bottom;

            return (group?.edges || []).some((edge: any) => {
              if (!isVisibleVector(edge) || edge['_isFakeLine'] || isFillBandRemnant(edge, fillRectangles)) {
                return false;
              }
              if (edge.height < lineMaxWidth && edge.width > lineMaxWidth) {
                const y = edge.y + edge.height / 2;
                const overlap = Math.min(edge.x + edge.width, region.right) - Math.max(edge.x, region.left);
                return y > region.bottom + margin && y < region.top - margin && overlap >= width * 0.5;
              }
              if (edge.width < lineMaxWidth && edge.height > lineMaxWidth) {
                const x = edge.x + edge.width / 2;
                const overlap = Math.min(edge.y + edge.height, region.top) - Math.max(edge.y, region.bottom);
                return x > region.left + margin && x < region.right - margin && overlap >= height * 0.5;
              }
              return false;
            });
          }

          // Displays the grid of a borderless table based on text alignment.
          // Returns ONLY the geometry: tableGroup.coordinates blocks are neither created nor modified.
          function inferTextAlignedGrid(tableGroup: any, currentColumnCount: number, lineMaxWidth: number): any {
            const MIN_HEADER_CELLS = 6;
            const MIN_BODY_CELLS = 5;
            const MIN_NUMERIC_CELLS = 3;
            const BODY_FILL_RATIO = 0.75;
            const MAX_SPARSE_ROWS = 2;

            const reject = (reason: string, details: any = {}) => {
              return null;
            };

            if (!Array.isArray(tableGroup?.x) || !Array.isArray(tableGroup?.y)) {
              return reject('group has no bounds');
            }

            const groupLeft = Math.min(...tableGroup.x);
            const groupRight = Math.max(...tableGroup.x);
            const groupTop = Math.max(...tableGroup.y);
            const groupBottom = Math.min(...tableGroup.y);

            // 1. Single-line horizontal blocks within a group (for geometry display only).
            const allBlocks = (tableGroup.coordinates || []).filter(
              (block: any) =>
                block?.str?.trim() &&
                !String(block.str).includes('\n') &&
                [block.x, block.y, block.width, block.height].every(Number.isFinite) &&
                isHorizontalText(block) &&
                block.x >= groupLeft - lineMaxWidth &&
                block.x + block.width <= groupRight + lineMaxWidth &&
                block.y >= groupBottom - lineMaxWidth &&
                block.y <= groupTop + lineMaxWidth
            );
            const unit = +findMod(allBlocks.map((block: any) => block.height)) || 0;
            if (allBlocks.length < MIN_HEADER_CELLS * 2 || !(unit > 0)) {
              return reject('not enough text', { blocks: allBlocks.length });
            }
            const tolerance = unit * 0.3;

            // 2. Fragments within a broader block of the same line are not included in the column output.
            const blocks = allBlocks.filter(
              (candidate: any, index: number) =>
                !allBlocks.some(
                  (other: any, otherIndex: number) =>
                    otherIndex !== index &&
                    Math.abs(other.y - candidate.y) <= tolerance &&
                    other.width > candidate.width + tolerance &&
                    other.x <= candidate.x + tolerance &&
                    other.x + other.width >= candidate.x + candidate.width - tolerance
                )
            );

            // 3. Visual lines along the baseline.
            const rows: Array<{ y: number; blocks: any[] }> = [];
            [...blocks]
              .sort((first: any, second: any) => second.y - first.y || first.x - second.x)
              .forEach((block: any) => {
                const row = rows.find(candidate => Math.abs(candidate.y - block.y) <= tolerance);
                if (row) {
                  row.blocks.push(block);
                } else {
                  rows.push({ y: block.y, blocks: [block] });
                }
              });
            rows.forEach(row => row.blocks.sort((first: any, second: any) => first.x - second.x));

            // 4. The first row of data and the header rows above it.
            const numericCells = (row: any): number =>
              row.blocks.filter((block: any) => isNumericLikeText(block.str)).length;

            const firstBodyIndex = rows.findIndex(
              row => row.blocks.length >= MIN_BODY_CELLS && numericCells(row) >= MIN_NUMERIC_CELLS
            );
            if (firstBodyIndex < 1) {
              return reject('no data row below a header candidate');
            }

            let headerBottomIndex = -1;
            for (let index = firstBodyIndex - 1; index >= 0; index--) {
              if (rows[index].y - rows[firstBodyIndex].y > unit * 3) {
                break;
              }
              if (rows[index].blocks.length >= MIN_HEADER_CELLS) {
                headerBottomIndex = index;
                break;
              }
            }
            if (headerBottomIndex < 0) {
              return reject('no header line above the first data row');
            }

            const headerBottom = rows[headerBottomIndex];
            const upperRow = headerBottomIndex > 0 ? rows[headerBottomIndex - 1] : null;
            const headerTop =
              upperRow && upperRow.blocks.length >= 3 && upperRow.y - headerBottom.y <= unit * 2.5 ? upperRow : null;
            const headerLines = headerTop ? [headerTop, headerBottom] : [headerBottom];

            // 5. Column start positions: the left edge of the cell in the bottom row of the header,
            //    shifted to the left if there is an overlapping cell above it.
            const starts: number[] = [];
            headerBottom.blocks.forEach((block: any) => {
              const overlappingTop = (headerTop ? headerTop.blocks : []).filter(
                (top: any) => top.x < block.x + block.width && top.x + top.width > block.x
              );
              const start = Math.min(block.x, ...overlappingTop.map((top: any) => top.x));
              if (!starts.length || start - starts[starts.length - 1] >= unit) {
                starts.push(start);
              }
            });
            if (starts.length < 4 || starts.length <= currentColumnCount) {
              return reject('text alignment is not finer than the current grid', {
                textColumns: starts.length,
                currentColumns: currentColumnCount
              });
            }

            const margin = unit * 0.5;
            const innerBounds = starts.slice(1).map((start: number) => start - margin);
            const columnOf = (x: number): number => {
              let column = 0;
              while (column < innerBounds.length && x >= innerBounds[column]) {
                column++;
              }
              return column;
            };

            // 6. Body rows: dense rows; up to MAX_SPARSE_ROWS sparse rows are allowed in a row;
            const minPopulated = Math.ceil(starts.length * BODY_FILL_RATIO);
            const populated = (row: any): number => new Set(row.blocks.map((block: any) => columnOf(block.x))).size;

            let lastBodyIndex = firstBodyIndex;
            let sparseRun = 0;
            for (let index = firstBodyIndex; index < rows.length; index++) {
              if (populated(rows[index]) >= minPopulated) {
                lastBodyIndex = index;
                sparseRun = 0;
              } else if (++sparseRun > MAX_SPARSE_ROWS) {
                break;
              }
            }
            const bodyRows = rows.slice(firstBodyIndex, lastBodyIndex + 1);
            if (bodyRows.length < 2) {
              return reject('fewer than two dense data rows');
            }

            // 7. Column and row boundaries.
            const contentBlocks = [...headerLines, ...bodyRows].flatMap((row: any) => row.blocks);
            const bounds = [
              Math.min(...contentBlocks.map((block: any) => block.x)) - margin,
              ...innerBounds,
              Math.max(...contentBlocks.map((block: any) => block.x + block.width)) + margin
            ];

            const baselines = bodyRows.map((row: any) => row.y);
            const lastPitch = baselines[baselines.length - 2] - baselines[baselines.length - 1];
            const headerBaseline = Math.min(...headerLines.flatMap((row: any) => row.blocks).map((block: any) => block.y));
            const headerTopEdge =
              Math.max(...headerLines.flatMap((row: any) => row.blocks).map((block: any) => block.y + block.height)) +
              unit * 0.25;

            const rowBoundaries = [
              headerTopEdge,
              (headerBaseline + baselines[0]) / 2,
              ...baselines.slice(1).map((baseline: number, index: number) => (baselines[index] + baseline) / 2),
              baselines[baselines.length - 1] - lastPitch / 2
            ];

            const left = bounds[0];
            const right = bounds[bounds.length - 1];
            const top = rowBoundaries[0];
            const bottom = rowBoundaries[rowBoundaries.length - 1];

            // If actual rulers pass through the body, that's not the case here.
            if (hasRulesInsideRegion(tableGroup, { left, right, top: rowBoundaries[1], bottom }, unit, lineMaxWidth)) {
              return reject('ruling lines inside the inferred body');
            }


            const headerRange = `${rowBoundaries[0]}-${rowBoundaries[1]}`;
            const headerBlocks = (tableGroup.coordinates || []).filter(
              (block: any) =>
                block?.str?.trim() &&
                Number.isFinite(block.x) &&
                Number.isFinite(block.y) &&
                block.y > rowBoundaries[1] &&
                block.y <= rowBoundaries[0] &&
                block.x >= left &&
                block.x <= right
            );

            return {
              cols: bounds,
              rows: rowBoundaries,
              x: [left, right],
              y: [bottom, top],
              headerRows: { [headerRange]: headerBlocks },
              // “Full” lines so that `createMatrix` doesn't merge cells.
              verticles: bounds.map((x: number) => ({ x, lines: [{ top: bottom, bottom: top }] })),
              horizons: rowBoundaries.map((y: number) => ({ y, lines: [{ left, right }] }))
            };
          }

          /**
 * A title row ("Table: 5 Public Health Outlay ...") is a single line of text whose
 * blocks together cross EVERY interior column boundary, i.e. the row has no cell
 * structure at all (the grid merges it into one full-width cell). Such a row is a
 * caption of the table, not a part of it, even when it is drawn as a coloured bar.
 */
          function trimFullWidthTitleRow(group: any, lineMaxWidth: number): any {
            if (!group?.rows?.length || !group?.cols?.length || group.rows.length < 5 || group.cols.length < 4) {
              return group;
            }

            const rowsDesc = [...group.rows].sort((a, b) => b - a);
            const rowTop = rowsDesc[0];
            const rowBottom = rowsDesc[1];

            const textBlocks = (group.coordinates || []).filter(
              (block: any) =>
                block?.str?.trim() && [block.x, block.y, block.width, block.height].every(Number.isFinite),
            );
            const titleBlocks = textBlocks.filter((block: any) => block.y <= rowTop + 0.5 && block.y > rowBottom);
            if (!titleBlocks.length) {
              return group;
            }

            // 1. One line of text.
            const baseline = titleBlocks[0].y;
            if (titleBlocks.some((block: any) => Math.abs(block.y - baseline) > 1)) {
              return group;
            }

            // 2. A real body (several lines) exists below the row.
            const bodyLines = new Set(
              textBlocks.filter((block: any) => block.y <= rowBottom).map((block: any) => Math.round(block.y)),
            );
            if (bodyLines.size < 3) {
              return group;
            }

            const modalHeight = +findMod(textBlocks.map((block: any) => block.height)) || 0;
            const isOversizedLoneTitle =
              !(group.edges || []).length &&
              titleBlocks.length === 1 &&
              modalHeight > 0 &&
              titleBlocks[0].height >= modalHeight * 1.3;

            // 3. The text crosses every interior column boundary.
            const margin = Math.max(lineMaxWidth * 0.1, 0.3);
            const colsAsc = [...group.cols].sort((a, b) => a - b);
            // Boundaries within a pad width (~5 pt) of the outer edges are shading pads / frame, not columns.
            const outerPad = lineMaxWidth * 1.3;
            const interiorCols = colsAsc.filter(
              x => x - colsAsc[0] > outerPad && colsAsc[colsAsc.length - 1] - x > outerPad,
            );
            const isCrossed = (x: number) =>
              titleBlocks.some((block: any) => block.x + margin < x && x < block.x + block.width - margin);
            if (!interiorCols.every(isCrossed) && !isOversizedLoneTitle) {
              return group;
            }

            const newTop = rowBottom;
            const isBelowNewTop = (item: any) => item.y + (item.height || 0) / 2 <= newTop;

            group.rows = group.rows.filter((y: number) => y <= newTop + 1e-6);
            group.coordinates = (group.coordinates || []).filter((block: any) => !titleBlocks.includes(block));
            group.edges = (group.edges || []).filter(isBelowNewTop);
            group.rectangles = (group.rectangles || []).filter(isBelowNewTop);
            group.rectanglesEdges = (group.rectanglesEdges || []).filter(isBelowNewTop);
            ['edgesRows', 'rectanglesRows', 'synthesizedRows'].forEach(key => {
              if (Array.isArray(group[key])) {
                group[key] = group[key].filter((y: number) => y <= newTop + 0.5);
              }
            });
            group.y = [Math.min(...group.rows), Math.max(...group.rows)];
            group.headerRows = determineHeaderRows({
              coordinates: group.coordinates || [],
              edges: group.edges || [],
              rectangles: group.rectangles || [],
              rows: [...group.rows],
              cols: group.cols || [],
              lineMaxWidth,
              separatorRows: group.synthesizedRows || [],
            });

            return group;
          }

          /**
         * Report header above the table header.
         *
         * Rows such as “FOREST LABORATORIES, INC. DISCLOSURE REPORT” / “Calendar Year - 2012”
         * are inside the table border: each has its own block, and the internal vertical lines
         * do not extend into them (merged cell). They break the header chain: topHeaderRowCount
         * counts only consecutive ranges starting from the top, and the actual header moves into the body.
         *
         * Header rows are discarded only if the row below them has already been recognized as a header.
         */
          function trimTitleBand(group: any, lineMaxWidth: number): any {
            const MAX_BAND_ROWS = 3;
            const MIN_HEADER_BLOCKS = 3;

            if (
              !group?.rows?.length ||
              !group?.cols?.length ||
              group.rows.length < 6 ||
              group.cols.length < 4 ||
              !group?.headerRows
            ) {
              return group;
            }

            const tolerance = Math.max(lineMaxWidth * 0.5, 1);
            const rowsDesc = [...group.rows].sort((a, b) => b - a);

            const textBlocks = (group.coordinates || []).filter(
              (block: any) =>
                block?.str?.trim() &&
                [block.x, block.y, block.width, block.height].every(Number.isFinite)
            );

            const countBlocks = (rowIndex: number): number =>
              textBlocks.filter(
                (block: any) =>
                  block.y >= rowsDesc[rowIndex + 1] - 0.01 && block.y < rowsDesc[rowIndex]
              ).length;

            // The first row contains multiple cells; above it, there are only rows with a single block
            let firstTableRow = -1;

            for (
              let index = 0;
              index < rowsDesc.length - 1 && index <= MAX_BAND_ROWS;
              index++
            ) {
              const blocksCount = countBlocks(index);

              if (blocksCount >= MIN_HEADER_BLOCKS) {
                firstTableRow = index;
                break;
              }

              if (blocksCount > 1) {
                return group;
              }
            }

            if (firstTableRow < 1) {
              return group;
            }

            const newTop = rowsDesc[firstTableRow];
            const bandTop = rowsDesc[0];

            const bandBlocks = textBlocks.filter((block: any) => block.y >= newTop);

            if (!bandBlocks.length) {
              return group;
            }

            // The line below the heading is already recognized as a header
            const isHeaderRecognised = Object.keys(group.headerRows).some((key) => {
              const edges = key.split('-').map(Number).filter(Number.isFinite);

              return edges.length && Math.abs(Math.max(...edges) - newTop) <= tolerance * 2;
            });

            if (!isHeaderRecognised) {
              return group;
            }

            // The internal vertical lines do not extend into the header (merged cell)
            const left = Math.min(...group.cols);
            const right = Math.max(...group.cols);
            const outerPad = lineMaxWidth * 1.3;

            const crossesBand = (group.edges || []).some((edge: any) => {
              if (!isVisibleVector(edge) || edge['_isFakeLine']) {
                return false;
              }

              if (!(edge.width < lineMaxWidth && edge.height > lineMaxWidth)) {
                return false;
              }

              const x = edge.x + edge.width / 2;

              if (x <= left + outerPad || x >= right - outerPad) {
                return false;
              }

              const overlap =
                Math.min(edge.y + edge.height, bandTop) - Math.max(edge.y, newTop);

              return overlap > Math.max(lineMaxWidth, 1);
            });

            if (crossesBand) {
              return group;
            }

            DEBUG_LOG &&
              console.error('[TITLE BAND TRIMMED]', {
                rows: firstTableRow,
                titles: bandBlocks.map((block: any) => String(block.str).trim()),
                newTop: +newTop.toFixed(3),
              });

            const isBelowNewTop = (item: any): boolean =>
              item.y + (item.height || 0) / 2 <= newTop + tolerance;

            group.rows = group.rows.filter((y: number) => y <= newTop + 1e-6);
            group.coordinates = (group.coordinates || []).filter(
              (block: any) => !bandBlocks.includes(block)
            );
            group.edges = (group.edges || []).filter(isBelowNewTop);
            group.rectangles = (group.rectangles || []).filter(isBelowNewTop);
            group.rectanglesEdges = (group.rectanglesEdges || []).filter(isBelowNewTop);

            ['edgesRows', 'rectanglesRows', 'synthesizedRows'].forEach((key) => {
              if (Array.isArray(group[key])) {
                group[key] = group[key].filter((y: number) => y <= newTop + 0.5);
              }
            });

            group.y = [Math.min(...group.rows), Math.max(...group.rows)];

            group.headerRows = determineHeaderRows({
              coordinates: group.coordinates || [],
              edges: group.edges || [],
              rectangles: group.rectangles || [],
              rows: [...group.rows],
              cols: group.cols || [],
              lineMaxWidth,
              separatorRows: group.synthesizedRows || [],
            });

            return group;
          }

          /**
           * A header drawn as one filled band over several grid rows (merged cells, two header levels) with full-width
           * title rows above it: the titles are not part of the table, the rows of the band are its header.
           */
                    /**
           * A header drawn as one filled band over several grid rows (merged cells, two header levels) with full-width
           * title rows above it: the titles are not part of the table, the rows of the band are its header.
           */
          function trimBandedHeaderTitles(group: any, pageGroup, lineMaxWidth: number): any {
            const TOLERANCE = 1.5;

            if (!group?.rows?.length || !group?.cols?.length || group.rows.length < 5) {
              return group;
            }

            const rowsDescending: number[] = [...group.rows].sort((a, b) => b - a);
            const left = Math.min(...group.cols);
            const right = Math.max(...group.cols);
            const gridTop = rowsDescending[0];
            const gridBottom = rowsDescending[rowsDescending.length - 1];
            // the band may be missing from the group's own rectangles: it can stick out of the columns by a fraction of a point
            const rectangles = uniqueArr(
              [...(group.rectangles || []), ...(pageGroup?.rectangles || [])].filter(
                (rect: any) =>
                  rect?.fillColor &&
                  rect.x < right + TOLERANCE &&
                  rect.x + rect.width > left - TOLERANCE &&
                  rect.y >= gridBottom - TOLERANCE &&
                  rect.y + rect.height <= gridTop + TOLERANCE
              ),
              ['x', 'y', 'width', 'height']
            );
            const band = findHeaderBand({ rowsDescending, rectangles, left, right, tolerance: TOLERANCE });

            if (!band) {
              const wideFills = rectangles.filter((rect: any) => rect.width >= (right - left) * 0.9);

              DEBUG_LOG &&
                wideFills.length &&
                console.error('[HEADER BAND] not found', {
                  rows: rowsDescending.map(y => +y.toFixed(2)),
                  wideFills: wideFills.map((rect: any) => [+rect.y.toFixed(2), +(rect.y + rect.height).toFixed(2), rect.fillColor]),
                });

              return group;
            }

            const textBlocks = (group.coordinates || []).filter((block: any) => block?.str?.trim() && Number.isFinite(block.y));
            // a title row is one phrase: its text fragments (RTL text comes in pieces) follow each other without gaps
            const isTitleRow = (rowIndex: number): boolean => {
              const blocks = textBlocks
                .filter((block: any) => block.y >= rowsDescending[rowIndex + 1] - 0.01 && block.y < rowsDescending[rowIndex])
                .sort((a: any, b: any) => a.x - b.x);
              const maxGap = Math.max(1.5 * Math.max(0, ...blocks.map((block: any) => block.height || 0)), 6);
              let reach = -Infinity;

              return blocks.every((block: any, index: number) => {
                const isConnected = index === 0 || block.x - reach <= maxGap;

                reach = Math.max(reach, block.x + (block.width || 0));

                return isConnected;
              });
            };
            const hasOnlyTitlesAbove = Array.from({ length: band.firstRow }, (_, index) => index).every(isTitleRow);

            if (!hasOnlyTitlesAbove) {
              DEBUG_LOG && console.error('[HEADER BAND] rows above the band are not titles', { firstRow: band.firstRow });

              return group;
            }

            if (band.firstRow > 0) {
              const newTop = rowsDescending[band.firstRow];
              const isBelowNewTop = (item: any): boolean => item.y + (item.height || 0) / 2 <= newTop + TOLERANCE;

              DEBUG_LOG &&
                console.error('[HEADER BAND TRIMMED]', {
                  titleRows: band.firstRow,
                  headerRows: band.lastRow - band.firstRow + 1,
                  newTop: +newTop.toFixed(3),
                });

              group.rows = group.rows.filter((y: number) => y <= newTop + 1e-6);
              group.coordinates = (group.coordinates || []).filter((block: any) => block.y < newTop);
              group.edges = (group.edges || []).filter(isBelowNewTop);
              group.rectangles = (group.rectangles || []).filter(isBelowNewTop);
              group.rectanglesEdges = (group.rectanglesEdges || []).filter(isBelowNewTop);
              ['edgesRows', 'rectanglesRows', 'synthesizedRows'].forEach(key => {
                if (Array.isArray(group[key])) {
                  group[key] = group[key].filter((y: number) => y <= newTop + 0.5);
                }
              });
              group.y = [Math.min(...group.rows), Math.max(...group.rows)];
            }

            const headerRows = determineHeaderRows({
              coordinates: group.coordinates || [],
              edges: group.edges || [],
              rectangles: group.rectangles || [],
              rows: [...group.rows],
              cols: group.cols || [],
              lineMaxWidth,
              separatorRows: group.synthesizedRows || [],
            });

            // the usual detection stays; the rows of the band are added to what it found
            for (let index = band.firstRow; index <= band.lastRow; index++) {
              const key = `${rowsDescending[index]}-${rowsDescending[index + 1]}`;

              if (!headerRows[key]) {
                headerRows[key] = filterBlocks(group.coordinates || [], {
                  y: [rowsDescending[index], rowsDescending[index + 1]],
                  strictIntersecting: true,
                });
              }
            }

            group.headerRows = headerRows;

            return group;
          }

          /**
           * Some producers draw cell shading line by line: every text line of a cell gets its own
           * rectangle, plus narrow (~5 pt) "pad" rectangles on its sides. The seams between such
           * pieces are not cell borders. A row boundary is a shading seam when
           *   - no real (visible, thin) horizontal rule lies on it,
           *   - same-coloured pieces touch each other there and at least one of them is a pad,
           *   - it is not the only boundary separating two text blocks of one column.
           * Seam rows are dropped so one visual row stays one grid row.
           */
          function removeFillSeamRows(group: any, lineMaxWidth: number): any {
            if (!group?.rows?.length || group.rows.length < 5) {
              return group;
            }

            const tolerance = 1.5;
            const minPieceThickness = 3; // thinner fills are rules, not shading
            const maxPadSize = lineMaxWidth * 1.3; // pads are ~5 pt wide

            const fillPieces = [
              ...(group.rectangles || []),
              ...(group.edges || []).filter(
                (edge: any) =>
                  edge?.fillColor && !edge._isFakeLine && Math.min(edge.width, edge.height) >= minPieceThickness,
              ),
            ].filter(
              (piece: any) => piece?.fillColor && isVisibleVector(piece) && piece.width > 0 && piece.height > 0,
            );
            if (!fillPieces.length) {
              return group;
            }

            const ruleCenters: number[] = (group.edges || [])
              .filter(
                (edge: any) =>
                  isVisibleVector(edge) &&
                  !edge._isFakeLine &&
                  edge.height < minPieceThickness &&
                  edge.width > lineMaxWidth,
              )
              .map((edge: any) => edge.y + edge.height / 2);

            const textBlocks = (group.coordinates || []).filter(
              (block: any) =>
                block?.str?.trim() && [block.x, block.y, block.width, block.height].every(Number.isFinite),
            );
            const rowsAsc = [...group.rows].sort((a, b) => a - b);

            const hasRuleAt = (y: number) => ruleCenters.some(center => Math.abs(center - y) <= tolerance);

            const isPad = (piece: any) => Math.min(piece.width, piece.height) <= maxPadSize;

            // Middle pieces of a cell are not narrow themselves, but they are flanked by pads.
            const hasPadNeighbour = (piece: any) =>
              fillPieces.some(
                (other: any) =>
                  other !== piece &&
                  isPad(other) &&
                  isSameFillColor(other, piece) &&
                  (Math.abs(other.x + other.width - piece.x) <= 0.3 ||
                    Math.abs(piece.x + piece.width - other.x) <= 0.3) &&
                  Math.min(other.y + other.height, piece.y + piece.height) - Math.max(other.y, piece.y) > 0,
              );

            const hasShadingSeamAt = (y: number) => {
              const above = fillPieces.filter(
                (piece: any) => Math.abs(piece.y - y) <= tolerance && piece.y + piece.height > y + tolerance,
              );
              const below = fillPieces.filter(
                (piece: any) =>
                  Math.abs(piece.y + piece.height - y) <= tolerance && piece.y < y - tolerance,
              );
              const touching = above.some((first: any) =>
                below.some(
                  (second: any) =>
                    isSameFillColor(first, second) &&
                    Math.min(first.x + first.width, second.x + second.width) - Math.max(first.x, second.x) > 0,
                ),
              );
              if (!touching) {
                return false;
              }
              return [...above, ...below].some((piece: any) => isPad(piece) || hasPadNeighbour(piece));
            };

            // y is the only boundary between two vertically adjacent text blocks of one column?
            const separatesText = (y: number) => {
              const above = textBlocks.filter((block: any) => block.y >= y - tolerance);
              const below = textBlocks.filter((block: any) => block.y + block.height <= y + tolerance);
              return above.some((upper: any) =>
                below.some((lower: any) => {
                  const overlap =
                    Math.min(upper.x + upper.width, lower.x + lower.width) - Math.max(upper.x, lower.x);
                  if (overlap <= 0) {
                    return false;
                  }
                  const from = lower.y + lower.height - tolerance;
                  const to = upper.y + tolerance;
                  return !rowsAsc.some(row => Math.abs(row - y) > tolerance && row >= from && row <= to);
                }),
              );
            };

            const seamRows = rowsAsc
              .slice(1, -1) // never touch the outer boundaries
              .filter(y => !hasRuleAt(y) && hasShadingSeamAt(y) && !separatesText(y));
            if (!seamRows.length) {
              return group;
            }

            const isSeamValue = (value: number) => seamRows.some(y => Math.abs(y - value) <= tolerance);
            group.rows = group.rows.filter((y: number) => !seamRows.includes(y));
            ['edgesRows', 'rectanglesRows', 'synthesizedRows'].forEach(key => {
              if (Array.isArray(group[key])) {
                group[key] = group[key].filter((y: number) => !isSeamValue(y));
              }
            });
            group.y = [Math.min(...group.rows), Math.max(...group.rows)];
            group.headerRows = determineHeaderRows({
              coordinates: group.coordinates || [],
              edges: group.edges || [],
              rectangles: group.rectangles || [],
              rows: [...group.rows],
              cols: group.cols || [],
              lineMaxWidth,
              separatorRows: group.synthesizedRows || [],
            });
            return group;
          }

          /**
 * Per-line cell shading is drawn as a wide piece plus narrow (~5 pt) pads on its sides.
 * The OUTER side of a pad lies on the real column boundary (it coincides with an end of a
 * visible rule, i.e. with `edgesCols`); the INNER side is only a shading seam and must not
 * become a column boundary.
 */
          function removeFillPadColumns(group: any, lineMaxWidth: number): any {
            if (!group?.cols?.length || group.cols.length < 5) {
              return group;
            }

            const minPieceThickness = 3;
            const maxPadSize = lineMaxWidth * 1.3;
            const sideTolerance = 0.8;
            const strokeTolerance = 1.5;

            const realCols: number[] = group.edgesCols || [];
            if (!realCols.length) {
              return group;
            }
            const isNearRealCol = (x: number) => realCols.some(real => Math.abs(real - x) <= strokeTolerance);

            const fillPieces = [
              ...(group.rectangles || []),
              ...(group.edges || []).filter(
                (edge: any) =>
                  edge?.fillColor && !edge._isFakeLine && Math.min(edge.width, edge.height) >= minPieceThickness,
              ),
            ].filter(
              (piece: any) => piece?.fillColor && isVisibleVector(piece) && piece.width > 0 && piece.height > 0,
            );
            if (!fillPieces.length) {
              return group;
            }

            const innerSides: number[] = [];
            fillPieces.forEach((pad: any) => {
              const isVerticalPad =
                pad.width >= minPieceThickness && pad.width <= maxPadSize && pad.height >= pad.width * 1.5;
              if (!isVerticalPad) {
                return;
              }
              fillPieces.forEach((main: any) => {
                if (main === pad || main.width <= maxPadSize || !isSameFillColor(main, pad)) {
                  return;
                }
                const overlapY = Math.min(pad.y + pad.height, main.y + main.height) - Math.max(pad.y, main.y);
                if (overlapY <= 0) {
                  return;
                }
                const mainOnRight = Math.abs(main.x - (pad.x + pad.width)) <= 0.3;
                const mainOnLeft = Math.abs(main.x + main.width - pad.x) <= 0.3;
                if (mainOnRight && isNearRealCol(pad.x)) {
                  innerSides.push(pad.x + pad.width);
                }
                if (mainOnLeft && isNearRealCol(pad.x + pad.width)) {
                  innerSides.push(pad.x);
                }
              });
            });
            if (!innerSides.length) {
              return group;
            }

            const colsAsc = [...group.cols].sort((a, b) => a - b);
            const removable = colsAsc
              .slice(1, -1) // never touch the outer boundaries
              .filter(x => !isNearRealCol(x) && innerSides.some(side => Math.abs(side - x) <= sideTolerance));
            if (!removable.length) {
              return group;
            }

            group.cols = group.cols.filter((x: number) => !removable.includes(x));
            if (Array.isArray(group.rectanglesCols)) {
              group.rectanglesCols = group.rectanglesCols.filter(
                (x: number) => !removable.some(removed => Math.abs(removed - x) <= sideTolerance),
              );
            }
            group.headerRows = determineHeaderRows({
              coordinates: group.coordinates || [],
              edges: group.edges || [],
              rectangles: group.rectangles || [],
              rows: [...(group.rows || [])],
              cols: group.cols || [],
              lineMaxWidth,
              separatorRows: group.synthesizedRows || [],
            });
            return group;
          }

          /**
 * Text-only table (no visible rules, no fills). A band between two row boundaries that is
 * thinner than a text line and holds no text is a gap, not a row: e.g. the white space between
 * a multi-line header and the first body line. The text of a multi-line cell stands on the
 * UPPER boundary of such a gap (its lowest baseline) and is assigned to the band below, so the
 * header splits into two rows. Removing the upper boundary attaches the gap to the band above.
 */
          function absorbThinEmptyBands(group: any, lineMaxWidth: number): any {
            if (!group?.rows?.length || group.rows.length < 5) {
              return group;
            }
            // Rules or fills exist: the boundaries are drawn, leave them alone.
            if ((group.edgesRows || []).length || (group.rectanglesRows || []).length) {
              return group;
            }

            const textBlocks = (group.coordinates || []).filter(
              (block: any) =>
                block?.str?.trim() && Number.isFinite(block.y) && Number.isFinite(block.height),
            );
            const modalTextHeight = +findMod(textBlocks.map((block: any) => block.height)) || 0;
            if (!(modalTextHeight > 0)) {
              return group;
            }

            const tolerance = Math.max(lineMaxWidth * 0.2, 0.6);
            const rowsDesc = [...group.rows].sort((a, b) => b - a);
            const removed: number[] = [];

            // Interior bands only: the first and the last band are never touched.
            for (let index = 1; index < rowsDesc.length - 2; index++) {
              const upper = rowsDesc[index];
              const lower = rowsDesc[index + 1];
              if (upper - lower >= modalTextHeight * 0.9) {
                continue;
              }
              const hasText = textBlocks.some((block: any) => {
                const overlap = Math.min(block.y + block.height, upper) - Math.max(block.y, lower);
                return overlap > tolerance;
              });
              if (!hasText) {
                removed.push(upper);
              }
            }
            if (!removed.length) {
              return group;
            }

            group.rows = group.rows.filter((y: number) => !removed.includes(y));
            group.y = [Math.min(...group.rows), Math.max(...group.rows)];
            group.headerRows = determineHeaderRows({
              coordinates: group.coordinates || [],
              edges: group.edges || [],
              rectangles: group.rectangles || [],
              rows: [...group.rows],
              cols: group.cols || [],
              lineMaxWidth,
              separatorRows: group.synthesizedRows || [],
            });
            return group;
          }

          function trimUnsupportedTrailingRows(group, lineMaxWidth) {
            if (!group.rows?.length || !group.cols?.length || group.rows.length < 4) return group;

            let sortedRows = [...group.rows].sort((a, b) => b - a);
            let sortedCols = [...group.cols].sort((a, b) => a - b);
            let fullColsCount = sortedCols.length - 1;
            const lastRowY = sortedRows[sortedRows.length - 1];
            // Вертикали у нижней рамки заканчиваются не доходя до неё, допуск шире, чем внутри
            const bottomReach = Math.max(1.5, (group.borderSize || 0.57) * 3);
            let realEdges = (group.edges || []).filter(e => isVisibleVector(e) && !e['_isFakeLine']);

            DEBUG_LOG &&
              console.error('[TRIM TRAILING INPUT]', {
                rows: sortedRows.length,
                bottom: +lastRowY.toFixed(3),
                fullColsCount,
                realVerticalRules: realEdges.filter(
                  (edge: any) => edge.width < lineMaxWidth * 2 && edge.height > lineMaxWidth
                ).length,
                realHorizontalRules: realEdges.filter(
                  (edge: any) => edge.height < lineMaxWidth && edge.width > lineMaxWidth
                ).length,
              });

            function analyzeRange(topY: number, bottomY: number) {
              const isTableBottom = Math.abs(bottomY - lastRowY) < 0.01;
              const bottomTolerance = isTableBottom ? bottomReach : 1;
              let edgesInRange = realEdges.filter(e => e.y <= topY + 1 && e.y >= bottomY - 1);
              let textBlocks = (group.coordinates || []).filter(c => c?.str?.trim() && c.y <= topY + 1 && c.y > bottomY - 1);
              let usedCols = new Set<number>();

              textBlocks.forEach(tb => {
                for (let ci = 0; ci < sortedCols.length - 1; ci++) {
                  if (tb.x >= sortedCols[ci] - 1 && tb.x + tb.width <= sortedCols[ci + 1] + 1) usedCols.add(ci);
                }
              });

              // A column without its own text in this narrow Y-band may still
              // be effectively occupied—for example, a rowspan cell whose text
              // is anchored higher up, within a taller combined area that
              // only partially overlaps this specific row (exactly the case
              // of “Pellentesque” in fpdf_example-1.pdf). If a column lies entirely
              // between two actual vertical edges, each of which
              // extends to the FULL height of that row, this is direct structural
              // proof that a cell is present here—regardless of where
              // its text physically begins.
              const fullHeightEdgeXs = [
                ...new Set(
                  realEdges
                    .filter((edge: any) => {
                      const isVertical = edge.width < lineMaxWidth * 2 && edge.height > lineMaxWidth;
                      if (!isVertical) return false;
                      return edge.y + edge.height >= topY - 1 && edge.y <= bottomY + bottomTolerance;
                    })
                    .map((edge: any) => edge.x)
                ),
              ].sort((a: any, b: any) => a - b);

              for (let fi = 0; fi < fullHeightEdgeXs.length - 1; fi++) {
                const left: any = fullHeightEdgeXs[fi];
                const right: any = fullHeightEdgeXs[fi + 1];
                for (let ci = 0; ci < sortedCols.length - 1; ci++) {
                  if (sortedCols[ci] >= left - 1 && sortedCols[ci + 1] <= right + 1) {
                    usedCols.add(ci);
                  }
                }
              }

              return { edgesInRange, usedCols, textBlocks };
            }

            // we check from the end of the group to the beginning: the string is considered
            // "unsupported" if there are no real edges next to it at all,
            // or a narrow slice of columns was used (< 60% of the full set) —
            // this is exactly the signature of your two PDFs (empty edges on the left / only
            // right columns)
            let cutIndex = -1;
            for (let i = 0; i < sortedRows.length - 1; i++) {
              let { edgesInRange, usedCols, textBlocks } = analyzeRange(sortedRows[i], sortedRows[i + 1]);
              if (!textBlocks.length) continue;
              let hasWideTextCoverage = fullColsCount > 0 && usedCols.size >= fullColsCount * 0.6;
              let unsupported =
                !hasWideTextCoverage &&
                (
                  edgesInRange.length === 0 ||
                  (usedCols.size > 0 && usedCols.size < fullColsCount * 0.6)
                );
              // 2) в цикле по диапазонам: после вычисления unsupported, до `if (!unsupported)`
              DEBUG_LOG &&
                i >= sortedRows.length - 8 &&
                console.error('[TRIM TRAILING RANGE]', {
                  top: +sortedRows[i].toFixed(3),
                  bottom: +sortedRows[i + 1].toFixed(3),
                  textBlocks: textBlocks.length,
                  usedCols: usedCols.size,
                  fullColsCount,
                  edgesInRange: edgesInRange.length,
                  unsupported,
                });
              if (!unsupported) { cutIndex = -1; continue; }
              if (cutIndex === -1) cutIndex = i;
            }

            // cutIndex now points to the FIRST line of the longest
            // unanchored tail, if it extends to the end of the group
            if (cutIndex === -1) return group;
            let tailIsUnbroken = true;
            for (let j = cutIndex; j < sortedRows.length - 1; j++) {
              let { edgesInRange, usedCols, textBlocks } = analyzeRange(sortedRows[j], sortedRows[j + 1]);
              if (!textBlocks.length) continue;
              let hasWideTextCoverage = fullColsCount > 0 && usedCols.size >= fullColsCount * 0.6;
              let unsupported =
                //!hasWideTextCoverage &&
                (
                  edgesInRange.length === 0 ||
                  (usedCols.size > 0 && usedCols.size < fullColsCount * 0.6)
                );

              if (!unsupported) { tailIsUnbroken = false; break; }
            }
            if (!tailIsUnbroken || cutIndex < 2) return group; // we don’t cut if it’s not the tail or almost the entire table

            let cutoffY = sortedRows[cutIndex];

            DEBUG_LOG && console.error('[TRIM TRAILING CUT]', { cutoffY: +cutoffY.toFixed(3), cutIndex });
            group.rows = group.rows.filter(y => y >= cutoffY);
            group.coordinates = (group.coordinates || []).filter(c => c.y >= cutoffY - 1);
            group.edges = (group.edges || []).filter(e => e.y >= cutoffY - 1);
            group.rectangles = (group.rectangles || []).filter(r => r.y >= cutoffY - 1);

            group.headerRows = determineHeaderRows({
              coordinates: group.coordinates || [],
              edges: group.edges || [],
              rectangles: group.rectangles || [],
              rows: group.rows || [],
              cols: group.cols || [],
              lineMaxWidth,
            });
            return group;
          }

          /**
 * splitGroups() cuts a group at every gap row without text. A single row that
 * follows such a gap (a totals row such as "ALL INDIA") ends up in a range of
 * two values, and ranges of two values are discarded as noise.
 *
 * A short tail is attached back to the preceding range when it is a real
 * continuation of the same table:
 *   - it is close to the table (gap <= text line tolerance),
 *   - its text occupies (nearly) the same columns as the table body,
 *   - its values have the same kind (number / text) as the body column,
 *   - if the table is drawn with horizontal lines, such lines span the
 *     table width next to the tail.
 */
          function rescueContinuationRanges(options: {
            rowsRanges: number[][];
            group: any;
            globalGroup: any;
          }): number[][] {
            const { rowsRanges, group, globalGroup } = options;

            const cols = [...(group.cols || [])].sort((a, b) => a - b);
            const columnCount = cols.length - 1;

            if (rowsRanges.length < 2 || columnCount < 2) {
              return rowsRanges;
            }

            const textBlocks = (group.coordinates || []).filter(
              block => block?.str?.trim() && Number.isFinite(block.y)
            );

            const getColumn = (block: any): number => {
              const center = block.x + (block.width || 0) / 2;

              for (let column = 0; column < columnCount; column++) {
                if (center >= cols[column] && center < cols[column + 1]) {
                  return column;
                }
              }

              return -1;
            };

            const getKind = (block: any): string =>
              /^[-+\u2212]?\d[\d.,\s]*%?$/.test(block.str.trim()) ? 'number' : 'text';

            // Same convention as extractTableData(): baseline <= top && baseline > bottom
            const getBlocksBetween = (top: number, bottom: number) =>
              textBlocks.filter(block => block.y <= top && block.y > bottom);

            const tableLeft = cols[0];
            const tableRight = cols[cols.length - 1];
            const tableWidth = tableRight - tableLeft;

            const isHorizontalLine = (edge: any) =>
              isVisibleVector(edge) && edge.height < lineMaxWidth && edge.width > lineMaxWidth;

            const groupHasLines = (group.edges || []).some(isHorizontalLine);

            const horizontalLines = uniqueArr(
              [...(group.edges || []), ...(globalGroup?.edges || [])].filter(isHorizontalLine),
              ['x', 'y', 'width', 'height']
            );

            const getLineCoverage = (boundaries: number[]): number => {
              let covered = 0;

              horizontalLines.forEach(edge => {
                const center = edge.y + edge.height / 2;

                if (!boundaries.some(boundary => Math.abs(boundary - center) <= 1.5)) {
                  return;
                }

                covered += Math.max(
                  0,
                  Math.min(edge.x + edge.width, tableRight) - Math.max(edge.x, tableLeft)
                );
              });

              return tableWidth > 0 ? covered / tableWidth : 0;
            };

            const rawTolerance = calculateToleranceValue(group.coordinates || []);
            const tolerance = Number.isFinite(rawTolerance) ? rawTolerance : 0;

            const isContinuation = (previous: number[], tail: number[]): boolean => {
              const bodyTop = previous[0];
              const bodyBottom = previous[previous.length - 1];
              const tailTop = tail[0];
              const tailBottom = tail[tail.length - 1];

              const round = (values: number[]) => values.map(value => +value.toFixed(2));

              if (Math.abs(tailTop - bodyBottom) > 1e-6 || tail.length < 2) {
                return false;
              }

              // Gap between the body and the first boundary of the tail
              const gap = tail.length >= 3 ? bodyBottom - tail[1] : 0;

              const tailBlocks = getBlocksBetween(tailTop, tailBottom)
                .filter(block => getColumn(block) >= 0);

              const bodyKindCounts: Array<Record<string, number>> =
                Array.from({ length: columnCount }, () => ({}));

              getBlocksBetween(bodyTop, bodyBottom).forEach(block => {
                const column = getColumn(block);

                if (column >= 0) {
                  const kind = getKind(block);
                  bodyKindCounts[column][kind] = (bodyKindCounts[column][kind] || 0) + 1;
                }
              });

              const bodyKinds = bodyKindCounts.map(counts => {
                const kinds = Object.keys(counts);

                return kinds.length
                  ? kinds.reduce((best, kind) => counts[kind] > counts[best] ? kind : best)
                  : null;
              });

              const occupiedBodyColumns = bodyKinds.filter(Boolean).length;
              const tailColumns = new Set(tailBlocks.map(getColumn));

              const kindRatio = tailBlocks.length
                ? tailBlocks.filter(block => bodyKinds[getColumn(block)] === getKind(block)).length
                / tailBlocks.length
                : 0;

              const lineCoverage = getLineCoverage(tail);

              const accepted =
                tailBlocks.length > 0
                && gap <= tolerance
                && tailColumns.size >= Math.max(2, Math.ceil(occupiedBodyColumns * 0.7))
                && kindRatio >= 0.8
                && (!groupHasLines || lineCoverage >= 0.85);

              return accepted;
            };

            const result: number[][] = [];

            for (let index = 0; index < rowsRanges.length;) {
              const range = rowsRanges[index];

              if (range.length > 2) {
                result.push([...range]);
                index++;
                continue;
              }

              // Collect consecutive short ranges: a gap row and the row after it
              const chain: number[][] = [];

              while (index < rowsRanges.length && rowsRanges[index].length <= 2) {
                chain.push(rowsRanges[index]);
                index++;
              }

              const previous = result[result.length - 1];
              const tail = [...new Set(chain.flat())].sort((a, b) => b - a);

              if (previous && previous.length > 2 && tail.length && isContinuation(previous, tail)) {
                const previousBottom = previous[previous.length - 1];
                previous.push(...tail.filter(value => value < previousBottom - 1e-6));
              } else {
                result.push(...chain);
              }
            }

            return result;
          }


          /**
           * Returns the index of the column the block starts in, or -1.
           * Mirrors the column lookup of extractTableData: a block that starts a hair before
           * a border belongs to the column on the right of it.
           */
          function getBlockColumnIndex(cols: number[], x: number): number {
            const SNAP_TOLERANCE = 1.5;

            for (let index = 0; index < cols.length - 1; index++) {
              const left = index === 0 ? cols[0] - SNAP_TOLERANCE : cols[index];

              if (x < left || x >= cols[index + 1]) {
                continue;
              }

              const hasNextColumn = index + 1 < cols.length - 1;

              return hasNextColumn && cols[index + 1] - x <= SNAP_TOLERANCE ? index + 1 : index;
            }

            return -1;
          }

          /** Cell texts of one row of blocks: one item per column, stacked blocks joined with a line break. */
          function getRowCellTexts(blocks: any[], cols: number[]): string[] {
            const cells: string[][] = Array.from({ length: cols.length - 1 }, (): string[] => []);

            [...blocks]
              .sort((first: any, second: any) => second.y - first.y || first.x - second.x)
              .forEach((block: any) => {
                const column = getBlockColumnIndex(cols, block.x);

                if (column >= 0) {
                  cells[column].push(String(block.str || ''));
                }
              });

            return cells.map(parts => parts.join('\n'));
          }

          /** Texts of the blocks grouped by column; blocks listed in excludedIndexes are skipped. */
          function getColumnTexts(blocks: any[], cols: number[], excludedIndexes: Set<any>): string[][] {
            const columns: string[][] = Array.from({ length: cols.length - 1 }, (): string[] => []);

            (blocks || []).forEach((block: any) => {
              const isText = !!block?.str?.trim() && !block.images?.length && Number.isFinite(block.x);

              if (!isText || excludedIndexes.has(block.index)) {
                return;
              }

              const column = getBlockColumnIndex(cols, block.x);

              if (column >= 0) {
                columns[column].push(block.str);
              }
            });

            return columns;
          }

          /**
           * Some documents draw the header as a separate box floating above the table: a gap
           * (sometimes with a frame of its own) separates it from the first row. Such a header is
           * not clustered with the body, so the first row of the body is mistaken for the header.
           *
           * The step acts only when both conditions hold:
           *  1. every row currently recognised as the header has the same cell formats as the rows
           *     below it, i.e. the "header" is in fact the body (see isRowMatchingColumnFormats);
           *  2. right above the table there is a free band of text whose cells line up with the
           *     table columns and do not look like the body, i.e. a real header.
           *
           * The band becomes the only header row. The gap between the band and the body is absorbed
           * by that row, and the first body row returns to the body.
           */
          function attachDetachedHeaderRow(group: any, pageGroup: any, allGroups: any[], lineMaxWidth: number): any {
            const MAX_DISTANCE_IN_LINES = 3; // table top -> nearest header text
            const MAX_LINE_GAP_IN_LINES = 1.5; // gap between blocks of the header band
            const MIN_COLUMN_SHARE = 0.8; // share of the body columns the band must cover
            const RULE_MIN_COVERAGE = 0.85; // share of the table width a rule must span to count
            const RULE_REACH_IN_LINES = 2; // how far above the text the top rule may be
            const AXIS_TOLERANCE = 1.5;

            const headerRowBlocks = Object.values(group?.headerRows || {}).filter(Array.isArray) as any[][];

            if (
              group?.isPanelTable ||
              !headerRowBlocks.length ||
              !pageGroup?.coordinates?.length ||
              !group?.rows?.length ||
              !group?.cols?.length
            ) {
              return group;
            }

            const cols = [...group.cols].sort((a: number, b: number) => a - b);

            if (cols.length < 3) {
              return group;
            }

            // 1. The recognised header must be made of body rows.
            const headerIndexes = new Set(headerRowBlocks.flat().map((block: any) => block?.index));
            const bodyColumns = getColumnTexts(group.coordinates, cols, headerIndexes);
            const isHeaderMadeOfBody = headerRowBlocks.every(blocks =>
              isRowMatchingColumnFormats(getRowCellTexts(blocks, cols), bodyColumns)
            );

            if (!isHeaderMadeOfBody) {
              return group;
            }

            const reject = (reason: string, details: Record<string, unknown> = {}): any => {
              DEBUG_LOG && console.error('[DETACHED HEADER REJECTED]', reason, details);

              return group;
            };

            const tableTop = Math.max(...group.rows);
            const tableLeft = cols[0];
            const tableRight = cols[cols.length - 1];
            const tableWidth = tableRight - tableLeft;
            const textHeight =
              +findMod(
                (group.coordinates || []).filter((block: any) => block?.str?.trim()).map((block: any) => block.height)
              ) || 0;

            if (!(tableWidth > 0) || !(textHeight > 0)) {
              return reject('table has no size', { tableWidth, textHeight });
            }

            // 2. Find the free band of text right above the table.
            const claimedByOthers = new Set<any>();

            allGroups.forEach((other: any) => {
              if (other !== group) {
                (other.coordinates || []).forEach((block: any) => claimedByOthers.add(block.index));
              }
            });

            const candidates = pageGroup.coordinates
              .filter((block: any) => {
                const hasText = !!block?.str?.trim() && !block.images?.length;
                const hasBox = [block?.x, block?.y, block?.width, block?.height].every(Number.isFinite);

                if (!hasText || !hasBox || !isHorizontalText(block)) {
                  return false;
                }

                if (claimedByOthers.has(block.index) || headerIndexes.has(block.index)) {
                  return false;
                }

                const centerX = block.x + block.width / 2;

                return (
                  block.y >= tableTop - AXIS_TOLERANCE &&
                  centerX >= tableLeft - AXIS_TOLERANCE &&
                  centerX <= tableRight + AXIS_TOLERANCE
                );
              })
              .sort((first: any, second: any) => first.y - second.y);

            const band: any[] = [];
            let bandBottom = Infinity;
            let bandTop = tableTop;

            for (const block of candidates) {
              const maxGap = (band.length ? MAX_LINE_GAP_IN_LINES : MAX_DISTANCE_IN_LINES) * textHeight;

              if (block.y - bandTop > maxGap) {
                break;
              }

              band.push(block);
              bandBottom = Math.min(bandBottom, block.y);
              bandTop = Math.max(bandTop, block.y + block.height);
            }

            if (band.length < 2) {
              return reject('no text band above the table', { blocksInBand: band.length });
            }

            // The band must line up with the table columns.
            const bandColumns = band.map((block: any) => getBlockColumnIndex(cols, block.x));

            if (bandColumns.includes(-1)) {
              return reject('band block starts outside of the table columns');
            }

            const innerBorders = cols.slice(1, -1);
            const crossesColumnBorder = band.some((block: any) =>
              innerBorders.some(
                border => block.x < border - AXIS_TOLERANCE && block.x + block.width > border + AXIS_TOLERANCE
              )
            );

            if (crossesColumnBorder) {
              return reject('band block crosses a column border');
            }

            const occupiedColumns = new Set<number>();

            (group.coordinates || []).forEach((block: any) => {
              if (block?.str?.trim() && Number.isFinite(block.x)) {
                const column = getBlockColumnIndex(cols, block.x);

                if (column >= 0) {
                  occupiedColumns.add(column);
                }
              }
            });

            const coveredColumns = new Set(bandColumns.filter(column => occupiedColumns.has(column)));
            const requiredColumns = Math.max(2, Math.ceil(occupiedColumns.size * MIN_COLUMN_SHARE));

            if (coveredColumns.size < requiredColumns) {
              return reject('band covers too few table columns', {
                covered: coveredColumns.size,
                required: requiredColumns,
              });
            }

            // Wide horizontal rules of the page, clustered by their axis.
            const ruleClusters: Array<{ center: number; y: number; intervals: Array<[number, number]> }> = [];

            (pageGroup.edges || []).forEach((edge: any) => {
              const isHorizontalRule =
                isVisibleVector(edge) && !edge['_isFakeLine'] && edge.height < lineMaxWidth && edge.width > lineMaxWidth;
              const from = Math.max(edge.x, tableLeft);
              const to = Math.min(edge.x + edge.width, tableRight);

              if (!isHorizontalRule || !(to > from)) {
                return;
              }

              const center = edge.y + edge.height / 2;
              let cluster = ruleClusters.find(item => Math.abs(item.center - center) <= AXIS_TOLERANCE);

              if (!cluster) {
                cluster = { center, y: edge.y, intervals: [] };
                ruleClusters.push(cluster);
              }

              cluster.y = Math.min(cluster.y, edge.y);
              cluster.intervals.push([from, to]);
            });

            const wideRules = ruleClusters.filter(rule => getCoveredLength(rule.intervals) >= tableWidth * RULE_MIN_COVERAGE);
            const margin = textHeight * 0.5;

            // A rule between the lines of the band means a multi-level header: not supported here.
            if (wideRules.some(rule => rule.center > bandBottom + margin && rule.center < bandTop - margin)) {
              return reject('band is split by a rule (multi-level header)');
            }

            // A real header must not look like the body.
            const bandCells = getRowCellTexts(band, cols);

            if (isRowMatchingColumnFormats(bandCells, getColumnTexts(group.coordinates, cols, new Set()))) {
              return reject('band looks like body rows', { cells: bandCells });
            }

            // 3. Attach the band as the only header row.
            const topRule = wideRules
              .filter(rule => rule.center >= bandTop - margin && rule.center <= bandTop + textHeight * RULE_REACH_IN_LINES)
              .sort((first, second) => first.center - second.center)[0];
            const newTop = topRule ? topRule.y : bandTop;

            const isInsideZone = (item: any): boolean =>
              [item.x, item.y, item.width, item.height].every(Number.isFinite) &&
              item.y >= tableTop - AXIS_TOLERANCE &&
              item.y + item.height <= newTop + AXIS_TOLERANCE &&
              item.x + item.width >= tableLeft - AXIS_TOLERANCE &&
              item.x <= tableRight + AXIS_TOLERANCE;
            const geometryKeys = ['x', 'y', 'width', 'height'];

            group.rows = [...new Set([...group.rows, newTop])].sort((a: number, b: number) => a - b);
            group.y = [Math.min(...group.rows), Math.max(...group.rows)];

            if (topRule) {
              group.edgesRows = [...new Set([...(group.edgesRows || []), topRule.y])].sort((a: number, b: number) => a - b);
            }

            group.edges = uniqueArr([...(group.edges || []), ...(pageGroup.edges || []).filter(isInsideZone)], geometryKeys);
            group.rectangles = uniqueArr(
              [...(group.rectangles || []), ...(pageGroup.rectangles || []).filter(isInsideZone)],
              geometryKeys
            );
            group.rectanglesEdges = uniqueArr(
              [...(group.rectanglesEdges || []), ...(pageGroup.rectanglesEdges || []).filter(isInsideZone)],
              geometryKeys
            );
            group.coordinates = uniqueArr([...(group.coordinates || []), ...band], geometryKeys);
            group.headerRows = { [`${newTop}-${tableTop}`]: band };

            DEBUG_LOG &&
              console.error('[DETACHED HEADER]', {
                cells: bandCells.map(cell => cell.replace(/\s+/g, ' ').trim()),
                top: +newTop.toFixed(2),
                bottom: +tableTop.toFixed(2),
                topRule: !!topRule,
              });

            return group;
          }

          /**
 * A ruled grid can fall apart into two groups when one of its columns has full-height vertical
 * rules on both sides but no horizontal rules: groups are built from touching edges, so the left
 * and the right part never meet, and the text of the column between them is dropped as "outside the ruled box".
 *
 * Two groups are parts of one grid when they have the same rows, their facing sides are closed
 * by full-height vertical rules, and the gap between them is not wider than a column of the grid.
 */
          function mergeGroupsAcrossRuleGaps(groups: any[], pageGroup: any, lineMaxWidth: number): any[] {
            const result = [...groups];

            for (let attempt = 0; attempt < groups.length; attempt++) {
              const ordered = [...result].sort((first, second) => (first?.x?.[0] ?? 0) - (second?.x?.[0] ?? 0));
              let mergedPair: any[] | null = null;

              for (let leftIndex = 0; leftIndex < ordered.length && !mergedPair; leftIndex++) {
                for (let rightIndex = leftIndex + 1; rightIndex < ordered.length && !mergedPair; rightIndex++) {
                  if (absorbAcrossRuleGap(ordered[leftIndex], ordered[rightIndex], result, pageGroup, lineMaxWidth)) {
                    mergedPair = [ordered[leftIndex], ordered[rightIndex]];
                  }
                }
              }

              if (!mergedPair) {
                break;
              }

              result.splice(result.indexOf(mergedPair[1]), 1);
            }

            return result;
          }

          function absorbAcrossRuleGap(left: any, right: any, groups: any[], pageGroup: any, lineMaxWidth: number): boolean {
            const AXIS_TOLERANCE = 1.5;
            const MIN_RULE_COVERAGE = 0.85;
            const MAX_GAP_IN_COLUMNS = 1.5;

            const isPlainGrid = (group: any): boolean =>
              !group?.isPanelTable &&
              group?.rows?.length > 1 &&
              group?.cols?.length > 1 &&
              group?.x?.length === 2 &&
              group?.y?.length === 2 &&
              !(group.synthesizedRows || []).length &&
              !(group.leaderBoundaries || []).length;

            if (!isPlainGrid(left) || !isPlainGrid(right) || !pageGroup?.coordinates?.length) {
              return false;
            }

            const sortAscending = (values: number[]): number[] => [...values].sort((first, second) => first - second);

            // 1. Both parts must share the same row grid.
            const leftRows = sortAscending(left.rows);
            const rightRows = sortAscending(right.rows);
            const hasSameRows =
              leftRows.length === rightRows.length &&
              leftRows.every((row, index) => Math.abs(row - rightRows[index]) <= AXIS_TOLERANCE);
            const gapFrom = left.x[1];
            const gapTo = right.x[0];

            if (!hasSameRows || !(gapTo > gapFrom)) {
              return false;
            }

            const bottom = leftRows[0];
            const top = leftRows[leftRows.length - 1];

            // 2. The gap may be at most as wide as a column of the grid (not two independent tables side by side).
            const widestColumn = Math.max(
              ...[left, right].flatMap((group) => {
                const cols = sortAscending(group.cols);

                return cols.slice(1).map((col, index) => col - cols[index]);
              })
            );

            if (gapTo - gapFrom > widestColumn * MAX_GAP_IN_COLUMNS) {
              return false;
            }

            // 3. Full-height vertical rules of both parts; the facing sides must be closed by them.
            const clusters: Array<{ center: number; intervals: Array<[number, number]> }> = [];

            [...(left.edges || []), ...(right.edges || [])].forEach((edge: any) => {
              const isVerticalRule =
                [edge?.x, edge?.y, edge?.width, edge?.height].every(Number.isFinite) &&
                isVisibleVector(edge) &&
                !edge['_isFakeLine'] &&
                edge.width < lineMaxWidth &&
                edge.height > lineMaxWidth;

              if (!isVerticalRule) {
                return;
              }

              const center = edge.x + edge.width / 2;
              let cluster = clusters.find((item) => Math.abs(item.center - center) <= AXIS_TOLERANCE);

              if (!cluster) {
                cluster = { center, intervals: [] };
                clusters.push(cluster);
              }

              cluster.intervals.push([Math.max(edge.y, bottom), Math.min(edge.y + edge.height, top)]);
            });

            const rules = clusters
              .filter(
                (cluster) =>
                  getCoveredLength(cluster.intervals.filter(([from, to]) => to > from)) >= (top - bottom) * MIN_RULE_COVERAGE
              )
              .map((cluster) => cluster.center)
              .sort((first, second) => first - second);
            const hasRuleAt = (x: number): boolean => rules.some((rule) => Math.abs(rule - x) <= AXIS_TOLERANCE);

            if (!hasRuleAt(gapFrom) || !hasRuleAt(gapTo)) {
              return false;
            }

            // 4. No foreign group inside the gap, and the gap holds text of its own.
            const isForeign = (group: any): boolean => group !== left && group !== right;
            const isGapBusy = groups.some(
              (other) =>
                isForeign(other) &&
                other?.x?.length === 2 &&
                other?.y?.length === 2 &&
                other.x[1] > gapFrom &&
                other.x[0] < gapTo &&
                other.y[1] > bottom &&
                other.y[0] < top
            );

            if (isGapBusy) {
              return false;
            }

            const claimed = new Set<number>();

            groups.filter(isForeign).forEach((group) => (group.coordinates || []).forEach((block: any) => claimed.add(block.index)));

            const gapBlocks = pageGroup.coordinates.filter((block: any) => {
              if (!block?.str?.trim?.() || ![block.x, block.y, block.width].every(Number.isFinite) || claimed.has(block.index)) {
                return false;
              }

              const centerX = block.x + block.width / 2;

              return centerX > gapFrom - AXIS_TOLERANCE && centerX < gapTo + AXIS_TOLERANCE && block.y > bottom && block.y < top;
            });

            if (!gapBlocks.length) {
              return false;
            }

            // 5. Header bands must be the same in both parts.
            const parseRange = (key: string): [number, number] | null => {
              const match = /^(-?\d+(?:\.\d+)?)-(-?\d+(?:\.\d+)?)$/.exec(key);

              return match ? [Number(match[1]), Number(match[2])] : null;
            };
            const findMatchingKey = (keys: string[], range: [number, number]): string | undefined =>
              keys.find((key) => {
                const other = parseRange(key);

                return !!other && Math.abs(other[0] - range[0]) <= AXIS_TOLERANCE && Math.abs(other[1] - range[1]) <= AXIS_TOLERANCE;
              });
            const leftHeaderKeys = Object.keys(left.headerRows || {});
            const rightHeaderKeys = Object.keys(right.headerRows || {});
            const hasSameHeaders =
              leftHeaderKeys.length === rightHeaderKeys.length &&
              leftHeaderKeys.every((key) => {
                const range = parseRange(key);

                return !!range && !!findMatchingKey(rightHeaderKeys, range);
              });

            if (!hasSameHeaders) {
              return false;
            }

            const uniqueBlocks = (blocks: any[]): any[] => uniqueArr(blocks, ['x', 'y', 'width', 'height']);
            const headerRows: Record<string, any[]> = {};

            leftHeaderKeys.forEach((key) => {
              const range = parseRange(key) as [number, number];
              const rightKey = findMatchingKey(rightHeaderKeys, range) as string;
              const headerBottom = Math.min(range[0], range[1]);
              const headerTop = Math.max(range[0], range[1]);
              const gapHeaderBlocks = gapBlocks.filter((block: any) => block.y > headerBottom && block.y <= headerTop);

              headerRows[key] = uniqueBlocks([...left.headerRows[key], ...right.headerRows[rightKey], ...gapHeaderBlocks]);
            });

            // 6. Columns of a fully ruled grid are its full-height vertical rules. This also drops borders
            //    that were derived from the text start only (for example a phantom column before "Serial No.").
            const left0 = Math.min(left.x[0], right.x[0]);
            const right1 = Math.max(left.x[1], right.x[1]);
            const isGridClosedByRules =
              rules.length >= 3 &&
              Math.abs(rules[0] - left0) <= AXIS_TOLERANCE &&
              Math.abs(rules[rules.length - 1] - right1) <= AXIS_TOLERANCE;
            const cols = isGridClosedByRules
              ? rules
              : sortAscending([...left.cols, ...right.cols]).filter((col, index, all) => index === 0 || col - all[index - 1] > AXIS_TOLERANCE);
            const mergeSorted = (first?: number[], second?: number[]): number[] =>
              sortAscending([...new Set([...(first || []), ...(second || [])])]);

            DEBUG_LOG &&
              console.error('[GROUPS MERGED ACROSS RULE GAP]', {
                gap: [gapFrom, gapTo],
                gapBlocks: gapBlocks.length,
                columns: cols.length - 1,
              });

            Object.assign(left, {
              coordinates: uniqueBlocks([...left.coordinates, ...right.coordinates, ...gapBlocks]),
              edges: uniqueBlocks([...(left.edges || []), ...(right.edges || [])]),
              rectangles: uniqueBlocks([...(left.rectangles || []), ...(right.rectangles || [])]),
              rectanglesEdges: uniqueBlocks([...(left.rectanglesEdges || []), ...(right.rectanglesEdges || [])]),
              edgesRows: mergeSorted(left.edgesRows, right.edgesRows),
              edgesCols: mergeSorted(left.edgesCols, right.edgesCols),
              rectanglesRows: mergeSorted(left.rectanglesRows, right.rectanglesRows),
              rectanglesCols: mergeSorted(left.rectanglesCols, right.rectanglesCols),
              rows: leftRows,
              cols,
              x: [left0, right1],
              y: [Math.min(left.y[0], right.y[0]), Math.max(left.y[1], right.y[1])],
              headerRows,
            });

            return true;
          }

          /**
         * A header row that appears ABOVE the first horizontal line of the table.
         *
         * Sometimes, a table has borders only below the rows (border-bottom),
         * but the header has no top border. In that case, the header text is above the first line and
         * does not fall within the group—the first row of data becomes the header.
         *
         * Conditions (all required):
         *  - the top of the group is a true horizontal line;
         *  - the row of text immediately above it consists of at least 2 blocks and lies entirely
         *    within the width of the table;
         *  - the gap to the line is no greater than the font height (the page header or caption
         *    is positioned further away);
         *  - the blocks in the row extend at least 80% of the occupied columns in the table body
         *    (the page header has 1–2 blocks, and the footer has one block per column);
         *  - no block spans multiple columns (this is what a full-width header looks like,
         *    not a footer cell);
         *  - the text does not belong to another table found in the document.
         */
          function extendGroupTopHeaderRow(
            group: any,
            pageGroup: any,
            allGroups: any[],
            lineMaxWidth: number
          ): any {
            if (
              !pageGroup?.coordinates?.length ||
              !group?.rows?.length ||
              !group?.cols?.length
            ) {
              return group;
            }

            const currentTop = Math.max(...group.rows);

            const hasRuleOnTop = (group.edgesRows || []).some(
              (y: number) => Math.abs(y - currentTop) <= 1.5
            );

            if (!hasRuleOnTop) {
              return group;
            }

            const colsAsc = [...group.cols].sort((a, b) => a - b);
            const tableLeft = colsAsc[0];
            const tableRight = colsAsc[colsAsc.length - 1];
            const columnCount = colsAsc.length - 1;

            const bodyBlocks = (group.coordinates || []).filter(
              (block: any) =>
                block?.str?.trim() &&
                [block.x, block.y, block.width, block.height].every(Number.isFinite)
            );

            if (!bodyBlocks.length || columnCount < 2) {
              return group;
            }

            // text that already belongs to other tables
            const claimed = new Set<number>();

            allGroups.forEach((other: any) => {
              if (other === group) {
                return;
              }

              (other.coordinates || []).forEach((block: any) => {
                claimed.add(block.index);
              });
            });

            const above = pageGroup.coordinates.filter(
              (block: any) =>
                block?.str?.trim() &&
                !block.images?.length &&
                !String(block.str).trim().includes('\n') &&
                [block.x, block.y, block.width, block.height].every(Number.isFinite) &&
                isHorizontalText(block) &&
                block.y > currentTop &&
                // Text that appears entirely to the side of the table is not part of it
                block.x < tableRight &&
                block.x + block.width > tableLeft &&
                !claimed.has(block.index)
            );

            if (!above.length) {
              return group;
            }

            // the line of text closest to the line
            const nearestBaseline = Math.min(...above.map((block: any) => block.y));

            const line = above
              .filter(
                (block: any) =>
                  Math.abs(block.y - nearestBaseline) <=
                  Math.max(block.height * 0.3, 0.5)
              )
              .sort((a: any, b: any) => a.x - b.x);

            if (line.length < 2) {
              return group;
            }

            const isInsideTable = line.every(
              (block: any) =>
                block.x >= tableLeft - 1 && block.x + block.width <= tableRight + 1
            );

            if (!isInsideTable) {
              return group;
            }

            const lineHeight = Math.max(...line.map((block: any) => block.height));
            const lineTop = Math.max(
              ...line.map((block: any) => block.y + block.height)
            );
            const gap = nearestBaseline - currentTop;

            // 1. The header is flush with the line
            if (gap > Math.max(lineHeight, 2)) {
              return group;
            }

            // Table body columns that contain text (centered within the block)
            const getColumn = (block: any): number => {
              const center = block.x + block.width / 2;

              for (let index = 0; index < columnCount; index++) {
                if (center >= colsAsc[index] && center < colsAsc[index + 1]) {
                  return index;
                }
              }

              return -1;
            };

            const occupiedColumns = new Set<number>();

            bodyBlocks.forEach((block: any) => {
              const column = getColumn(block);

              if (column >= 0) {
                occupiedColumns.add(column);
              }
            });

            if (occupiedColumns.size < 2) {
              return group;
            }

            // Alternative evidence: the columns below repeat one label sequence (TM, M.U$S, TM, M.U$S, ...)
            // and this line carries exactly one label per repetition, so it is their higher-level header.
            const labelsRepeatedColumns = isGroupLabelLine(group, line, colsAsc);

            // 2. The header covers almost all of the columns in use
            const headerColumns = new Set<number>();
            line.forEach((block: any) => {
              const column = getColumn(block);
              if (occupiedColumns.has(column)) {
                headerColumns.add(column);
              }
            });
            const requiredColumns = Math.max(2, Math.ceil(occupiedColumns.size * 0.8));
            if (!labelsRepeatedColumns && headerColumns.size < requiredColumns) {
              return group;
            }
            // 3. No header block spans multiple columns
            const columnCenters = [...occupiedColumns].map(column => (colsAsc[column] + colsAsc[column + 1]) / 2);
            const spansSeveralColumns = line.some(
              (block: any) => columnCenters.filter(center => center > block.x && center < block.x + block.width).length >= 2,
            );
            if (!labelsRepeatedColumns && spansSeveralColumns) {
              return group;
            }

            // The top border of the header is virtual, with the same indentation as the bottom
            const newTop = lineTop + gap;

            DEBUG_LOG &&
              console.error('[TOP HEADER ROW]', {
                cells: line.map((block: any) => block.str),
                gap: +gap.toFixed(2),
                newTop: +newTop.toFixed(2),
                headerColumns: headerColumns.size,
                occupiedColumns: occupiedColumns.size,
              });

            group.rows = [...new Set([...group.rows, newTop])].sort((a, b) => a - b);
            group.coordinates = uniqueArr(
              [...(group.coordinates || []), ...line],
              ['x', 'y', 'width', 'height']
            );
            group.y = [Math.min(...group.y, newTop), Math.max(...group.y, newTop)];

            group.headerRows = determineHeaderRows({
              coordinates: group.coordinates || [],
              edges: group.edges || [],
              rectangles: group.rectangles || [],
              rows: [...group.rows],
              cols: group.cols || [],
              lineMaxWidth,
              separatorRows: group.synthesizedRows || [],
            });

            return group;
          }

          function isGroupLabelLine(group: any, line: any[], colsAsc: number[]): boolean {
            const headerRowBlocks = Object.values(group?.headerRows || {}).filter(Array.isArray) as any[][];
            const lineCenters = line.map((block: any) => block.x + block.width / 2);

            return headerRowBlocks.some(blocks => {
              const run = findRepeatedLabelRun(getRowCellTexts(blocks, colsAsc));
              return !!run && isOneLabelPerRepetition(run, colsAsc, lineCenters);
            });
          }

          /**
         * Empty columns between text columns in a table that has only
         * horizontal lines.
         *
         * Without vertical lines, column boundaries are taken from the edges of the text, so
         * the space between columns becomes a separate empty column.
         * We collapse such a column (in which no text block begins):
         * both of its boundaries are replaced by a single one—the middle of the space.
         *
         * This does not apply if there is at least one vertical column boundary
         * (a vertical line or a fill border inside the table) or if there are no
         * lines at all (such tables collapse empty columns when rendering HTML).
         */
          function collapseEmptyGutterColumns(group: any, lineMaxWidth: number): any {
            if (
              !group?.cols?.length ||
              group.cols.length < 4 ||
              !group?.coordinates?.length ||
              !(group.edgesRows || []).length
            ) {
              return group;
            }

            const cols = [...group.cols].sort((a, b) => a - b);
            const left = cols[0];
            const right = cols[cols.length - 1];
            const tolerance = Math.max(lineMaxWidth * 1.3, 2);

            const isInterior = (x: number): boolean =>
              x > left + tolerance && x < right - tolerance;

            if (
              (group.edgesCols || []).some(isInterior) ||
              (group.rectanglesCols || []).some(isInterior)
            ) {
              return group;
            }

            const columnCount = cols.length - 1;
            const SNAP_TOLERANCE = 1.5;

            // The same block-to-column mapping as in `extractTableData`
            const getColumn = (x: number): number => {
              for (let index = 0; index < columnCount; index++) {
                if (x >= cols[index] && x < cols[index + 1]) {
                  const isJustBeforeNextBorder =
                    index + 1 < columnCount && cols[index + 1] - x <= SNAP_TOLERANCE;

                  return isJustBeforeNextBorder ? index + 1 : index;
                }
              }

              return -1;
            };

            const textBlocks = group.coordinates.filter(
              (block: any) =>
                block?.str?.trim() &&
                Number.isFinite(block.x) &&
                Number.isFinite(block.width)
            );

            const occupied = new Set<number>();

            textBlocks.forEach((block: any) => {
              const column = getColumn(block.x);

              if (column >= 0) {
                occupied.add(column);
              }
            });

            // серии подряд идущих пустых внутренних колонок
            const runs: Array<[number, number]> = [];

            for (let column = 1; column < columnCount - 1; column++) {
              if (occupied.has(column)) {
                continue;
              }

              const lastRun = runs[runs.length - 1];

              if (lastRun && lastRun[1] === column - 1) {
                lastRun[1] = column;
              } else {
                runs.push([column, column]);
              }
            }

            const applied = runs
              .map(([first, last]) => ({
                first,
                last,
                middle: (cols[first] + cols[last + 1]) / 2,
              }))
              // The new border should not cut off any text that overlaps the gap
              .filter(
                ({ middle }) =>
                  !textBlocks.some(
                    (block: any) =>
                      block.x < middle - 0.5 && block.x + block.width > middle + 0.5
                  )
              );

            if (!applied.length) {
              return group;
            }

            const newCols: number[] = [];

            cols.forEach((value, index) => {
              const run = applied.find(
                (item) => index >= item.first && index <= item.last + 1
              );

              if (!run) {
                newCols.push(value);
                return;
              }

              if (index === run.first) {
                newCols.push(run.middle);
              }
            });

            DEBUG_LOG &&
              console.error('[COLLAPSE EMPTY GUTTER COLUMNS]', {
                before: cols.map((value) => +value.toFixed(2)),
                after: newCols.map((value) => +value.toFixed(2)),
              });

            group.cols = newCols;

            group.headerRows = determineHeaderRows({
              coordinates: group.coordinates || [],
              edges: group.edges || [],
              rectangles: group.rectangles || [],
              rows: [...(group.rows || [])],
              cols: group.cols,
              lineMaxWidth,
              separatorRows: group.synthesizedRows || [],
            });

            return group;
          }

          function extendGroupTopBorder(group, pageGroup, lineMaxWidth) {
            if (!pageGroup || !group.rows?.length || !group.cols?.length) return group;

            let currentTop = Math.max(...group.rows);
            let groupXMin = Math.min(...group.cols);
            let groupXMax = Math.max(...group.cols);
            let groupWidth = groupXMax - groupXMin;
            let borderSize = group.borderSize || 0.57;
            let edgeTolerance = Math.max(1, borderSize * 3);

            // the search window is tied to the PROPER row step of this particular table,             
            // not to an arbitrary constant or the entire page.
            let sortedRows = [...group.rows].sort((a, b) => a - b);
            let rowGaps = sortedRows.slice(1).map((y, i) => y - sortedRows[i]).filter(g => g > 0);
            let modalRowHeight = +findMod(rowGaps) || findAverage(rowGaps) || 20;
            let searchLimit = currentTop + modalRowHeight * 1.5;

            let candidates = (pageGroup.edges || [])
              .filter(e => isVisibleVector(e))
              .filter(e => e.height < lineMaxWidth && e.width > lineMaxWidth)
              .filter(e => e.y > currentTop + 0.5 && e.y <= searchLimit);

            if (!candidates.length) return group;

            let byY: Record<string, any[]> = {};
            candidates.forEach(e => {
              let existingKey = Object.keys(byY).find(k => Math.abs(+k - e.y) < 1);
              let key = existingKey ?? String(e.y);
              byY[key] = byY[key] || [];
              byY[key].push(e);
            });

            // structural proof: this table ITSELF (according to its
            // own extreme X — left/right column) must physically
            // something to be close to candidate Y. Someone else's random line is further away
            // on a page , the X will almost never match the borders exactly
            // of this table.
            let hasOwnBoundaryEvidence = (y: number) => {
              return (pageGroup.edges || []).some(e =>
                isVisibleVector(e) &&
                (Math.abs(e.x - groupXMin) <= edgeTolerance || Math.abs(e.x - groupXMax) <= edgeTolerance) &&
                y >= e.y - edgeTolerance && y <= e.y + (e.height || 0) + edgeTolerance
              );
            };

            let bestY = null;
            // The top border of a table is the nearest rule above it. A farther rule, however wide, is the
            // border of something else (here: of the table above). With sparse rows the search window is
            // very tall, so the nearest rule has to be decided explicitly.
            const nearestKey = Object.keys(byY).sort((first, second) => +first - +second)[0];

            [nearestKey].forEach((yKey) => {
              let y = +yKey;
              let covered = byY[yKey].reduce((sum, s) => sum + s.width, 0);
              let wideEnough = covered >= groupWidth * 0.85;

              if (wideEnough && hasOwnBoundaryEvidence(y)) {
                if (bestY === null || y < bestY) bestY = y;
              }
            });
            if (bestY === null) return group;

            let newCoordinates = (pageGroup.coordinates || []).filter(c =>
              c.y > currentTop && c.y <= bestY &&
              c.x >= groupXMin - 1 && c.x <= groupXMax + 1
            );
            // There is no text in THIS table at all below the line — probably,
            // this is not its boundary; we refuse to expand it.
            if (!newCoordinates.length) return group;

            group.rows = [...new Set([...group.rows, bestY])].sort((a, b) => a - b);
            group.edgesRows = [...new Set([...(group.edgesRows || []), bestY])].sort((a, b) => a - b);
            group.y = [Math.min(...group.y, bestY), Math.max(...group.y, bestY)];

            let newEdges = (pageGroup.edges || []).filter(e => e.y > currentTop && e.y <= bestY);
            group.edges = uniqueArr([...(group.edges || []), ...newEdges], ['x', 'y', 'width', 'height']);

            let newRectangles = (pageGroup.rectangles || []).filter(r =>
              r.y >= currentTop - 1 && (r.y + r.height) <= bestY + 1 &&
              r.x >= groupXMin - 1 && (r.x + r.width) <= groupXMax + 1
            );
            group.rectangles = uniqueArr([...(group.rectangles || []), ...newRectangles], ['x', 'y', 'width', 'height']);

            group.coordinates = uniqueArr([...(group.coordinates || []), ...newCoordinates], ['x', 'y', 'width', 'height']);

            group.headerRows = determineHeaderRows({
              coordinates: group.coordinates || [],
              edges: group.edges || [],
              rectangles: group.rectangles || [],
              rows: group.rows || [],
              lineMaxWidth: lineMaxWidth,
            });

            return group;
          }

          /**
 * A group without a detected header must show real table structure: a ruled grid
 * (3+ visible rules in one direction) or filled bands (3+ band borders).
 * A text box inside a decorative frame or a filled rectangle is not a table.
 */
          function isTableGroup(group: any, lineMaxWidth: number): boolean {
            if (Object.keys(group?.headerRows || {}).length) {
              return true;
            }

            // Number of distinct positions (rules closer than 2 pt are one rule)
            const countDistinct = (values: number[]): number => {
              let count = 0;
              let previous = -Infinity;

              [...values].sort((a, b) => a - b).forEach(value => {
                if (value - previous > 2) {
                  count++;
                }

                previous = value;
              });

              return count;
            };

            const rules = (group?.edges || []).filter(
              (edge: any) => isVisibleVector(edge) && !edge['_isFakeLine']
            );

            const horizontal = countDistinct(
              rules
                .filter((edge: any) => edge.height < lineMaxWidth && edge.width > lineMaxWidth)
                .map((edge: any) => edge.y + edge.height / 2)
            );

            const vertical = countDistinct(
              rules
                .filter((edge: any) => edge.width < lineMaxWidth && edge.height > lineMaxWidth)
                .map((edge: any) => edge.x + edge.width / 2)
            );

            return horizontal >= 3
              || vertical >= 3
              || (group?.rectanglesRows || []).length >= 3;
          }

          /**
 * Horizontal extent of a ruled table: the widest span shared by at least three
 * visible horizontal rules. A rule drawn once (an accent line under the table)
 * and invisible clip edges do not count. Returns null when the rules do not
 * give one unambiguous extent (e.g. two tables side by side).
 */
          function getRuleExtent(
            group: any,
            lineMaxWidth: number
          ): { left: number; right: number } | null {
            const tolerance = 1.5;

            const horizontals = (group?.edges || []).filter((edge: any) =>
              isVisibleVector(edge)
              && !edge['_isFakeLine']
              && edge.height < lineMaxWidth
              && edge.width > lineMaxWidth
            );

            // One entry per rule: segments of the same rule are united
            const rules: Array<{ y: number; left: number; right: number }> = [];

            horizontals.forEach((edge: any) => {
              const y = edge.y + edge.height / 2;
              const rule = rules.find(item => Math.abs(item.y - y) <= tolerance);

              if (rule) {
                rule.left = Math.min(rule.left, edge.x);
                rule.right = Math.max(rule.right, edge.x + edge.width);
              } else {
                rules.push({ y, left: edge.x, right: edge.x + edge.width });
              }
            });

            const supported = rules.filter(rule =>
              rules.filter(other =>
                Math.abs(other.left - rule.left) <= tolerance
                && Math.abs(other.right - rule.right) <= tolerance
              ).length >= 3
            );

            if (!supported.length) {
              return null;
            }

            const widest = supported.reduce((best, rule) =>
              rule.right - rule.left > best.right - best.left ? rule : best
            );

            // Every well supported extent must lie inside the widest one,
            // otherwise these are separate tables and nothing can be cut
            const unambiguous = supported.every(rule =>
              rule.left >= widest.left - tolerance && rule.right <= widest.right + tolerance
            );

            return unambiguous ? { left: widest.left, right: widest.right } : null;
          }

          /**
 * Text that lies inside the box of a table belongs to that table. Splitting a
 * group by rows and columns can leave pieces of the same table as separate
 * fragments, or lose them when a fragment has no header and is discarded.
 * This drops the fragments whose text lies completely inside a bigger group
 * and gives that group every unclaimed text block that lies inside its box.
 */
          function absorbEnclosedBlocks(tableGroups: any[], pageGroup: any): any[] {
            if (!tableGroups.length || !pageGroup?.coordinates?.length) {
              return tableGroups;
            }

            const tolerance = 2;

            const getBox = (group: any) =>
              group?.x?.length === 2 && group?.y?.length === 2
                ? { left: group.x[0], right: group.x[1], bottom: group.y[0], top: group.y[1] }
                : null;

            const getArea = (box: any) => (box.right - box.left) * (box.top - box.bottom);

            const isCenterInside = (block: any, box: any): boolean => {
              const centerX = block.x + (block.width || 0) / 2;
              const centerY = block.y + (block.height || 0) / 2;

              return centerX >= box.left - tolerance
                && centerX <= box.right + tolerance
                && centerY >= box.bottom - tolerance
                && centerY <= box.top + tolerance;
            };

            const boxes = tableGroups.map(getBox);

            const isFragment = tableGroups.map((group, index) => {
              const box = boxes[index];
              const blocks = (group.coordinates || []).filter(block => block?.str?.trim());

              if (!box || !blocks.length) {
                return false;
              }

              return tableGroups.some((other, otherIndex) => {
                const otherBox = boxes[otherIndex];

                return otherIndex !== index
                  && !!otherBox
                  && getArea(otherBox) > getArea(box)
                  && blocks.every(block => isCenterInside(block, otherBox));
              });
            });

            const groups = tableGroups.filter((_, index) => !isFragment[index]);
            const claimed = new Set<number>();

            groups.forEach(group =>
              (group.coordinates || []).forEach(block => claimed.add(block.index))
            );

            groups.forEach(group => {
              const box = getBox(group);

              if (!box) {
                return;
              }

              const additions = pageGroup.coordinates.filter(block =>
                block?.str?.trim()
                && !claimed.has(block.index)
                && isCenterInside(block, box)
              );

              if (!additions.length) {
                return;
              }

              additions.forEach(block => claimed.add(block.index));
              group.coordinates = [...(group.coordinates || []), ...additions];

            });

            return groups;
          }

          /**
 * A totals row ("ALL INDIA") drawn with its own rules can lie further from the
 * table than the clustering tolerance, so it never joins the table group (and a
 * group without a header is discarded). This looks for such a row below the
 * table in the page-level group and attaches it when it really continues the
 * table: it is bounded by full-width horizontal rules, its text occupies the
 * same columns as the body and has the same value kinds.
 */
          function extendGroupBottomRow(group, pageGroup, lineMaxWidth) {
            if (!pageGroup || !group?.rows?.length || !group?.cols?.length || group.cols.length < 3) {
              return group;
            }

            // Only for tables that are drawn with horizontal rules
            if (!(group.edgesRows || []).length) {
              return group;
            }

            const cols = [...group.cols].sort((a, b) => a - b);
            const columnCount = cols.length - 1;
            const tableLeft = cols[0];
            const tableRight = cols[cols.length - 1];
            const tableWidth = tableRight - tableLeft;

            const groupBlocks = (group.coordinates || []).filter(
              block => block?.str?.trim() && Number.isFinite(block.y)
            );

            if (groupBlocks.length < 4 || tableWidth <= 0) {
              return group;
            }

            const modalTextHeight = +findMod(groupBlocks.map(block => block.height)) || 1;
            const tableBottomText = Math.min(...groupBlocks.map(block => block.y));

            // Full-width horizontal rules of the page, clustered by position
            const lineClusters: Array<{ y: number; center: number; covered: number; edges: any[] }> = [];

            uniqueArr(
              (pageGroup.edges || []).filter(
                edge => isVisibleVector(edge)
                  && edge.height < lineMaxWidth
                  && edge.width > lineMaxWidth
              ),
              ['x', 'y', 'width', 'height']
            ).forEach(edge => {
              const overlap = Math.max(
                0,
                Math.min(edge.x + edge.width, tableRight) - Math.max(edge.x, tableLeft)
              );

              if (overlap <= 0) {
                return;
              }

              const center = edge.y + edge.height / 2;
              let cluster = lineClusters.find(item => Math.abs(item.center - center) <= 1.5);

              if (!cluster) {
                cluster = { y: edge.y, center, covered: 0, edges: [] };
                lineClusters.push(cluster);
              }

              cluster.y = Math.min(cluster.y, edge.y);
              cluster.covered += overlap;
              cluster.edges.push(edge);
            });

            const fullLines = lineClusters
              .filter(cluster =>
                cluster.covered / tableWidth >= 0.85
                && cluster.center < tableBottomText - 0.5
              )
              .sort((a, b) => b.center - a.center);

            const maxGap = modalTextHeight * 2;
            const maxRowHeight = modalTextHeight * 4;
            const topLine = fullLines[0];

            if (!topLine || tableBottomText - topLine.center > maxGap) {
              return group;
            }

            const bottomLine = fullLines.find(cluster =>
              cluster.center < topLine.center - 0.5
              && topLine.center - cluster.center <= maxRowHeight
            );

            const bandTop = topLine.center;
            const bandBottom = bottomLine ? bottomLine.center : topLine.center - modalTextHeight * 2;

            const knownIndexes = new Set(groupBlocks.map(block => block.index));

            // Same convention as extractTableData(): baseline <= top && baseline > bottom
            const rowBlocks = (pageGroup.coordinates || []).filter(block => {
              if (!block?.str?.trim() || knownIndexes.has(block.index)) {
                return false;
              }

              const center = block.x + (block.width || 0) / 2;

              return block.y <= bandTop
                && block.y > bandBottom
                && center >= tableLeft - 1
                && center <= tableRight + 1;
            });

            const getColumn = (block: any): number => {
              const center = block.x + (block.width || 0) / 2;

              for (let column = 0; column < columnCount; column++) {
                if (center >= cols[column] && center < cols[column + 1]) {
                  return column;
                }
              }

              return -1;
            };

            const isPlaceholder = (block: any): boolean =>
              /^(?:[-\u2013\u2014\u2212]|n\.?a\.?|\.\.)$/i.test(block.str.trim());

            const getKind = (block: any): string =>
              /^[-+\u2212]?\d[\d.,\s]*%?$/.test(block.str.trim()) ? 'number' : 'text';

            const bodyKindCounts: Array<Record<string, number>> =
              Array.from({ length: columnCount }, () => ({}));

            groupBlocks.forEach(block => {
              const column = getColumn(block);

              if (column >= 0 && !isPlaceholder(block)) {
                const kind = getKind(block);
                bodyKindCounts[column][kind] = (bodyKindCounts[column][kind] || 0) + 1;
              }
            });

            const bodyKinds = bodyKindCounts.map(counts => {
              const kinds = Object.keys(counts);

              return kinds.length
                ? kinds.reduce((best, kind) => counts[kind] > counts[best] ? kind : best)
                : null;
            });

            const occupiedBodyColumns = bodyKinds.filter(Boolean).length;
            const rowBlocksInGrid = rowBlocks.filter(block => getColumn(block) >= 0);
            const rowColumns = new Set(rowBlocksInGrid.map(getColumn));

            const comparableBlocks = rowBlocksInGrid.filter(block => !isPlaceholder(block));

            const kindRatio = comparableBlocks.length
              ? comparableBlocks.filter(
                block => bodyKinds[getColumn(block)] === getKind(block)
              ).length / comparableBlocks.length
              : 0;

            const accepted =
              rowBlocksInGrid.length > 0
              && rowColumns.size >= Math.max(2, Math.ceil(occupiedBodyColumns * 0.7))
              && kindRatio >= 0.8;

            if (!accepted) {
              return group;
            }

            const newRows = [
              topLine.y,
              bottomLine
                ? bottomLine.y
                : Math.min(...rowBlocksInGrid.map(block => block.y)) - modalTextHeight * 0.5,
            ];

            group.rows = [...new Set([...group.rows, ...newRows])].sort((a, b) => a - b);
            group.edgesRows = [...new Set([
              ...(group.edgesRows || []),
              topLine.y,
              ...(bottomLine ? [bottomLine.y] : []),
            ])].sort((a, b) => a - b);
            // Vertical lines for the added row. Without them, the cells in that row lose
            // their left and right borders: the function used to add only horizontal lines.
            const bandVerticalEdges = bottomLine
              ? (pageGroup.edges || []).filter((edge: any) => {
                if (!isVisibleVector(edge) || edge['_isFakeLine']) {
                  return false;
                }

                if (!(edge.width < lineMaxWidth && edge.height > lineMaxWidth)) {
                  return false;
                }

                const overhang = Math.max(lineMaxWidth, 1);

                return (
                  edge.y >= bottomLine.y - overhang &&
                  edge.y + edge.height <= topLine.center + overhang &&
                  edge.x + edge.width >= tableLeft - overhang &&
                  edge.x <= tableRight + overhang
                );
              })
              : [];

            group.edges = uniqueArr(
              [
                ...(group.edges || []),
                ...topLine.edges,
                ...(bottomLine ? bottomLine.edges : []),
                ...bandVerticalEdges,
              ],
              ['x', 'y', 'width', 'height']
            );
            group.coordinates = uniqueArr(
              [...(group.coordinates || []), ...rowBlocksInGrid],
              ['x', 'y', 'width', 'height']
            );
            group.y = [Math.min(...group.rows), Math.max(...group.rows)];

            return group;
          }

          /**
 * For tables whose row structure comes ONLY from filled bands (no stroked
 * lines), the area above the topmost band edge has no geometric evidence:
 * its rows can only be derived from the text itself.
 *
 *  1. A lone text block separated from the rest by a clearly visible gap is
 *     a caption (page title), not a table row -> cut it off.
 *  2. Text bands separated by a full-width vertical gap are different rows
 *     (typically: header row vs. first unbanded data row) -> add a row
 *     boundary in the middle of that gap.
 */
          function refineTextOnlyTopRows(group, lineMaxWidth) {
            if (!group?.rows?.length || !group?.cols?.length || group.cols.length < 3) {
              return group;
            }

            const hasStrokedRows = (group.edgesRows || []).length > 0;
            const bandRows: number[] = group.rectanglesRows || [];

            if (hasStrokedRows || bandRows.length < 4) {
              return group;
            }

            const topBandRow = Math.max(...bandRows);

            const openAreaBlocks = (group.coordinates || []).filter(block =>
              block?.str?.trim() &&
              Number.isFinite(block.y) &&
              Number.isFinite(block.height) &&
              block.y >= topBandRow - 0.5
            );

            if (openAreaBlocks.length < 2) {
              return group;
            }

            const modalTextHeight =
              +findMod((group.coordinates || []).map(block => block.height)) || 1;

            // Group the blocks of the open area into vertical text bands
            const bandMergeTolerance = 0.25;
            const bands: Array<{ bottom: number; top: number; blocks: any[] }> = [];

            [...openAreaBlocks]
              .sort((a, b) => a.y - b.y)
              .forEach(block => {
                const bottom = block.y;
                const top = block.y + block.height;
                const lastBand = bands[bands.length - 1];

                if (lastBand && bottom <= lastBand.top + bandMergeTolerance) {
                  lastBand.top = Math.max(lastBand.top, top);
                  lastBand.blocks.push(block);
                } else {
                  bands.push({ bottom, top, blocks: [block] });
                }
              });

            // 1. Caption trimming (top band = last one, bands are sorted bottom-up)
            const headerBlockIndexes = new Set(
              (Object.values(group.headerRows || {}) as any[][])
                .flat()
                .map(block => block?.index)
            );
            const captionBlocks = new Set<any>();

            while (bands.length > 1) {
              const upper = bands[bands.length - 1];
              const lower = bands[bands.length - 2];
              const gap = upper.bottom - lower.top;

              const upperHasNoHeaderBlocks = upper.blocks.every(
                block => !headerBlockIndexes.has(block.index),
              );

              // Original rule: a lone block above a multi-block band is a caption.
              const isLoneCaption = upper.blocks.length === 1;

              // Page title made of several blocks (left / centre / right) standing above an
              // already confirmed header band. A centred multi-line title overlaps the other
              // blocks vertically, so they all end up in ONE band and the "lone block" rule
              // above never fires. The title band is sparser than the header band below it
              // and contains no header blocks.
              const isTitleAboveConfirmedHeader =
                upper.blocks.length > 1 &&
                upper.blocks.length < lower.blocks.length &&
                lower.blocks.every(block => headerBlockIndexes.has(block.index));

              const isCaption =
                (isLoneCaption || isTitleAboveConfirmedHeader) &&
                lower.blocks.length >= 2 &&
                gap >= modalTextHeight * 0.75 &&
                upperHasNoHeaderBlocks;

              if (!isCaption) {
                break;
              }

              upper.blocks.forEach(block => captionBlocks.add(block));
              bands.pop();
            }

            // 2. Row boundaries between text bands separated by a full-width gap
            const minGap = Math.max(group.borderSize || 0.57, 1);
            const synthesizedRows: number[] = [];

            for (let i = 0; i < bands.length - 1; i++) {
              const lower = bands[i];
              const upper = bands[i + 1];
              const gap = upper.bottom - lower.top;

              if (gap < minGap || lower.blocks.length < 2 || upper.blocks.length < 2) {
                continue;
              }

              const alreadySeparated = group.rows.some(
                y => y >= lower.top - 0.5 && y <= upper.bottom + 0.5
              );

              if (!alreadySeparated) {
                synthesizedRows.push(lower.top + gap / 2);
              }
            }

            if (!captionBlocks.size && !synthesizedRows.length) {
              return group;
            }

            if (captionBlocks.size) {
              const keptTop = bands[bands.length - 1].top;
              const existingTopRow = group.rows.find(y => Math.abs(y - keptTop) < 0.5);
              const topRow = existingTopRow !== undefined ? existingTopRow : keptTop;

              group.rows = [...new Set([...group.rows.filter(y => y <= topRow + 1e-6), topRow])];
              group.coordinates = (group.coordinates || []).filter(
                block => !captionBlocks.has(block)
              );
            }

            group.rows = [...new Set([...group.rows, ...synthesizedRows])]
              .sort((a, b) => a - b);
            group.synthesizedRows = [...(group.synthesizedRows || []), ...synthesizedRows];
            group.y = [Math.min(...group.rows), Math.max(...group.rows)];

            group.headerRows = determineHeaderRows({
              coordinates: group.coordinates || [],
              edges: group.edges || [],
              rectangles: group.rectangles || [],
              rows: [...group.rows],
              cols: group.cols || [],
              lineMaxWidth,
              separatorRows: group.synthesizedRows || [],
            });

            return group;
          }

          /**
 * Between two real rules the table has no row separators, so the row grid is
 * derived from raw text borders (baseline and top of every text line). Every
 * text line then gets TWO borders, which yields an empty row between each pair
 * of data rows. When such empty, unbacked, text-height rows are found, the rows
 * between the rules are rebuilt: one boundary in the middle of every gap
 * between consecutive text lines.
 */
          function rebuildUnseparatedRows(group, lineMaxWidth) {
            if (!group?.rows?.length || group.rows.length < 6) {
              return group;
            }

            const assured = [...new Set([
              ...(group.edgesRows || []),
              ...(group.rectanglesRows || []),
            ])].sort((a, b) => b - a);

            if (assured.length < 2) {
              return group;
            }

            const blocks = (group.coordinates || []).filter(
              block => block?.str?.trim() && Number.isFinite(block.y)
            );

            if (blocks.length < 4) {
              return group;
            }

            const isAssured = (y: number) => assured.some(value => Math.abs(value - y) <= 0.01);
            const modalTextHeight = +findMod(blocks.map(block => block.height)) || 1;
            const rowsDesc = [...group.rows].sort((a, b) => b - a);

            // Same convention as extractTableData(): baseline <= top && baseline > bottom
            const hasText = (top: number, bottom: number) =>
              blocks.some(block => block.y <= top && block.y > bottom);

            // Interior rows that are empty, as tall as a text line and not backed by a rule,
            // between two rows that contain text
            const tinyEmptyRows: Array<[number, number]> = [];

            for (let i = 1; i < rowsDesc.length - 2; i++) {
              const top = rowsDesc[i];
              const bottom = rowsDesc[i + 1];

              if (isAssured(top) || isAssured(bottom)) {
                continue;
              }

              if (
                top - bottom <= modalTextHeight * 1.2
                && !hasText(top, bottom)
                && hasText(rowsDesc[i - 1], top)
                && hasText(bottom, rowsDesc[i + 2])
              ) {
                tinyEmptyRows.push([top, bottom]);
              }
            }

            const interiorRows = rowsDesc.length - 3;

            if (tinyEmptyRows.length < 3 || tinyEmptyRows.length < interiorRows * 0.25) {
              return group;
            }

            // Anchors: real rules, plus the lowest row if it lies below the last rule
            const anchors = [...assured];
            const lowestRow = rowsDesc[rowsDesc.length - 1];

            if (lowestRow < anchors[anchors.length - 1] - 0.01) {
              anchors.push(lowestRow);
            }

            let rows = [...rowsDesc];
            const midpoints: number[] = [];

            for (let index = 0; index < anchors.length - 1; index++) {
              const top = anchors[index];
              const bottom = anchors[index + 1];

              const hasGapRows = tinyEmptyRows.some(
                ([gapTop, gapBottom]) => gapTop <= top + 0.01 && gapBottom >= bottom - 0.01
              );

              if (!hasGapRows) {
                continue;
              }

              // Text bands inside the interval (union of the vertical extents of blocks)
              const bands: Array<{ bottom: number; top: number }> = [];

              blocks
                .filter(block => block.y <= top && block.y > bottom)
                .sort((first, second) => first.y - second.y)
                .forEach(block => {
                  const last = bands[bands.length - 1];
                  const blockTop = block.y + block.height;

                  if (last && block.y <= last.top + 0.25) {
                    last.top = Math.max(last.top, blockTop);
                  } else {
                    bands.push({ bottom: block.y, top: blockTop });
                  }
                });

              if (bands.length < 2) {
                continue;
              }

              const intervalMidpoints = bands
                .slice(1)
                .map((band, bandIndex) => (bands[bandIndex].top + band.bottom) / 2);

              rows = rows.filter(y => !(y < top - 0.01 && y > bottom + 0.01));
              rows.push(...intervalMidpoints);
              midpoints.push(...intervalMidpoints);
            }

            if (!midpoints.length) {
              return group;
            }

            group.rows = [...new Set(rows)].sort((a, b) => a - b);
            // Boundaries without a drawn rule must survive generateVirtualEdges()
            group.synthesizedRows = [...(group.synthesizedRows || []), ...midpoints];
            group.y = [Math.min(...group.rows), Math.max(...group.rows)];

            return group;
          }

          // Rows that end with a run of filler characters ("........") are followed by
          // a virtual row boundary. The boundary spans from the label to the last value
          // that stands on the same baseline.
          // Rows with a run of filler characters ("........") are separate rows.
          // A virtual boundary is placed:
          //  1. below every line that ends with a leader followed by data;
          //  2. between neighbouring data lines (label + values) of one run of lines,
          //     if that run contains at least one leader line. This keeps lines that
          //     are too long to carry dots ("...and sought advice/treatment")
          //     separate from the dotted lines around them.
          function applyLeaderRowBoundaries(group: any): any {
            if (!group?.rows?.length || !group?.coordinates?.length) {
              return group;
            }

            const LEADER_RUN = new RegExp(`(${LEADER_CHARS})(?:\\s?\\1){4,}`, 'u');
            const LEADER_THEN_CONTENT = new RegExp(
              `(${LEADER_CHARS})(?:\\s?\\1){4,}\\s*[\\p{L}\\p{N}]`,
              'u'
            );

            const textBlocks = group.coordinates.filter(
              (block: any) =>
                block?.str?.trim() &&
                [block.x, block.y, block.width, block.height].every(Number.isFinite)
            );
            if (!textBlocks.some((block: any) => LEADER_RUN.test(block.str))) {
              return group;
            }

            // Footnote marks (superscripts) belong to their host line and
            // must not form lines of their own.
            const modalHeight = +findMod(textBlocks.map((block: any) => block.height)) || 0;
            const mainBlocks = textBlocks.filter(
              (block: any) => !(modalHeight > 0 && block.height < modalHeight * 0.75)
            );

            // 1. Visual lines, top to bottom.
            const lines: any[] = [];
            [...mainBlocks]
              .sort((a, b) => b.y - a.y)
              .forEach(block => {
                const last = lines[lines.length - 1];
                if (last && Math.abs(last.baseline - block.y) <= Math.max(block.height * 0.6, 1.5)) {
                  last.blocks.push(block);
                } else {
                  lines.push({ baseline: block.y, blocks: [block] });
                }
              });

            lines.forEach(line => {
              const blocks = line.blocks;
              line.top = Math.max(...blocks.map((block: any) => block.y + block.height));
              line.bottom = Math.min(...blocks.map((block: any) => block.y));
              line.x1 = Math.min(...blocks.map((block: any) => block.x));
              line.x2 = Math.max(...blocks.map((block: any) => block.x + block.width));
              line.height = Math.max(...blocks.map((block: any) => block.height));

              // The line ends a row if a leader is followed by data.
              line.endsWithLeader = blocks.some((block: any) => {
                if (!LEADER_RUN.test(block.str)) {
                  return false;
                }
                const gap = Math.max(block.height * 0.5, 2);
                return (
                  LEADER_THEN_CONTENT.test(block.str) ||
                  blocks.some((other: any) => other !== block && other.x >= block.x + block.width - gap)
                );
              });
              line.isData = blocks.length >= 2 || line.endsWithLeader;
            });

            // Lines of the header are never split into rows here. //!Bug in district_health.pdf (wrong merged cells)
            // const headerLevels = Object.keys(group.headerRows || {})
            //   .flatMap(key => key.split('-').map(Number))
            //   .filter(Number.isFinite);
            // if (headerLevels.length) {
            //   const headerBottom = Math.min(...headerLevels);
            //   lines.forEach(line => {
            //     if (line.baseline >= headerBottom - 0.5) {
            //       line.endsWithLeader = false;
            //       line.isData = false;
            //     }
            //   });
            // }

            // 2. Runs of consecutive data lines; a run matters only if it holds a leader line.
            const chainHasLeader: boolean[] = [];
            let chainId = -1;
            lines.forEach((line, index) => {
              const previous = lines[index - 1];
              const gap = previous ? previous.bottom - line.top : Infinity;
              const continues =
                !!previous &&
                previous.isData &&
                line.isData &&
                gap <= Math.max(previous.height, line.height) * 2;

              if (!continues) {
                chainId++;
                chainHasLeader[chainId] = false;
              }
              line.chain = chainId;
              if (line.endsWithLeader) {
                chainHasLeader[chainId] = true;
              }
            });

            // 3. Boundaries between neighbouring lines.
            const rows: number[] = [...group.rows].sort((a, b) => a - b);
            const boundaries = new Map<string, { y: number; x1: number; x2: number }>();
            const synthesized: number[] = [];

            for (let index = 0; index < lines.length - 1; index++) {
              const upper = lines[index];
              const lower = lines[index + 1];

              const splitsAfterLeader = upper.endsWithLeader;
              const splitsDataLines =
                upper.isData &&
                lower.isData &&
                upper.chain === lower.chain &&
                chainHasLeader[upper.chain];
              if (!splitsAfterLeader && !splitsDataLines) {
                continue;
              }

              // Existing row boundaries between the two lines.
              const slack = upper.height * 0.25;
              let separators = rows.filter(y => y < upper.bottom - 0.01 && y > lower.top - slack);

              if (!separators.length) {
                if (upper.bottom - lower.bottom < 1) {
                  continue;
                }
                // Lines of a compact table (pitch ≈ font size) have almost no gap between them.
                const gap = upper.bottom - lower.top;
                const y =
                  gap >= 0.2
                    ? (upper.bottom + lower.top) / 2
                    : upper.bottom - (upper.bottom - lower.bottom) * 0.3;
                synthesized.push(y);
                separators = [y];
              }

              const x1 = Math.min(upper.x1, lower.x1);
              const x2 = Math.max(upper.x2, lower.x2);
              separators.forEach(y => boundaries.set(y.toFixed(2), { y, x1, x2 }));
            }

            const result = [...boundaries.values()];
            if (!result.length) {
              return group;
            }

            if (synthesized.length) {
              group.rows = [...new Set([...group.rows, ...synthesized])].sort((a, b) => a - b);
              group.synthesizedRows = [...(group.synthesizedRows || []), ...synthesized];
              group.y = [
                Math.min(...(group.y || []), ...synthesized),
                Math.max(...(group.y || []), ...synthesized)
              ];
              group.headerRows = determineHeaderRows({
                coordinates: group.coordinates || [],
                edges: group.edges || [],
                rectangles: group.rectangles || [],
                rows: [...group.rows],
                cols: group.cols || [],
                lineMaxWidth,
                separatorRows: group.synthesizedRows
              });
            }

            group.leaderBoundaries = result;

            return group;
          }

          function splitBandsIntoTextRows(group: any, pageGroup?: any): any {
            const AXIS_TOLERANCE = 1.5;
            const MIN_DATA_CELLS = 3;
            const MIN_LABELLED_DATA_LINES = 2;
            const MIN_CROSSED_BORDERS = 2;
            const PARAGRAPH_GAP_RATIO = 1; // a gap wider than a blank line starts a new paragraph
            const RULE_COVERAGE = 0.8;
            const TITLE_CENTER_TOLERANCE = 0.1;

            if (!group?.cols?.length || !group?.coordinates?.length) {
              return group;
            }

            const cols: number[] = [...group.cols].sort((first: number, second: number) => first - second);
            const tableLeft = cols[0];
            const tableRight = cols[cols.length - 1];
            // Rows drawn as rules: the band between two neighbouring rules is one ruled row.
            const ruleRows: number[] = [];
            [...(group.edgesRows || []), ...(group.rectanglesRows || [])]
              .sort((first: number, second: number) => second - first)
              .forEach((y: number) => {
                if (!ruleRows.length || ruleRows[ruleRows.length - 1] - y > AXIS_TOLERANCE) {
                  ruleRows.push(y);
                }
              });
            // The outer rows of a table can lie on a rule that the group did not keep: a border drawn
            // per cell with one segment missing is still the border of the last band. It is taken from the page.
            if (group.rows?.length) {
              [Math.max(...group.rows), Math.min(...group.rows)].forEach((y: number) => {
                const isKnown = ruleRows.some((rule: number) => Math.abs(rule - y) <= AXIS_TOLERANCE);

                if (
                  !isKnown &&
                  getHorizontalRuleCoverage(pageGroup?.edges || [], y, tableLeft, tableRight) >= RULE_COVERAGE
                ) {
                  ruleRows.push(y);
                }
              });

              ruleRows.sort((first: number, second: number) => second - first);
            }
            if (ruleRows.length < 2) {
              return group;
            }

            const textBlocks = group.coordinates.filter(
              (block: any) =>
                !!block?.str?.trim() &&
                !block.images?.length &&
                [block.x, block.y, block.width, block.height].every(Number.isFinite) &&
                isHorizontalText(block),
            );
            const isMultiLine = (block: any): boolean => String(block.str).trim().includes('\n');
            const singleLineBlocks = textBlocks.filter((block: any) => !isMultiLine(block));
            const multiLineBlocks = textBlocks.filter(isMultiLine);

            /** A table row: numeric cells in several columns and a label next to them. */
            const isLabelledDataLine = (line: TextLine): boolean => {
              const numericColumns = new Set<number>();
              let hasLabel = false;

              line.blocks.forEach(block => {
                if (!isNumericLikeText(block.str)) {
                  hasLabel = true;
                  return;
                }
                const column = getBlockColumnIndex(cols, block.x);
                if (column >= 0) {
                  numericColumns.add(column);
                }
              });

              return hasLabel && numericColumns.size >= MIN_DATA_CELLS;
            };

            const countCrossedBorders = (block: any): number =>
              cols
                .slice(1, -1)
                .filter(border => block.x < border - AXIS_TOLERANCE && block.x + block.width > border + AXIS_TOLERANCE).length;

            /** Running text (notes, a title): one block per line, at least one block spans several columns. */
            const isSpanningTextBand = (lines: TextLine[]): boolean =>
              lines.length > 0 &&
              lines.every(line => line.blocks.length === 1) &&
              lines.some(line => countCrossedBorders(line.blocks[0]) >= MIN_CROSSED_BORDERS);

            const isHeaderBandAt = (top: number): boolean =>
              Object.keys(group.headerRows || {}).some((key: string) => {
                const boundaries = key.split('-').map(Number).filter(Number.isFinite);
                return boundaries.length > 0 && Math.abs(Math.max(...boundaries) - top) <= AXIS_TOLERANCE;
              });

            // Blocks of one phrase: neighbours on the same baseline no further apart than a text height
            // (the extractor can cut one title into several blocks at a word space).
            const isOnePhrase = (blocks: any[]): boolean => {
              const sorted = [...blocks].sort((first: any, second: any) => first.x - second.x);

              return sorted.every((block: any, index: number) => {
                if (index === 0) {
                  return true;
                }

                const previous = sorted[index - 1];

                return (
                  Math.abs(block.y - previous.y) <= AXIS_TOLERANCE &&
                  block.x - (previous.x + previous.width) <= Math.max(block.height, 1)
                );
              });
            };

            // A band with a single phrase between two full-width rules is a section title ("Impacts on
            // participating teachers"): the row belongs to the table and spans all its columns.
            const isSectionRowBand = (top: number, bottom: number): boolean => {
              const bandBlocks = textBlocks.filter((block: any) => block.y > bottom && block.y < top);
              const rules = pageGroup?.edges || group.edges || [];

              return (
                bandBlocks.length > 0 &&
                !isHeaderBandAt(top) &&
                bandBlocks.every((block: any) => !isMultiLine(block)) &&
                isOnePhrase(bandBlocks) &&
                [top, bottom].every(
                  (y: number) => getHorizontalRuleCoverage(rules, y, tableLeft, tableRight) >= RULE_COVERAGE
                )
              );
            };

            // The topmost line of a header band that is centred over several cells of the lines below it
            // ("Involvement of pupils in") is a title row of its own. Without a separator it lands in the
            // same grid row as the sub-headers.
            const getHeaderTitleSeparator = (top: number, bottom: number): number | null => {
              if (!isHeaderBandAt(top)) {
                return null;
              }

              const bandBlocks = textBlocks.filter((block: any) => block.y > bottom && block.y < top);

              if (bandBlocks.length < 3) {
                return null;
              }

              const getTop = (block: any): number => block.y + block.height;
              const highestTop = Math.max(...bandBlocks.map(getTop));
              const titleBlocks = bandBlocks.filter(
                (block: any) => !isMultiLine(block) && getTop(block) >= highestTop - AXIS_TOLERANCE
              );
              const restBlocks = bandBlocks.filter((block: any) => !titleBlocks.includes(block));

              if (!titleBlocks.length || restBlocks.length < 2 || !isOnePhrase(titleBlocks)) {
                return null;
              }

              const titleBottom = Math.min(...titleBlocks.map((block: any) => block.y));
              const restTop = Math.max(...restBlocks.map(getTop));

              if (!(titleBottom > restTop)) {
                return null;
              }

              const titleLeft = Math.min(...titleBlocks.map((block: any) => block.x));
              const titleRight = Math.max(...titleBlocks.map((block: any) => block.x + block.width));
              const firstColumn = getBlockColumnIndex(cols, titleLeft);
              const lastColumn = getBlockColumnIndex(cols, titleRight - AXIS_TOLERANCE);
              const crossedBorders = cols
                .slice(1, -1)
                .filter((border) => titleLeft < border - AXIS_TOLERANCE && titleRight > border + AXIS_TOLERANCE).length;

              if (firstColumn < 0 || lastColumn <= firstColumn || crossedBorders < MIN_CROSSED_BORDERS) {
                return null;
              }

              const spannedBlocks = restBlocks.filter((block: any) => {
                const column = getBlockColumnIndex(cols, block.x);
                return column >= firstColumn && column <= lastColumn;
              });

              if (spannedBlocks.length < 2) {
                return null;
              }

              const spannedLeft = Math.min(...spannedBlocks.map((block: any) => block.x));
              const spannedRight = Math.max(...spannedBlocks.map((block: any) => block.x + block.width));
              const centersApart = Math.abs((titleLeft + titleRight) / 2 - (spannedLeft + spannedRight) / 2);

              if (centersApart > (spannedRight - spannedLeft) * TITLE_CENTER_TOLERANCE) {
                return null;
              }

              return (titleBottom + restTop) / 2;
            };

            const separators: number[] = [];
            const headerSeparators: number[] = [];
            const textRowBands: Array<{ top: number; bottom: number }> = [];
            const spanningTextBands: Array<{ top: number; bottom: number }> = [];

            ruleRows.slice(0, -1).forEach((top, index) => {

              const bottom = ruleRows[index + 1];
              const isInBand = (block: any): boolean => block.y > bottom && block.y < top;
              const lines = buildTextLines(singleLineBlocks.filter(isInBand));
              DEBUG_LOG &&
                console.error('[BAND TEXT ROWS BAND]', {
                  top: +top.toFixed(2),
                  bottom: +bottom.toFixed(2),
                  lines: lines.length,
                  labelledDataLines: lines.filter(isLabelledDataLine).length,
                  multiLineBlocks: multiLineBlocks.filter(isInBand).length,
                });

              if (lines.filter(isLabelledDataLine).length >= MIN_LABELLED_DATA_LINES) {
                const bandSeparators = getLineSeparators(lines, multiLineBlocks);
                if (bandSeparators.length) {
                  separators.push(...bandSeparators);
                  textRowBands.push({ top, bottom });
                }
                return;
              }

              const titleSeparator = getHeaderTitleSeparator(top, bottom);

              if (titleSeparator !== null) {
                separators.push(titleSeparator);
                headerSeparators.push(titleSeparator);
                return;
              }

              if (isSectionRowBand(top, bottom)) {
                spanningTextBands.push({ top, bottom });
                return;
              }

              if (!multiLineBlocks.some(isInBand) && isSpanningTextBand(lines)) {
                separators.push(...getParagraphSeparators(lines, PARAGRAPH_GAP_RATIO));
                spanningTextBands.push({ top, bottom });
              }
            });

            if (!separators.length && !spanningTextBands.length) {
              return group;
            }

            group.rows = [...new Set([...(group.rows || []), ...separators])].sort((first: number, second: number) => first - second);
            group.synthesizedRows = [...(group.synthesizedRows || []), ...separators];
            group.textRowBands = textRowBands;
            group.spanningTextBands = spanningTextBands;

            if (headerSeparators.length) {
              group.headerRows = determineHeaderRows({
                coordinates: group.coordinates || [],
                edges: group.edges || [],
                rectangles: group.rectangles || [],
                rows: [...group.rows],
                cols: group.cols || [],
                lineMaxWidth,
                separatorRows: group.synthesizedRows || [],
              });
            }

            DEBUG_LOG &&
              console.error('[BAND TEXT ROWS]', {
                bands: textRowBands.length,
                spanningBands: spanningTextBands.length,
                separators: separators.length,
              });

            return group;
          }

          //Function for defining tables
          function defineGroups(options) {
            let { item, type, axis, tolerance, groups, lineMaxWidth, downcheck } = options;
            axis = Array.isArray(axis) ? axis : [axis];

            let isIntersecting = false;

            let getUnique = (arr, axis) => {
              let data = uniqueArr(arr, ['x', 'y', 'width', 'height', 'fillColor', 'strokeColor']);//old, axis
              let sortedData = sortArrayOfObjects(
                data,
                axis.map(axisItem => ({ field: axisItem, order: 'asc' }))
              );

              return sortedData;
            };


            function getProperty(axisItem) {
              let properties = {
                'x': 'width',
                'y': 'height'
              }
              return properties[axisItem];
            };

            function setGridItemsTo(group, sectionName, data) {
              data = data || [];
              data = Array.isArray(data) ? data : [data];
              if (data.length) {
                group[sectionName] = [...new Set([...(group?.[sectionName] || []), ...data])]?.sort((a, b) => a - b) || [];
              }

              return group[sectionName];
            }

            function addGridItems(group, item, type) {
              let isVisible = hasVectorColor(item);

              // Nested decoration rectangle: extends the spatial bounds of the group
              // (done by the caller), but must NOT create grid lines.
              if (type === 'rectangles' && nestedRectangles.has(item)) {
                return;
              }

              switch (type) {
                case 'edges': {
                  if ((item.height < lineMaxWidth) && (item.width > lineMaxWidth)) {
                    setGridItemsTo(group, 'rows', [item.y]);
                    setGridItemsTo(group, 'cols', [item.x, item.x + item.width]);
                    if (isVisible) {
                      setGridItemsTo(group, 'edgesRows', [item.y]);
                      setGridItemsTo(group, 'edgesCols', [item.x, item.x + item.width]);
                    }
                  } else if ((item.width < lineMaxWidth) && (item.height > lineMaxWidth)) {
                    setGridItemsTo(group, 'cols', [item.x]);
                    setGridItemsTo(group, 'rows', [item.y, item.y + item.height]);
                    if (isVisible) {
                      setGridItemsTo(group, 'edgesCols', [item.x]);
                      setGridItemsTo(group, 'edgesRows', [item.y, item.y + item.height]);
                    }
                  }
                  break;
                }
                case 'rectangles': {
                  setGridItemsTo(group, 'rows', [item.y, item.y + item.height]);
                  setGridItemsTo(group, 'cols', [item.x, item.x + item.width]);
                  if (isVisible) {
                    setGridItemsTo(group, 'rectanglesRows', [item.y, item.y + item.height]);
                    setGridItemsTo(group, 'rectanglesCols', [item.x, item.x + item.width]);
                  }
                  break;
                }
                case 'coordinates': {
                  if (downcheck ? !(group['edgesCols'].length >= 2) : true) {
                    setGridItemsTo(group, 'rows', [item.y, item.y + item.height]);
                    setGridItemsTo(group, 'cols', [item.x, item.x + item.width]);
                  }
                  break;
                }
                default: {
                  break;
                }
              }
            }

            //Check if the current element overlaps with existing groups
            groups.forEach(group => {
              let inRange = checkRectangleRanges(
                axis.reduce((prev, axisItem) => {
                  prev[axisItem] = [group[axisItem][0], group[axisItem][1]];
                  return prev;
                }, {}),
                axis.reduce((prev, axisItem) => {
                  let property = getProperty(axisItem);
                  prev[axisItem] = [item[axisItem], item[axisItem] + item[property]];
                  return prev;
                }, {}),
                { axis: axis, strict: true, strictIntersecting: true, tolerance: tolerance }
              ) as Array<any>;

              if (inRange.every(item => item.isIntersecting)) {
                isIntersecting = true;
                //if (inRange.every(item => item.isContained)) {
                axis.forEach(axisItem => {
                  let property = getProperty(axisItem);
                  group[axisItem] = [
                    Math.min(group[axisItem][0], item[axisItem]),
                    Math.max(group[axisItem][1], item[axisItem] + item[property])
                  ];
                });
                //}
                addGridItems(group, item, type);
                group[type] = getUnique([...(group[type] || []), item], axis);
              }
            });

            //If the item does not overlap with existing tables, create a new table
            if (!isIntersecting) {
              let newGroup = axis.reduce((prev, axisItem) => {
                let property = getProperty(axisItem);
                prev[axisItem] = [item[axisItem], item[axisItem] + item[property]];
                return prev;
              }, {});
              addGridItems(newGroup, item, type);
              newGroup[type] = [item];
              groups.push(newGroup);
            }

            //Merge intersecting tables
            let newGroups = [];
            let addedIds = new Set();

            for (let i = 0; i < groups.length; i++) {
              if (addedIds.has(i)) continue;

              let mergedGroup = { ...groups[i] };
              let merged = false;

              for (let j = i + 1; j < groups.length; j++) {
                if (addedIds.has(j)) continue;

                let inRange = checkRectangleRanges(
                  axis.reduce((prev, axisItem) => {
                    prev[axisItem] = [groups[i][axisItem][0], groups[i][axisItem][1]];
                    return prev;
                  }, {}),
                  axis.reduce((prev, axisItem) => {
                    prev[axisItem] = [groups[j][axisItem][0], groups[j][axisItem][1]];
                    return prev;
                  }, {}),
                  { axis: axis, strict: true, strictIntersecting: true, tolerance: tolerance }
                ) as Array<any>;

                if (inRange.every(item => item.isIntersecting)) {
                  merged = true;
                  axis.forEach(axisItem => {
                    mergedGroup[axisItem] = [
                      Math.min(groups[i][axisItem][0], groups[j][axisItem][0]),
                      Math.max(groups[i][axisItem][1], groups[j][axisItem][1])
                    ];
                  });

                  let types = ['edges', 'rectangles', 'coordinates', 'rectanglesEdges'];

                  types.forEach(type => {
                    let data = getUnique([...(mergedGroup[type] || []), ...(groups[j][type] || [])], axis);
                    if (data.length) {
                      mergedGroup[type] = data;
                    }
                  });

                  ['rows', 'cols', 'edgesRows', 'edgesCols', 'rectanglesRows', 'rectanglesCols'].forEach(sectionName => {
                    setGridItemsTo(mergedGroup, sectionName, groups[j][sectionName]);
                    let data = [...new Set([...(mergedGroup[type] || []), ...(groups[j][type] || [])])];
                    if (data.length) {
                      mergedGroup[type] = data;
                    }
                  });

                  addedIds.add(j);
                }
              }

              newGroups.push(mergedGroup);
              if (!merged) addedIds.add(i);
            }

            groups = newGroups;
            return groups;
          }

          /**
 * Share of the span [left, right] covered by visible horizontal rules lying on the row y.
 * A rule drawn in several segments (one per cell) still counts as one rule.
 */
          function getHorizontalRuleCoverage(edges: any[], y: number, left: number, right: number): number {
            if (!(right > left)) {
              return 0;
            }

            const tolerance = Math.max(lineMaxWidth, 1);
            const intervals: Array<[number, number]> = [];

            (edges || []).forEach((edge: any) => {
              const isRuleOnRow =
                [edge?.x, edge?.y, edge?.width, edge?.height].every(Number.isFinite) &&
                isVisibleVector(edge) &&
                !edge['_isFakeLine'] &&
                edge.height < lineMaxWidth &&
                edge.width > lineMaxWidth &&
                Math.abs(edge.y - y) <= tolerance;

              if (!isRuleOnRow) {
                return;
              }

              const from = Math.max(left, edge.x);
              const to = Math.min(right, edge.x + edge.width);

              if (to > from) {
                intervals.push([from, to]);
              }
            });

            return getCoveredLength(intervals) / (right - left);
          }

          // Union length of intervals.
          function getCoveredLength(intervals: Array<[number, number]>): number {
            const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
            let covered = 0;
            let currentFrom = -Infinity;
            let currentTo = -Infinity;
            for (const [from, to] of sorted) {
              if (from > currentTo) {
                if (currentTo > currentFrom) covered += currentTo - currentFrom;
                currentFrom = from;
                currentTo = to;
              } else {
                currentTo = Math.max(currentTo, to);
              }
            }
            if (currentTo > currentFrom) covered += currentTo - currentFrom;
            return covered;
          }

          function getProvenRuleFrames(pageEdges: any[]): RuleFrame[] {
            return (detectRuleFrames(pageEdges) as RuleFrame[]).filter(frame => frame.proven);
          }

          // A ruled frame is a run of long horizontal rules that belong to one table: neighbouring
          // rules that are bridged by a vertical rule. A frame with at least one bridge is "proven".
          // Rules that are not connected belong to different tables.
          function detectRuleFrames(
            pageEdges: any[]
          ): Array<{ top: number; bottom: number; proven: boolean }> {
            const axisTolerance = 1.5;
            const visible = (pageEdges || []).filter(
              edge => isVisibleVector(edge) && !edge['_isFakeLine']
            );
            const horizontals = visible.filter(
              edge => edge.height < lineMaxWidth && edge.width > lineMaxWidth
            );
            const verticals = visible.filter(
              edge => edge.width < lineMaxWidth && edge.height > lineMaxWidth
            );
            if (horizontals.length < 2 || !verticals.length) {
              return [];
            }

            // All segments lying on one axis form one rule.
            const rules: Array<{ y: number; left: number; right: number; covered: number }> = [];
            horizontals.forEach(edge => {
              const y = edge.y + edge.height / 2;
              let rule = rules.find(candidate => Math.abs(candidate.y - y) <= axisTolerance);
              if (!rule) {
                rule = { y, left: edge.x, right: edge.x + edge.width, covered: 0 };
                rules.push(rule);
              }
              rule.left = Math.min(rule.left, edge.x);
              rule.right = Math.max(rule.right, edge.x + edge.width);
              rule.covered += edge.width;
            });

            const widest = Math.max(...rules.map(rule => rule.right - rule.left));
            const longRules = rules
              .filter(rule => {
                const extent = rule.right - rule.left;
                return extent >= widest * 0.5 && Math.min(1, rule.covered / extent) >= 0.8;
              })
              .sort((a, b) => b.y - a.y);
            if (longRules.length < 2) {
              return [];
            }

            // Does a vertical rule run (almost) all the way between two horizontal rules?
            const isBridged = (upper: number, lower: number, left: number, right: number): boolean => {
              const gap = upper - lower;
              const lines: Array<{ x: number; intervals: Array<[number, number]> }> = [];
              verticals.forEach(edge => {
                const x = edge.x + edge.width / 2;
                const from = Math.max(edge.y, lower);
                const to = Math.min(edge.y + edge.height, upper);
                if (!(to > from) || x < left - axisTolerance || x > right + axisTolerance) {
                  return;
                }
                let line = lines.find(candidate => Math.abs(candidate.x - x) <= axisTolerance);
                if (!line) {
                  line = { x, intervals: [] };
                  lines.push(line);
                }
                line.intervals.push([from, to]);
              });
              return lines.some(line => getCoveredLength(line.intervals) >= gap * 0.8);
            };

            const frames: Array<{ top: number; bottom: number; proven: boolean }> = [];
            let frame = {
              top: longRules[0].y,
              bottom: longRules[0].y,
              left: longRules[0].left,
              right: longRules[0].right,
              proven: false
            };

            for (let index = 1; index < longRules.length; index++) {
              const rule = longRules[index];
              const left = Math.min(frame.left, rule.left);
              const right = Math.max(frame.right, rule.right);
              const bridged = isBridged(frame.bottom, rule.y, left, right);
              const adjacent = frame.bottom - rule.y <= 3;

              if (bridged || adjacent) {
                frame.bottom = rule.y;
                frame.left = left;
                frame.right = right;
                frame.proven = frame.proven || bridged;
              } else {
                if (frame.top > frame.bottom) frames.push(frame);
                frame = { top: rule.y, bottom: rule.y, left: rule.left, right: rule.right, proven: false };
              }
            }
            if (frame.top > frame.bottom) frames.push(frame);

            return frames;
          }

          // Bands between two proven frames: titles, headnotes, footnotes. They are not a table.
          function getGapBandsBetweenRuledTables(
            pageEdges: any[]
          ): Array<{ top: number; bottom: number }> {
            const frames = detectRuleFrames(pageEdges).filter(frame => frame.proven);
            const bands: Array<{ top: number; bottom: number }> = [];
            for (let index = 1; index < frames.length; index++) {
              bands.push({ top: frames[index - 1].bottom, bottom: frames[index].top });
            }
            return bands;
          }

          // Function for defining cell boundaries
          function getGroups() {

            const traceTableRows = (label: string, groups: any[]): void => {
              if (!DEBUG_LOG) {
                return;
              }

              groups.forEach((group: any, index: number) => {
                const rows = group.rows || [];

                if (!rows.length || !group.x) {
                  return;
                }

                const bottom = Math.min(...rows);

                console.error('[TRACE ROWS]', label, index, {
                  top: +Math.max(...rows).toFixed(3),
                  bottom: +bottom.toFixed(3),
                  rows: rows.length,
                  headers: Object.keys(group.headerRows || {}),
                  textBelow: (pageGroups[0]?.coordinates || []).filter(
                    (block: any) =>
                      block?.str?.trim() &&
                      block.y < bottom - 1 &&
                      block.y > bottom - 40 &&
                      block.x >= group.x[0] - 1 &&
                      block.x <= group.x[1] + 1
                  ).length,
                });
              });
            };

            let tolerance = calculateToleranceValue(coordinates);
            const gapBands = getGapBandsBetweenRuledTables(edges);
            const provenFrames = getProvenRuleFrames(edges);
            const PANEL_AXIS_TOLERANCE = 1.5;
            const PANEL_MIN_DIVIDER_COVERAGE = 0.85;
            const PANEL_MIN_TITLES_PER_TABLE = 2;
            let pageGroups = createGroup({ edges, rectangles, coordinates, tolerance: Infinity });
            let tableGroups = createGroup({ edges, rectangles, coordinates, tolerance });
            traceTableRows('create', tableGroups);

            const panelTableGroups: any[] = [];
            tableGroups = tableGroups.flatMap(group => {
              const carved = carveGroupByPanelBands(group);
              if (!carved) {
                return [group];
              }
              panelTableGroups.push(...carved.panelGroups);
              return carved.frameGroups;
            });

            tableGroups = splitGroups({ groups: tableGroups, globalGroup: pageGroups[0], downcheck: true });

            traceTableRows('split', tableGroups);
            tableGroups = absorbEnclosedBlocks(tableGroups, pageGroups[0]);
            // Reconstruct missing row boundaries
            tableGroups = tableGroups.map(group => {
              const currentRows = [...(group.rows || [])]
                .sort((a, b) => b - a);

              const edgeRows = [
                ...new Set([
                  ...(group.edgesRows || []),
                  ...(group.rectanglesRows || [])
                ])
              ].sort((a, b) => b - a);

              const restoredRows = new Set(currentRows);

              for (let rowIndex = 0; rowIndex < currentRows.length - 1; rowIndex++) {
                const topRow = currentRows[rowIndex];
                const bottomRow = currentRows[rowIndex + 1];

                const internalEdges = edgeRows.filter(edge =>
                  edge < topRow - 0.25 &&
                  edge > bottomRow + 0.25
                );

                for (const edge of internalEdges) {
                  const hasTextAbove = (group.coordinates || []).some(coordinate =>
                    coordinate.y < topRow - 0.25 &&
                    coordinate.y > edge + 0.25
                  );

                  const hasTextBelow = (group.coordinates || []).some(coordinate =>
                    coordinate.y < edge - 0.25 &&
                    coordinate.y > bottomRow + 0.25
                  );

                  if (hasTextAbove && hasTextBelow) {
                    restoredRows.add(edge);
                  }
                }
              }

              group.rows = [...restoredRows].sort((a, b) => a - b);

              return group;
            });

            // Deleting completely identical groups
            tableGroups = tableGroups.filter((group, index, groups) => {
              const getSignature = (item) => JSON.stringify({
                rows: [...(item.rows || [])].sort((a, b) => a - b),
                cols: [...(item.cols || [])].sort((a, b) => a - b),
                x: item.x || [],
                y: item.y || []
              });

              const signature = getSignature(group);

              return groups.findIndex(item =>
                getSignature(item) === signature
              ) === index;
            });

            tableGroups = tableGroups.map(group => constrainGroupToRuledFrame(group));
            traceTableRows('frame', tableGroups);
            tableGroups = tableGroups.map(group => extendGroupTopBorder(group, pageGroups[0], lineMaxWidth));
            tableGroups = tableGroups.map(group => extendGroupBottomRow(group, pageGroups[0], lineMaxWidth));
            traceTableRows('extendBottom', tableGroups);
            tableGroups = tableGroups.map(group => extendGroupTopHeaderRow(group, pageGroups[0], tableGroups, lineMaxWidth));
            tableGroups = tableGroups.map(group => collapseEmptyGutterColumns(group, lineMaxWidth));
            tableGroups = tableGroups.map(group => trimUnsupportedTrailingRows(group, lineMaxWidth));//!BUG fpdf_example-1.pdf (the last row of the table is missing)
            traceTableRows('trimTrailing', tableGroups);
            tableGroups = tableGroups.map(group => trimTitleBand(group, lineMaxWidth));

            tableGroups = tableGroups.map(group => trimFullWidthTitleRow(group, lineMaxWidth));
            tableGroups = tableGroups.map(group => trimBandedHeaderTitles(group, pageGroups[0], lineMaxWidth));
            tableGroups = tableGroups.map(group => removeFillSeamRows(group, lineMaxWidth));
            tableGroups = tableGroups.map(group => removeFillPadColumns(group, lineMaxWidth));
            tableGroups = tableGroups.map(group => absorbThinEmptyBands(group, lineMaxWidth));
            tableGroups = tableGroups.map(group => refineTextOnlyTopRows(group, lineMaxWidth));
            tableGroups = tableGroups.map(group => rebuildUnseparatedRows(group, lineMaxWidth));
            tableGroups = tableGroups.map(group => applyLeaderRowBoundaries(group));
            tableGroups = tableGroups.map((group) =>
              splitBandsIntoTextRows(inferColumnsFromBodyText(group, pageGroups[0], lineMaxWidth), pageGroups[0])
            );
            tableGroups = tableGroups.flatMap(group => splitSideBySideTables(group));
            tableGroups = [...tableGroups, ...panelTableGroups];

            // The order of the tables in the result should correspond to the reading order (from top to bottom on the page), not the order in which they were randomly arranged by clustering.
            tableGroups = [...tableGroups].sort((a, b) => {
              let aTop = a.rows?.length ? Math.max(...a.rows) : (a.y ? a.y[1] : 0);
              let bTop = b.rows?.length ? Math.max(...b.rows) : (b.y ? b.y[1] : 0);
              return bTop - aTop;
            });

            tableGroups = tableGroups.filter(group => {
              const keep = isTableGroup(group, lineMaxWidth);
              return keep;
            });
            tableGroups = tableGroups.map(group =>
              attachDetachedHeaderRow(group, pageGroups[0], tableGroups, lineMaxWidth)
            );
            tableGroups = mergeGroupsAcrossRuleGaps(tableGroups, pageGroups[0], lineMaxWidth);
            traceTableRows('final', tableGroups);

            const segmentedRecoveries = recoverSegmentedRuleTables({ coordinates, tableGroups });
            const replacedGroups = new Set(segmentedRecoveries.flatMap(recovery => recovery.replaces));
            tableGroups = tableGroups.filter(group => !replacedGroups.has(group));
            const segmentedGroups = segmentedRecoveries.map(recovery => recovery.group);

            const borderlessGroups = recoverBorderlessTextTables({
              coordinates,
              tableGroups: [...tableGroups, ...segmentedGroups],
            });
            const ruleFramedGroups = recoverRuleFramedTables({
              coordinates,
              tableGroups: [...tableGroups, ...segmentedGroups, ...borderlessGroups],
            });
            // Tables without visible borders: search only within text that is not occupied by the found tables
            const recoveredGroups = [...segmentedGroups, ...borderlessGroups, ...ruleFramedGroups];

            if (recoveredGroups.length) {
              const getTop = (group: any): number =>
                group.rows?.length ? Math.max(...group.rows) : group.y ? group.y[1] : 0;

              tableGroups = [...tableGroups, ...recoveredGroups].sort(
                (a, b) => getTop(b) - getTop(a)
              );
            }

            tableGroups = [...tableGroups, ...recoverContinuationCandidates(coordinates)];

            tableGroups.forEach(group => {
              group.assuredCols = group.cols;
              group.assuredRows = group.rows;
            });

            function splitGroups(options) {
              let { groups, globalGroup, downcheck } = options;
              const hasTextContent = (coordinate: any) =>
                typeof coordinate?.str === 'string' &&
                coordinate.str.trim().length > 0;
              return groups.reduce((prev, group, index, arr) => {
                const prevGroupsLength = prev.length;

                const sourceGroup = {
                  ...group,
                  rows: [...(group.rows || [])],
                  cols: [...(group.cols || [])],
                  x: group.x ? [...group.x] : group.x,
                  y: group.y ? [...group.y] : group.y,
                };

                let headerRanges = [];
                const forcedRowSplits = new Set();
                //Split the group again if it contains two headers
                Object.keys(group.headerRows).sort((a: any, b: any) => b - a).forEach((rangeStr, rangeIndex, rangeArr) => {
                  let range = rangeStr.split('-').map(item => +item);
                  let targetRange = headerRanges.find(item => item.range.some(r => range.includes(r)));

                  if (!targetRange) {
                    headerRanges.push({
                      range: range
                    })
                  } else {
                    targetRange['range'] = [...new Set([...targetRange.range, ...range])].sort((a, b) => b - a);
                  }
                });

                //downward intersection check for additional verification/clarification of group size
                if (downcheck) {
                  //if (downcheck ? !(group['edgesCols'].length >= 2) : true) {
                  headerRanges.forEach(headerRange => {
                    let yRange = [headerRange.range[headerRange.range.length - 2], headerRange.range[headerRange.range.length - 1]]
                    let yRangeStr = yRange.join('-');
                    let textBlocks = group.headerRows[yRangeStr];

                    let edgeTolerance;
                    const visibleVerticalEdges = [
                      ...(globalGroup.edges || []),
                      ...(globalGroup.rectanglesEdges || [])
                    ].filter(edge =>
                      isVisibleVector(edge) &&
                      edge.width < lineMaxWidth &&
                      edge.height > lineMaxWidth
                    );
                    const realVerticalEdges = visibleVerticalEdges.filter(edge => !edge['_isFakeLine']);

                    function getSideEdges(element: any, pool: any[] = visibleVerticalEdges) {
                      if (!element) {
                        return [];
                      }
                      const edges = pool.filter(edge => {
                        const tolerance = -Math.min(edge.width, edge.height);
                        edgeTolerance = (tolerance < edgeTolerance) || !edgeTolerance ? tolerance : edgeTolerance;
                        const result = checkRectangleRanges(
                          edge,
                          element,
                          {
                            strict: false,
                            strictIntersecting: false,
                            axis: ['x', 'y'],
                            tolerance,
                          }
                        ) as Array<any>;

                        // Side rules of a row are the vertical rules that run alongside it (overlap its y-range).
                        // A rule overlapping only in x passes through this column somewhere else (another row, another table).
                        return result.find(item => item.axis === 'y')?.inRange === true; //old:return result.some(item => item.inRange);
                      });

                      if (!edges.length) {
                        return [];
                      }

                      const uniqueEdges = uniqueArr(
                        edges,
                        ['x', 'y', 'width', 'height']
                      );

                      if (uniqueEdges.length === 1) {
                        return uniqueEdges;
                      }

                      return [
                        uniqueEdges.reduce(
                          (prev, cur) => cur.x < prev.x ? cur : prev,
                          uniqueEdges[0]
                        ),
                        uniqueEdges.reduce(
                          (prev, cur) => cur.x > prev.x ? cur : prev,
                          uniqueEdges[0]
                        ),
                      ];
                    }

                    /**
                     * A fill that covers only part of a row (the highlighted cell) creates
                     * “side edges” that are NOT part of the table's sides.
                     * Returns true if the bottom border meets the following criteria:
                     *  - both sides of the bottom border lie within the width of the header's sides;
                     *  - in the same row, below the header, there is text outside these sides.
                     */
                    function isPartialFillBand(options: {
                      headerSides: any[];
                      bottomSides: any[];
                      rowTop: number;
                      rowBottom: number;
                    }): boolean {
                      const { headerSides, bottomSides, rowTop, rowBottom } = options;

                      if (!Number.isFinite(rowTop) || !Number.isFinite(rowBottom)) {
                        return false;
                      }

                      const tolerance = Math.max(lineMaxWidth, 1);
                      const headerLeft = headerSides[0].x;
                      const headerRight = headerSides[headerSides.length - 1].x;
                      const bottomLeft = bottomSides[0].x;
                      const bottomRight = bottomSides[bottomSides.length - 1].x;

                      const isInsideHeaderSpan =
                        bottomLeft >= headerLeft - tolerance &&
                        bottomRight <= headerRight + tolerance;

                      if (!isInsideHeaderSpan) {
                        return false;
                      }

                      return (globalGroup.coordinates || []).some((block: any) => {
                        if (!block?.str?.trim()) {
                          return false;
                        }

                        if (![block.x, block.y, block.width].every(Number.isFinite)) {
                          return false;
                        }

                        // The block belongs to this line (based on the baseline)
                        if (block.y > rowTop || block.y <= rowBottom) {
                          return false;
                        }

                        const blockLeft = block.x;
                        const blockRight = block.x + block.width;

                        const isUnderHeader =
                          blockLeft >= headerLeft - tolerance &&
                          blockRight <= headerRight + tolerance;

                        const isOutsideBottomSides =
                          blockRight <= bottomLeft + tolerance ||
                          blockLeft >= bottomRight - tolerance;

                        return isUnderHeader && isOutsideBottomSides;
                      });
                    }

                    textBlocks?.forEach(textBlock => {
                      let colIndex = group.cols.findIndex((col, index) => {
                        let res: any = checkRectangleRanges({ x: [textBlock.x, textBlock.x + textBlock.width] }, { x: [group.cols[index], group.cols[index + 1]] }, { axis: 'x', strict: true, strictIntersecting: true });
                        return group.cols[index + 1] && (res.isContained || !res.biggestArgument && res.isIntersecting);
                      });

                      if (colIndex < 0) {
                        return;
                      }

                      let xRange = [group.cols[colIndex], group.cols[colIndex + 1]];
                      let mergedRows = getMergedArray(globalGroup.rows, group.rows).sort((a, b) => b - a);
                      let startIndex = mergedRows.indexOf(yRange[1]);
                      for (let index = startIndex; index < mergedRows.length; index++) {
                        let row = mergedRows[index];
                        let nextRow = mergedRows[index + 1];

                        let bottomElements = filterBlocks(
                          globalGroup.coordinates,
                          {
                            x: xRange,
                            y: [row, nextRow],
                            strict: true,
                            withoutOverlap: true,
                            strictIntersecting: true
                          }
                        );

                        // if (!bottomElements.length) {//!BUG no last table in three_tables_2.pdf
                        //   continue;
                        // }

                        // Rows with and without cell fills must be compared by the same kind of lines: fill outlines are
                        // fake edges that exist only where a cell is filled. Use real rules when both rows have them.
                        const realTextSides = getSideEdges(textBlock, realVerticalEdges);
                        const realBottomSides = getSideEdges(bottomElements[0], realVerticalEdges);
                        const compareRealOnly = realTextSides.length >= 2 && realBottomSides.length >= 2;

                        const textBlockSideEdges = compareRealOnly ? realTextSides : getSideEdges(textBlock);
                        const bottomTextBlockSideEdges = compareRealOnly ? realBottomSides : getSideEdges(bottomElements[0]);

                        const isSameSideEdges = (() => {
                          /*
                           * If we cannot determine both boundaries,
                           * we draw no conclusions.
                           *
                           * This is important: the absence of an edge != proof
                           * that the table is over.
                           */
                          if (textBlockSideEdges.length < 2 || bottomTextBlockSideEdges.length < 2) {
                            return null;
                          }

                          // The sides of the bottom row are derived solely from the fake fill edges,
                          // and the fill covers only part of the row (the highlighted cell)—
                          // this is not a side of another table; the comparison is not meaningful.
                          if (
                            !compareRealOnly &&
                            realBottomSides.length === 0 &&
                            isPartialFillBand({
                              headerSides: textBlockSideEdges,
                              bottomSides: bottomTextBlockSideEdges,
                              rowTop: row,
                              rowBottom: nextRow,
                            })
                          ) {
                            DEBUG_LOG &&
                              console.error('[PARTIAL FILL BAND]', {
                                row,
                                cell: textBlock.str,
                                headerSides: textBlockSideEdges.map((edge: any) => +edge.x.toFixed(1)),
                                bottomSides: bottomTextBlockSideEdges.map((edge: any) => +edge.x.toFixed(1)),
                              });
                            return null;
                          }

                          if (textBlockSideEdges?.length && bottomTextBlockSideEdges?.length) {
                            let firstDiff = Math.abs(
                              textBlockSideEdges[0].x - bottomTextBlockSideEdges[0].x
                            );
                            let lastDiff = Math.abs(
                              textBlockSideEdges[textBlockSideEdges.length - 1].x -
                              bottomTextBlockSideEdges[bottomTextBlockSideEdges.length - 1].x
                            );
                            let tolerance = Math.max(lineMaxWidth, 1);
                            return firstDiff <= tolerance && lastDiff <= tolerance;
                          } else {
                            return true;
                          }
                        })();

                        if (isSameSideEdges === false) {
                          DEBUG_LOG &&
                            console.error('[FORCED SPLIT]', {
                              row,
                              cell: textBlock.str,
                              headerCells: textBlocks.length,
                              atHeaderBottom: index === startIndex,
                              headerSides: textBlockSideEdges.map((edge: any) => +edge.x.toFixed(1)),
                              bottomSides: bottomTextBlockSideEdges.map((edge: any) => +edge.x.toFixed(1))
                            });

                          // A header row made of several cells is never cut off from its body just because one of the rows
                          // has filled cells and the other has none. A lone title/caption block still is.
                          const headerRowHasSeveralCells = textBlocks.length >= 3;
                          if (!(headerRowHasSeveralCells && index === startIndex)) {
                            forcedRowSplits.add(row);
                          }
                          break;
                        }

                        if (
                          (bottomElements?.length && !bottomElements?.intersectsNextGridItem) && //has elements at the bottom
                          bottomElements.every(item => item.contained) && //are fully included in the header column
                          !groups.some(g => {//does not overlap the headings of other tables
                            return Object.keys(g.headerRows).some(r => {
                              let blocks = filterBlocks(g.headerRows[r], { 'x': xRange, 'y': [row, nextRow], strict: true, withoutOverlap: true, strictIntersecting: true });
                              return !!(blocks.length && !bottomElements?.intersectsNextGridItem);
                            })
                          })
                          //&& isSameSideEdges //share common visual boundaries
                        ) {
                          if (!group.rows.includes(nextRow)) {
                            //group.rows = [...new Set([...group.rows.slice(0, group.rows.indexOf(row) + 1), nextRow])].sort((a, b) => a - b) || [];
                            group.rows = [...new Set([...group.rows, nextRow])].sort((a, b) => a - b);
                          }
                        } else {
                          if (index != startIndex) {//exclusion for the first row after headings
                            break;
                          }
                        }
                      }
                    });
                  });
                  //}
                }

                let rowsRanges = [];

                let addToRowsRange = (...args) => {
                  let lastRange =
                    rowsRanges[rowsRanges.length - 1];

                  if (!lastRange) {
                    lastRange = [];
                    rowsRanges.push(lastRange);
                  }

                  [...args].forEach(row => {
                    if (!lastRange.includes(row)) {
                      lastRange.push(row);
                    }
                  });
                };
                let groupRows = group.rows.sort((a, b) => b - a);
                // The first row below the upper table and the first row of the lower table start new ranges.
                const gapRowTolerance = 1.5;
                gapBands.forEach(band => {
                  const upperRow = groupRows.find(row => Math.abs(row - band.top) <= gapRowTolerance);
                  const lowerRow = groupRows.find(row => Math.abs(row - band.bottom) <= gapRowTolerance);
                  if (upperRow !== undefined) forcedRowSplits.add(upperRow);
                  if (lowerRow !== undefined) forcedRowSplits.add(lowerRow);
                });
                const rowTopologyTolerance = Math.max(
                  lineMaxWidth,
                  group.borderSize || 0,
                  1
                );

                const rowCols = [...group.cols].sort((a, b) => a - b);

                const visibleGroupEdges = [
                  ...(globalGroup.edges || []),
                  ...(globalGroup.rectanglesEdges || [])
                ].filter(item => isVisibleVector(item));

                const hasVerticalEdge = (
                  x,
                  top,
                  bottom
                ) => {
                  return visibleGroupEdges.some(edge => {
                    const edgeWidth = Math.abs(edge.width || 0);
                    const edgeHeight = Math.abs(edge.height || 0);

                    if (
                      edgeWidth > lineMaxWidth ||
                      edgeHeight <= lineMaxWidth
                    ) {
                      return false;
                    }

                    const edgeX = edge.x;
                    const edgeTop = Math.min(
                      edge.y,
                      edge.y + edge.height
                    );
                    const edgeBottom = Math.max(
                      edge.y,
                      edge.y + edge.height
                    );

                    return (
                      Math.abs(edgeX - x) <= rowTopologyTolerance &&
                      edgeTop <= top + rowTopologyTolerance &&
                      edgeBottom >= bottom - rowTopologyTolerance
                    );
                  });
                };

                const hasHorizontalCoverage = (
                  y,
                  left,
                  right
                ) => {
                  const intervals = visibleGroupEdges
                    .filter(edge => {
                      const edgeWidth = Math.abs(edge.width || 0);
                      const edgeHeight = Math.abs(edge.height || 0);

                      if (
                        edgeHeight > lineMaxWidth ||
                        edgeWidth <= lineMaxWidth
                      ) {
                        return false;
                      }

                      const edgeLeft = Math.min(
                        edge.x,
                        edge.x + edge.width
                      );
                      const edgeRight = Math.max(
                        edge.x,
                        edge.x + edge.width
                      );

                      return (
                        Math.abs(edge.y - y) <= rowTopologyTolerance &&
                        edgeRight > left - rowTopologyTolerance &&
                        edgeLeft < right + rowTopologyTolerance
                      );
                    })
                    .map(edge => [
                      Math.max(
                        left,
                        Math.min(edge.x, edge.x + edge.width)
                      ),
                      Math.min(
                        right,
                        Math.max(edge.x, edge.x + edge.width)
                      )
                    ])
                    .filter(([start, end]) => end > start)
                    .sort((a, b) => a[0] - b[0]);

                  if (!intervals.length) {
                    return false;
                  }

                  let coveredUntil = left;

                  for (const [start, end] of intervals) {
                    if (start > coveredUntil + rowTopologyTolerance) {
                      return false;
                    }

                    coveredUntil = Math.max(coveredUntil, end);

                    if (coveredUntil >= right - rowTopologyTolerance) {
                      return true;
                    }
                  }

                  return coveredUntil >= right - rowTopologyTolerance;
                };

                const hasContentInRowPart = (
                  top,
                  bottom,
                  left,
                  right
                ) => {
                  return filterBlocks(
                    group.coordinates || [],
                    {
                      x: [left, right],
                      y: [top, bottom],
                      strict: true,
                      withoutOverlap: true,
                      strictIntersecting: true
                    }
                  ).some(hasTextContent);
                };

                const hasClosedGridBlock = (
                  top,
                  bottom,
                  left,
                  right
                ) => {
                  if (
                    !hasHorizontalCoverage(top, left, right) ||
                    !hasHorizontalCoverage(bottom, left, right) ||
                    !hasVerticalEdge(left, top, bottom) ||
                    !hasVerticalEdge(right, top, bottom)
                  ) {
                    return false;
                  }

                  const internalCols = rowCols.filter(
                    col =>
                      col > left + rowTopologyTolerance &&
                      col < right - rowTopologyTolerance
                  );

                  // A real multi-column subtable must have its internal
                  // column boundaries drawn in this row.
                  return internalCols.length > 0 &&
                    internalCols.every(col =>
                      hasVerticalEdge(col, top, bottom)
                    );
                };

                const hasDetachedSideTableRow = (
                  firstRow,
                  secondRow,
                  rowIndex
                ) => {
                  // There must be an already established full-width table row above it.
                  if (rowIndex <= 0 || secondRow == null) {
                    return false;
                  }

                  const previousTop = groupRows[rowIndex - 1];
                  const previousBottom = firstRow;

                  const groupLeft = rowCols[0];
                  const groupRight = rowCols[rowCols.length - 1];

                  if (
                    !hasVerticalEdge(
                      groupLeft,
                      previousTop,
                      previousBottom
                    ) ||
                    !hasVerticalEdge(
                      groupRight,
                      previousTop,
                      previousBottom
                    )
                  ) {
                    return false;
                  }

                  // The split itself must be a real horizontal boundary
                  // spanning the complete previous table.
                  if (
                    !hasHorizontalCoverage(
                      firstRow,
                      groupLeft,
                      groupRight
                    )
                  ) {
                    return false;
                  }

                  const candidateRowTop = firstRow;
                  const candidateRowBottom = secondRow;

                  // Try a right-attached block and a left-attached block.
                  const candidates = [];

                  for (let index = 1; index < rowCols.length - 1; index++) {
                    // right side: [rowCols[index], groupRight]
                    if (rowCols.length - index >= 3) {
                      candidates.push([
                        rowCols[index],
                        groupRight,
                        groupLeft,
                        rowCols[index]
                      ]);
                    }

                    // left side: [groupLeft, rowCols[index]]
                    if (index >= 2) {
                      candidates.push([
                        groupLeft,
                        rowCols[index],
                        rowCols[index],
                        groupRight
                      ]);
                    }
                  }

                  return candidates.some(
                    ([candidateLeft, candidateRight, emptyLeft, emptyRight]) => {
                      const candidateWidth =
                        candidateRight - candidateLeft;

                      if (candidateWidth <= 0) {
                        return false;
                      }

                      // The candidate itself must be a closed multi-column block.
                      if (
                        !hasClosedGridBlock(
                          candidateRowTop,
                          candidateRowBottom,
                          candidateLeft,
                          candidateRight
                        )
                      ) {
                        return false;
                      }

                      // It must actually contain text.
                      if (
                        !hasContentInRowPart(
                          candidateRowTop,
                          candidateRowBottom,
                          candidateLeft,
                          candidateRight
                        )
                      ) {
                        return false;
                      }

                      // The part outside the candidate must be empty.
                      if (
                        hasContentInRowPart(
                          candidateRowTop,
                          candidateRowBottom,
                          emptyLeft,
                          emptyRight
                        )
                      ) {
                        return false;
                      }

                      // The opposite outer boundary of the original table
                      // must terminate at the split. This prevents merged
                      // cells / sparse final rows from being treated as a new table.
                      const oppositeOuterX =
                        candidateLeft === groupLeft
                          ? groupRight
                          : groupLeft;

                      if (
                        hasVerticalEdge(
                          oppositeOuterX,
                          candidateRowTop,
                          candidateRowBottom
                        )
                      ) {
                        return false;
                      }

                      return true;
                    }
                  );
                };

                const traceRanges = (stage: string): void => {
                  DEBUG_LOG &&
                    console.error(
                      '[ROWS RANGES]',
                      stage,
                      rowsRanges.map((range: number[]) => ({
                        top: +range?.[0]?.toFixed(3),
                        bottom: +range?.[range.length - 1]?.toFixed(3),
                        rows: range.length,
                      }))
                    );
                };

                DEBUG_LOG &&
                  console.error('[GROUP ROWS]', {
                    groupRows: groupRows.map((row: number) => +row.toFixed(3)),
                    headerRanges: headerRanges.map((item: any) =>
                      item.range.map((value: number) => +value.toFixed(3))
                    ),
                  });


                // A row with one text block between two full-width rules inside a table (a section title)
                // is a row of the table, not a gap between tables: data rows exist above and below it.
                const SECTION_RULE_COVERAGE = 0.8;
                const sectionLeft = rowCols[0];
                const sectionRight = rowCols[rowCols.length - 1];
                const intervalTextCounts = groupRows.slice(0, -1).map(
                  (firstRow: number, rowIndex: number) =>
                    filterBlocks(group.coordinates || [], {
                      ['y']: [firstRow, groupRows[rowIndex + 1]],
                      strictIntersecting: true,
                    }).length
                );

                const isSectionRow = (rowIndex: number): boolean => {
                  if (intervalTextCounts[rowIndex] !== 1) {
                    return false;
                  }

                  const hasDataAbove = intervalTextCounts.slice(0, rowIndex).some((count: number) => count >= 2);
                  const hasDataBelow = intervalTextCounts.slice(rowIndex + 1).some((count: number) => count >= 2);

                  return (
                    hasDataAbove &&
                    hasDataBelow &&
                    [groupRows[rowIndex], groupRows[rowIndex + 1]].every(
                      (y: number) =>
                        getHorizontalRuleCoverage(visibleGroupEdges, y, sectionLeft, sectionRight) >= SECTION_RULE_COVERAGE
                    )
                  );
                };

                groupRows.slice(0, -1).forEach((firstRow, rowIndex) => {
                  let secondRow = groupRows[rowIndex + 1];
                  let targetRange = headerRanges.find((item) => {
                    let res = item.range[0] == firstRow;//checkRectangleRanges({y: +firstRow}, { y: [item.range[0], item.range[item.range.length - 1]]}, { axis: 'y', strict:true, strictIntersecting:true }).isContained
                    return res;
                  });

                  // 0 is a valid coordinate (after the page rotation the lowest table border
                  // lies exactly on y = 0), so the presence of the border is checked, not its truthiness
                  const hasSecondRow = Number.isFinite(secondRow);

                  let textBlocks = hasSecondRow
                    ? filterBlocks(group.coordinates || [], {
                      ['y']: [firstRow, secondRow],
                      strictIntersecting: true,
                    })
                    : [];

                  let visibleEdges = (group.edges || []).filter((item) => isVisibleVector(item));
                  let edges = hasSecondRow
                    ? filterBlocks(visibleEdges, {
                      ['y']: [firstRow, secondRow],
                      strictIntersecting: true,
                      tolerance: -(group.borderSize * 2),
                    })
                    : [];

                  const detachedSideTableRow =
                    hasDetachedSideTableRow(
                      firstRow,
                      secondRow,
                      rowIndex
                    );

                  if (detachedSideTableRow) {
                    forcedRowSplits.add(firstRow);
                  }


                  let textBlocksLength = textBlocks.length;
                  let edgesLength = edges.length;

                  const keepsSectionRow = isSectionRow(rowIndex);

                  let splitRowsCondition =
                    !keepsSectionRow &&
                    (() => {
                      let minRowsLength = 3;
                      return groupRows.length - 1 > minRowsLength ? textBlocksLength <= 1 : !textBlocksLength;
                    })();

                  DEBUG_LOG &&
                    keepsSectionRow &&
                    console.error('[SECTION ROW KEPT]', { top: +firstRow.toFixed(2), bottom: +secondRow.toFixed(2) });

                  /*
                   * ---------------------------------------------------------
                   * Forced split to change external vertical boundaries..
                   *
                   * IMPORTANT:
                   * firstRow cannot be discarded from the previous range..
                   *
                   * Therefore, if firstRow is a split-point,
                   * a new range starts with this row first..
                   *
                   * Thanks to this, the boundary row is present.
                   * and as the lower boundary of the previous table,
                   * and as the upper boundary of the next one.
                   * ---------------------------------------------------------
                   */
                  const forcedSplit =
                    forcedRowSplits.has(firstRow);

                  DEBUG_LOG &&
                    console.error('[ROW INTERVAL]', {
                      firstRow: +firstRow.toFixed(3),
                      secondRow: +secondRow.toFixed(3),
                      textBlocks: textBlocksLength,
                      edges: edgesLength,
                      targetRange: !!targetRange,
                      splitRowsCondition,
                      forcedSplit,
                    });

                  if (
                    rowsRanges.length ? (
                      forcedSplit ||
                      (
                        (
                          targetRange ||
                          (splitRowsCondition && !edgesLength)
                        ) &&
                        (rowsRanges[rowsRanges.length - 1] ? rowsRanges[rowsRanges.length - 1]?.length : true) //no need to add a new array if the previous one is empty
                      )
                    ) : true //rowIndex === 0
                    //!(textBlocks.length == 1 && ((rowIndex + 1) == groupRows.length)) //row is not included in the table
                  ) {
                    rowsRanges.push([]);
                  }

                  addToRowsRange(firstRow, secondRow);

                  if (
                    splitRowsCondition &&
                    (rowIndex !== groupRows.length - 2)
                  ) {
                    rowsRanges.push([]);
                  }

                });

                traceRanges('loop');

                // The range that lies entirely inside a gap band (titles, footnotes) is not a table.
                rowsRanges = rowsRanges.filter(
                  range =>
                    !gapBands.some(
                      band =>
                        Math.abs(range[0] - band.top) <= gapRowTolerance &&
                        Math.abs(range[range.length - 1] - band.bottom) <= gapRowTolerance
                    )
                );

                traceRanges('gapBands');

                rowsRanges = rescueContinuationRanges({ rowsRanges, group, globalGroup });

                traceRanges('rescue')

                rowsRanges = rowsRanges.reduce((prev, range) => {
                  if (range.length > 2) {
                    prev.push(range);
                  } else {
                    //prev.push(null);
                  }
                  return prev;
                }, []);

                traceRanges('reduce');



                // A row containing a single block of text is considered a table separator. But
                // in background_lines_2.pdf, the subheading lines (colspan,
                // yellow fill “MARGINAL (BELOW 1.0)”, etc.) appear inside
                // the grid, and the table was split into pieces along each of them.
                // If a vertical border (drawn with separate, adjoining
                // segments) extends nearly the entire height of the group’s edges, this is a single
                // continuous grid. In that case, we retain a single range of rows within this
                // line. At the same time, text lines above and below the grid are trimmed off.
                if (rowsRanges.length > 1) {
                  const gridTolerance = 1.5;

                  const isRealRule = (edge: any): boolean =>
                    isVisibleVector(edge) && !edge['_isFakeLine'];

                  const verticalSegments = (group.edges || [])
                    .filter(
                      (edge: any) =>
                        isRealRule(edge) &&
                        edge.width < lineMaxWidth &&
                        edge.height > lineMaxWidth,
                    )
                    .map((edge: any) => ({
                      x: edge.x + edge.width / 2,
                      from: edge.y,
                      to: edge.y + edge.height,
                    }))
                    .sort((a: any, b: any) => a.x - b.x);

                  // A thick horizontal rule cuts a vertical rule into pieces: one piece ends
                  // where the rule begins and the next one starts where the rule ends.
                  const horizontalRules = (group.edges || []).filter(
                    (edge: any) =>
                      isRealRule(edge) &&
                      edge.height < lineMaxWidth &&
                      edge.width > lineMaxWidth,
                  );

                  // The gap between two collinear vertical pieces is bridged when a horizontal
                  // rule crossing this x covers the whole gap (within tolerance).
                  const isGapBridgedByHorizontalRule = (
                    x: number,
                    gapFrom: number,
                    gapTo: number,
                  ): boolean =>
                    horizontalRules.some(
                      (rule: any) =>
                        x >= rule.x - gridTolerance &&
                        x <= rule.x + rule.width + gridTolerance &&
                        rule.y <= gapFrom + gridTolerance &&
                        rule.y + rule.height >= gapTo - gridTolerance,
                    );

                  // The lines of a single border may differ by fractions of a point along the X-axis
                  // (47.25 in the header and 46.5 in the blocks).
                  const xClusters: Array<{ x: number; segments: any[] }> = [];
                  verticalSegments.forEach((segment: any) => {
                    const lastCluster = xClusters[xClusters.length - 1];
                    if (lastCluster && Math.abs(segment.x - lastCluster.x) <= gridTolerance) {
                      lastCluster.segments.push(segment);
                    } else {
                      xClusters.push({ x: segment.x, segments: [segment] });
                    }
                  });

                  // Within the cluster, we join adjacent segments into continuous chains.
                  let longestChain: any = null;
                  xClusters.forEach(cluster => {
                    const sortedSegments = [...cluster.segments].sort(
                      (a: any, b: any) => a.from - b.from,
                    );
                    let currentChain: any = null;

                    sortedSegments.forEach((segment: any) => {
                      const continuesChain =
                        currentChain !== null &&
                        (segment.from <= currentChain.to + gridTolerance ||
                          isGapBridgedByHorizontalRule(
                            cluster.x,
                            currentChain.to,
                            segment.from,
                          ));

                      if (continuesChain) {
                        currentChain.to = Math.max(currentChain.to, segment.to);
                      } else {
                        currentChain = { from: segment.from, to: segment.to };
                      }

                      if (
                        !longestChain ||
                        currentChain.to - currentChain.from >
                        longestChain.to - longestChain.from
                      ) {
                        longestChain = { ...currentChain };
                      }
                    });
                  });

                  const gridEdgeRows = group.edgesRows || [];
                  if (longestChain && gridEdgeRows.length >= 3) {
                    const gridExtent = Math.max(...gridEdgeRows) - Math.min(...gridEdgeRows);
                    const chainLength = longestChain.to - longestChain.from;

                    if (gridExtent > 0 && chainLength >= gridExtent * 0.95) {
                      const wholeGridRows = groupRows.filter(
                        row =>
                          row >= longestChain.from - gridTolerance &&
                          row <= longestChain.to + gridTolerance,
                      );

                      if (wholeGridRows.length > 2) {
                        DEBUG_LOG &&
                          console.error('[WHOLE GRID]', {
                            chain: [+longestChain.from.toFixed(2), +longestChain.to.toFixed(2)],
                            gridExtent: +gridExtent.toFixed(2),
                            rows: wholeGridRows.length,
                          });
                        rowsRanges = [wholeGridRows];
                      }
                    }
                  }
                }

                const chainedFrameRanges = getChainedFrameRanges(group, groupRows);
                if (chainedFrameRanges) {
                  DEBUG_LOG &&
                    console.error(
                      '[CHAINED FRAMES]',
                      chainedFrameRanges.map(range => [+range[0].toFixed(2), +range[range.length - 1].toFixed(2), range.length]),
                    );
                  rowsRanges = chainedFrameRanges;
                }

                traceRanges('chain');

                DEBUG_LOG &&
                  console.error('[ROWS RANGES]', {
                    groupRowsTail: groupRows.slice(-8).map((row: number) => +row.toFixed(3)),
                    ranges: rowsRanges.map((range: number[]) => ({
                      top: +range[0].toFixed(3),
                      bottom: +range[range.length - 1].toFixed(3),
                      rows: range.length,
                    })),
                    forcedRowSplits: [...forcedRowSplits].map((row: any) => +Number(row).toFixed(3)),
                  });

                let colsRangesGroups = [...Array(rowsRanges.length)].map(() => []);
                let groupCols = group.cols.sort((a, b) => b - a);
                for (let rowRangeIndex = 0; rowRangeIndex < rowsRanges.length; rowRangeIndex++) {
                  const rowRange = rowsRanges[rowRangeIndex];
                  let colsRanges = colsRangesGroups[rowRangeIndex];

                  if (rowRange == null) {
                    colsRangesGroups[rowRangeIndex] = null;
                    continue;
                  }

                  let addToColsRange = (...args) => {
                    let lastRange = colsRanges[colsRanges.length - 1];
                    [...args].forEach(col => {
                      if (!lastRange.includes(col)) {
                        lastRange.push(col);
                      }
                    });
                  };

                  groupCols.slice(0, -1).forEach((firstCol, colIndex) => {
                    let secondCol = groupCols[colIndex + 1];
                    const hasSecondCol = Number.isFinite(secondCol);
                    let textBlocksOnRows = [];
                    let edgesOnRows = [];
                    rowRange.slice(0, -1).forEach((item, rowIndex) => {
                      let firstRow = rowRange[rowIndex];
                      let secondRow = rowRange[rowIndex + 1];

                      let textBlocks = hasSecondCol
                        ? filterBlocks(group.coordinates || [], {
                          ['x']: [firstCol, secondCol],
                          ['y']: [firstRow, secondRow],
                          strictIntersecting: true,
                        })
                        : [];

                      let visibleEdges = (group.edges || []).filter(item => isVisibleVector(item));
                      let edges = hasSecondCol
                        ? filterBlocks(visibleEdges, {
                          ['x']: [firstCol, secondCol],
                          ['y']: [firstRow, secondRow],
                          strictIntersecting: true,
                          tolerance: -(group.borderSize * 2),
                        })
                        : [];

                      textBlocksOnRows.push(textBlocks);
                      edgesOnRows.push(edges);
                    });

                    let textBlocksLength = textBlocksOnRows.filter(item => item.length).length;
                    let edgesLength = edgesOnRows.filter(item => item.length).length;

                    let splitColsCondition = (() => {
                      let minColsLength = 3;
                      return (groupCols.length - 1 > minColsLength) ? (textBlocksLength <= 1) : !textBlocksLength;
                    })();

                    if (
                      colsRanges.length ? (
                        (
                          splitColsCondition && !edgesLength
                        ) &&
                        (colsRanges[colsRanges.length - 1] ? colsRanges[colsRanges.length - 1]?.length : true)
                      ) : true
                      //!(textBlocks.length == 1 && ((colIndex + 1) == groupCols.length)) //col is not included in the table
                    ) {
                      colsRanges.push([]);
                    }

                    addToColsRange(firstCol, secondCol);

                    if (
                      splitColsCondition &&
                      (colIndex !== groupCols.length - 2)
                    ) {
                      colsRanges.push([]);
                    }
                  });
                }
                colsRangesGroups = colsRangesGroups.reduce((prev, rangesGroup) => {
                  if (rangesGroup == null) {
                    //prev.push(null);
                    return prev;
                  }

                  rangesGroup = rangesGroup.reduce((prev, range) => {
                    if (range.length > 2) {
                      prev.push(range);
                    } else {
                      //prev.push(null);
                    }
                    return prev;
                  }, []);

                  if (rangesGroup.some(item => item != null)) {
                    prev.push(rangesGroup);
                  } else {
                    //prev.push(null);
                  }
                  return prev;
                }, []);

                for (let rowsRangeIndex = 0; rowsRangeIndex < rowsRanges.length; rowsRangeIndex++) {// needs improvement?
                  const rowsRange = rowsRanges[rowsRangeIndex];
                  for (let colsRangeIndex = 0; colsRangeIndex < colsRangesGroups[rowsRangeIndex]?.length || 0; colsRangeIndex++) {
                    const colsRange = colsRangesGroups[rowsRangeIndex][colsRangeIndex];

                    let tolerance = calculateToleranceValue(group.coordinates);//old: * 2;
                    let edges = globalGroup.edges?.filter(block => {
                      let res: any = checkRectangleRanges(
                        block,
                        { y: [rowsRange[0], rowsRange[rowsRange.length - 1]], x: [colsRange[0], colsRange[colsRange.length - 1]] },
                        { axis: 'y', strict: true, strictIntersecting: true, strictContained: true, tolerance }
                      );
                      return res.isContained && (res.biggestArgument == 1 || res.biggestArgument == null)
                      //&& (block.y + block.height <= rowsRange[0] && block.y >= rowsRange[rowsRange.length - 1]); //BUGFIX for 06-sales-order
                    }) || [];
                    // Edges that extend beyond the range by a fraction of a point (rounding error)
                    // should not be omitted from the table: `strictContained` discards them.
                    // A typical example is the vertical lines of the bottom row, which end
                    // at the same point as the bottom horizontal line.
                    const EDGE_OVERHANG = 0.5;
                    // Em-бокс текста (y + height) выше самих глифов и может выступать за первую/последнюю
                    // границу строки на долю высоты шрифта. calculateToleranceValue для таблиц из строк
                    // и узких полос-разделителей возвращает 0, поэтому для текста берём не меньше этого.
                    const TEXT_BOX_OVERHANG = 0.25;
                    const rangeTop = Math.max(rowsRange[0], rowsRange[rowsRange.length - 1]);
                    const rangeBottom = Math.min(rowsRange[0], rowsRange[rowsRange.length - 1]);
                    const rangeLeft = Math.min(colsRange[0], colsRange[colsRange.length - 1]);
                    const rangeRight = Math.max(colsRange[0], colsRange[colsRange.length - 1]);

                    const keptEdges = new Set(edges);

                    const overhangingEdges = (globalGroup.edges || []).filter(
                      (edge: any) =>
                        !keptEdges.has(edge) &&
                        [edge.x, edge.y, edge.width, edge.height].every(Number.isFinite) &&
                        edge.y >= rangeBottom - EDGE_OVERHANG &&
                        edge.y + edge.height <= rangeTop + EDGE_OVERHANG &&
                        edge.x + edge.width >= rangeLeft - 2 &&
                        edge.x <= rangeRight + 2
                    );

                    if (overhangingEdges.length) {
                      DEBUG_LOG &&
                        console.error('[OVERHANGING EDGES]', {
                          count: overhangingEdges.length,
                          sample: overhangingEdges.slice(0, 3).map((edge: any) => ({
                            x: +edge.x.toFixed(3),
                            height: +edge.height.toFixed(3),
                            belowBottom: (rangeBottom - edge.y).toExponential(2),
                            aboveTop: (edge.y + edge.height - rangeTop).toExponential(2),
                          })),
                        });

                      edges = [...edges, ...overhangingEdges];
                    }
                    let rectangles = globalGroup.rectangles?.filter(block => {
                      let res: any = checkRectangleRanges(
                        block,
                        { y: [rowsRange[0], rowsRange[rowsRange.length - 1]], x: [colsRange[0], colsRange[colsRange.length - 1]] },
                        { axis: 'y', strict: true, strictIntersecting: true, strictContained: true, tolerance }
                      );
                      return res.isContained && (res.biggestArgument == 1 || res.biggestArgument == null)
                      //&& (block.y + block.height <= rowsRange[0] && block.y >= rowsRange[rowsRange.length - 1]);//BUGFIX for 06-sales-order
                    }) || [];

                    let coordinates =
                      globalGroup.coordinates?.filter((block: any) => {
                        const blockTolerance = Math.max(tolerance, (block.height || 0) * TEXT_BOX_OVERHANG);

                        let res: any = checkRectangleRanges(
                          block,
                          {
                            y: [rowsRange[0], rowsRange[rowsRange.length - 1]],
                            x: [colsRange[0], colsRange[colsRange.length - 1]],
                          },
                          {
                            axis: 'y',
                            strict: true,
                            strictIntersecting: true,
                            strictContained: true,
                            tolerance: blockTolerance,
                          }
                        );

                        return res.isContained && (res.biggestArgument == 1 || res.biggestArgument == null);
                        //&& (block.y + block.height <= rowsRange[0] && block.y >= rowsRange[rowsRange.length - 1]);//BUGFIX for 06-sales-order
                      }) || [];

                    // The filters above only consider the Y range. A table located NEXT TO IT
                    // (same rows, different columns) would otherwise end up in a subgroup, receive someone else’s
                    // assuredRows, and turn into unnecessary junk data.
                    // A subgroup cannot extend beyond the horizontal boundaries of the group
                    // from which it was extracted.
                    const sourceLeft = sourceGroup.x?.[0];
                    const sourceRight = sourceGroup.x?.[1];

                    if (Number.isFinite(sourceLeft) && Number.isFinite(sourceRight)) {
                      const widthSlack = Math.max(lineMaxWidth, 1);

                      const isInsideSourceWidth = (item: any): boolean =>
                        !Number.isFinite(item?.x) ||
                        (item.x + (item.width || 0) >= sourceLeft - widthSlack &&
                          item.x <= sourceRight + widthSlack);

                      const totalBefore = edges.length + rectangles.length + coordinates.length;

                      edges = edges.filter(isInsideSourceWidth);
                      rectangles = rectangles.filter(isInsideSourceWidth);
                      coordinates = coordinates.filter(isInsideSourceWidth);

                      const skipped =
                        totalBefore - (edges.length + rectangles.length + coordinates.length);

                      DEBUG_LOG &&
                        skipped > 0 &&
                        console.error('[SPLIT: FOREIGN ITEMS SKIPPED]', {
                          skipped,
                          groupX: [+sourceLeft.toFixed(2), +sourceRight.toFixed(2)],
                          rowsRange: [
                            +rowsRange[0].toFixed(2),
                            +rowsRange[rowsRange.length - 1].toFixed(2),
                          ],
                        });
                    }

                    if (DEBUG_LOG) {
                      const zoneTop = rowsRange[0];

                      console.error('[SPLIT INPUT]', {
                        rowsHead: rowsRange.slice(0, 4).map((row: number) => +row.toFixed(3)),
                        rowsLast: +rowsRange[rowsRange.length - 1].toFixed(3),
                        tolerance: +Number(tolerance).toFixed(3),
                        coordinates: coordinates.length,
                        nearTop: (globalGroup.coordinates || [])
                          .filter(
                            (block: any) =>
                              block?.str?.trim() && block.y >= zoneTop - 15 && block.y <= zoneTop + 30
                          )
                          .map((block: any) => ({
                            str: String(block.str).trim().slice(0, 18),
                            bottom: +block.y.toFixed(2),
                            top: +(block.y + block.height).toFixed(2),
                            included: coordinates.includes(block),
                          })),
                      });
                    }

                    let newTableGroups = createGroup({
                      edges: edges, //101
                      rectangles: rectangles, //12
                      coordinates: coordinates, //36
                      tolerance,
                      assuredRows: [...rowsRange]//BUGFIX //12
                    });

                    DEBUG_LOG &&
                      newTableGroups.forEach((item: any, index: number) =>
                        console.error('[SPLIT OUTPUT]', index, {
                          rowsHead: [...(item.rows || [])]
                            .sort((a: number, b: number) => b - a)
                            .slice(0, 4)
                            .map((row: number) => +row.toFixed(3)),
                          headers: Object.keys(item.headerRows || {}),
                          coordinates: item.coordinates?.length,
                        })
                      );

                    // Внешние линии таблицы (верхняя и нижняя рамка) лежат на толщину линии
                    // за границей диапазона строк и не проходят фильтр strictContained выше.
                    // Без них constrainGroupToRuledFrame принимает ближайшую внутреннюю линию
                    // за низ таблицы и отрезает последние строки как "подпись под таблицей".
                    // Добавляем их в готовые группы - строки и колонки при этом не меняются.
                    const OUTER_RULE_REACH = Math.max(lineMaxWidth, 2);
                    const sourceWidth =
                      Number.isFinite(sourceLeft) && Number.isFinite(sourceRight)
                        ? sourceRight - sourceLeft
                        : 0;
                    const outerRules =
                      sourceWidth > 0
                        ? (globalGroup.edges || []).filter((edge: any) => {
                          if (!isVisibleVector(edge) || edge['_isFakeLine']) {
                            return false;
                          }

                          if (!(edge.height < lineMaxWidth && edge.width > lineMaxWidth)) {
                            return false;
                          }

                          const center = edge.y + edge.height / 2;
                          const aboveRange = center - rangeTop;
                          const belowRange = rangeBottom - center;

                          const isJustOutside =
                            (aboveRange > 0 && aboveRange <= OUTER_RULE_REACH) ||
                            (belowRange > 0 && belowRange <= OUTER_RULE_REACH);

                          if (!isJustOutside) {
                            return false;
                          }

                          // линия идёт почти на всю ширину таблицы
                          const overlap =
                            Math.min(edge.x + edge.width, sourceRight) -
                            Math.max(edge.x, sourceLeft);

                          return overlap >= sourceWidth * 0.85;
                        })
                        : [];

                    if (outerRules.length) {
                      DEBUG_LOG &&
                        console.error('[OUTER RULES ADDED]', {
                          count: outerRules.length,
                          rangeTop: +rangeTop.toFixed(3),
                          rangeBottom: +rangeBottom.toFixed(3),
                          centers: outerRules.map((edge: any) => +(edge.y + edge.height / 2).toFixed(3)),
                        });

                      newTableGroups.forEach((item: any) => {
                        item.edges = uniqueArr(
                          [...(item.edges || []), ...outerRules],
                          ['x', 'y', 'width', 'height']
                        );
                      });
                    }

                    prev = [
                      ...prev,
                      ...newTableGroups
                        .filter(item => {
                          let headerRowsKeys = Object.keys(item.headerRows || {});
                          let headerRowsCoordinates = headerRowsKeys.map(key => item.headerRows[key]).flat();
                          return headerRowsCoordinates.length && headerRowsCoordinates?.length != item?.coordinates?.length && headerRowsKeys.length;
                        })
                    ];
                  }
                }

                const generatedGroups = prev.slice(prevGroupsLength);

                const getBounds = (values: number[] | undefined) => {
                  if (!values?.length) {
                    return null;
                  }

                  return [
                    Math.min(...values),
                    Math.max(...values),
                  ] as const;
                };

                const sourceCols = [...(sourceGroup.cols || [])]
                  .sort((a, b) => a - b);

                const findColumn = (x: number) => {
                  for (let i = 0; i < sourceCols.length - 1; i++) {
                    if (x >= sourceCols[i] && x < sourceCols[i + 1]) {
                      return i;
                    }
                  }

                  return -1;
                };

                const sameSourceRowWasDuplicated = (
                  first: any,
                  second: any,
                ): boolean => {
                  const firstX = getBounds(first.x);
                  const secondX = getBounds(second.x);
                  const firstY = getBounds(first.y);
                  const secondY = getBounds(second.y);

                  if (!firstX || !secondX || !firstY || !secondY) {
                    return false;
                  }

                  const xOverlap =
                    Math.min(firstX[1], secondX[1]) -
                    Math.max(firstX[0], secondX[0]);

                  const smallerWidth = Math.min(
                    firstX[1] - firstX[0],
                    secondX[1] - secondX[0],
                  );

                  const yOverlap =
                    Math.min(firstY[1], secondY[1]) -
                    Math.max(firstY[0], secondY[0]);

                  if (
                    smallerWidth <= 0 ||
                    xOverlap < smallerWidth * 0.8 ||
                    yOverlap <= 0
                  ) {
                    return false;
                  }

                  const firstIndexes = new Set(
                    (first.coordinates || [])
                      .map((item: any) => item.index)
                      .filter((index: any) => index != null),
                  );

                  const secondIndexes = new Set(
                    (second.coordinates || [])
                      .map((item: any) => item.index)
                      .filter((index: any) => index != null),
                  );

                  const sharedCoordinates = (sourceGroup.coordinates || [])
                    .filter((item: any) =>
                      item.index != null &&
                      firstIndexes.has(item.index) &&
                      secondIndexes.has(item.index) &&
                      typeof item.str === 'string' &&
                      item.str.trim().length > 0
                    );

                  const rowTolerance = 1.5;
                  const rowClusters: Array<{
                    y: number;
                    columns: Set<number>;
                  }> = [];

                  for (const item of sharedCoordinates) {
                    const centerX = item.x + (item.width || 0) / 2;
                    const column = findColumn(centerX);

                    if (column < 0) {
                      continue;
                    }

                    let cluster = rowClusters.find(row =>
                      Math.abs(row.y - item.y) <= rowTolerance
                    );

                    if (!cluster) {
                      cluster = {
                        y: item.y,
                        columns: new Set<number>(),
                      };

                      rowClusters.push(cluster);
                    }

                    cluster.columns.add(column);
                  }

                  return rowClusters.some(row => row.columns.size >= 2);
                };

                let duplicatedBoundaryRow = false;

                for (
                  let i = 0;
                  i < generatedGroups.length && !duplicatedBoundaryRow;
                  i++
                ) {
                  for (
                    let j = i + 1;
                    j < generatedGroups.length && !duplicatedBoundaryRow;
                    j++
                  ) {
                    duplicatedBoundaryRow = sameSourceRowWasDuplicated(
                      generatedGroups[i],
                      generatedGroups[j],
                    );
                  }
                }

                if (generatedGroups.length > 1 && duplicatedBoundaryRow) {
                  prev.splice(
                    prevGroupsLength,
                    generatedGroups.length,
                    sourceGroup,
                  );
                }

                // --- Safety net for nested rectangles --------------------------------
                // After excluding nested same-fill rects from the grid, a valid table
                // may break down into “header-only” and “body-only” fragments, and all
                // of them fail the header filter above. If this group has not produced a
                // single valid sub-table, but is itself valid (has headerRows and
                // non-header content) and contains excluded nested rects—we preserve
                // the original group instead of losing the table.
                if (prev.length === prevGroupsLength) {
                  const hasExcludedNested = (group.rectangles || [])
                    .some(rect => nestedRectangles.has(rect));
                  const headerRowsKeys = Object.keys(group.headerRows || {});

                  if (hasExcludedNested && headerRowsKeys.length) {
                    const headerCoordinates = headerRowsKeys
                      .map(key => group.headerRows[key])
                      .flat();
                    const groupCoordinates = group.coordinates || [];

                    if (headerCoordinates.length && headerCoordinates.length !== groupCoordinates.length) {
                      prev.push(group);
                    }
                  }
                }

                return prev;
              }, []);
            }

            /**
 * Real vertical rules that run through (almost) the whole height of the group are column borders.
 * The text-based collapsing of empty columns must not remove them (it merges consecutive borders
 * that have no text between them into one).
 */
            function restoreFullHeightRuleColumns(cols: number[], group: any): number[] {
              const rows: number[] = group.rows || [];
              if (rows.length < 2) {
                return cols;
              }
              const top = Math.max(...rows);
              const bottom = Math.min(...rows);
              const height = top - bottom;
              if (!(height > 0)) {
                return cols;
              }

              const lines: Array<{ xs: number[]; intervals: Array<[number, number]> }> = [];
              (group.edges || []).forEach((edge: any) => {
                const isVerticalRule =
                  isVisibleVector(edge) && !edge['_isFakeLine'] && edge.width < lineMaxWidth && edge.height > lineMaxWidth;
                const from = Math.max(edge.y, bottom);
                const to = Math.min(edge.y + edge.height, top);
                if (!isVerticalRule || !(to > from)) {
                  return;
                }
                const x = edge.x + edge.width / 2;
                let line = lines.find(candidate => Math.abs(candidate.xs[0] - x) <= 1.5);
                if (!line) {
                  line = { xs: [], intervals: [] };
                  lines.push(line);
                }
                line.xs.push(x);
                line.intervals.push([from, to]);
              });

              const missing = lines
                .filter(line => getCoveredLength(line.intervals) >= height * 0.85)
                .map(line => line.xs.reduce((sum, x) => sum + x, 0) / line.xs.length)
                .filter(x => !cols.some(col => Math.abs(col - x) <= 2));

              return missing.length ? [...cols, ...missing].sort((a, b) => a - b) : cols;
            }

            /**
 * A page section with several ruled frames (tables stacked on one page). When a vertical rule runs
 * through the whole height of EVERY frame, each frame is one connected grid and therefore one table:
 * the row-by-row splitting (rows with a single text block, header tops) would only cut it apart.
 * Text around the frames (titles, notes, page numbers) is not part of any table.
 */
            function getChainedFrameRanges(group: any, groupRows: number[]): number[][] | null {
              const axisTolerance = 1.5;
              const minCoverage = 0.95;
              if (provenFrames.length < 2 || groupRows.length < 3) {
                return null;
              }

              const groupTop = groupRows[0];
              const groupBottom = groupRows[groupRows.length - 1];
              const frames = provenFrames
                .filter(
                  frame =>
                    frame.top <= groupTop + axisTolerance &&
                    frame.bottom >= groupBottom - axisTolerance &&
                    (!group.x || (frame.right >= group.x[0] && frame.left <= group.x[1])),
                )
                .sort((first, second) => second.top - first.top);
              if (frames.length < 2) {
                return null;
              }

              const verticalRules = (group.edges || [])
                .filter(
                  (edge: any) =>
                    isVisibleVector(edge) &&
                    !edge['_isFakeLine'] &&
                    edge.width < lineMaxWidth &&
                    edge.height > lineMaxWidth,
                )
                .map((edge: any) => ({ x: edge.x + edge.width / 2, from: edge.y, to: edge.y + edge.height }));

              const isOneGrid = (frame: RuleFrame): boolean => {
                const frameHeight = frame.top - frame.bottom;
                const lines: Array<{ x: number; intervals: Array<[number, number]> }> = [];

                verticalRules.forEach((rule: any) => {
                  const from = Math.max(rule.from, frame.bottom);
                  const to = Math.min(rule.to, frame.top);
                  const isInsideFrame = rule.x >= frame.left - axisTolerance && rule.x <= frame.right + axisTolerance;
                  if (!(to > from) || !isInsideFrame) {
                    return;
                  }
                  let line = lines.find(candidate => Math.abs(candidate.x - rule.x) <= axisTolerance);
                  if (!line) {
                    line = { x: rule.x, intervals: [] };
                    lines.push(line);
                  }
                  line.intervals.push([from, to]);
                });

                return lines.some(line => getCoveredLength(line.intervals) >= frameHeight * minCoverage);
              };

              if (!frames.every(isOneGrid)) {
                return null;
              }

              // The override drops everything outside the frames, so it is safe only when nothing outside them
              // looks like a table: neither a ruled structure nor tabular text.
              const isSpanInsideFrames = (bottom: number, top: number): boolean =>
                frames.some(frame => bottom >= frame.bottom - axisTolerance && top <= frame.top + axisTolerance);

              const outsideRules = (group.edges || []).filter((edge: any) => {
                if (!isVisibleVector(edge) || edge['_isFakeLine']) {
                  return false;
                }
                const isHorizontal = edge.height < lineMaxWidth && edge.width > lineMaxWidth;
                const isVertical = edge.width < lineMaxWidth && edge.height > lineMaxWidth;
                return (isHorizontal || isVertical) && !isSpanInsideFrames(edge.y, edge.y + edge.height);
              });

              const outsideVerticalCount = outsideRules.filter((edge: any) => edge.width < lineMaxWidth).length;
              const outsideHorizontalAxes = outsideRules
                .filter((edge: any) => edge.height < lineMaxWidth)
                .map((edge: any) => edge.y + edge.height / 2)
                .sort((a: number, b: number) => a - b)
                .filter((axis: number, index: number, axes: number[]) => index === 0 || axis - axes[index - 1] > axisTolerance);

              const outsideLines: Array<{ baseline: number; blocks: number }> = [];
              (group.coordinates || []).forEach((block: any) => {
                const isText = typeof block?.str === 'string' && block.str.trim() && Number.isFinite(block.y);
                const isOutside = isText && !frames.some(frame => block.y >= frame.bottom - axisTolerance && block.y <= frame.top + axisTolerance);
                if (!isOutside) {
                  return;
                }
                const line = outsideLines.find(item => Math.abs(item.baseline - block.y) <= Math.max(1, (block.height || 0) * 0.5));
                if (line) {
                  line.blocks++;
                } else {
                  outsideLines.push({ baseline: block.y, blocks: 1 });
                }
              });

              const hasRuledStructureOutside = outsideVerticalCount > 0 || outsideHorizontalAxes.length >= 2;
              const hasTabularTextOutside =
                outsideLines.some(line => line.blocks >= 3) || outsideLines.filter(line => line.blocks >= 2).length >= 3;

              if (hasRuledStructureOutside || hasTabularTextOutside) {
                DEBUG_LOG &&
                  console.error('[CHAINED FRAMES SKIPPED]', {
                    ruledStructureOutside: hasRuledStructureOutside,
                    tabularTextOutside: hasTabularTextOutside,
                    frames: frames.map(frame => [+frame.top.toFixed(2), +frame.bottom.toFixed(2)]),
                  });
                return null;
              }

              const isRealHorizontal = (edge: any): boolean =>
                isVisibleVector(edge) &&
                !edge['_isFakeLine'] &&
                edge.height < lineMaxWidth &&
                edge.width > lineMaxWidth;

              // The boundary rows of a frame are the positions of its own rules. They must not be taken from the
              // group's rows: the empty gap between two frames collapses the rows on both sides of it into one.
              const getRuleRow = (center: number): number => {
                const ys = (group.edges || [])
                  .filter((edge: any) => isRealHorizontal(edge) && Math.abs(edge.y + edge.height / 2 - center) <= axisTolerance)
                  .map((edge: any) => edge.y);
                return ys.length ? ys.reduce((sum: number, y: number) => sum + y, 0) / ys.length : center;
              };

              const ranges = frames.map(frame => {
                const top = getRuleRow(frame.top);
                const bottom = getRuleRow(frame.bottom);
                const innerRows = groupRows.filter(row => row < top - axisTolerance && row > bottom + axisTolerance);
                return [top, ...innerRows, bottom];
              });
              return ranges.every(range => range.length > 2) ? ranges : null;
            }

            function collectFrameItems(frame: RuleFrame, pageGroup: any): FrameItems {
              const pad = PANEL_AXIS_TOLERANCE;
              const overlapsFrameX = (from: number, to: number): boolean =>
                to >= frame.left - pad && from <= frame.right + pad;
              const isInsideFrameY = (item: any): boolean =>
                item.y >= frame.bottom - pad && item.y + item.height <= frame.top + pad;

              return {
                edges: (pageGroup.edges || []).filter(
                  (edge: any) => isInsideFrameY(edge) && overlapsFrameX(edge.x, edge.x + edge.width),
                ),
                rectangles: (pageGroup.rectangles || []).filter(
                  (rect: any) => isInsideFrameY(rect) && overlapsFrameX(rect.x, rect.x + rect.width),
                ),
                coordinates: (pageGroup.coordinates || []).filter((block: any) => {
                  const [bottom, top] = getBlockVerticalExtent(block);
                  const centerY = (bottom + top) / 2;
                  const centerX = block.x + block.width / 2;
                  return centerY >= frame.bottom && centerY <= frame.top && overlapsFrameX(centerX, centerX);
                }),
              };
            }

            /**
             * A frame (a band enclosed by two long rules) is a "panel band" when a full-height vertical rule
             * divides it into panels that repeat a header title on their top text line. Such a band holds
             * several side-by-side tables. Returns the x-range of every table, or null if the frame is one table.
             */
            function detectPanelTables(frame: RuleFrame, items: FrameItems): PanelTable[] | null {
              const bandHeight = frame.top - frame.bottom;
              if (!(bandHeight > 0)) {
                return null;
              }

              const isRealRule = (edge: any): boolean => isVisibleVector(edge) && !edge['_isFakeLine'];
              const isHorizontalRule = (edge: any): boolean =>
                isRealRule(edge) && edge.height < lineMaxWidth && edge.width > lineMaxWidth;
              const isVerticalRule = (edge: any): boolean =>
                isRealRule(edge) && edge.width < lineMaxWidth && edge.height > lineMaxWidth;
              const boundaryMargin = Math.max(PANEL_AXIS_TOLERANCE, lineMaxWidth * 0.5);

              // 1. Dividers: real vertical rules spanning (almost) the whole band, strictly inside it.
              const dividerXs = items.edges
                .filter(isVerticalRule)
                .filter((edge: any) => {
                  const x = edge.x + edge.width / 2;
                  const overlap = Math.min(edge.y + edge.height, frame.top) - Math.max(edge.y, frame.bottom);
                  return (
                    overlap >= bandHeight * PANEL_MIN_DIVIDER_COVERAGE &&
                    x > frame.left + boundaryMargin &&
                    x < frame.right - boundaryMargin
                  );
                })
                .map((edge: any) => edge.x + edge.width / 2)
                .sort((a: number, b: number) => a - b);

              const clusters: number[][] = [];
              dividerXs.forEach((x: number) => {
                const last = clusters[clusters.length - 1];
                if (last && x - last[last.length - 1] <= PANEL_AXIS_TOLERANCE) {
                  last.push(x);
                } else {
                  clusters.push([x]);
                }
              });
              const dividers = clusters.map(cluster => cluster.reduce((sum, x) => sum + x, 0) / cluster.length);
              if (!dividers.length) {
                return null;
              }

              // 2. A row rule that crosses a divider makes the band a grid: the divider is a column border.
              const isGrid = items.edges.some((edge: any) => {
                if (!isHorizontalRule(edge)) {
                  return false;
                }
                const y = edge.y + edge.height / 2;
                const isFrameBoundary =
                  Math.abs(y - frame.top) <= boundaryMargin || Math.abs(y - frame.bottom) <= boundaryMargin;
                if (isFrameBoundary) {
                  return false;
                }
                return dividers.some(
                  x => edge.x <= x - PANEL_AXIS_TOLERANCE && edge.x + edge.width >= x + PANEL_AXIS_TOLERANCE,
                );
              });
              if (isGrid) {
                return null;
              }

              // 3. Distribute text blocks between panels and read the title of the top text line of each panel.
              const blocks = items.coordinates.filter(
                (block: any) =>
                  typeof block?.str === 'string' &&
                  block.str.trim() &&
                  [block.x, block.y, block.width, block.height].every(Number.isFinite),
              );
              if (blocks.length < PANEL_MIN_TITLES_PER_TABLE * 2) {
                return null;
              }

              const lineTolerance = Math.max(1, (+findMod(blocks.map((block: any) => block.height)) || 0) * 0.5);
              const topEdge = (block: any): number => getBlockVerticalExtent(block)[1];

              const panels: any[][] = Array.from({ length: dividers.length + 1 }, () => []);
              blocks.forEach((block: any) => {
                const centerX = block.x + block.width / 2;
                let index = 0;
                while (index < dividers.length && centerX > dividers[index]) {
                  index++;
                }
                panels[index].push(block);
              });

              // Titles without letters (numbers, dashes) are data, not evidence of a header.
              const normalizeTitle = (text: string): string => {
                const title = text.replace(/\s+/g, ' ').trim().toLocaleLowerCase();
                return /\p{L}/u.test(title) ? title : '';
              };

              const getHeaderTitles = (panelBlocks: any[]): Set<string> => {
                const titles = new Set<string>();
                if (!panelBlocks.length) {
                  return titles;
                }
                const panelTop = Math.max(...panelBlocks.map(topEdge));
                panelBlocks
                  .filter(block => topEdge(block) >= panelTop - lineTolerance)
                  .forEach(block => {
                    const title = normalizeTitle(String(block.str).split('\n')[0]);
                    if (title) {
                      titles.add(title);
                    }
                  });
                return titles;
              };

              // 4. A panel that repeats a title of the table collected so far starts a new table.
              const spans: Array<{ first: number; last: number; titles: Set<string> }> = [];
              panels.map(getHeaderTitles).forEach((titles, index) => {
                const current = spans[spans.length - 1];
                const repeatsTitle = !!current && [...titles].some(title => current.titles.has(title));
                if (!current || repeatsTitle) {
                  spans.push({ first: index, last: index, titles: new Set(titles) });
                } else {
                  current.last = index;
                  titles.forEach(title => current.titles.add(title));
                }
              });

              if (spans.length < 2 || spans.some(span => span.titles.size < PANEL_MIN_TITLES_PER_TABLE)) {
                return null;
              }

              return spans.map(span => ({
                left: span.first === 0 ? -Infinity : dividers[span.first - 1],
                right: span.last === dividers.length ? Infinity : dividers[span.last],
              }));
            }

            /**
 * The header line is what proved the split, so the first text line of a panel table is its header.
 * The regular detection is kept only when it already includes that line (e.g. a multi-row header);
 * otherwise it has picked some other row (typically the last one, which has a rule right below).
 */
            function ensureTopLineHeaderRows(group: any): any {
              const rows = [...(group.rows || [])].sort((a: number, b: number) => b - a);

              for (let index = 0; index < rows.length - 1; index++) {
                const top = rows[index];
                const bottom = rows[index + 1];
                const lineBlocks = (group.coordinates || []).filter((block: any) => {
                  if (!block?.str?.trim()) {
                    return false;
                  }
                  const [blockBottom, blockTop] = getBlockVerticalExtent(block);
                  const centerY = (blockBottom + blockTop) / 2;
                  return centerY <= top && centerY > bottom;
                });
                if (!lineBlocks.length) {
                  continue;
                }

                const includesTopLine = Object.keys(group.headerRows || {}).some(key => key.startsWith(`${top}-`));
                if (!includesTopLine) {
                  group.headerRows = { [`${top}-${bottom}`]: lineBlocks };
                }
                break;
              }
              return group;
            }

            /**
 * Rules that enclose the filled body of a table with a visible gap on every side are the border of a parent
 * container (a card, a group box), not of the table: the border of the table lies on the edge of its content.
 */
            function dropContainerRules(edges: any[], rectangles: any[]): any[] {
              const fills = rectangles.filter(
                (rect: any) => rect?.fillColor && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)
              );
              const rules = edges.filter(
                (edge: any) =>
                  isVisibleVector(edge) &&
                  !edge['_isFakeLine'] &&
                  ((edge.height < lineMaxWidth && edge.width > lineMaxWidth) || (edge.width < lineMaxWidth && edge.height > lineMaxWidth))
              );

              if (!fills.length || !rules.length) {
                return edges;
              }

              const box = {
                left: Math.min(...fills.map((rect: any) => rect.x)),
                right: Math.max(...fills.map((rect: any) => rect.x + rect.width)),
                bottom: Math.min(...fills.map((rect: any) => rect.y)),
                top: Math.max(...fills.map((rect: any) => rect.y + rect.height)),
              };
              const getGap = (edge: any): number => {
                if (edge.height < lineMaxWidth) {
                  const y = edge.y + edge.height / 2;

                  return Math.max(y - box.top, box.bottom - y);
                }

                const x = edge.x + edge.width / 2;

                return Math.max(x - box.right, box.left - x);
              };

              // a negative gap means the rule runs through the content: then it is the border of the table itself
              return rules.every((edge: any) => getGap(edge) > PANEL_AXIS_TOLERANCE) ? edges.filter((edge: any) => !rules.includes(edge)) : edges;
            }

            function createPanelTableGroups(tables: PanelTable[], items: FrameItems): any[] {
              const isHorizontalRule = (edge: any): boolean => edge.height < lineMaxWidth && edge.width > lineMaxWidth;
              const centerX = (item: any): number => item.x + (item.width || 0) / 2;

              return tables.flatMap(({ left, right }) => {
                const frameEdges = items.edges.flatMap((edge: any) => {
                  if (!isHorizontalRule(edge)) {
                    const x = centerX(edge);

                    return x >= left - PANEL_AXIS_TOLERANCE && x <= right + PANEL_AXIS_TOLERANCE ? [edge] : [];
                  }
                  // A rule shared by several panels is clipped to the panel it is drawn for.
                  const from = Math.max(edge.x, left);
                  const to = Math.min(edge.x + edge.width, right);

                  if (!(to > from)) {
                    return [];
                  }

                  return from === edge.x && to === edge.x + edge.width ? [edge] : [{ ...edge, x: from, width: to - from }];
                });
                const rectangles = items.rectangles.filter((rect: any) => centerX(rect) >= left && centerX(rect) < right);
                const edges = dropContainerRules(frameEdges, rectangles);
                const hasContainerFrame = edges.length !== frameEdges.length;
                const coordinates = splitStackedBlocks(
                  items.coordinates.filter((block: any) => centerX(block) >= left && centerX(block) < right)
                );
                // The outer borders of the table are the ends of its (clipped) frame rules.
                const rules = edges.filter(
                  (edge: any) => isHorizontalRule(edge) && isVisibleVector(edge) && !edge['_isFakeLine']
                );
                const assuredCols = inferTextColumnBorders(
                  coordinates,
                  rules.length ? Math.min(...rules.map((edge: any) => edge.x)) : NaN,
                  rules.length ? Math.max(...rules.map((edge: any) => edge.x + edge.width)) : NaN
                );

                return createGroup({ edges, rectangles, coordinates, tolerance: Infinity, assuredCols: assuredCols || undefined })
                  .map(ensureTopLineHeaderRows)
                  .map(group => Object.assign(group, { isPanelTable: true, hasContainerFrame }));
              });
            }

            type BlockLine = {
              str: string;
              chars: any[];
              baseline: number;
              left: number;
              right: number;
            };

            /**
             * Vertical extent [bottom, top] of a text block, taken from the baselines of its glyphs.
             * The block's own `y` is the baseline of the LAST merged text item: the bottom line when the
             * stack was merged downwards, but the top line when an item was merged on top of it.
             * So `y + height` is not a reliable edge for multi-line blocks.
             */
            function getBlockVerticalExtent(block: any): [number, number] {
              const baselines: number[] = (Array.isArray(block?.chars) ? block.chars : [])
                .filter(
                  (glyph: any) =>
                    glyph &&
                    typeof glyph === 'object' &&
                    typeof glyph.unicode === 'string' &&
                    glyph.unicode.trim() &&
                    Number.isFinite(glyph.y),
                )
                .map((glyph: any) => glyph.y);

              if (!baselines.length) {
                return [block.y, block.y + block.height];
              }

              const bottom = Math.min(...baselines);
              const top = Math.max(...baselines);
              return [bottom, top + Math.max(block.height - (top - bottom), 1)];
            }

            function getBlockLines(block: any): BlockLine[] {
              const segments: any[][] = [[]];
              (Array.isArray(block?.chars) ? block.chars : []).forEach((glyph: any) => {
                if (glyph && typeof glyph === 'object' && glyph.isLineBreak) {
                  segments.push([]);
                } else {
                  segments[segments.length - 1].push(glyph);
                }
              });

              const lines: BlockLine[] = [];
              segments.forEach(segment => {
                const visible = segment.filter(
                  glyph =>
                    glyph &&
                    typeof glyph === 'object' &&
                    typeof glyph.unicode === 'string' &&
                    glyph.unicode.trim() &&
                    [glyph.x, glyph.y, glyph.charWidth].every(Number.isFinite),
                );
                if (!visible.length) {
                  return;
                }
                lines.push({
                  str: segment
                    .map(glyph => (glyph && typeof glyph === 'object' ? glyph.unicode || '' : ''))
                    .join('')
                    .trim(),
                  chars: segment,
                  baseline: visible[0].y,
                  left: Math.min(...visible.map(glyph => glyph.x)),
                  right: Math.max(...visible.map(glyph => glyph.x + glyph.charWidth)),
                });
              });
              return lines;
            }

            /**
             * The extractor glues the text of one column into a multi-line block when its items follow each
             * other in the content stream. In a table without row rules such a block must be broken back into
             * lines. A block is split only when the baseline of EVERY line is shared with another block of the
             * table: that is what makes the lines table rows, unlike wrapped text inside one cell.
             */
            function splitStackedBlocks(blocks: any[]): any[] {
              const entries = blocks.map(block => ({ block, lines: getBlockLines(block) }));
              const typicalHeight = +findMod(blocks.map(block => block.height)) || 0;
              const baselineTolerance = Math.max(0.5, typicalHeight * 0.25);

              const isRowAligned = (entry: { block: any; lines: BlockLine[] }, baseline: number): boolean =>
                entries.some(
                  other =>
                    other !== entry &&
                    other.lines.some(line => Math.abs(line.baseline - baseline) <= baselineTolerance),
                );

              return entries.flatMap(entry => {
                const { block, lines } = entry;
                if (lines.length < 2 || !lines.every(line => isRowAligned(entry, line.baseline))) {
                  return [block];
                }

                return blockToLineBlocks(block, lines);

              });
            }

            function blockToLineBlocks(block: any, lines: BlockLine[]): any[] {
              const baselines = lines.map(line => line.baseline);
              const lineHeight = Math.max(block.height - (Math.max(...baselines) - Math.min(...baselines)), 1);

              return lines.map((line, lineIndex) => ({
                ...block,
                // The first line keeps the original index, so the page-level block stays "claimed".
                index: lineIndex === 0 ? block.index : block.index + lineIndex / 1000,
                str: line.str,
                templateStr: line.str,
                chars: line.chars,
                x: line.left,
                y: line.baseline,
                width: line.right - line.left,
                height: lineHeight,
                transform: [lineHeight, 0, 0, lineHeight, line.left, line.baseline],
              }));
            }

            /**
             * Replaces a group that contains a panel band by one group per ruled frame:
             * panel bands become independent tables, other frames go through the regular splitting.
             * Content outside of the frames is not part of any ruled table.
             */
            function carveGroupByPanelBands(group: any): { frameGroups: any[]; panelGroups: any[] } | null {
              if (!provenFrames.length || !group?.rows?.length || !group?.x) {
                return null;
              }

              const pageGroup = pageGroups[0];
              const groupTop = Math.max(...group.rows);
              const groupBottom = Math.min(...group.rows);

              const entries = provenFrames
                .filter(
                  frame =>
                    frame.top <= groupTop + PANEL_AXIS_TOLERANCE &&
                    frame.bottom >= groupBottom - PANEL_AXIS_TOLERANCE &&
                    frame.right >= group.x[0] &&
                    frame.left <= group.x[1],
                )
                .map(frame => {
                  const items = collectFrameItems(frame, pageGroup);
                  return { frame, items, panelTables: detectPanelTables(frame, items) };
                });

              if (!entries.some(entry => entry.panelTables)) {
                return null;
              }

              const frameGroups: any[] = [];
              const panelGroups: any[] = [];
              entries.forEach(({ frame, items, panelTables }) => {
                if (panelTables) {
                  DEBUG_LOG &&
                    console.error('[PANEL SPLIT]', {
                      frame: [+frame.top.toFixed(2), +frame.bottom.toFixed(2)],
                      tables: panelTables.map(table => [table.left, table.right].map(x => (Number.isFinite(x) ? +x.toFixed(2) : x))),
                    });
                  panelGroups.push(...createPanelTableGroups(panelTables, items));
                } else {
                  frameGroups.push(...createGroup({ ...items, tolerance }));
                }
              });

              return { frameGroups, panelGroups };
            }

            function attachOuterRuleFrame(group: any, lineHeight: number): void {
              const COVERAGE = 0.85;
              const AXIS_TOLERANCE = 1.5;
              const reach = Math.max(lineHeight * 1.5, 6);

              const left = Math.min(...group.cols);
              const right = Math.max(...group.cols);
              const top = Math.max(...group.rows);
              const bottom = Math.min(...group.rows);

              // The visible rule that bounds one side of the table: its axis lies a hair inside or up to
              // `reach` outside of the side, and it covers the whole side.
              const findSideRule = (options: {
                isHorizontal: boolean;
                side: number;
                outward: 1 | -1;
                spanFrom: number;
                spanTo: number;
              }): any[] | null => {
                const { isHorizontal, side, outward, spanFrom, spanTo } = options;
                const clusters: Array<{ center: number; edges: any[]; intervals: Array<[number, number]> }> = [];

                edges.forEach((edge: any) => {
                  const isRule =
                    [edge.x, edge.y, edge.width, edge.height].every(Number.isFinite) &&
                    isVisibleVector(edge) &&
                    !edge['_isFakeLine'] &&
                    (isHorizontal
                      ? edge.height < lineMaxWidth && edge.width > lineMaxWidth
                      : edge.width < lineMaxWidth && edge.height > lineMaxWidth);

                  if (!isRule) {
                    return;
                  }

                  const center = isHorizontal ? edge.y + edge.height / 2 : edge.x + edge.width / 2;
                  const offset = (center - side) * outward;

                  if (offset < -AXIS_TOLERANCE || offset > reach) {
                    return;
                  }

                  const from = isHorizontal ? edge.x : edge.y;
                  const to = from + (isHorizontal ? edge.width : edge.height);
                  let cluster = clusters.find(item => Math.abs(item.center - center) <= AXIS_TOLERANCE);

                  if (!cluster) {
                    cluster = { center, edges: [], intervals: [] };
                    clusters.push(cluster);
                  }

                  cluster.edges.push(edge);
                  cluster.intervals.push([from, to]);
                });

                const spanLength = spanTo - spanFrom;
                const covering = clusters.filter(cluster => {
                  const clipped = cluster.intervals
                    .map(([from, to]): [number, number] => [Math.max(from, spanFrom), Math.min(to, spanTo)])
                    .filter(([from, to]) => to > from);
                  const starts = cluster.intervals.map(([from]) => from);
                  const ends = cluster.intervals.map(([, to]) => to);

                  return (
                    getCoveredLength(clipped) >= spanLength * COVERAGE &&
                    Math.min(...starts) >= spanFrom - reach &&
                    Math.max(...ends) <= spanTo + reach
                  );
                });

                if (!covering.length) {
                  return null;
                }

                return covering.sort((a, b) => Math.abs(a.center - side) - Math.abs(b.center - side))[0].edges;
              };

              const frame = [
                findSideRule({ isHorizontal: true, side: top, outward: 1, spanFrom: left, spanTo: right }),
                findSideRule({ isHorizontal: true, side: bottom, outward: -1, spanFrom: left, spanTo: right }),
                findSideRule({ isHorizontal: false, side: left, outward: -1, spanFrom: bottom, spanTo: top }),
                findSideRule({ isHorizontal: false, side: right, outward: 1, spanFrom: bottom, spanTo: top }),
              ];

              if (frame.some(sideRule => !sideRule)) {
                return;
              }

              const frameEdges = frame.flat() as any[];

              group.edges = uniqueArr([...(group.edges || []), ...frameEdges], ['x', 'y', 'width', 'height']);
              group.edgesRows = [...new Set([...(group.edgesRows || []), ...frame[0]!.map((edge: any) => edge.y), ...frame[1]!.map((edge: any) => edge.y)])].sort((a, b) => a - b);
              group.edgesCols = [...new Set([...(group.edgesCols || []), ...frame[2]!.map((edge: any) => edge.x), ...frame[3]!.map((edge: any) => edge.x)])].sort((a, b) => a - b);

              DEBUG_LOG && console.error('[OUTER FRAME ATTACHED]', { edges: frameEdges.length });
            }

            /**
  * Tables without visible borders (no lines or fills).
  *
  * The grid for such tables cannot be found using vectors, so we search for it in the text
  * that is not occupied by any of the tables we've found:
  *  - a line of text = blocks on a single baseline;
  *  - a series = consecutive lines with the same number of blocks (>= 3),
  *    equal spacing, and columns that overlap each other;
  *  - we construct row and column boundaries based on the text and pass them to createGroup
  *    as assuredRows / assuredCols (just as splitGroups does).
  *
  * A group is accepted only if determineHeaderRows finds a header row within it
  * (different font or style for the first row)—this is a safeguard against false positives
  * in multi-column layouts and lists.
  */
            function recoverBorderlessTextTables(options: {
              coordinates: any[];
              tableGroups: any[];
            }): any[] {
              const { coordinates, tableGroups } = options;

              const MIN_COLUMNS = 3;
              const MIN_LINES = 4;
              const PITCH_TOLERANCE = 0.3;
              const MAX_PITCH_IN_HEIGHTS = 6;

              const median = (values: number[]): number => {
                const sorted = [...values].sort((a, b) => a - b);
                return sorted[Math.floor(sorted.length / 2)];
              };

              // 1. Text already occupied by the tables found
              const claimedIndexes = new Set<number>();
              const boxes: Array<{
                left: number;
                right: number;
                bottom: number;
                top: number;
              }> = [];

              tableGroups.forEach((group: any) => {
                (group.coordinates || []).forEach((block: any) => {
                  claimedIndexes.add(block.index);
                });

                if (group?.x?.length === 2 && group?.y?.length === 2) {
                  boxes.push({
                    left: group.x[0],
                    right: group.x[1],
                    bottom: group.y[0],
                    top: group.y[1],
                  });
                }
              });

              const isClaimed = (block: any): boolean => {
                if (claimedIndexes.has(block.index)) {
                  return true;
                }

                const centerX = block.x + block.width / 2;
                const centerY = block.y + block.height / 2;

                return boxes.some(
                  (box) =>
                    centerX >= box.left - 1 &&
                    centerX <= box.right + 1 &&
                    centerY >= box.bottom - 1 &&
                    centerY <= box.top + 1
                );
              };

              const freeBlocks = (coordinates || []).filter(
                (block: any) =>
                  block?.str?.trim() &&
                  !block.images?.length &&
                  !String(block.str).trim().includes('\n') &&
                  [block.x, block.y, block.width, block.height].every(Number.isFinite) &&
                  block.width > 0 &&
                  block.height > 0 &&
                  isHorizontalText(block) &&
                  !isClaimed(block)
              );

              if (freeBlocks.length < MIN_COLUMNS * MIN_LINES) {
                return [];
              }

              // 2. Lines of text at the baseline (the blocks are sorted by y, so
              //    it is sufficient to compare with the last line)
              const lines: any[] = [];

              [...freeBlocks]
                .sort((a: any, b: any) => b.y - a.y || a.x - b.x)
                .forEach((block: any) => {
                  const lastLine = lines[lines.length - 1];

                  if (
                    lastLine &&
                    Math.abs(lastLine.baseline - block.y) <= Math.max(block.height * 0.3, 0.5)
                  ) {
                    lastLine.blocks.push(block);
                  } else {
                    lines.push({ baseline: block.y, blocks: [block] });
                  }
                });

              lines.forEach((line) => {
                line.blocks.sort((a: any, b: any) => a.x - b.x);
                line.top = Math.max(...line.blocks.map((block: any) => block.y + block.height));
                line.bottom = Math.min(...line.blocks.map((block: any) => block.y));
                line.height = Math.max(...line.blocks.map((block: any) => block.height));
              });

              // 3. A sequence of consecutive lines with the same structure
              const runs: any[][] = [];
              let run: any[] = [];
              let columnRanges: Array<{ left: number; right: number }> = [];
              let pitches: number[] = [];

              const closeRun = (): void => {
                if (run.length >= MIN_LINES) {
                  runs.push(run);
                }

                run = [];
                columnRanges = [];
                pitches = [];
              };

              const startRun = (line: any): void => {
                line.cells = [...line.blocks];
                run = [line];
                columnRanges = line.blocks.map((block: any) => ({ left: block.x, right: block.x + block.width }));
                pitches = [];
              };

              /**
               * Assigns the blocks of a line to the columns of the run. Usually it is one block per column.
               * A merged cell is also allowed: a block that spans neighbouring columns, as long as every
               * column of the run is covered exactly once and in order. Returns null when the line does not fit.
               * Only single-column blocks are returned in `cells`; spanning blocks must not widen a column.
               */
              const getRunCells = (line: any, slack: number): Array<any | null> | null => {
                const getColumns = (block: any): number[] =>
                  columnRanges
                    .map((range, index) =>
                      block.x < range.right + slack && block.x + block.width > range.left - slack ? index : -1
                    )
                    .filter(index => index >= 0);

                const hasOwnColumns =
                  line.blocks.length === columnRanges.length &&
                  line.blocks.every((block: any, index: number) => getColumns(block).includes(index));

                if (hasOwnColumns) {
                  return [...line.blocks];
                }

                const cells: Array<any | null> = columnRanges.map(() => null);
                let nextColumn = 0;

                for (const block of line.blocks) {
                  const columns = getColumns(block);
                  const isContiguous =
                    columns.length > 0 &&
                    columns[0] === nextColumn &&
                    columns.every((column, offset) => column === columns[0] + offset);

                  if (!isContiguous) {
                    return null;
                  }

                  if (columns.length === 1) {
                    cells[columns[0]] = block;
                  }

                  nextColumn = columns[columns.length - 1] + 1;
                }

                return nextColumn === columnRanges.length ? cells : null;
              };

              const getContinuingCells = (line: any): Array<any | null> | null => {
                const previous = run[run.length - 1];
                const pitch = previous.baseline - line.baseline;

                if (pitch <= 0 || pitch > previous.height * MAX_PITCH_IN_HEIGHTS) {
                  return null;
                }

                if (pitches.length) {
                  const reference = median(pitches);

                  if (Math.abs(pitch - reference) > reference * PITCH_TOLERANCE) {
                    return null;
                  }
                }

                return getRunCells(line, line.height * 0.5);
              };

              lines.forEach(line => {
                if (line.blocks.length < MIN_COLUMNS) {
                  closeRun();
                  return;
                }

                const cells = run.length ? getContinuingCells(line) : null;

                if (cells) {
                  pitches.push(run[run.length - 1].baseline - line.baseline);
                  line.cells = cells;
                  cells.forEach((block: any, index: number) => {
                    if (block) {
                      columnRanges[index].left = Math.min(columnRanges[index].left, block.x);
                      columnRanges[index].right = Math.max(columnRanges[index].right, block.x + block.width);
                    }
                  });
                  run.push(line);
                  return;
                }

                closeRun();
                startRun(line);
              });

              closeRun();

              // 4. Text-based grid -> createGroup with assuredRows / assuredCols
              const recovered: any[] = [];

              runs.forEach((lineRun) => {
                const blocks = lineRun.flatMap((line: any) => line.blocks);
                const columnCount = lineRun[0].cells.length;
                const ranges = Array.from({ length: columnCount }, (_, index) => {
                  const cells = lineRun.map((line: any) => line.cells[index]).filter(Boolean);

                  return {
                    left: Math.min(...cells.map((block: any) => block.x)),
                    right: Math.max(...cells.map((block: any) => block.x + block.width)),
                  };
                });

                // There must be a space between the columns
                const hasGutters = ranges.every(
                  (range, index) => index === 0 || ranges[index - 1].right < range.left
                );

                if (!hasGutters) {
                  return;
                }

                const pitch = median(
                  lineRun.slice(1).map((line: any, index: number) => lineRun[index].baseline - line.baseline)
                );
                const lineHeight = Math.max(...lineRun.map((line: any) => line.height));
                const rowPad = Math.max((pitch - lineHeight) / 2, 0);
                const colPad = Math.max(lineHeight * 0.5, 2);

                const rows = [lineRun[0].top + rowPad];

                for (let index = 1; index < lineRun.length; index++) {
                  rows.push((lineRun[index - 1].bottom + lineRun[index].top) / 2);
                }

                rows.push(lineRun[lineRun.length - 1].bottom - rowPad);

                const cols = [ranges[0].left - colPad];

                for (let index = 1; index < ranges.length; index++) {
                  cols.push((ranges[index - 1].right + ranges[index].left) / 2);
                }

                cols.push(ranges[ranges.length - 1].right + colPad);

                const groups = createGroup({
                  edges: [],
                  rectangles: [],
                  coordinates: blocks,
                  tolerance: Infinity,
                  assuredRows: rows,
                  assuredCols: cols,
                });

                groups.forEach((group: any) => {
                  // Without a header, this is not a table (multi-column text, list, etc.)
                  if (!Object.keys(group.headerRows || {}).length) {
                    return;
                  }

                  DEBUG_LOG &&
                    console.error('[BORDERLESS TABLE RECOVERED]', {
                      lines: lineRun.length,
                      columns: columnCount,
                      headerRows: Object.keys(group.headerRows),
                      rows: rows.map((value) => +value.toFixed(2)),
                      cols: cols.map((value) => +value.toFixed(2)),
                    });

                  attachOuterRuleFrame(group, lineHeight);
                  recovered.push(group);
                });
              });

              return recovered;
            }

            function recoverRuleFramedTables(options: { coordinates: any[]; tableGroups: any[] }): any[] {
              const { coordinates, tableGroups } = options;

              const RULES_IN_FRAME = 3; // top rule, header rule, bottom rule
              const AXIS_TOLERANCE = 1.5;
              const EXTENT_TOLERANCE = 2;
              const MIN_RULE_COVERAGE = 0.8;
              const MAX_SEGMENT_GAP = 3;
              const MIN_COLUMNS = 3;
              const MIN_HEADER_BLOCKS = 2;
              const MIN_BODY_LINES = 2;
              const MIN_POPULATED_COLUMNS = 3;
              const MIN_POPULATED_LINES_SHARE = 0.5;
              const BAND_MERGE_TOLERANCE = 0.25;

              type Rule = {
                center: number;
                y: number;
                left: number;
                right: number;
                intervals: Array<[number, number]>;
                edges: any[];
              };

              const average = (values: number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;

              // 1. Wide visible horizontal rules of the page, clustered by their axis.
              const clusters: Rule[] = [];

              edges.forEach((edge: any) => {
                const isRule =
                  [edge.x, edge.y, edge.width, edge.height].every(Number.isFinite) &&
                  isVisibleVector(edge) &&
                  !edge['_isFakeLine'] &&
                  edge.height < lineMaxWidth &&
                  edge.width > lineMaxWidth;

                if (!isRule) {
                  return;
                }

                const center = edge.y + edge.height / 2;
                let cluster = clusters.find(item => Math.abs(item.center - center) <= AXIS_TOLERANCE);

                if (!cluster) {
                  cluster = { center, y: edge.y, left: Infinity, right: -Infinity, intervals: [], edges: [] };
                  clusters.push(cluster);
                }

                cluster.y = Math.min(cluster.y, edge.y);
                cluster.left = Math.min(cluster.left, edge.x);
                cluster.right = Math.max(cluster.right, edge.x + edge.width);
                cluster.intervals.push([edge.x, edge.x + edge.width]);
                cluster.edges.push(edge);
              });

              const rules = clusters
                .filter(rule => getCoveredLength(rule.intervals) >= (rule.right - rule.left) * MIN_RULE_COVERAGE)
                .sort((first, second) => second.center - first.center);

              // 2. A frame is a run of exactly three rules of the same extent.
              const runs: Rule[][] = [];

              rules.forEach(rule => {
                const run = runs[runs.length - 1];
                const hasSameExtent =
                  !!run &&
                  Math.abs(run[0].left - rule.left) <= EXTENT_TOLERANCE &&
                  Math.abs(run[0].right - rule.right) <= EXTENT_TOLERANCE;

                if (hasSameExtent) {
                  run.push(rule);
                } else {
                  runs.push([rule]);
                }
              });

              // Text that already belongs to a table is not touched.
              const claimedIndexes = new Set<number>();
              const claimedBoxes: Array<{ left: number; right: number; bottom: number; top: number }> = [];

              tableGroups.forEach((group: any) => {
                (group.coordinates || []).forEach((block: any) => claimedIndexes.add(block.index));

                if (group?.x?.length === 2 && group?.y?.length === 2) {
                  claimedBoxes.push({ left: group.x[0], right: group.x[1], bottom: group.y[0], top: group.y[1] });
                }
              });

              const isClaimed = (block: any): boolean => {
                if (claimedIndexes.has(block.index)) {
                  return true;
                }

                const centerX = block.x + block.width / 2;
                const centerY = block.y + block.height / 2;

                return claimedBoxes.some(
                  box =>
                    centerX >= box.left - 1 && centerX <= box.right + 1 && centerY >= box.bottom - 1 && centerY <= box.top + 1
                );
              };

              // Column borders: the places where segments of at least two rules meet.
              const getRuleColumnBorders = (frame: Rule[]): number[] => {
                const left = average(frame.map(rule => rule.left));
                const right = average(frame.map(rule => rule.right));
                const breakpoints: Array<{ x: number; rule: number }> = [];

                frame.forEach((rule, ruleIndex) => {
                  const segments = [...rule.intervals].sort((first, second) => first[0] - second[0]);
                  let end = segments[0][1];

                  for (let index = 1; index < segments.length; index++) {
                    const [from, to] = segments[index];
                    const gap = from - end;

                    if (gap >= -1 && gap <= MAX_SEGMENT_GAP) {
                      breakpoints.push({ x: (end + from) / 2, rule: ruleIndex });
                    }

                    end = Math.max(end, to);
                  }
                });

                const supported: Array<{ xs: number[]; rules: Set<number> }> = [];

                breakpoints
                  .sort((first, second) => first.x - second.x)
                  .forEach(point => {
                    const last = supported[supported.length - 1];

                    if (last && point.x - last.xs[0] <= AXIS_TOLERANCE) {
                      last.xs.push(point.x);
                      last.rules.add(point.rule);
                    } else {
                      supported.push({ xs: [point.x], rules: new Set([point.rule]) });
                    }
                  });

                const interior = supported
                  .filter(cluster => cluster.rules.size >= 2)
                  .map(cluster => average(cluster.xs))
                  .filter(x => x > left + MAX_SEGMENT_GAP && x < right - MAX_SEGMENT_GAP);

                return [left, ...interior, right];
              };

              const recoverFrame = (frame: Rule[]): any | null => {
                const [topRule, headerRule, bottomRule] = frame;
                const frameLeft = average(frame.map(rule => rule.left));
                const frameRight = average(frame.map(rule => rule.right));

                const frameBlocks = coordinates.filter((block: any) => {
                  const hasText = !!block?.str?.trim() && !block.images?.length;
                  const hasBox = [block?.x, block?.y, block?.width, block?.height].every(Number.isFinite);

                  if (!hasText || !hasBox || !isHorizontalText(block)) {
                    return false;
                  }

                  const centerX = block.x + block.width / 2;

                  return (
                    block.y > bottomRule.center &&
                    block.y < topRule.center &&
                    centerX >= frameLeft - EXTENT_TOLERANCE &&
                    centerX <= frameRight + EXTENT_TOLERANCE
                  );
                });
                const headerBlocks = frameBlocks.filter((block: any) => block.y > headerRule.center);
                const bodyBlocks = frameBlocks.filter((block: any) => block.y <= headerRule.center);

                if (headerBlocks.length < MIN_HEADER_BLOCKS || !bodyBlocks.length || frameBlocks.some(isClaimed)) {
                  return null;
                }

                let cols = getRuleColumnBorders(frame);

                if (cols.length - 1 < MIN_COLUMNS) {
                  cols = inferTextColumnBorders(bodyBlocks, frameLeft, frameRight) || [];
                }

                if (cols.length - 1 < MIN_COLUMNS) {
                  return null;
                }

                // Header cells must sit in single columns; spanning headers are not supported here.
                const innerBorders = cols.slice(1, -1);
                const hasSpanningHeader = headerBlocks.some((block: any) =>
                  innerBorders.some(
                    border => block.x < border - AXIS_TOLERANCE && block.x + block.width > border + AXIS_TOLERANCE
                  )
                );

                if (hasSpanningHeader) {
                  return null;
                }

                // Body lines: blocks whose boxes overlap vertically form one line.
                const bands: Array<{ bottom: number; top: number; blocks: any[] }> = [];

                [...bodyBlocks]
                  .sort((first: any, second: any) => first.y - second.y)
                  .forEach((block: any) => {
                    const last = bands[bands.length - 1];

                    if (last && block.y <= last.top + BAND_MERGE_TOLERANCE) {
                      last.top = Math.max(last.top, block.y + block.height);
                      last.blocks.push(block);
                    } else {
                      bands.push({ bottom: block.y, top: block.y + block.height, blocks: [block] });
                    }
                  });

                if (bands.length < MIN_BODY_LINES) {
                  return null;
                }

                const populatedLines = bands.filter(band => {
                  const columns = band.blocks.map((block: any) => getBlockColumnIndex(cols, block.x)).filter(column => column >= 0);

                  return new Set(columns).size >= MIN_POPULATED_COLUMNS;
                }).length;

                if (populatedLines < bands.length * MIN_POPULATED_LINES_SHARE) {
                  return null;
                }

                // Rows: the three rules plus a separator in the gap between neighbouring body lines.
                const separators = bands.slice(0, -1).map((lower, index) => {
                  const gap = bands[index + 1].bottom - lower.top;

                  return lower.top + gap / 2;
                });

                if (separators.some(y => y <= bottomRule.y || y >= headerRule.y)) {
                  return null;
                }

                const rows = [...new Set([bottomRule.y, ...separators, headerRule.y, topRule.y])].sort((a, b) => a - b);

                const group = createGroup({
                  edges: frame.flatMap(rule => rule.edges),
                  rectangles: [],
                  coordinates: frameBlocks,
                  tolerance: Infinity,
                  assuredRows: rows,
                  assuredCols: cols,
                })[0];

                if (!group) {
                  return null;
                }

                Object.assign(group, {
                  rows,
                  cols,
                  x: [cols[0], cols[cols.length - 1]],
                  y: [rows[0], rows[rows.length - 1]],
                  synthesizedRows: separators,
                  headerRows: {
                    [`${topRule.y}-${headerRule.y}`]: (group.coordinates || []).filter(
                      (block: any) => block.y > headerRule.center
                    ),
                  },
                });

                DEBUG_LOG &&
                  console.error('[RULE-FRAMED TABLE]', {
                    columns: cols.length - 1,
                    bodyLines: bands.length,
                    top: +topRule.y.toFixed(2),
                    bottom: +bottomRule.y.toFixed(2),
                  });

                return group;
              };

              return runs
                .filter(run => run.length === RULES_IN_FRAME)
                .map(frame => recoverFrame(frame))
                .filter(Boolean);
            }

            /**
   * Fragments that continue a table of the previous page, rebuilt from the grid of that table.
   * They are only candidates: the page linker keeps one only after it matched the previous table
   * (columns / row heights, header, column formats, styles, free space under the table).
   */
            function recoverContinuationCandidates(coordinates: any[]): any[] {
              if (!continuationHints.length) {
                return [];
              }

              return searchContinuationRegions(continuationHints, rectangles, edges)
                .map(region => createContinuationGroup(region, coordinates))
                .filter(Boolean);
            }

            function createContinuationGroup(region: ContinuationRegion, coordinates: any[]): any | null {
              const hint = continuationHints[region.hintIndex];
              const left = region.cols[0];
              const right = region.cols[region.cols.length - 1];
              const bottom = region.rows[0];
              const top = region.rows[region.rows.length - 1];
              const isInside = (item: any): boolean => {
                const centerX = item.x + (item.width || 0) / 2;
                const centerY = item.y + (item.height || 0) / 2;

                return (
                  centerX >= left - lineMaxWidth &&
                  centerX <= right + lineMaxWidth &&
                  centerY >= bottom - lineMaxWidth &&
                  centerY <= top + lineMaxWidth
                );
              };
              const blocks = coordinates.filter(block => (block?.str?.trim() || block?.images?.length) && isInside(block));
              const group = createGroup({
                edges: edges.filter(isInside),
                rectangles: rectangles.filter(isInside),
                coordinates: blocks,
                tolerance: Infinity,
                assuredRows: region.rows,
                assuredCols: region.cols,
              })[0];

              if (!group) {
                return null;
              }

              const headerRows = getContinuationHeaderRows(region, hint, blocks);

              DEBUG_LOG &&
                console.error('[CONTINUATION CANDIDATE]', {
                  axis: region.axis,
                  rows: region.rows.length - 1,
                  columns: region.cols.length - 1,
                  headerRows: Object.keys(headerRows),
                });

              return Object.assign(group, {
                rows: region.rows,
                cols: region.cols,
                x: [left, right],
                y: [bottom, top],
                synthesizedRows: region.rows,
                headerRows,
                isContinuationCandidate: true,
                continuationOf: region.hintIndex,
              });
            }

            /** The header is repeated when the first rows of the fragment say the same as the header of the table. */
            function getContinuationHeaderRows(region: ContinuationRegion, hint: ContinuationHint, blocks: any[]): Record<string, any[]> {
              const rowsDescending = [...region.rows].sort((a, b) => b - a);
              const getRowBlocks = (index: number): any[] =>
                blocks.filter(block => {
                  const centerY = block.y + (block.height || 0) / 2;

                  return centerY <= rowsDescending[index] && centerY > rowsDescending[index + 1];
                });
              const headerRowCount = Math.min(hint.headerRowCount, rowsDescending.length - 1);
              const isRepeated =
                region.axis === 'columns' ||
                (headerRowCount > 0 &&
                  hint.headerTexts.slice(0, headerRowCount).every((texts, index) => {
                    const cells = getRowCellTexts(getRowBlocks(index), region.cols).map(normalizeCellText);

                    return cells.length === texts.length && cells.every((cell, column) => cell === texts[column]);
                  }));

              if (!isRepeated) {
                return {};
              }

              return Object.fromEntries(
                Array.from({ length: headerRowCount }, (_, index) => [
                  `${rowsDescending[index]}-${rowsDescending[index + 1]}`,
                  getRowBlocks(index),
                ])
              );
            }

            /** Header repeated as a whole with an empty column between the repetitions: several tables side by side. */
            function splitSideBySideTables(group: any): any[] {
              const headerKeys = Object.keys(group.headerRows || {});

              if (!headerKeys.length || !group.cols?.length || !group.coordinates?.length) {
                return [group];
              }

              const cols: number[] = [...group.cols].sort((a, b) => a - b);
              const textBlocks = group.coordinates.filter(
                block => block?.str?.trim() && [block.x, block.width].every(Number.isFinite)
              );
              const emptyColumns = cols
                .slice(0, -1)
                .map(
                  (left, index) =>
                    !textBlocks.some(block => block.x < cols[index + 1] - 0.5 && block.x + block.width > left + 0.5)
                );
              const headerTexts = headerKeys
                .sort((a, b) => Number(b.split('-')[0]) - Number(a.split('-')[0]))
                .map(key => getRowCellTexts(group.headerRows[key], cols).map(normalizeCellText));
              const parts = findSideBySideParts({ headerTexts, emptyColumns });

              if (!parts) {
                return [group];
              }

              const tables = parts.map(part => createSideBySideTable(group, cols.slice(part.first, part.last + 2)));

              if (tables.some(table => !table)) {
                return [group];
              }

              DEBUG_LOG &&
                console.error('[SIDE-BY-SIDE TABLES]', { tables: parts.length, columns: parts.map(part => part.last - part.first + 1) });

              return tables;
            }

            function createSideBySideTable(group: any, partCols: number[]): any | null {
              const left = partCols[0];
              const right = partCols[partCols.length - 1];
              const isInside = (item: any): boolean => {
                const centerX = item.x + (item.width || 0) / 2;

                return centerX >= left - lineMaxWidth && centerX <= right + lineMaxWidth;
              };
              // a horizontal rule that runs over several tables is cut to the width of this one
              const clipEdge = (edge: any): any[] => {
                const isHorizontal = edge.height < lineMaxWidth && edge.width > lineMaxWidth;

                if (!isHorizontal) {
                  return isInside(edge) ? [edge] : [];
                }

                const from = Math.max(edge.x, left);
                const to = Math.min(edge.x + edge.width, right);

                if (!(to > from)) {
                  return [];
                }

                return from === edge.x && to === edge.x + edge.width ? [edge] : [{ ...edge, x: from, width: to - from }];
              };
              const table = createGroup({
                edges: (group.edges || []).flatMap(clipEdge),
                rectangles: (group.rectangles || []).filter(isInside),
                coordinates: group.coordinates.filter(isInside),
                tolerance: Infinity,
                assuredRows: [...group.rows],
                assuredCols: partCols,
              })[0];

              if (!table) {
                return null;
              }

              return Object.assign(table, {
                rows: [...group.rows],
                cols: partCols,
                x: [left, right],
                y: [...group.y],
                synthesizedRows: [...(group.synthesizedRows || [])],
                headerRows: Object.fromEntries(
                  Object.entries(group.headerRows).map(([key, blocks]) => [key, (blocks as any[]).filter(isInside)])
                ),
              });
            }

            function recoverSegmentedRuleTables(options: {
              coordinates: any[];
              tableGroups: any[];
            }): Array<{ group: any; replaces: any[] }> {
              const { coordinates, tableGroups } = options;
              const AXIS_TOLERANCE = 1.5;
              const MAX_SEGMENT_GAP = 3;
              const MIN_SEGMENTS = 4;
              const MIN_GRID_RULES = 3;
              const MIN_BORDER_SUPPORT = 3;
              const MIN_INNER_BORDERS = 3;
              const MIN_RULE_COVERAGE = 0.8;
              const MIN_DATA_CELLS = 3;
              const MIN_DATA_LINES_TO_SPLIT = 2;
              const MAX_TAIL_GAP_IN_LINES = 2.5;
              const MAX_COVERED_SHARE = 0.6;
              const BOX_TOLERANCE = 2;
              const MIN_INDENT_SHIFT = 0.5; // in line heights

              type RuleRow = {
                center: number;
                y: number;
                left: number;
                right: number;
                intervals: Array<[number, number]>;
                edges: any[];
              };
              type Box = { left: number; right: number; bottom: number; top: number };

              const average = (values: number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;
              const median = (values: number[]): number => {
                const sorted = [...values].sort((first, second) => first - second);
                return sorted[Math.floor(sorted.length / 2)];
              };

              // ---- horizontal rules grouped by their axis; every rule keeps its segments ----
              const ruleRows: RuleRow[] = [];
              edges.forEach((edge: any) => {
                const isRule =
                  [edge.x, edge.y, edge.width, edge.height].every(Number.isFinite) &&
                  isVisibleVector(edge) &&
                  !edge['_isFakeLine'] &&
                  edge.height < lineMaxWidth &&
                  edge.width > lineMaxWidth;
                if (!isRule) {
                  return;
                }

                const center = edge.y + edge.height / 2;
                let rule = ruleRows.find(item => Math.abs(item.center - center) <= AXIS_TOLERANCE);
                if (!rule) {
                  rule = { center, y: edge.y, left: Infinity, right: -Infinity, intervals: [], edges: [] };
                  ruleRows.push(rule);
                }
                rule.y = Math.min(rule.y, edge.y);
                rule.left = Math.min(rule.left, edge.x);
                rule.right = Math.max(rule.right, edge.x + edge.width);
                rule.intervals.push([edge.x, edge.x + edge.width]);
                rule.edges.push(edge);
              });

              /** Junctions of neighbouring segments: a rule drawn cell by cell has a cell border at every junction. */
              const getBreakpoints = (rule: RuleRow): number[] => {
                const segments = [...rule.intervals].sort((first, second) => first[0] - second[0]);
                const points: number[] = [];
                let end = segments[0][1];
                for (let index = 1; index < segments.length; index++) {
                  const [from, to] = segments[index];
                  const gap = from - end;
                  if (gap >= -1 && gap <= MAX_SEGMENT_GAP) {
                    points.push((end + from) / 2);
                  }
                  end = Math.max(end, to);
                }
                return points;
              };

              const gridRules = ruleRows
                .filter(
                  rule =>
                    rule.intervals.length >= MIN_SEGMENTS &&
                    getCoveredLength(rule.intervals) >= (rule.right - rule.left) * MIN_RULE_COVERAGE,
                )
                .sort((first, second) => second.center - first.center);
              if (gridRules.length < MIN_GRID_RULES) {
                return [];
              }

              // ---- column borders: x positions shared by several rules (junctions and rule ends) ----
              const candidates: Array<{ x: number; ruleIndex: number }> = [];
              gridRules.forEach((rule, ruleIndex) => {
                [...getBreakpoints(rule), rule.left, rule.right].forEach(x => candidates.push({ x, ruleIndex }));
              });
              candidates.sort((first, second) => first.x - second.x);

              const clusters: Array<{ xs: number[]; rules: Set<number> }> = [];
              candidates.forEach(candidate => {
                const last = clusters[clusters.length - 1];
                if (last && candidate.x - last.xs[0] <= AXIS_TOLERANCE) {
                  last.xs.push(candidate.x);
                  last.rules.add(candidate.ruleIndex);
                } else {
                  clusters.push({ xs: [candidate.x], rules: new Set([candidate.ruleIndex]) });
                }
              });
              const sharedBorders = clusters.filter(cluster => cluster.rules.size >= MIN_BORDER_SUPPORT).map(cluster => average(cluster.xs));

              const tableLeft = Math.min(...gridRules.map(rule => rule.left));
              const tableRight = Math.max(...gridRules.map(rule => rule.right));
              const innerBorders = sharedBorders.filter(x => x > tableLeft + MAX_SEGMENT_GAP && x < tableRight - MAX_SEGMENT_GAP);
              if (innerBorders.length < MIN_INNER_BORDERS) {
                return [];
              }
              const cols = [tableLeft, ...innerBorders, tableRight];
              const dataLeft = cols[1];

              // ---- text ----
              /**
 * Lines of one block that start at different indents are rows of different outline levels,
 * not one wrapped cell ("Outlays:" glued to "Appropriated …" by the extractor).
 */
              const isStackedRows = (block: any, lines: BlockLine[]): boolean => {
                if (lines.length < 2) {
                  return false;
                }
                const baselines = lines.map(line => line.baseline);
                const lineHeight = Math.max(block.height - (Math.max(...baselines) - Math.min(...baselines)), 1);
                const lefts = lines.map(line => line.left);
                return Math.max(...lefts) - Math.min(...lefts) > lineHeight * MIN_INDENT_SHIFT;
              };

              const textBlocks = coordinates
                .filter(
                  (block: any) =>
                    !!block?.str?.trim() &&
                    !block.images?.length &&
                    [block.x, block.y, block.width, block.height].every(Number.isFinite) &&
                    isHorizontalText(block),
                )
                .flatMap((block: any) => {
                  const lines = getBlockLines(block);
                  return isStackedRows(block, lines) ? blockToLineBlocks(block, lines) : [block];
                });
              const isMultiLine = (block: any): boolean => String(block.str).trim().includes('\n');
              const getCenterX = (block: any): number => block.x + block.width / 2;
              const isInsideColumns = (block: any): boolean =>
                getCenterX(block) >= tableLeft - BOX_TOLERANCE && getCenterX(block) <= tableRight + BOX_TOLERANCE;


              /** A data line carries several cells to the right of the first column. */
              const isDataLine = (line: TextLine): boolean =>
                line.blocks.filter(block => getCenterX(block) > dataLeft).length >= MIN_DATA_CELLS;

              const getBandLines = (upperY: number, lowerY: number): TextLine[] =>
                buildTextLines(textBlocks.filter(block => !isMultiLine(block) && isInsideColumns(block) && block.y > lowerY && block.y < upperY));

              /** Text lines below the last rule that still continue the table. */
              const getTailLines = (bottomRule: RuleRow): TextLine[] => {
                const lines = buildTextLines(
                  textBlocks.filter(block => !isMultiLine(block) && isInsideColumns(block) && block.y < bottomRule.center),
                );
                const tail: TextLine[] = [];
                let previousBottom = bottomRule.center;

                for (let index = 0; index < lines.length; index++) {
                  const line = lines[index];
                  const next = lines[index + 1];
                  if (previousBottom - line.top > line.height * MAX_TAIL_GAP_IN_LINES) {
                    break;
                  }
                  const continuesTable =
                    isDataLine(line) ||
                    (!!next && isDataLine(next) && line.bottom - next.top <= next.height * MAX_TAIL_GAP_IN_LINES);
                  if (!continuesTable) {
                    break;
                  }
                  tail.push(line);
                  previousBottom = line.bottom;
                }
                return tail;
              };

              // ---- runs of grid rules: a band without tabular text separates two tables ----
              const runs: RuleRow[][] = [];
              gridRules.forEach(rule => {
                const run = runs[runs.length - 1];
                const bandIsTabular = !!run && getBandLines(run[run.length - 1].center, rule.center).some(isDataLine);
                if (run && bandIsTabular) {
                  run.push(rule);
                } else {
                  runs.push([rule]);
                }
              });

              const verticalRules = edges.filter(
                (edge: any) =>
                  [edge.x, edge.y, edge.width, edge.height].every(Number.isFinite) &&
                  isVisibleVector(edge) &&
                  !edge['_isFakeLine'] &&
                  edge.width < lineMaxWidth &&
                  edge.height > lineMaxWidth,
              );

              const getBox = (group: any): Box | null =>
                group?.x?.length === 2 && group?.y?.length === 2
                  ? { left: group.x[0], right: group.x[1], bottom: group.y[0], top: group.y[1] }
                  : null;
              const getArea = (box: Box): number => Math.max(0, box.right - box.left) * Math.max(0, box.top - box.bottom);
              const getOverlap = (first: Box, second: Box): number =>
                getArea({
                  left: Math.max(first.left, second.left),
                  right: Math.min(first.right, second.right),
                  bottom: Math.max(first.bottom, second.bottom),
                  top: Math.min(first.top, second.top),
                });
              const isInside = (inner: Box, outer: Box): boolean =>
                inner.left >= outer.left - BOX_TOLERANCE &&
                inner.right <= outer.right + BOX_TOLERANCE &&
                inner.bottom >= outer.bottom - BOX_TOLERANCE &&
                inner.top <= outer.top + BOX_TOLERANCE;

              const recoverRun = (run: RuleRow[]): { group: any; replaces: any[] } | null => {
                const topRule = run[0];
                const bottomRule = run[run.length - 1];

                // partial rules (e.g. a rule under a spanning header cell) are row borders too
                const innerRules = ruleRows.filter(
                  row =>
                    !run.includes(row) &&
                    row.center < topRule.center - AXIS_TOLERANCE &&
                    row.center > bottomRule.center + AXIS_TOLERANCE &&
                    row.right > tableLeft &&
                    row.left < tableRight,
                );
                const rulesInRun = [...run, ...innerRules].sort((first, second) => second.center - first.center);

                const multiLineBlocks = textBlocks.filter(
                  block => isMultiLine(block) && isInsideColumns(block) && block.y < topRule.center && block.y + block.height > bottomRule.center,
                );


                const getLeadingHeaderRows = (headerRows: Record<string, any[]>, topY: number): Record<string, any[]> => {
                  const ranges = Object.keys(headerRows)
                    .map(key => {
                      const [first, second] = key.split('-').map(Number);
                      return { key, top: Math.max(first, second), bottom: Math.min(first, second) };
                    })
                    .sort((first, second) => second.top - first.top);

                  const leading: Record<string, any[]> = {};
                  let edge = topY;
                  for (const range of ranges) {
                    if (Math.abs(range.top - edge) > lineMaxWidth) {
                      break;
                    }
                    leading[range.key] = headerRows[range.key];
                    edge = range.bottom;
                  }
                  return leading;
                };

                // a ruled band holding several data lines is several rows: every text line is a row
                const bandSeparators: number[] = [];
                rulesInRun.slice(0, -1).forEach((upper, index) => {
                  const lines = getBandLines(upper.center, rulesInRun[index + 1].center);
                  if (lines.filter(isDataLine).length >= MIN_DATA_LINES_TO_SPLIT) {
                    bandSeparators.push(...getLineSeparators(lines, multiLineBlocks));
                  }
                });

                // lines under the last rule that continue the table
                const tail = getTailLines(bottomRule);
                const tailSeparators = getLineSeparators(tail, multiLineBlocks);
                const tailBoundary: number[] = [];
                if (tail.length) {
                  const lastLine = tail[tail.length - 1];
                  const pitches = tail.slice(1).map((line, index) => tail[index].baseline - line.baseline);
                  const pad = pitches.length ? Math.max((median(pitches) - lastLine.height) / 2, 1) : Math.max(lastLine.height * 0.5, 1);
                  tailBoundary.push(lastLine.bottom - pad);
                }

                const rows = [
                  ...new Set([...rulesInRun.map(rule => rule.y), ...bandSeparators, ...tailSeparators, ...tailBoundary].map(value => +value.toFixed(3))),
                ].sort((first, second) => first - second);
                const box: Box = { left: tableLeft, right: tableRight, bottom: rows[0], top: topRule.y };

                // the normal pipeline wins whenever it already produced a table here
                const related = tableGroups
                  .map(group => ({ group, box: getBox(group) }))
                  .filter((item): item is { group: any; box: Box } => !!item.box && getOverlap(item.box, box) > 0);
                if (related.some(item => getOverlap(item.box, box) / getArea(box) >= MAX_COVERED_SHARE)) {
                  return null;
                }
                if (related.some(item => !isInside(item.box, box))) {
                  return null;
                }

                // rules between cells without vertical rules only: otherwise the regular grid detection applies
                const hasInnerVerticalRules = verticalRules.some((edge: any) => {
                  const x = edge.x + edge.width / 2;
                  return x > box.left + BOX_TOLERANCE && x < box.right - BOX_TOLERANCE && edge.y < box.top && edge.y + edge.height > box.bottom;
                });
                if (hasInnerVerticalRules) {
                  return null;
                }

                const blocks = textBlocks.filter(
                  block => isInsideColumns(block) && block.y >= box.bottom - AXIS_TOLERANCE && block.y < topRule.center,
                );
                if (buildTextLines(blocks.filter(block => !isMultiLine(block))).filter(isDataLine).length < MIN_DATA_LINES_TO_SPLIT) {
                  return null;
                }

                const group = createGroup({
                  edges: rulesInRun.flatMap(rule => rule.edges),
                  rectangles: [],
                  coordinates: blocks,
                  tolerance: Infinity,
                  assuredRows: rows,
                  assuredCols: cols,
                })[0];
                if (!group) {
                  return null;
                }

                const synthesizedRows = [...bandSeparators, ...tailSeparators];
                Object.assign(group, {
                  rows,
                  cols,
                  x: [cols[0], cols[cols.length - 1]],
                  y: [rows[0], rows[rows.length - 1]],
                  synthesizedRows,
                  // rows drawn cell by cell are borders over the whole width, also where a cell is not stroked (label column)
                  fullWidthRuleRows: run.map(rule => rule.y),
                  isSegmentedRuleTable: true,
                });
                group.headerRows = getLeadingHeaderRows(
                  determineHeaderRows({
                    coordinates: group.coordinates || [],
                    edges: group.edges || [],
                    rectangles: group.rectangles || [],
                    rows: [...rows],
                    cols: [...cols],
                    lineMaxWidth,
                    separatorRows: synthesizedRows,
                  }),
                  rows[rows.length - 1],
                );

                DEBUG_LOG &&
                  console.error('[SEGMENTED RULE TABLE]', {
                    columns: cols.length - 1,
                    rows: rows.length - 1,
                    rules: rulesInRun.length,
                    bandSeparators: bandSeparators.length,
                    tailLines: tail.length,
                    replacedGroups: related.length,
                    headerRows: Object.keys(group.headerRows),
                  });

                return { group, replaces: related.map(item => item.group) };
              };

              return runs
                .filter(run => run.length >= MIN_GRID_RULES)
                .map(recoverRun)
                .filter((recovery): recovery is { group: any; replaces: any[] } => !!recovery);
            }

            function getBlockHorizontalExtent(block: any): { left: number; right: number } {
              const glyphs = (Array.isArray(block?.chars) ? block.chars : []).filter(
                (glyph: any) =>
                  glyph &&
                  typeof glyph === 'object' &&
                  typeof glyph.unicode === 'string' &&
                  glyph.unicode.trim() &&
                  [glyph.x, glyph.charWidth].every(Number.isFinite),
              );
              if (!glyphs.length) {
                return { left: block.x, right: block.x + block.width };
              }
              return {
                left: Math.min(...glyphs.map((glyph: any) => glyph.x)),
                right: Math.max(...glyphs.map((glyph: any) => glyph.x + glyph.charWidth)),
              };
            }

            /**
             * Column borders of a text-aligned table: blocks whose x-extents overlap belong to one column,
             * so the result does not depend on the alignment (left, right, centre) of the cells.
             * Inner borders lie in the middle of the gaps between such columns.
             * Returns null when the text does not form at least two columns.
             */
            function inferTextColumnBorders(blocks: any[], outerLeft: number, outerRight: number): number[] | null {
              const extents = blocks
                .filter(block => block?.str?.trim())
                .map(getBlockHorizontalExtent)
                .filter(extent => Number.isFinite(extent.left) && Number.isFinite(extent.right))
                .sort((first, second) => first.left - second.left);

              const columns: Array<{ left: number; right: number }> = [];
              extents.forEach(extent => {
                const last = columns[columns.length - 1];
                if (last && extent.left <= last.right) {
                  last.right = Math.max(last.right, extent.right);
                } else {
                  columns.push({ ...extent });
                }
              });

              if (columns.length < 2 || !Number.isFinite(outerLeft) || !Number.isFinite(outerRight)) {
                return null;
              }

              const borders = [outerLeft];
              for (let index = 1; index < columns.length; index++) {
                borders.push((columns[index - 1].right + columns[index].left) / 2);
              }
              borders.push(outerRight);
              return borders;
            }

            /**
 * Text extents of the columns: cells of one column overlap horizontally, so overlapping
 * extents form one column.
 */
            function getTextColumnExtents(blocks: any[]): Array<{ left: number; right: number }> {
              const extents = blocks
                .filter((block: any) => block?.str?.trim())
                .map(getBlockHorizontalExtent)
                .filter((extent) => Number.isFinite(extent.left) && Number.isFinite(extent.right))
                .sort((first, second) => first.left - second.left);

              const columns: Array<{ left: number; right: number }> = [];

              extents.forEach((extent) => {
                const last = columns[columns.length - 1];

                if (last && extent.left <= last.right) {
                  last.right = Math.max(last.right, extent.right);
                } else {
                  columns.push({ ...extent });
                }
              });

              return columns;
            }

            function getColumnBorders(columns: Array<{ left: number; right: number }>, left: number, right: number): number[] {
              return [
                left,
                ...columns.slice(1).map((column, index) => (columns[index].right + column.left) / 2),
                right,
              ];
            }

            /**
 * A table structured by horizontal rules only has no vertical rules to take columns from, and the
 * text edges of the header (titles of different widths) cut the grid into slivers. The columns are
 * taken from the body text, where cells of one column really line up; header cells that cross
 * a border then become spans.
 */
            function inferColumnsFromBodyText(group: any, pageGroup: any, lineMaxWidth: number): any {
              const MIN_BODY_BLOCKS = 6;
              const MIN_COLUMNS = 3;
              const MIN_RULED_ROWS = 2;
              const RULE_COVERAGE = 0.8;

              const skip = (reason: string, details: Record<string, unknown> = {}): any => {
                DEBUG_LOG && console.error('[BODY TEXT COLUMNS SKIPPED]', reason, details);
                return group;
              };

              if (!group?.cols?.length || !group?.coordinates?.length || !group?.rows?.length) {
                return skip('empty group');
              }

              if (group.isPanelTable) {
                return skip('panel table');
              }

              if (group.cols.length < 4) {
                return skip('few columns', { columns: group.cols.length - 1 });
              }

              if (!Object.keys(group.headerRows || {}).length) {
                return skip('no header');
              }

              const cols: number[] = [...group.cols].sort((first: number, second: number) => first - second);
              const left = cols[0];
              const right = cols[cols.length - 1];
              const tableTop = Math.max(...group.rows);
              const tableBottom = Math.min(...group.rows);
              const outerPad = lineMaxWidth * 1.3;
              const isInner = (x: number): boolean => x > left + outerPad && x < right - outerPad;

              // The rules of the page count as well: a group does not always keep its own outer rules.
              const rules = [...(group.edges || []), ...(pageGroup?.edges || [])];

              const ruledRows = group.rows.filter(
                (y: number) => getHorizontalRuleCoverage(rules, y, left, right) >= RULE_COVERAGE
              );

              if (ruledRows.length < MIN_RULED_ROWS) {
                return skip('not enough horizontal rules', { ruledRows: ruledRows.length });
              }

              // A vertical rule or a fill band inside the table already defines its columns.
              const hasInnerVerticalRule = rules.some(
                (edge: any) =>
                  isVisibleVector(edge) &&
                  !edge['_isFakeLine'] &&
                  edge.width < lineMaxWidth &&
                  edge.height > lineMaxWidth &&
                  isInner(edge.x + edge.width / 2) &&
                  edge.y < tableTop &&
                  edge.y + edge.height > tableBottom
              );

              if (hasInnerVerticalRule || (group.rectanglesCols || []).some(isInner)) {
                return skip('inner vertical rule or fill band');
              }

              const headerBoundaries = Object.keys(group.headerRows)
                .flatMap((key: string) => key.split('-').map(Number))
                .filter(Number.isFinite);
              const headerBottom = Math.min(...headerBoundaries);

              const bodyBlocks = group.coordinates.filter(
                (block: any) =>
                  !!block?.str?.trim() &&
                  !block.images?.length &&
                  [block.x, block.y, block.width].every(Number.isFinite) &&
                  isHorizontalText(block) &&
                  block.y < headerBottom &&
                  block.y >= tableBottom - lineMaxWidth
              );

              if (bodyBlocks.length < MIN_BODY_BLOCKS) {
                return skip('few body blocks', { bodyBlocks: bodyBlocks.length });
              }

              // The grid is left alone when every column already holds body text.
              const occupiedColumns = new Set<number>(
                bodyBlocks
                  .map((block: any) => getBlockColumnIndex(cols, block.x))
                  .filter((index: number) => index >= 0)
              );

              if (occupiedColumns.size >= cols.length - 1) {
                return skip('columns hold body text', { columns: cols.length - 1 });
              }

              const columns = getTextColumnExtents(bodyBlocks);

              if (columns.length < MIN_COLUMNS) {
                return skip('few text columns', { columns: columns.length });
              }

              const bodyBorders = getColumnBorders(columns, left, right);

              if (bodyBorders.length >= cols.length) {
                return skip('no better columns', { inferred: columns.length });
              }

              // A header cell lying inside one column belongs to it even when it sticks out of the body text of that
              // column (a centred header is wider than its numbers): it moves the border, otherwise the header cell
              // would be cut between two columns. A cell that crosses a border is a span and does not count.
              const HEADER_TOUCH = 1.5;
              const headerTop = Math.max(...headerBoundaries);

              group.coordinates.forEach((block: any) => {
                const isHeaderBlock =
                  !!block?.str?.trim() &&
                  [block.x, block.y, block.width].every(Number.isFinite) &&
                  isHorizontalText(block) &&
                  block.y >= headerBottom &&
                  block.y <= headerTop;

                if (!isHeaderBlock) {
                  return;
                }

                const extent = getBlockHorizontalExtent(block);
                const crossesBorder = bodyBorders
                  .slice(1, -1)
                  .some((border) => extent.left < border - HEADER_TOUCH && extent.right > border + HEADER_TOUCH);

                if (crossesBorder) {
                  return;
                }

                const center = (extent.left + extent.right) / 2;
                const index = bodyBorders.findIndex((border, position) => center >= border && center < bodyBorders[position + 1]);

                if (index >= 0) {
                  columns[index].left = Math.min(columns[index].left, extent.left);
                  columns[index].right = Math.max(columns[index].right, extent.right);
                }
              });

              const isOrdered = columns.every((column, index) => index === 0 || columns[index - 1].right < column.left);
              const borders = isOrdered ? getColumnBorders(columns, left, right) : bodyBorders;

              group.cols = borders;
              group.headerRows = determineHeaderRows({
                coordinates: group.coordinates || [],
                edges: group.edges || [],
                rectangles: group.rectangles || [],
                rows: [...group.rows],
                cols: group.cols,
                lineMaxWidth,
                separatorRows: group.synthesizedRows || [],
              });

              DEBUG_LOG &&
                console.error('[BODY TEXT COLUMNS]', {
                  before: cols.length - 1,
                  after: borders.length - 1,
                  borders: borders.map((value: number) => +value.toFixed(2)),
                });

              return group;
            }


            function createGroup(options) {
              let { edges, rectangles, coordinates, tolerance, assuredRows, assuredCols } = options;

              DEBUG_LOG && console.error('[CREATE GROUP]', { coordinates: coordinates.length, tolerance, assuredRows: assuredRows?.length ?? 0 });

              let groups = [];

              //priority 1
              edges.forEach(item => {
                groups = defineGroups({ item, type: 'edges', axis: ['y', 'x'], tolerance, groups, lineMaxWidth });
              });
              //priority 2
              rectangles.forEach(item => {
                groups = defineGroups({ item, type: 'rectangles', axis: ['y', 'x'], tolerance, groups, lineMaxWidth });
              });
              //priority 3
              coordinates.forEach(item => {
                groups = defineGroups({ item, type: 'coordinates', axis: ['y', 'x'], tolerance, groups, lineMaxWidth });
              });

              groups = groups.reduce((prev, group, groupIndex) => {
                //clarify the boundaries
                group['edgesRows'] = [...new Set(mergeCoordinates(group['edgesRows'], [], { averageMerge: true, threshold: lineMaxWidth }))];
                group['edgesCols'] = [...new Set(mergeCoordinates(group['edgesCols'], [], { averageMerge: true, threshold: lineMaxWidth }))];

                group['rectanglesRows'] = [...new Set(mergeCoordinates(group['rectanglesRows'], group['edgesRows'], { averageMerge: true, threshold: lineMaxWidth }))];
                group['rectanglesCols'] = [...new Set(mergeCoordinates(group['rectanglesCols'], group['edgesCols'], { averageMerge: true, threshold: lineMaxWidth }))];

                group['assuredRows'] = assuredRows || [...new Set(mergeCoordinates([...group['edgesRows'], ...group['rectanglesRows']].sort((a, b) => a - b), group['edgesRows'], { averageMerge: true, threshold: lineMaxWidth }))];
                group['assuredCols'] = assuredCols || [...new Set(mergeCoordinates([...group['edgesCols'], ...group['rectanglesCols']].sort((a, b) => a - b), group['edgesCols'], { averageMerge: true, threshold: lineMaxWidth }))];

                // после объявления assuredRows / assuredCols для группы
                DEBUG_LOG &&
                  tolerance !== Infinity &&
                  console.error('[CREATE ROWS 0: assured]', {
                    edgesRowsMin: Math.min(...(group['edgesRows'] || [])),
                    assuredRowsMin: Math.min(...group['assuredRows']),
                  });

                // A group without vertical lines—the columns found based on alignment act as vertical boundaries
                if (
                  !assuredCols &&
                  !(group['edgesCols'] || []).length &&
                  pageColumnBorders.length &&
                  group['x'] &&
                  group['y']
                ) {
                  const [groupX0, groupX1] = group['x'];
                  const [groupY0, groupY1] = group['y'];

                  const borders = pageColumnBorders
                    .filter((border) => {
                      const span = Math.max(border.yTo - border.yFrom, 1);
                      const overlap = Math.min(border.yTo, groupY1) - Math.max(border.yFrom, groupY0);
                      return (
                        border.x > groupX0 + lineMaxWidth &&
                        border.x < groupX1 - lineMaxWidth &&
                        overlap / span >= 0.6 // The column should mostly fall within this group
                      );
                    })
                    .map((border) => border.x);

                  // Fills or rules already define at least as many interior columns as the text-based guesses.
                  // pageColumnBorders come from the text of the whole page and may belong to a neighbouring table.
                  const interiorAssuredCols = group['assuredCols'].filter(
                    (x: number) => x > groupX0 + lineMaxWidth && x < groupX1 - lineMaxWidth
                  );

                  if (borders.length && interiorAssuredCols.length < borders.length) {
                    group['assuredCols'] = [...new Set([...group['assuredCols'], ...borders])].sort((a: number, b: number) => a - b);
                  }
                }

                let alias = group['alias'] = {};
                group['rows'] = mergeCoordinates([...(group['rows'] || []), ...(group['assuredRows'] || [])].sort((a, b) => a - b), group['assuredRows'], { averageMerge: true, threshold: lineMaxWidth });

                DEBUG_LOG &&
                  tolerance !== Infinity &&
                  console.error('[CREATE ROWS 1: merged]', {
                    rowsMin: Math.min(...group['rows']),
                    rowsCount: group['rows'].length,
                  });

                let handledRows = getHandledGridItems({
                  gridItems: group['rows'] || [],
                  gridItemsType: 'rows',
                  coordinates: group['coordinates'] || [],
                  assuredGridItems: group['assuredRows'] || []
                });
                if (tolerance !== Infinity && !assuredRows) {
                  const fmt = (values: number[] = []) => values.map(v => +v.toFixed(2));
                }
                alias['rows'] = handledRows.alias;
                group['rows'] = handledRows.gridItems;

                DEBUG_LOG &&
                  tolerance !== Infinity &&
                  console.error('[CREATE ROWS 2: handled]', {
                    rowsMin: Math.min(...group['rows']),
                    rowsCount: group['rows'].length,
                  });

                group['paddingSize'] = handledRows.paddingSize;

                //fake edges
                let borderSize = getAverageBorderSize(group.edges || [], lineMaxWidth);
                let rectanglesEdges = uniqueArr(
                  group.rectangles
                    ?.filter(rect => !nestedRectangles.has(rect))
                    .reduce((prev, cur) => {
                      let vectors = createLinesFromRectangle(cur, borderSize);
                      prev.push(...vectors);
                      return prev;
                    }, []) || [],
                  ['x', 'y', 'width', 'height']
                );
                group.rectanglesEdges = rectanglesEdges;

                let increasedCoordinates = JSON.parse(JSON.stringify(coordinates));
                let increasedCoordinatesIndexes = [];

                // Text that lies completely outside a closed rule box is not part of the table.
                // Left in, it creates an extra column (a stray "." right of the right border).
                // increasedCoordinates is built from ALL coordinates passed to createGroup, so it
                // has to be filtered as well, not only group['coordinates'].
                const ruledBox = getRuledBoxExtent(group, lineMaxWidth);

                if (ruledBox) {
                  const isOutsideBox = (block: any) =>
                    block.x >= ruledBox.right || block.x + block.width <= ruledBox.left;

                  const outsideBlocks = (group['coordinates'] || []).filter(isOutsideBox);

                  group['coordinates'] = (group['coordinates'] || []).filter(block => !isOutsideBox(block));
                  increasedCoordinates = increasedCoordinates.filter(block => !isOutsideBox(block));
                }

                // --- REMOVING CAPTION FROM COORDINATES ---
                if (group['coordinates']?.length && group['edges']?.length) {
                  let tableYMin = Math.min(...group['coordinates'].map(c => c.y));
                  let tableYMax = Math.max(...group['coordinates'].map(c => c.y + c.height));

                  group['coordinates'] = group['coordinates'].filter(c => {
                    let isTopEdge = Math.abs(c.y - tableYMin) < 1;
                    let isBottomEdge = Math.abs(c.y + c.height - tableYMax) < 1;

                    // We check the caption logic only at the edges of the table.
                    if (!isTopEdge && !isBottomEdge) return true;

                    // A single block on its own line?
                    let sameRow = group['coordinates'].filter(other =>
                      Math.abs(other.y - c.y) < 0.5 || Math.abs(other.y + other.height - c.y - c.height) < 0.5
                    );
                    if (sameRow.length !== 1) return true;

                    return !isCaptionBlock({
                      block: c,
                      edges: group['edges'],
                      coordinates: group['coordinates'],
                      lineMaxWidth
                    });
                  });
                }
                // --- END ---

                let headerRows = group['headerRows'] = determineHeaderRows({
                  coordinates: group['coordinates'] || [],
                  edges: group['edges'] || [],
                  rectangles: group['rectangles'] || [],
                  rows: group['rows'] || [],
                  cols: group['assuredCols'] || [],
                  lineMaxWidth: lineMaxWidth,
                  customConditionFn: ({
                    textBlock, item, nextItem
                  }) => {
                    //enlarge text blocks to the entire cell
                    if (textBlock.contained && !increasedCoordinatesIndexes.includes(textBlock.index)) {

                      let newTextBlock = increasedCoordinates.find(i => i.index == textBlock.index);
                      Object.assign(newTextBlock, {
                        y: item != newTextBlock.y ? Math.min(newTextBlock.y, item) : newTextBlock.y,
                        height: nextItem - item != newTextBlock.height ? Math.max(newTextBlock.height, nextItem - item) - 1 : newTextBlock.height,
                      });
                      increasedCoordinatesIndexes.push(textBlock.index);
                    }

                    return true;
                  }
                });

                let headerRanges = Object.keys(headerRows);
                let filterFn = (item, index, arr) => {
                  let isHeader = !!headerRanges.some(key => headerRows[key].find(el => el.index == item.index));
                  let isNotLastHeader = headerRanges.slice(1).some(key => headerRows[key].find(el => el.index == item.index));
                  return (isHeader ? !isNotLastHeader : true);//exclude headers with merged cells
                };

                group['cols'] = mergeCoordinates([...(group['cols'] || []), ...(group['assuredCols'] || [])].sort((a, b) => a - b), group['assuredCols'], { averageMerge: true, threshold: lineMaxWidth });
                let handledCols = getHandledGridItems({
                  gridItems: group['cols'],
                  gridItemsType: 'cols',
                  coordinates: increasedCoordinates,
                  filterFn: filterFn,
                  assuredGridItems: group['assuredCols']
                });
                alias['cols'] = handledCols.alias;
                group['cols'] = handledCols.gridItems;
                group['cols'] = restoreFullHeightRuleColumns(group['cols'], group);

                // The width of a ruled table is defined by its rules: column borders outside them
                // (decorations, pictures, backdrops) are not columns of the table
                if (tolerance !== Infinity) {
                  const ruleExtent = getRuleExtent(group, lineMaxWidth);

                  if (ruleExtent) {
                    const margin = 1.5;
                    const before = [...group['cols']];

                    group['cols'] = [...new Set([
                      ruleExtent.left,
                      ...group['cols'].filter(
                        col => col > ruleExtent.left + margin && col < ruleExtent.right - margin
                      ),
                      ruleExtent.right,
                    ])].sort((a, b) => a - b);
                  }
                }

                group['increasedCoordinates'] = increasedCoordinates;
                group['paddingSize'] = handledRows.paddingSize;
                group['borderSize'] = borderSize;

                group['x'] = [
                  Math.min(...group['x'], ...group.cols),
                  Math.max(...group['x'], ...group.cols)
                ];
                group['y'] = [
                  Math.min(...group['y'], ...group.rows),
                  Math.max(...group['y'], ...group.rows)
                ];

                const hasExcludedNestedRectangles = (group['rectangles'] || [])
                  .some(rect => nestedRectangles.has(rect));

                if (headerRanges.length || (tolerance == Infinity) || hasExcludedNestedRectangles) {
                  prev.push(group);
                }

                return prev;
              }, []);

              return groups;
            }

            function getHandledGridItems(options) {
              let {
                gridItems,
                gridItemsType,
                coordinates,
                filterFn,
                assuredGridItems,
              } = options;
              //Removing duplicates and sorting coordinates
              gridItems = [...new Set(JSON.parse(JSON.stringify(gridItems)))].sort((a: any, b: any) => a - b);

              let gridItemsPairs = {};
              let alias = {};
              let paddingBorders = [];
              let paddingSizes: number[] = [];
              let cachedPaddingSize: number | undefined; // undefined means "stale": recomputed on the next read

              const addPaddingSize = (size: number): void => {
                paddingSizes.push(size);
                cachedPaddingSize = undefined;
              };
              let modeTextHeight = findMod(coordinates.map(item => item.height));
              // Rows below the lowest assured border (drawn rule or band edge) have no
              // geometric evidence: typical for a ruled header followed by a body without
              // row lines. They must be split by the text itself instead of being collapsed
              // into one row.
              const lowestAssuredBorder = assuredGridItems.length
                ? Math.min(...assuredGridItems)
                : Infinity;

              const isTextOnlyRegion = (border: number): boolean =>
                gridItemsType === 'rows'
                && assuredGridItems.length > 2
                && border < lowestAssuredBorder - 0.01;
              let coordinatePaddings = coordinates.reduce((prev, cur) => {
                let secondLine = cur[gridItemsType === 'cols' ? 'x' : 'y'];
                let firstLine = gridItems?.[findClosestIndex(gridItems, secondLine, modeTextHeight * 2)];
                let diffTolerance = 0;
                if (Number.isFinite(firstLine)) {
                  let diff = Math.abs(firstLine - secondLine);
                  if (diff > diffTolerance) {
                    prev.push(diff);
                  }
                }
                return prev;
              }, []);

              function findPropertyWithMaxScore(obj) {
                let maxScore = -Infinity;
                let resultProperty = null;

                for (let key in obj) {
                  if (obj.hasOwnProperty(key)) {
                    let [plusPoints, minusPoints] = obj[key];
                    plusPoints = Array.isArray(plusPoints) ? plusPoints.length : plusPoints;
                    minusPoints = Array.isArray(minusPoints) ? minusPoints.length : minusPoints;
                    let totalScore = plusPoints - minusPoints;

                    if (totalScore > maxScore) {
                      maxScore = totalScore;
                      resultProperty = key;
                    }
                  }
                }

                return resultProperty;
              }



              //Basic cycle for processing coordinate pairs
              for (let firstBorderIndex = 0; firstBorderIndex < gridItems.length; firstBorderIndex++) {
                for (let secondBorderIndex = firstBorderIndex + 1; secondBorderIndex < gridItems.length; secondBorderIndex++) {
                  const firstBorder = gridItems[firstBorderIndex];
                  const secondBorder = gridItems[secondBorderIndex];

                  //Skipping incorrect pairs
                  // 0 is a valid coordinate: after the page rotation the lowest table border
                  // sits exactly on y = 0. Only missing / non-numeric borders must stop pairing.
                  if (
                    !Number.isFinite(firstBorder) ||
                    !Number.isFinite(secondBorder) ||
                    firstBorder === secondBorder
                  ) {
                    break;
                  }

                  //Filtering text blocks within a specified range
                  // if null, the current boundaries intersect two text blocks on the same axis
                  let textBlocks = filterBlocks(coordinates || [], {
                    [gridItemsType === 'cols' ? 'x' : 'y']: [firstBorder, secondBorder],
                    withoutOverlap: true,
                    filterFn,
                    strictIntersecting: true
                  })
                  //?.filter(item => ![firstBorder, secondBorder].includes(item[gridItemsType === 'cols' ? 'x' : 'y'])); //BUGFIX;

                  let intersectsNextGridItem = textBlocks.intersectsNextGridItem;//intersection of two text blocks on the same axis

                  let isLastBorder = (secondBorder === gridItems[gridItems.length - 1]);
                  let isAssuredBorder = assuredGridItems.includes(secondBorder);
                  let gridItemsPairsKeys = sortArrayOfObjects(
                    Object.keys(gridItemsPairs),
                    [{ isNumber: true, order: 'asc' }]
                  );
                  let gridItemRangeEnded =
                    (assuredGridItems.length > 2 && !isTextOnlyRegion(secondBorder)
                      ? isAssuredBorder
                      : intersectsNextGridItem)
                    && textBlocks.some(item => item.contained);
                  function updateCycle(secondBorder) {
                    //for optimization, we skip checking the boundaries that go before the current coordinate pair
                    let foundSecondBorderIndex = gridItems.indexOf(secondBorder);
                    foundSecondBorderIndex = foundSecondBorderIndex == -1 ? secondBorderIndex : foundSecondBorderIndex;
                    firstBorderIndex = secondBorderIndex = foundSecondBorderIndex;
                  }

                  function addGridItemsPairs(firstBorder, secondBorder, textBlocks) {
                    gridItemsPairs[firstBorder] = gridItemsPairs[firstBorder] || {};
                    let keys = Object.keys(gridItemsPairs[firstBorder]);
                    let dividedTextBlocks = subdivideTextBlocks(textBlocks, filterFn);
                    let previousTextBlocks = keys[keys.length - 1] ? filterBlocks(coordinates || [], {
                      [gridItemsType === 'cols' ? 'x' : 'y']: [keys[keys.length - 1], secondBorder],
                      withoutOverlap: true,
                      filterFn,
                      strictIntersecting: true
                    }) : textBlocks;

                    let textBlocksIndexes = textBlocks.map((item) => item.index).sort((a, b) => a - b);
                    let dividedTextBlocksIndexes = dividedTextBlocks.flat().sort((a, b) => a - b);
                    let previousTextBlocksIndexes = previousTextBlocks.map((item) => item.index).sort((a, b) => a - b);

                    //let isLastBorder = (secondBorder === gridItems[gridItems.length - 1]);
                    //let isAssuredBorder = assuredGridItems.includes(secondBorder);
                    //let gridItemRangeEnded = (assuredGridItems.length > 2 ? isAssuredBorder : intersectsNextGridItem) && textBlocks.some(item => item.contained);


                    let hasDuplicateCopies = previousTextBlocks.some(item => textBlocks.map(item => JSON.stringify(item)).includes(JSON.stringify(item)));
                    let isLastIterationPadding = (
                      (textBlocksIndexes.toString() == dividedTextBlocksIndexes.toString()) &&//the number of text blocks in the range has not changed since the previous iteration
                      !previousTextBlocksIndexes.length //the grown range segment does not contain text blocks
                    );

                    if (
                      isLastIterationPadding ||
                      (isLastBorder || gridItemRangeEnded)
                    ) {
                      let newSecondBorder;
                      //if(isLastBorder || gridItemRangeEnded){
                      if (isLastIterationPadding || hasDuplicateCopies) {
                        newSecondBorder = +findPropertyWithMaxScore(gridItemsPairs[firstBorder]) || secondBorder;
                      } else {
                        newSecondBorder = secondBorder;
                      }
                      //}

                      gridItemsPairs[firstBorder] = newSecondBorder;
                      updateCycle(newSecondBorder);
                    } else {
                      //Updating coordinate pair with the number of text blocks
                      gridItemsPairs[firstBorder][secondBorder] = gridItemsPairs[firstBorder][secondBorder] || dividedTextBlocks;
                    }
                  }

                  if (textBlocks?.length || gridItemRangeEnded) {
                    if (paddingBorders.includes(firstBorder)) {//process the last padding boundary
                      paddingBorders = paddingBorders.sort((a, b) => a - b);
                      //Calculate distances between paddingBorders
                      let distances = paddingBorders.reduce((prev, cur, index) => {
                        let distance = index == 0 ? 0 : cur - paddingBorders[index - 1];
                        prev.push(distance);
                        return prev;
                      }, []);

                      //Calculate the average of the distances
                      let averageDistance = distances.reduce((prev, cur) => prev + cur, 0) / distances.filter(item => item > 0).length;
                      let maxDistance = (modeTextHeight * 2);

                      // An assured border (a real gap between rule segments) already separates the columns around this empty gap.
                      // Creating "gutter" borders at +/- padding from the neighbouring texts would only make a sliver column.
                      const gapHasAssuredBorder = paddingBorders.some(border => assuredGridItems.includes(border));
                      DEBUG_LOG &&
                        console.error('[PADDING GAP]', { paddingBorders, averageDistance, maxDistance, assured: paddingBorders.filter(b => assuredGridItems.includes(b)) });

                      if (averageDistance > maxDistance && !gapHasAssuredBorder) {//Spaces are too large, boundaries need to be locked in
                        let distancesIndexes = distances.map((item, index) => index);
                        let firstSplitIndex = distances.findIndex(item => item > maxDistance);
                        let secondSplitIndex = distances.findLastIndex(item => item > maxDistance);

                        let firstIndexes = splitByIndex(distancesIndexes, firstSplitIndex == -1 ? 0 : firstSplitIndex, { exclude: true })[0];
                        let secondIndexes = splitByIndex(distancesIndexes, secondSplitIndex == -1 ? distances.length - 1 : secondSplitIndex, { exclude: true })[1];

                        let firstIndex = firstIndexes[1] || firstIndexes[0] || ((firstSplitIndex == 0) || (firstSplitIndex == -1) ? 0 : firstSplitIndex - 1);
                        let secondIndex = secondIndexes[secondIndexes.length - 2] || secondIndexes[secondIndexes.length - 1] || ((secondSplitIndex == paddingBorders.length - 1) || (secondSplitIndex == - 1) ? paddingBorders.length - 1 : secondSplitIndex + 1);

                        let newFirstBorder = paddingBorders[firstIndex]
                        let newSecondBorder = paddingBorders[secondIndex];

                        if (distances[firstIndex + 1] > maxDistance) {
                          let aliasValue = newFirstBorder + getPaddingSize();
                          updateAlias([newFirstBorder], alias, aliasValue);
                        }

                        if ((distances[secondIndex] > maxDistance) && newFirstBorder != newSecondBorder) {
                          let aliasValue = newSecondBorder - getPaddingSize();
                          updateAlias([newSecondBorder], alias, aliasValue);
                        }

                        gridItemsPairs[newFirstBorder] = newSecondBorder;
                        updateCycle(newSecondBorder);
                      } else {
                        const edgeAlias = getEdgeBandAlias(paddingBorders, assuredGridItems, maxDistance);
                        const aliasValue = edgeAlias ?? calculateAliasValue(paddingBorders, assuredGridItems);

                        //let newSecondBorder = paddingBorders[paddingBorders.length - 1];
                        //gridItemsPairs[firstBorder] = newSecondBorder;
                        DEBUG_LOG &&
                          edgeAlias !== null &&
                          console.error('[EDGE BAND ALIAS]', {
                            type: gridItemsType,
                            borders: paddingBorders.map(border => +border.toFixed(3)),
                            aliasValue: +aliasValue.toFixed(3),
                          });

                        updateAlias(paddingBorders, alias, aliasValue);
                      }

                      paddingBorders = [];
                    } else {
                      if (
                        [firstBorder, secondBorder].every(item => { //all boundaries are guaranteed
                          return assuredGridItems.includes(item);
                        })
                      ) {
                        //calculate the alias
                        //if ((gridItemsPairsKeys.length > 1 ? +gridItemsPairs[gridItemsPairsKeys[gridItemsPairsKeys.indexOf(firstBorder + '') - 1]] <= +firstBorder : false)) {
                        if (gridItemsPairsKeys.length > 0) {
                          let keys = Object.keys(gridItemsPairs[firstBorder] || {});
                          if (!isLastBorder && keys.length && !isAssuredBorder) {
                            updateAlias([secondBorder], alias, (+keys[keys.length - 1] + secondBorder) / 2);

                            addPaddingSize(Number(secondBorder) - Number(keys[keys.length - 1]));
                          }
                        }

                        gridItemsPairs[firstBorder] = secondBorder;
                        updateCycle(secondBorder);

                      } else {
                        if (assuredGridItems.includes(secondBorder)) {
                          gridItemsPairs[firstBorder] = secondBorder;
                          updateCycle(secondBorder);
                        } else {
                          addGridItemsPairs(firstBorder, secondBorder, textBlocks);
                        }
                      }
                    }
                  } else {
                    addPaddingBorders(paddingBorders, firstBorder, secondBorder);
                    addPaddingSize(secondBorder - firstBorder);
                  }
                }
              }

              //Updating gridItems based on coordinate and alias pairs
              let gridItemsPairsKeys = sortArrayOfObjects(
                Object.keys(gridItemsPairs),
                [{ isNumber: true, order: 'asc' }]
              );
              gridItems = gridItemsPairsKeys.reduce((prev, cur) => {
                let key = +cur;
                let value = +gridItemsPairs[key];
                if (!prev.includes(value)) {
                  if (!prev.includes(key)) prev.push(key);
                  prev.push(value);
                }
                return prev;
              }, []);

              function getPaddingSize() {
                if (cachedPaddingSize === undefined) {
                  const samples = [...paddingSizes, ...coordinatePaddings];
                  const paddingMode = +findMod(samples);

                  cachedPaddingSize = findAverage(samples.filter(item => item <= paddingMode));
                }

                return cachedPaddingSize;
              }


              const paddingSize = getPaddingSize();

              gridItems = updateGridItems(gridItems, alias, assuredGridItems, paddingSize || null).sort((a: any, b: any) => a - b);

              DEBUG_LOG && console.error('[GRID ITEMS]', { type: gridItemsType, items: gridItems.length, paddingSizes: paddingSizes.length });

              return { gridItems, alias, paddingSize };
            }


            //Function for calculating the value of alias
            function calculateAliasValue(paddingBorders, assuredGridItems) {
              const length = paddingBorders.length;
              let assuredArr = paddingBorders.filter(item => assuredGridItems.includes(item));
              if (assuredArr.length > 0) {
                if (assuredArr.length === 1) {
                  return assuredArr[0];
                } else {
                  paddingBorders = assuredArr;
                }
              }

              if (length % 2 === 0) {
                //If the number of elements is even, return the arithmetic mean
                const sum = paddingBorders.reduce((acc, val) => acc + val, 0);
                return sum / length;
              } else {
                //If the number of elements is odd, return the middle element
                const middleIndex = Math.floor(length / 2);
                return paddingBorders[middleIndex];
              }
            }

            /**
 * An empty band wider than the allowed padding between two assured borders at the very edge of the grid
 * (e.g. the last row of a table and the bottom rule of the frame around it) is not a double line.
 * Averaging the two borders would destroy the border of the last row, so the border that touches
 * the content is kept and the outer one is aliased to it.
 * Returns null when the rule does not apply and the usual alias value has to be used.
 */
            function getEdgeBandAlias(paddingBorders: number[], assuredGridItems: number[], maxDistance: number): number | null {
              const assuredBorders = paddingBorders.filter(border => assuredGridItems.includes(border));

              if (assuredBorders.length < 2) {
                return null;
              }

              const lowest = Math.min(...assuredBorders);
              const highest = Math.max(...assuredBorders);

              if (highest - lowest <= maxDistance) {
                return null;
              }

              const touchesLowEdge = lowest === Math.min(...assuredGridItems);
              const touchesHighEdge = highest === Math.max(...assuredGridItems);

              if (touchesLowEdge === touchesHighEdge) {
                return null;
              }

              return touchesLowEdge ? highest : lowest;
            }

            //Function for updating alias
            function updateAlias(paddingBorders, alias, aliasValue) {
              paddingBorders.forEach(item => {
                if (alias[item] === undefined && Number.isFinite(aliasValue) && item != aliasValue) {
                  alias[item] = aliasValue;
                }
              });
            }

            //Function for adding paddingBorders
            function addPaddingBorders(paddingBorders, firstBorder, secondBorder) {
              [firstBorder, secondBorder].forEach(item => {
                if (!paddingBorders.includes(item)) {
                  paddingBorders.push(item);
                }
              });
            }

            //Function for calculating the number of text blocks
            function subdivideTextBlocks(textBlocks, filterFn) {
              let contained = [];
              let doesNotContained = []
              for (let index = 0; index < textBlocks.length; index++) {
                const textBlock = textBlocks[index];
                if (textBlock.contained && (filterFn ? filterFn(textBlock, index, textBlocks) : true)) {
                  contained.push(textBlock.index);
                } else {
                  doesNotContained.push(textBlock.index);
                }
              }

              return [contained, doesNotContained];
            }

            //Function for updating gridItems
            function updateGridItems(gridItems, alias, assuredGridItems, defaultGap) {
              let aliasKeys = Object.keys(alias).map(item => +item);
              let distanceDifference = aliasKeys.map(item => item - alias[item]);
              let mode = +findMod(distanceDifference);
              defaultGap = aliasKeys.length ? defaultGap ? Math.min(defaultGap, findAverage(aliasKeys)) : findAverage(aliasKeys) : defaultGap || 1;

              gridItems = gridItems.map((item, index, arr) => {
                let currentAlias = alias[item];
                let value;
                let isAssuredBorder = assuredGridItems.includes(item);
                if (currentAlias !== undefined) {
                  value = currentAlias;
                } else {
                  if (!isAssuredBorder) {
                    if (item === arr[0]) {
                      value = mode ? item - mode : item - defaultGap;
                      alias[item] = value;
                    } else if (item === arr[arr.length - 1]) {
                      value = mode ? item + mode : item + defaultGap;
                      alias[item] = value;
                    } else {
                      value = item;
                    }
                  } else {
                    value = item;
                  }
                }
                return value;
              });

              return [...new Set(gridItems)];
            }

            return { tableGroups, pageGroups };
          }



          /**
 * Horizontal extent of a table that is closed by drawn rules: the outermost
 * horizontal rules end exactly on vertical rules at both sides. Returns null
 * for tables that are not closed (borderless, horizontal rules only...), so
 * text beside such a table is never treated as "outside".
 */
          function getRuledBoxExtent(group: any, lineMaxWidth: number): { left: number; right: number } | null {
            const visibleEdges = (group?.edges || []).filter(
              (edge: any) => isVisibleVector(edge) && !edge['_isFakeLine']
            );

            const horizontals = visibleEdges.filter(
              (edge: any) => edge.height < lineMaxWidth && edge.width > lineMaxWidth
            );

            const verticals = visibleEdges.filter(
              (edge: any) => edge.width < lineMaxWidth && edge.height > lineMaxWidth
            );

            if (horizontals.length < 2 || verticals.length < 2) {
              return null;
            }

            const left = Math.min(...horizontals.map((edge: any) => edge.x));
            const right = Math.max(...horizontals.map((edge: any) => edge.x + edge.width));
            const tolerance = 1.5;

            const hasVerticalRuleAt = (x: number) => verticals.some((edge: any) =>
              Math.abs(edge.x - x) <= tolerance
              || Math.abs(edge.x + edge.width - x) <= tolerance
            );

            return hasVerticalRuleAt(left) && hasVerticalRuleAt(right) ? { left, right } : null;
          }

          function constrainGroupToRuledFrame(group: any): any {
            if (!group?.edges?.length || !group?.rows?.length) {
              return group;
            }

            // Reuse previously detected bounds if the group passes through
            // another stage of table-group processing.
            let frameBounds = group.ruledFrameBounds;

            if (!frameBounds) {
              const frame = getRuledBoxExtent(group, lineMaxWidth);

              if (!frame) {
                return group;
              }

              const frameWidth = frame.right - frame.left;

              if (!(frameWidth > 0)) {
                return group;
              }

              const borderSize = group.borderSize || 0.57;
              const lineTolerance = Math.max(
                1.5,
                Math.min(borderSize * 3, 3)
              );

              const horizontalRules = group.edges.filter(
                (edge: any) =>
                  isVisibleVector(edge) &&
                  !edge._isFakeLine &&
                  edge.height < lineMaxWidth &&
                  edge.width > lineMaxWidth
              );

              const clusters: Array<{
                axisY: number;
                rowCoordinates: number[];
                intervals: Array<[number, number]>;
              }> = [];

              for (const edge of horizontalRules) {
                const axisY = edge.y + edge.height / 2;
                const start = Math.max(frame.left, edge.x);
                const end = Math.min(
                  frame.right,
                  edge.x + edge.width
                );

                if (!(end > start)) {
                  continue;
                }

                let cluster = clusters.find(
                  candidate =>
                    Math.abs(candidate.axisY - axisY) <= lineTolerance
                );

                if (!cluster) {
                  cluster = {
                    axisY,
                    rowCoordinates: [],
                    intervals: []
                  };

                  clusters.push(cluster);
                }

                cluster.rowCoordinates.push(edge.y);
                cluster.intervals.push([start, end]);
              }

              function getCoveredWidth(
                intervals: Array<[number, number]>
              ): number {
                const sorted = [...intervals].sort(
                  (a, b) => a[0] - b[0]
                );

                if (!sorted.length) {
                  return 0;
                }

                let covered = 0;
                let [start, end] = sorted[0];

                for (let index = 1; index < sorted.length; index++) {
                  const [nextStart, nextEnd] = sorted[index];

                  if (nextStart <= end) {
                    end = Math.max(end, nextEnd);
                  } else {
                    covered += end - start;
                    start = nextStart;
                    end = nextEnd;
                  }
                }

                return covered + end - start;
              }

              const frameRules = clusters.filter(
                cluster =>
                  getCoveredWidth(cluster.intervals) >=
                  frameWidth * 0.6
              );

              // A closed frame must provide evidence for both its upper
              // and lower boundaries.
              if (frameRules.length < 2) {
                return group;
              }

              function getMedian(values: number[]): number {
                const sorted = [...values].sort((a, b) => a - b);
                return sorted[Math.floor(sorted.length / 2)];
              }

              const ruleRows = frameRules.map(cluster =>
                getMedian(cluster.rowCoordinates)
              );

              const top = Math.max(...ruleRows);
              const bottom = Math.min(...ruleRows);

              if (!(top > bottom)) {
                return group;
              }

              frameBounds = {
                left: frame.left,
                right: frame.right,
                top,
                bottom,
                tolerance: lineTolerance
              };

              group.ruledFrameBounds = frameBounds;
            }

            const { left, right, top, bottom, tolerance } = frameBounds;

            const textBlocks = (group.coordinates || []).filter(
              (block: any) => block?.str?.trim() && Number.isFinite(block.y)
            );

            // Text outside the frame is a caption only if every text band there holds
            // a single block. A band with several blocks is a table row (e.g. a header
            // drawn above the first rule) and must stay in the grid.
            const hasOnlyCaptions = (blocks: any[]): boolean => {
              const bands: any[][] = [];
              [...blocks]
                .sort((a, b) => a.y - b.y)
                .forEach(block => {
                  const band = bands.find(
                    candidate =>
                      Math.abs(candidate[0].y - block.y) <= Math.max((block.height || 0) * 0.5, 1)
                  );
                  if (band) {
                    band.push(block);
                  } else {
                    bands.push([block]);
                  }
                });
              return bands.every(band => band.length === 1);
            };

            const clipTop = hasOnlyCaptions(textBlocks.filter((block: any) => block.y >= top + tolerance));
            const clipBottom = hasOnlyCaptions(
              textBlocks.filter((block: any) => block.y + (block.height || 0) <= bottom - tolerance)
            );
            const upperLimit = clipTop ? top + tolerance : Infinity;
            const lowerLimit = clipBottom ? bottom - tolerance : -Infinity;
            const isInside = (value: number): boolean =>
              Number.isFinite(value) && value >= lowerLimit && value <= upperLimit;

            // Only derived grid geometry is touched. group.coordinates stays intact:
            // text outside the grid is simply not assigned to any cell later on.
            const constrainRows = (values: number[] = [], ensureBounds = false): number[] => {
              const kept = values.filter(isInside).map(value => {
                if (clipTop && Math.abs(value - top) <= tolerance) return top;
                if (clipBottom && Math.abs(value - bottom) <= tolerance) return bottom;
                return value;
              });
              if (ensureBounds) {
                if (clipTop) kept.push(top);
                if (clipBottom) kept.push(bottom);
              }
              return [...new Set(kept)].sort((a, b) => a - b);
            };

            group.rows = constrainRows(group.rows, true);
            group.assuredRows = constrainRows(group.assuredRows);
            group.edgesRows = constrainRows(group.edgesRows);
            group.rectanglesRows = constrainRows(group.rectanglesRows);
            group.synthesizedRows = constrainRows(group.synthesizedRows);
            group.x = [left, right];
            group.y = [Math.min(...group.rows), Math.max(...group.rows)];

            const originalHeaderRows = group.headerRows || {};
            const keptHeaderRows = Object.fromEntries(
              Object.entries(originalHeaderRows).filter(([key]) =>
                key.split('-').map(Number).every(isInside)
              )
            );
            const lostAllHeaders =
              Object.keys(originalHeaderRows).length > 0 && Object.keys(keptHeaderRows).length === 0;

            group.headerRows = lostAllHeaders
              ? determineHeaderRows({
                coordinates: group.coordinates || [],
                edges: group.edges || [],
                rectangles: group.rectangles || [],
                rows: [...group.rows],
                cols: group.cols || [],
                lineMaxWidth,
                separatorRows: group.synthesizedRows
              })
              : keptHeaderRows;

            return group;
          }

          //Function for generating virtual edges
          function generateVirtualEdges(options) {
            let { cols, rows, coordinates, assuredEdges, lineMaxWidth, paddingSize, headerRows, protectedRows = [], leaderBoundaries = [], textRowBands = [], spanningTextBands = [] } = options;
            cols = [...cols].sort((a, b) => a - b);
            rows = [...rows].sort((a, b) => a - b);
            let verticalAssuredEdges = [];
            let horizontalAssuredEdges = [];
            let headerRowsKeys = uniqueArr(Object.keys(headerRows).map(item => item.split('-').map(i => +i)).flat());
            assuredEdges = assuredEdges.filter(edge => {
              let isVisible = hasVectorColor(edge);
              if (isVisible) {
                if ((edge.height < lineMaxWidth) && (edge.width > lineMaxWidth)) {
                  //if (!headerRowsKeys.includes(edge.y)) {//!BUG table.pdf
                  horizontalAssuredEdges.push(edge);
                  //}
                } else if ((edge.width < lineMaxWidth) && (edge.height > lineMaxWidth)) {
                  verticalAssuredEdges.push(edge);
                }
              }
              return isVisible;
            });

            let borderSize = getAverageBorderSize(assuredEdges, lineMaxWidth);

            // For a table with no edges, there is nothing to base the average line thickness on
            if (!Number.isFinite(borderSize)) {
              borderSize = 0.57;
            }
            let deletedEdges = [];

            /**
            * Removes the phantom edge lines of the grid — lines outside the real ones
            * table borders (lines/rectangles) that appeared due to "hanging"
            * text next to the table (footnotes, legends, captions).
            * Such text is completely separated from the nearest real border by a gap,
            * whereas the text of the real cells is adjacent to the borders of its row.
            * We only touch tables with visible horizontal lines: in tables
            * without lines (borderless) the outer rows are formed exclusively by coordinates and are always legitimate.
            */
            function removePhantomBoundaryRows(gridRows) {
              if (!gridRows.length || !horizontalAssuredEdges.length) {
                return gridRows;
              }
              const realYs = [...new Set(horizontalAssuredEdges.map(edge => edge.y))].sort((a, b) => a - b);
              const edgeTolerance = Math.max(lineMaxWidth, borderSize * 2, 1);
              // The text of this cell may slightly extend beyond the border line,  
              // but it does not “float” away from it.  The gap is larger — the size of the tear‑off block.
              const detachTolerance = Math.max(borderSize, 0.5);

              function hasContent(coordinate) {
                return coordinate && (coordinate.str?.trim() || coordinate.imageName);
              }

              function getBox(coordinate) {
                return {
                  top: Math.min(coordinate.y, coordinate.y + coordinate.height),
                  bottom: Math.max(coordinate.y, coordinate.y + coordinate.height),
                };
              }

              function isPhantomRow(rowY, inwardDir) {
                // The bottom line is phantom only if there is no real line behind the table.
                const hasRealEdge = horizontalAssuredEdges.some(
                  edge => Math.abs(edge.y - rowY) <= edgeTolerance
                );
                if (hasRealEdge) {
                  return false;
                }
                // The nearest real boundary inside the table
                const inwardRealYs = realYs.filter(y => inwardDir > 0 ? y > rowY : y < rowY);
                if (!inwardRealYs.length) {
                  return false;
                }
                const nearestRealY = inwardDir > 0 ? Math.min(...inwardRealYs) : Math.max(...inwardRealYs);
                const content = (coordinates || []).filter(hasContent);
                // The content should not protrude beyond the boundaries of the last row of the grid.
                const hasOutsideContent = content.some(coordinate => {
                  const box = getBox(coordinate);
                  return inwardDir > 0 ? box.top < rowY : box.bottom > rowY;
                });
                if (hasOutsideContent) {
                  return false;
                }
                // The entire strip between the phantom line and the real border should 
                // consist only of text, separated from the real border by a gap.
                const bandCoordinates = content.filter(coordinate => {
                  const box = getBox(coordinate);
                  return inwardDir > 0
                    ? (box.bottom > rowY && box.top < nearestRealY)
                    : (box.top < rowY && box.bottom > nearestRealY);
                });
                return bandCoordinates.every(coordinate => {
                  const box = getBox(coordinate);
                  const gap = inwardDir > 0 ? nearestRealY - box.bottom : box.top - nearestRealY;

                  // detachTolerance used to be scaled based on the frame stroke width
                  // (~0.5–1pt)—this only works for groups with absolutely no actual
                  // lines. But as soon as a group contains even one real line
                  // (for example, the line under the header in sales_order.pdf), the normal, completely
                  // normal indentation of the cell’s text from it (here—7pt at a font size of
                  // ~8pt) is much greater than 0.5–1pt and was erroneously considered “detached”
                  // content—which caused the actual header border (and subsequently the bottom
                  // border of the group) were cropped as phantom elements. Compare the gap with
                  // the scale of the text itself (its own height): only a gap
                  // that is several times greater than the line height indicates a real separation,
                  // rather than the typical cell padding next to the border.
                  const contentHeight = Math.max(box.bottom - box.top, 1);
                  const contentAwareTolerance = Math.max(detachTolerance, contentHeight * 2);

                  return gap > contentAwareTolerance; //!BUG in sales_invoice.pdf (false footer) old: return gap > detachTolerance;
                });
              }

              if (gridRows.length < 2) {
                return gridRows;
              }
              const firstRowY = gridRows[0];
              const lastRowY = gridRows[gridRows.length - 1];
              const filtered = gridRows.filter(rowY => {
                if (rowY === firstRowY && isPhantomRow(rowY, +1)) {
                  return false;
                }
                if (rowY === lastRowY && isPhantomRow(rowY, -1)) {
                  return false;
                }
                return true;
              });

              // We don’t allow the grid to degenerate into fewer than two rows.
              return filtered.length >= 2 ? filtered : gridRows;
            }

            rows = removePhantomBoundaryRows(rows);//!BUG sales_order.pdf

            // inside generateVirtualEdges — immediately after removePhantomBoundaryRows(rows)
            // intersectingElements depends ONLY on the textBlock, not on the position in the grid.
            // We calculate it once per coordinate instead of recalculating in each grid cell.
            // Vertical lines that cross the row of a text block. Sides of filled rectangles
            // (fake lines) are not drawn lines: counting them made every row of a table with
            // visible cell fills look "crossed by 3+ lines" and all text-inferred column
            // boundaries were deleted.
            const verticalEdgesIndex = createRangeIndex(verticalAssuredEdges, (v: any) => getBoxRange(v.y, v.height));
            const verticalIntersectorsByCoordinate = coordinates.map(textBlock => {
              const isIntersector = (vector: any): boolean => {
                if (vector['_isFakeLine']) return false; //!BUG wrong column length (background_lines_2.pdf)
                const res: any = checkRectangleRanges(vector, { y: [textBlock.y, textBlock.y + textBlock.height] }, { axis: 'y', strict: true, strictIntersecting: true });
                return res.isContained || (!res.biggestArgument && res.isIntersecting);
              };
              const [from, to] = getBoxRange(textBlock.y, textBlock.height);
              const found = verticalEdgesIndex.query(from, to).map(i => verticalAssuredEdges[i]).filter(isIntersector);
              verifySameResult('vertical intersectors', found, () => verticalAssuredEdges.filter(isIntersector));
              return found;
            });

            const horizontalEdgesIndex = createRangeIndex(horizontalAssuredEdges, (v: any) => getBoxRange(v.x, v.width));
            const horizontalIntersectorsByCoordinate = coordinates.map(textBlock => {
              const isIntersector = (vector: any): boolean => {
                //if (vector['_isFakeLine']) return false;
                const res: any = checkRectangleRanges(vector, { x: [textBlock.x, textBlock.x + textBlock.width] }, { axis: 'x', strict: true, strictIntersecting: true });
                return res.isContained || (!res.biggestArgument && res.isIntersecting);
              };
              const [from, to] = getBoxRange(textBlock.x, textBlock.width);
              const found = horizontalEdgesIndex.query(from, to).map(i => horizontalAssuredEdges[i]).filter(isIntersector);
              verifySameResult('horizontal intersectors', found, () => horizontalAssuredEdges.filter(isIntersector));
              return found;
            });

            let isIntersecting = (rect1, rect2) => {
              return (checkRectangleRanges(rect1, rect2, { axis: ['x', 'y'], strictIntersecting: true }) as Array<any>).every(item => item.isIntersecting);
            }

            let headerCoordinatesIndexes = Object.values(headerRows).flat().map((item: any) => item.index);
            let isHeader = (textBlock) => {
              return headerCoordinatesIndexes.includes(textBlock.index);
            };

            function getGridIndex(grid, coordinate) {
              for (let i = 0; i < grid.length - 1; i++) {
                if (coordinate >= grid[i] && coordinate < grid[i + 1]) {
                  return i;
                }
              }
              return -1;
            }

            function getRelatedAssuredEdge(edge, assuredEdges) {
              let res;
              let toleranceList = [-(borderSize / 2)];

              for (let index = 0; index < toleranceList.length; index++) {
                const tolerance = toleranceList[index];
                res = assuredEdges.find(vector => {
                  let res = (checkRectangleRanges(
                    vector,
                    { x: [edge.x, edge.x + edge.width], y: [edge.y, edge.y + edge.height] },
                    { axis: ['x', 'y'], strict: true, strictIntersecting: true, tolerance }
                  ) as Array<any>).every(res => {
                    return res.isContained || (!res.biggestArgument && res.isIntersecting);
                  });
                  return res;
                });
                if (res) {
                  break;
                }
              }
              let positionTolerance = 0.005;
              if (!res) {
                res = assuredEdges.find(item => {
                  return (getOnePercentOfAbsoluteDifference(edge.x, item.x) <= positionTolerance) &&
                    (getOnePercentOfAbsoluteDifference(edge.y, item.y) <= positionTolerance);
                });
              }

              return res;
            }

            // ---------------------------------------------------------------------
            // Validating a virtual edge with a real line.
            // getRelatedAssuredEdge does not detect hairline lines (lineWidth = 0) or lines
            // whose edges are shifted by ~1pt due to cols/rows averaging. Therefore, we additionally
            // calculate what proportion of the virtual edge is actually covered by the drawn lines.
            // --------- ------------------------------------------------------------
            const REAL_LINE_BACKED_RATIO = 0.85;   // >= 85% of the edge’s length is covered by an actual line
            const REAL_LINE_MARGINAL_RATIO = 0.15; // < 15% – the line merely “touches” the edge with its tip
            const realLineAxisTolerance = Math.max(borderSize * 3, 1.5);

            function measureRealLineCoverage(edge: any, isHorizontal: boolean): number {
              const pool = isHorizontal ? horizontalAssuredEdges : verticalAssuredEdges;

              const edgeStart = isHorizontal ? edge.x : edge.y;
              const edgeLength = isHorizontal ? edge.width : edge.height;
              const edgeEnd = edgeStart + edgeLength;
              const edgeAxis = isHorizontal
                ? edge.y + edge.height / 2
                : edge.x + edge.width / 2;

              if (!(edgeLength > 0)) {
                return 0;
              }

              const intervals: Array<[number, number]> = [];

              for (const candidate of pool) {
                const candidateAxis = isHorizontal
                  ? candidate.y + candidate.height / 2
                  : candidate.x + candidate.width / 2;

                if (Math.abs(candidateAxis - edgeAxis) > realLineAxisTolerance) {
                  continue;
                }

                const candidateStart = isHorizontal ? candidate.x : candidate.y;
                const candidateEnd =
                  candidateStart + (isHorizontal ? candidate.width : candidate.height);

                const from = Math.max(edgeStart, candidateStart);
                const to = Math.min(edgeEnd, candidateEnd);

                if (to > from) {
                  intervals.push([from, to]);
                }
              }

              if (!intervals.length) {
                return 0;
              }

              intervals.sort((a, b) => a[0] - b[0]);

              let covered = 0;
              let [currentFrom, currentTo] = intervals[0];

              for (let index = 1; index < intervals.length; index++) {
                const [from, to] = intervals[index];

                if (from <= currentTo) {
                  currentTo = Math.max(currentTo, to);
                } else {
                  covered += currentTo - currentFrom;
                  currentFrom = from;
                  currentTo = to;
                }
              }
              covered += currentTo - currentFrom;

              return covered / edgeLength;
            }

            function isEdgeBackedByRealLine(
              edge: any,
              relatedAssuredEdge: any,
              isHorizontal: boolean
            ): boolean {
              const coverage = measureRealLineCoverage(edge, isHorizontal);

              // 1. The actual lines cover (almost) the entire edge.
              if (coverage >= REAL_LINE_BACKED_RATIO) {
                return true;
              }

              // 2. The old logic didn't find anything.
              if (!relatedAssuredEdge) {
                return false;
              }

              // 3. The old logic found a “connected” edge. We retain this behavior,
              //    except when a long line merely touches the edge with its tip
              //    (for example, label 46.6..594.4 and column 18.5..47.5 intersected by 0.9pt).
              const edgeLength = isHorizontal ? edge.width : edge.height;
              const relatedLength = isHorizontal
                ? relatedAssuredEdge.width
                : relatedAssuredEdge.height;

              const isMarginalTouch =
                coverage < REAL_LINE_MARGINAL_RATIO && relatedLength >= edgeLength;

              return !isMarginalTouch;
            }

            // ---- Merged cells: virtual vertical edges that no real line backs --------
            // Rows are assigned exactly as extractTableData() does: by text baseline.
            const columnCount = cols.length - 1;
            const MERGE_CROSS_TOLERANCE = Math.max(borderSize * 2, 1);
            const MIN_NEIGHBOUR_COLUMN_COVERAGE = 0.8;
            const ENABLE_EMPTY_NEIGHBOUR_MERGE = true;

            const getColumnIndexByX = (x: number): number => {
              for (let c = 0; c < columnCount; c++) {
                if (x >= cols[c] && x < cols[c + 1]) {
                  return c;
                }
              }

              return -1;
            };

            const getBlockLeft = (block: any): number => {
              return Number(block?.transform?.[4] ?? block?.x);
            }
            const getBlockRight = (block: any): number => {
              return getBlockLeft(block) + Number(block?.width ?? 0);
            };

            // rows are sorted ascending here, so mergeRowInfos[j] is the row
            // between rows[j] (bottom) and rows[j + 1] (top)
            const mergeRowInfos = rows.slice(1).map((topY, index) => {
              const bottomY = rows[index];

              const blocks = coordinates.filter(block => {
                if (!block?.str?.trim()) {
                  return false;
                }

                const baseline = Number(block?.transform?.[5] ?? block?.y);

                return Number.isFinite(baseline)
                  && baseline > bottomY
                  && baseline <= topY;
              });

              const columns = new Set<number>(
                blocks
                  .map(block => getColumnIndexByX(getBlockLeft(block)))
                  .filter(column => column >= 0)
              );

              return { blocks, columns };
            });

            const populatedRows = mergeRowInfos.filter(row => row.blocks.length > 0);

            const columnCoverage = Array.from({ length: columnCount }, (_, column) =>
              populatedRows.length
                ? populatedRows.filter(row => row.columns.has(column)).length
                / populatedRows.length
                : 0
            );

            // ---- Boxed rows: closed by real rules, but no real inner vertical line --------
            const realHorizontalLines = horizontalAssuredEdges.filter(edge => !edge['_isFakeLine']);
            const realVerticalLines = verticalAssuredEdges.filter(edge => !edge['_isFakeLine']);
            const boxTolerance = Math.max(borderSize * 2, 1);
            // Joints: x positions where one segment of a horizontal rule ends and the next one begins,
            // on at least two rules. Tables drawn cell by cell have such joints even without vertical rules.
            const jointXs: number[] = (() => {
              const axes: Array<{ y: number; segments: Array<{ from: number; to: number }> }> = [];
              realHorizontalLines.forEach(edge => {
                const y = edge.y + edge.height / 2;
                let axis = axes.find(candidate => Math.abs(candidate.y - y) <= 1.5);
                if (!axis) {
                  axis = { y, segments: [] };
                  axes.push(axis);
                }
                axis.segments.push({ from: edge.x, to: edge.x + edge.width });
              });

              const clusters: Array<{ x: number; axes: Set<number> }> = [];
              axes.forEach((axis, axisIndex) => {
                const sorted = [...axis.segments].sort((a, b) => a.from - b.from);
                for (let index = 1; index < sorted.length; index++) {
                  if (Math.abs(sorted[index].from - sorted[index - 1].to) > 1) continue;
                  const x = (sorted[index].from + sorted[index - 1].to) / 2;
                  let cluster = clusters.find(candidate => Math.abs(candidate.x - x) <= 1.5);
                  if (!cluster) {
                    cluster = { x, axes: new Set<number>() };
                    clusters.push(cluster);
                  }
                  cluster.axes.add(axisIndex);
                }
              });
              return clusters.filter(cluster => cluster.axes.size >= 2).map(cluster => cluster.x);
            })();
            const headerBottom = headerRowsKeys.length ? Math.min(...headerRowsKeys) : -Infinity;
            const realVerticalXs = realVerticalLines.map((edge: any) => edge.x + edge.width / 2);


            // Share of the interval [from, to] covered by the lines that lie on `axis`
            const getLineCoverage = (
              lines: any[],
              isHorizontal: boolean,
              axis: number,
              from: number,
              to: number
            ): number => {
              const length = to - from;

              if (!(length > 0)) {
                return 0;
              }

              let covered = 0;

              lines.forEach(edge => {
                const center = isHorizontal
                  ? edge.y + edge.height / 2
                  : edge.x + edge.width / 2;

                if (Math.abs(center - axis) > boxTolerance) {
                  return;
                }

                const start = isHorizontal ? edge.x : edge.y;
                const end = start + (isHorizontal ? edge.width : edge.height);

                covered += Math.max(0, Math.min(end, to) - Math.max(start, from));
              });

              return Math.min(1, covered / length);
            };

            const isBoxedRowWithoutInnerLines = (rowIndex: number): boolean => {
              const bottom = rows[rowIndex];
              const top = rows[rowIndex + 1];

              if (!Number.isFinite(bottom) || !Number.isFinite(top) || cols.length < 3) {
                return false;
              }

              const left = cols[0];
              const right = cols[cols.length - 1];

              const isClosed =
                getLineCoverage(realHorizontalLines, true, top, left, right) >= 0.85
                && getLineCoverage(realHorizontalLines, true, bottom, left, right) >= 0.85
                && getLineCoverage(realVerticalLines, false, left, bottom, top) >= 0.8
                && getLineCoverage(realVerticalLines, false, right, bottom, top) >= 0.8;

              if (!isClosed) {
                return false;
              }

              for (let boundary = 1; boundary < cols.length - 1; boundary++) {
                if (getLineCoverage(realVerticalLines, false, cols[boundary], bottom, top) >= 0.25) {
                  return false;
                }
              }

              return true;
            };

            function getVirtualBoundaryMergeReason(
              borderIndex: number,
              rowIndex: number
            ): string | null {
              const row = mergeRowInfos[rowIndex];

              if (!row || !row.blocks.length || borderIndex < 1 || borderIndex > columnCount - 1) {
                return null;
              }

              const x = cols[borderIndex];
              const leftColumn = borderIndex - 1;
              const rightColumn = borderIndex;

              // A block that starts in the right column means two separate cells.
              if (row.columns.has(rightColumn)) {
                return null;
              }

              // 1. Visible text runs across the separator.
              //    block.width already excludes trailing spaces.
              const getVisibleRight = (block: any): number => {
                const left = getBlockLeft(block);
                const rights = (block.chars || [])
                  .filter(
                    (glyph: any) =>
                      glyph &&
                      typeof glyph === 'object' &&
                      typeof glyph.unicode === 'string' &&
                      glyph.unicode.trim() &&
                      Number.isFinite(glyph.x) &&
                      Number.isFinite(glyph.charWidth)
                  )
                  .map((glyph: any) => glyph.x + glyph.charWidth);
                return rights.length ? Math.max(...rights) : left + Number(block.width);
              };

              const crossesBoundary = row.blocks.some((block: any) => {
                const left = getBlockLeft(block);
                const right = getVisibleRight(block);
                return (
                  Number.isFinite(left) &&
                  Number.isFinite(right) &&
                  left < x - MERGE_CROSS_TOLERANCE &&
                  right > x + MERGE_CROSS_TOLERANCE
                );
              });
              if (crossesBoundary) {
                return 'text-crosses-boundary';
              }

              // 2. The row is closed by real rules but has no real inner vertical line:
              //    a column without text of its own is absorbed by its left neighbour.
              if (isBoxedRowWithoutInnerLines(rowIndex)) {
                return 'empty-cell-in-boxed-row';
              }

              // 3. The only empty column of the row is the right neighbour of a
              //    multiline cell, and that column is normally filled in other rows.
              if (!ENABLE_EMPTY_NEIGHBOUR_MERGE) {
                return null;
              }

              const emptyColumns: number[] = [];

              for (let column = 0; column < columnCount; column++) {
                if (!row.columns.has(column)) {
                  emptyColumns.push(column);
                }
              }

              if (emptyColumns.length !== 1 || emptyColumns[0] !== rightColumn) {
                return null;
              }

              const hasMultilineLeftCell = row.blocks.some(block =>
                getColumnIndexByX(getBlockLeft(block)) === leftColumn
                && String(block.str || '').includes('\n')
              );

              return hasMultilineLeftCell
                && columnCoverage[rightColumn] >= MIN_NEIGHBOUR_COLUMN_COVERAGE
                ? 'empty-neighbour-of-multiline-cell'
                : null;
            }

            // Column borders drawn only in some rows (a boxed header over an unboxed body) are still grid borders
            // in the rows split by text lines: only text crossing them may remove them there.
            const gridBorderXs: number[] = verticalAssuredEdges.filter(edge => !edge['_isFakeLine']).map(edge => edge.x);
            const gridBorderTolerance = Math.max(borderSize * 3, 1.5);
            const keepsGridBorder = (x: number, rowBottom: number, rowTop: number): boolean =>
              gridBorderXs.some(borderX => Math.abs(borderX - x) <= gridBorderTolerance) &&
              textRowBands.some(band => rowBottom >= band.bottom - 0.5 && rowTop <= band.top + 0.5);

            // A band closed by rules with running text and no real inner vertical is one cell over the whole width.
            const spanningLeft = Math.min(...cols);
            const spanningRight = Math.max(...cols);
            const spanningTolerance = Math.max(borderSize * 3, 1.5);
            const innerRealVerticals = verticalAssuredEdges.filter(
              edge => !edge['_isFakeLine'] && edge.x > spanningLeft + spanningTolerance && edge.x < spanningRight - spanningTolerance,
            );
            const isSpanningTextRow = (rowBottom: number, rowTop: number): boolean =>
              spanningTextBands.some(band => rowBottom >= band.bottom - 0.5 && rowTop <= band.top + 0.5) &&
              !innerRealVerticals.some(
                edge => Math.min(edge.y + edge.height, rowTop) - Math.max(edge.y, rowBottom) > spanningTolerance,
              );

            const verticalBlockers = coordinates.filter(
              (_, k) => uniqueArr(verticalIntersectorsByCoordinate[k], 'x').length > 2
            );
            let verticalEdges = [];
            for (let i = 0; i < cols.length; i++) {
              // The left and right boundaries of the table are not suppressed
              // (same as isOuterBoundary for the first/last row)
              const isOuterBoundary = (i === 0 || i === cols.length - 1);

              for (let j = 0; j < rows.length - 1; j++) {
                let x = cols[i];
                let nextY = rows[j + 1];
                let y = rows[j];
                let edge = { x: x, y: y, width: borderSize, height: nextY - y };
                let isIntersectingTextBlock = false;

                if (!isOuterBoundary && isSpanningTextRow(y, nextY)) {
                  deletedEdges.push(edge);
                  continue;
                }

                // Does not depend on textBlock; count once per edge
                let relatedAssuredEdge = getRelatedAssuredEdge(edge, verticalAssuredEdges);
                if (relatedAssuredEdge) {
                  if (!edge['strokeColor']) {
                    edge['strokeColor'] = relatedAssuredEdge.strokeColor || relatedAssuredEdge.fillColor;
                    edge['_isFakeLine'] = true;
                  }
                }

                // A joint is a column boundary where the row has text on both sides: a group header
                // that spans several columns has no text beside the joint and stays merged.
                const rowInfo = mergeRowInfos[j];
                let isJointBoundary = false;

                if (!isOuterBoundary && rowInfo && jointXs.some(jointX => Math.abs(jointX - x) <= 2)) {
                  if (rows[j] >= headerBottom - 0.5) {
                    // Header row: both neighbouring columns carry their own labels. A group label that
                    // spans several columns has no text beside the joint and stays merged.
                    isJointBoundary = rowInfo.columns.has(i - 1) && rowInfo.columns.has(i);
                  } else {
                    // Body row: the columns of a group are kept as long as the row has any text inside the
                    // group, so that an empty cell does not turn into a colspan.
                    const leftRule = Math.max(cols[0], ...realVerticalXs.filter((ruleX: number) => ruleX < x - 2));
                    const rightRule = Math.min(
                      cols[cols.length - 1],
                      ...realVerticalXs.filter((ruleX: number) => ruleX > x + 2)
                    );
                    isJointBoundary = isJointBoundary = rowInfo.blocks.some((block: any) => {
                      const left = getBlockLeft(block);
                      const right = getBlockRight(block);

                      const overlapsGroup =
                        left < rightRule + 1 &&
                        right > leftRule - 1;

                      const crossesJoint =
                        left < x - 1 &&
                        right > x + 1;

                      return overlapsGroup && !crossesJoint;
                    });
                  }
                }

                let isProtectedEdge =
                  isOuterBoundary ||
                  isJointBoundary || //! BUG in missing_values.pdf (wrong border-top in cells)
                  isEdgeBackedByRealLine(edge, relatedAssuredEdge, false);

                const mergeReason = isProtectedEdge
                  ? null
                  : getVirtualBoundaryMergeReason(i, j);
                const isSuppressedByMerge = mergeReason !== null;

                if (isSuppressedByMerge) {
                  deletedEdges.push(edge);
                }

                if (!isProtectedEdge && !keepsGridBorder(x, y, nextY)) {
                  for (const textBlock of verticalBlockers) {
                    const edgeOnSameAxis = (
                      checkRectangleRanges(edge, { y: [textBlock.y, textBlock.y + textBlock.height] }, { axis: 'y', strict: true, strictIntersecting: true }) as any
                    ).isIntersecting;
                    if (edgeOnSameAxis) {
                      isIntersectingTextBlock = true;
                      deletedEdges.push(edge);
                      break;
                    }
                  }
                }

                if (!isIntersectingTextBlock && !isSuppressedByMerge) {
                  let newEdge: any = edge;

                  if (!newEdge.used) {
                    newEdge.used = true;
                    verticalEdges.push(newEdge);
                  }
                }
              }
            }

            let sortedRowsForGap = [...rows].sort((a, b) => a - b);
            let rowGapsForSuppression = sortedRowsForGap.slice(1).map((y, i) => y - sortedRowsForGap[i]).filter(g => g > 0);
            let modalRowHeightForSuppression = +findMod(rowGapsForSuppression) || findAverage(rowGapsForSuppression) || 20;
            let yProximityTolerance = modalRowHeightForSuppression * 1.5;
            let leaderProtectedCount = 0;

            const headerBandTop = headerRowsKeys.length ? Math.max(...headerRowsKeys) : Infinity;
            const headerBandBottom = headerRowsKeys.length ? Math.min(...headerRowsKeys) : -Infinity;

            const horizontalBlockers = coordinates
              .map((textBlock, k) => {
                const headerBlock = isHeader(textBlock);
                let intersectingGridItems = uniqueArr(horizontalIntersectorsByCoordinate[k], 'y');

                if (!headerBlock) {
                  intersectingGridItems = intersectingGridItems.filter(
                    item =>
                      !headerRowsKeys.some(key =>
                        (checkRectangleRanges({ y: item.y }, { y: key }, { axis: ['y'], strictIntersecting: true, tolerance: 1 }) as Array<any>).every(
                          res => res.isIntersecting
                        )
                      )
                  );
                }

                return intersectingGridItems.length > 3 ? { textBlock, headerBlock } : null;
              })
              .filter(Boolean) as Array<{ textBlock: any; headerBlock: boolean }>;

            // Текст тела таблицы по колонкам. Нужен, чтобы отличить отдельные строки
            // от одной многострочной ячейки, у которой нет линий между строками.
            const bodyTextBlocks = coordinates.filter(
              (block: any) =>
                block?.str?.trim() &&
                !isHeader(block) &&
                [block.x, block.y, block.width, block.height].every(Number.isFinite)
            );

            const textBlocksByColumn = Array.from(
              { length: cols.length - 1 },
              (_, columnIndex) =>
                bodyTextBlocks.filter(
                  (block: any) =>
                    block.x < cols[columnIndex + 1] - 0.5 &&
                    block.x + block.width > cols[columnIndex] + 0.5
                )
            );

            const CROSSING_MARGIN = Math.max(lineMaxWidth * 0.3, 1);
            let keptBetweenOwnTexts = 0;

            /**
             * Граница строк лежит между двумя отдельными текстами одной колонки:
             * над ней есть свой текст (в строке выше) и под ней есть свой текст
             * (в строке ниже). Две разные ячейки с текстом склеить нельзя.
             *
             * Если какой-то блок проходит через границу (склеенный через \n текст),
             * это одна многострочная ячейка, и правило не применяется.
             */
            const separatesOwnTexts = (rowIndex: number, columnIndex: number): boolean => {
              if (rowIndex <= 0 || rowIndex >= rows.length - 1) {
                return false;
              }

              const boundary = rows[rowIndex];
              const lowerBoundary = rows[rowIndex - 1];
              const upperBoundary = rows[rowIndex + 1];

              let hasTextAbove = false;
              let hasTextBelow = false;

              for (const block of textBlocksByColumn[columnIndex]) {
                const bottom = block.y;
                const top = block.y + block.height;

                if (bottom < boundary - CROSSING_MARGIN && top > boundary + CROSSING_MARGIN) {
                  return false;
                }

                if (bottom >= boundary - CROSSING_MARGIN && bottom < upperBoundary) {
                  hasTextAbove = true;
                } else if (bottom < boundary - CROSSING_MARGIN && bottom > lowerBoundary) {
                  hasTextBelow = true;
                }
              }

              return hasTextAbove && hasTextBelow;
            };

            let horizontalEdges = [];
            for (let i = 0; i < rows.length; i++) {
              for (let j = 0; j < cols.length - 1; j++) {
                let x = cols[j];
                let nextX = cols[j + 1];
                let y = rows[i];
                let edge = { x: x, y: y, width: nextX - x, height: borderSize };
                let isIntersectingTextBlock: any = false;
                let isOuterBoundary = (i === 0 || i === rows.length - 1);

                // A row boundary synthesized from a text gap has no line behind it by
                // definition, so the "text crosses many lines" heuristic must not drop it.
                const isSynthesizedBoundary = protectedRows.some(
                  (y: number) => Math.abs(y - rows[i]) < 0.01
                );


                // Count once per edge
                let relatedAssuredEdge = getRelatedAssuredEdge(edge, horizontalAssuredEdges);
                if (relatedAssuredEdge) {
                  if (!edge['strokeColor']) {
                    edge['strokeColor'] = relatedAssuredEdge.strokeColor || relatedAssuredEdge.fillColor;
                    edge['_isFakeLine'] = true;
                  }
                }

                const isLeaderBoundary = leaderBoundaries.some(boundary => {
                  if (Math.abs(boundary.y - rows[i]) >= 0.01) {
                    return false;
                  }
                  const overlap = Math.min(edge.x + edge.width, boundary.x2) - Math.max(edge.x, boundary.x1);
                  return overlap >= edge.width * 0.5;
                });
                if (isLeaderBoundary) {
                  leaderProtectedCount++;
                }
                let isProtectedEdge =
                  isOuterBoundary ||
                  isSynthesizedBoundary ||
                  isLeaderBoundary ||
                  isEdgeBackedByRealLine(edge, relatedAssuredEdge, true);

                const separatesTexts =
                  !isProtectedEdge &&
                  horizontalBlockers.length > 0 &&
                  separatesOwnTexts(i, j);

                if (separatesTexts) {
                  keptBetweenOwnTexts++;
                }

                if (!isProtectedEdge && !separatesTexts) {
                  for (const { textBlock, headerBlock } of horizontalBlockers) {
                    // A header cell can span several header rows. It says nothing about the borders of the body rows below it.
                    if (headerBlock && !(edge.y <= headerBandTop + lineMaxWidth && edge.y >= headerBandBottom - lineMaxWidth)) {
                      continue;
                    }

                    const edgeOnSameAxis = (
                      checkRectangleRanges(edge, { x: [textBlock.x, textBlock.x + textBlock.width] }, { axis: 'x', strict: true, strictIntersecting: true }) as any
                    ).isIntersecting;
                    if (edgeOnSameAxis) {
                      isIntersectingTextBlock = textBlock;
                      deletedEdges.push(edge);
                      break;
                    }
                  }
                }

                if (!isIntersectingTextBlock) {
                  let newEdge: any = edge;
                  if (!newEdge.used) {
                    newEdge.used = true;
                    horizontalEdges.push(newEdge);
                  }
                }
              }
            }

            let edges = [...verticalEdges, ...horizontalEdges];

            DEBUG_LOG &&
              keptBetweenOwnTexts > 0 &&
              console.error('[H EDGES KEPT BETWEEN OWN TEXTS]', keptBetweenOwnTexts);

            return edges;
          }

          function createLinesFromRectangle(rectangle, borderSize) {
            const { y, x, width, height } = rectangle;
            const color = rectangle.strokeColor || rectangle.fillColor || "rgba(0,0,0,0)";
            const _isFakeLine = true;
            const edges = [
              { x: x, y: y, width: width, height: borderSize, transform: [1, 0, 0, 1, 0, 0], strokeColor: color, _isFakeLine },
              { x: x + width, y: y, width: borderSize, height: height, transform: [1, 0, 0, 1, 0, 0], strokeColor: color, _isFakeLine },
              { x: x, y: y + height, width: width, height: borderSize, transform: [1, 0, 0, 1, 0, 0], strokeColor: color, _isFakeLine },
              { x: x, y: y, width: borderSize, height: height, transform: [1, 0, 0, 1, 0, 0], strokeColor: color, _isFakeLine }
            ];
            return edges;
          }

          //Convergence threshold for border merger
          let threshold = 1;

          // let horizontalEdges = [], verticalEdges = [];
          // edges.sort((a, b) => b.y - a.y).filter(item => isVisibleVector(item)).forEach(edge => {
          //     if ((edge.height < lineMaxWidth) && (edge.width > lineMaxWidth)) {
          //         horizontalEdges.push(edge);
          //     } else if ((edge.width < lineMaxWidth) && (edge.height > lineMaxWidth)) {
          //         verticalEdges.push(edge);
          //     }
          // });

          /*intersections*/
          (() => {
            let watermarksIndexes = [];
            //let array = [];

            const findPreviousRelatedItem = (mainIndex, removedItem) => {
              const removedX = removedItem?.x ?? removedItem?.transform?.[4] ?? 0;
              const removedY = removedItem?.y ?? removedItem?.transform?.[5] ?? 0;
              const removedHeight = Math.abs(
                removedItem?.height || removedItem?.transform?.[3] || 0
              );

              const removedLeft = removedX;
              const removedRight = removedX + Math.abs(removedItem?.width || 0);

              let iterationLimit = 5;
              for (
                let index = mainIndex - 1;
                index >= Math.max(0, mainIndex - iterationLimit);
                index--
              ) {
                if (watermarksIndexes.includes(index)) {
                  continue;
                }

                const candidate = tableContentItems[index];

                if (!candidate) {//isEmptyCoordinate(candidate)
                  continue;
                }

                let isEmptyRemoved = isEmptyCoordinate(removedItem);

                if (isEmptyRemoved ? false : !isSameFont(candidate, removedItem)) {
                  continue;
                }

                const candidateY =
                  candidate?.y ?? candidate?.transform?.[5] ?? 0;

                const candidateHeight = Math.abs(
                  candidate?.height || candidate?.transform?.[3] || 0
                );

                const candidateLeft =
                  candidate?.x ?? candidate?.transform?.[4] ?? 0;

                const candidateRight =
                  candidateLeft + Math.abs(candidate?.width || 0);

                const sameY =
                  Math.abs(candidateY - removedY) <= 0.5;

                let toleranceTypes = {
                  empty: [4, 0.3],
                  fill: [0.5, 0.05],
                };

                let tolerance = isEmptyRemoved ? toleranceTypes['empty'] : toleranceTypes['fill'];

                const similarHeight =
                  removedHeight > 0 &&
                  candidateHeight > 0 &&
                  (
                    Math.abs(candidateHeight - removedHeight) < tolerance[0] ||
                    (Math.abs(candidateHeight - removedHeight) / Math.max(candidateHeight, removedHeight)) < tolerance[1]
                  );

                if (!similarHeight) {
                  continue;
                }

                const xTolerance = Math.max(0.5, removedHeight * 0.1);

                const touchesX =
                  Math.abs(candidateRight - removedLeft) <= xTolerance ||
                  Math.abs(removedRight - candidateLeft) <= xTolerance;

                if (touchesX && sameY) {
                  return candidate;
                }
                return candidate;
              }

              return null;
            };

            let getObj = (obj) => {
              return Object.assign({}, obj, (() => {
                let [a, b, c, d, x, y] = obj.transform;

                x = obj.x || x;
                y = obj.y || y;

                return { x, y };
              })());
            };

            const getYRange = (obj: any): [number, number] | null => {
              const y = obj.y || obj.transform?.[5];
              return getCheckedRange(obj.y || obj.transform?.[5], obj.height);
            };

            const visibleEdges = [...(edges || []), ...(rectanglesEdges || [])].filter(item => isVisibleVector(item));
            const itemsIndex = createRangeIndex(tableContentItems, getYRange);
            const edgesIndex = createRangeIndex(visibleEdges, getYRange);
            const watermarkReasons = new Map<number, any>();
            for (let mainIndex = 0; mainIndex < tableContentItems.length; mainIndex++) {
              const item = tableContentItems[mainIndex];
              const itemBox = getObj(item);
              const yRange = getYRange(item);

              // Flip to true to get the previous behaviour back (compare HTML on the regression set).
              const LEGACY_ZERO_NEIGHBOURS = false;

              // checkRectangleRanges reads a start of 0 (or NaN) as "unbounded": such a block overlaps everything.
              // For the block being tested that is kept as before (page footers at y = 0 are removed by it: m27.pdf).
              // As somebody else's NEIGHBOUR it is meaningless: it is an item on the page edge (tested on its own)
              // or a block that never got a real position (fabre-prices.pdf: two blocks at 0,0 made every cell a watermark).
              const hasNoRealPosition = (block: any): boolean => {
                const box = getObj(block);
                return !box.x || !box.y;
              };

              const isNeighbour = (index: number): boolean => {
                if (index === mainIndex) return false;
                const cur = tableContentItems[index];
                // An image never turns text into a watermark: text drawn over pictures
                // (a starry background, a logo behind a table) is ordinary content.
                // A watermark IMAGE is still removed: it is checked as `item` itself
                // (it intersects many text items).
                if (cur?.imageName && !item?.imageName) return false;
                if (!LEGACY_ZERO_NEIGHBOURS && hasNoRealPosition(cur)) return false;
                return (
                  checkRectangleRanges(getObj(cur), itemBox, { strict: true, strictIntersecting: true, axis: ['x', 'y'] }) as Array<any>
                ).every(res => res.inRange);
              };

              const neighbourCandidates = yRange ? itemsIndex.query(yRange[0], yRange[1]) : tableContentItems.map((_, i) => i);
              const intersectionsIndexes = neighbourCandidates.filter(isNeighbour);//!BUG in m27.pdf (wrong header)

              // const intersectionsIndexes = tableContentItems.reduce(//!BUG in fabre-prices.pdf (no table)
              //   (prev, cur, index) => {
              //     if (isNeighbour(index)) {
              //       prev.push(index);
              //     }
              //     return prev;
              //   },
              //   []
              // );
              if (DEBUG_LOG) {
                const trueBox = (obj: any) => {
                  const geometry = getObj(obj);
                  return { x: [geometry.x, geometry.x + (geometry.width || 0)], y: [geometry.y, geometry.y + (geometry.height || 0)] };
                };
                const realNeighbours = tableContentItems.map((_, i) => i).filter(index => {
                  if (index === mainIndex) return false;
                  const cur = tableContentItems[index];
                  if (cur?.imageName && !item?.imageName) return false;
                  return (
                    checkRectangleRanges(trueBox(cur), trueBox(item), { strict: true, strictIntersecting: true, axis: ['x', 'y'] }) as any[]
                  ).every(res => res.inRange);
                });
                const flagged = (indexes: number[]) =>
                  indexes.length > 1 && !isOverlayOnSameTextLine(item, indexes.map(i => tableContentItems[i]));

                if (flagged(intersectionsIndexes) !== flagged(realNeighbours)) {
                  console.error('[WATERMARK ONLY BECAUSE OF 0]', {
                    str: item.str,
                    x: itemBox.x,
                    y: itemBox.y,
                    viaQuirk: intersectionsIndexes.map(i => tableContentItems[i].str),
                    viaRealGeometry: realNeighbours.map(i => tableContentItems[i].str)
                  });
                }
              }
              verifySameResult('intersections', intersectionsIndexes, () => tableContentItems.map((_, i) => i).filter(isNeighbour));

              if (
                intersectionsIndexes.length > 1 &&
                !isOverlayOnSameTextLine(item, intersectionsIndexes.map(index => tableContentItems[index]))
              ) {
                if (!watermarksIndexes.includes(mainIndex)) {
                  watermarkReasons.set(mainIndex, {
                    reason: 'overlaps neighbours',
                    neighbours: intersectionsIndexes.map((index: number) => tableContentItems[index].str),
                  });
                  watermarksIndexes.push(mainIndex);
                }
              }

              const touchesVisibleEdge = (): boolean => {
                const touches = (edge: any) =>
                  (
                    checkRectangleRanges(getObj(edge), itemBox, {
                      strict: true,
                      strictIntersecting: false,
                      axis: ['x', 'y'],
                      tolerance: -Math.min(edge.width, edge.height)
                    }) as Array<any>
                  ).every(res => res.inRange);
                const candidates = yRange ? edgesIndex.query(yRange[0], yRange[1]).map(i => visibleEdges[i]) : visibleEdges;
                return candidates.some(touches);
              };

              const isWatermark = (isEmptyCoordinate(item) && touchesVisibleEdge()) || (item?.str == ' ' && item.hasEOT);
              if (isWatermark) {
                let removedItem = tableContentItems[mainIndex];

                let previousRelatedItem = findPreviousRelatedItem(
                  mainIndex,
                  removedItem
                );

                if (previousRelatedItem) {
                  previousRelatedItem['hasEOT'] =
                    previousRelatedItem['hasEOT'] || removedItem['hasEOT'];

                  updateChars({
                    item: previousRelatedItem,
                    lineBreakNeeded:
                      previousRelatedItem['hasEOT']
                        ? false
                        : isEmptyCoordinate(removedItem)
                          ? removedItem['hasEOL']
                          : false,
                    spaceNeeded: false
                  });
                }

                if (!watermarksIndexes.includes(mainIndex)) {
                  watermarkReasons.set(mainIndex, { reason: 'empty item on a line, or a lone space' });
                  watermarksIndexes.push(mainIndex);
                }
              }
            }

            // DEBUG_LOG && console.error('[WATERMARK REMOVED]', watermarksIndexes.map(index => ({
            //   str: tableContentItems[index]?.str,
            //   y: tableContentItems[index]?.transform?.[5],
            //   intersects: (array.find(entry => entry.index === index)?.intersectionsIndexes || [])
            //     .map(other => ({
            //       str: tableContentItems[other]?.str,
            //       image: tableContentItems[other]?.imageName,
            //     })),
            // })));
            if (DEBUG_LOG) {
              watermarksIndexes.forEach((index: number) => {
                const removed = tableContentItems[index];

                console.error('[WATERMARK REMOVED]', {
                  str: removed?.str,
                  x: removed?.transform?.[4],
                  y: removed?.transform?.[5],
                  width: removed?.width,
                  ...(watermarkReasons.get(index) || { reason: 'marked earlier' }),
                });
              });
            }
            removeByIndexes(tableContentItems, watermarksIndexes);
          })();

          /*FOR DEBUGGING
          function getContent(n){
              return [tableContentItemsOrig[n], tableContentItemsNew[n]];
          }
          tableContentItemsNew.reduce((prev, cur, n)=>{
              if((tableContentItemsNew[n].hasEOL != tableContentItemsOrig[n].hasEOL) || (tableContentItemsNew[n].hasEOT != tableContentItemsOrig[n].hasEOT)){
                  prev.push([n,...getContent(n)])
              }
              return prev
          },[])
          */
          traceText('D: after watermark');

          //Extracting text coordinates
          tableContentItems = removeOverlaidDuplicateItems(tableContentItems);
          traceText('E: after removeOverlaid');
          let coordinates = extractCoordinates(tableContentItems);

          // Nested decoration rectangles: fully contained in another visible rectangle
          // of the same fill color. They keep the group spatially united but must not
          // contribute their borders to the table grid (rows/cols/rectanglesEdges).
          const nestedRectangles = new Set<any>();
          {
            const visibleFillRects = rectangles.filter(r => isVisibleVector(r) && r.fillColor);
            for (const inner of visibleFillRects) {
              const isNested = visibleFillRects.some(outer =>
                outer !== inner && isSameFillColor(outer, inner) && isStrictlyContained(outer, inner)
              );
              if (isNested) {
                nestedRectangles.add(inner);
              }
            }
          }

          if (debugTrace) {
            // These are copies made before grouping and before replacing the edges with virtual edges.
            debugTrace.items = tableContentItems.map((item: any) => item ? ({
              ...item,
              transform: item.transform ? Array.from(item.transform) : item.transform,
              __pdfTraceOpIndexes: item.__pdfTraceOpIndexes
                ? Array.from(item.__pdfTraceOpIndexes)
                : item.__pdfTraceOpIndexes,
            }) : item);

            debugTrace.edges = edges.map((edge: any) => ({ ...edge }));
            debugTrace.rectangles = rectangles.map((rect: any) => ({ ...rect }));
          }

          //Defining cell boundaries
          let { tableGroups, pageGroups } = getGroups();

          if (debugTrace) {
            debugTrace.tableGroups = tableGroups;
            debugTrace.pageGroups = pageGroups;
            debugTrace.cleanupRoots.push(tableGroups, pageGroups);
          }

          for (let tableIndex = 0; tableIndex < tableGroups.length; tableIndex++) {
            let tableGroup = tableGroups[tableIndex];

            // Generation of virtual boundaries with merging of close boundaries
            let virtualEdges = generateVirtualEdges({
              rows: tableGroup.rows,//[...new Set([...pageRows, ...tableGroup.rows])].sort((a, b) => a - b),
              cols: tableGroup.cols,//[...new Set([...pageCols, ...tableGroup.cols])].sort((a, b) => a - b),
              coordinates: tableGroup.coordinates, //tableGroup.increasedCoordinates
              assuredEdges: (() => {
                let visibleEdges = [...(tableGroup?.edges || []), ...(tableGroup.rectanglesEdges || [])].filter(item => isVisibleVector(item));
                return visibleEdges;
              })(),
              lineMaxWidth,
              paddingSize: tableGroup.paddingSize,
              headerRows: tableGroup.headerRows,
              protectedRows: [...(tableGroup.synthesizedRows || []), ...(tableGroup.fullWidthRuleRows || [])],
              leaderBoundaries: tableGroup.leaderBoundaries || [],
              textRowBands: tableGroup.textRowBands || [],
              spanningTextBands: tableGroup.spanningTextBands || [],
              //threshold
            });

            //overwrite the default boundaries
            edges = virtualEdges;

            // Detection and protection against non-numeric edges
            const badVirtualEdges = virtualEdges.filter(
              edge => ![edge.x, edge.y, edge.width, edge.height].every(Number.isFinite)
            );

            edges = virtualEdges.filter(
              edge => [edge.x, edge.y, edge.width, edge.height].every(Number.isFinite)
            );

            // merge rectangle to verticle lines and horizon lines
            let edges1 = JSON.parse(JSON.stringify(edges));
            let edges2 = JSON.parse(JSON.stringify(edges));
            edges1 = edges1.sort(function (a, b) { return (a.x - b.x) || (a.y - b.y); });
            edges2 = edges2.sort(function (a, b) { return (a.y - b.y) || (a.x - b.x); });

            // get verticle lines
            current = Object.assign(current, {
              x: null,
              y: null,
              height: 0
            })

            var verticles = [];
            var horizons = [];
            var lines = [];

            var linesAddVerticle = function (lines, top, bottom) {
              var hit = false;
              for (var i = 0; i < lines.length; i++) {
                if (lines[i].bottom < top || lines[i].top > bottom) { continue; }
                hit = true;
                top = Math.min(lines[i].top, top);
                bottom = Math.max(lines[i].bottom, bottom);
                lines.splice(i, 1);
                i--;
              }
              if (!hit) { lines.push({ top: top, bottom: bottom }); }
              else { lines.push({ top: top, bottom: bottom }); }
              return lines;
            };

            var linesAddHorizon = function (lines, left, right) {
              var hit = false;
              for (var i = 0; i < lines.length; i++) {
                if (lines[i].right < left || lines[i].left > right) { continue; }
                hit = true;
                left = Math.min(lines[i].left, left);
                right = Math.max(lines[i].right, right);
                lines.splice(i, 1);
                i--;
              }
              if (!hit) { lines.push({ left: left, right: right }); }
              else { lines.push({ left: left, right: right }); }
              return lines;
            };

            var verticlesMap = {};
            for (const edge of edges1) {
              if (edge.width > lineMaxWidth) continue;
              let bestX = null;
              let minDist = Infinity;
              for (const vx of Object.keys(verticlesMap)) {
                let dist = Math.abs(+vx - edge.x);
                if (dist < minDist) { minDist = dist; bestX = vx; }
              }
              if (!bestX || minDist > lineMaxWidth) {
                bestX = edge.x;
                verticlesMap[bestX] = [];
              }
              verticlesMap[bestX] = linesAddVerticle(verticlesMap[bestX], edge.y, edge.y + edge.height);
            }
            verticles = Object.keys(verticlesMap).map(vx => ({ x: +vx, lines: verticlesMap[vx] })).sort((a, b) => a.x - b.x);

            var horizonsMap = {};
            for (const edge of edges2) {
              if (edge.height > lineMaxWidth) continue;
              let bestY = null;
              let minDist = Infinity;
              for (const hy of Object.keys(horizonsMap)) {
                let dist = Math.abs(+hy - edge.y);
                if (dist < minDist) { minDist = dist; bestY = hy; }
              }
              if (!bestY || minDist > lineMaxWidth) {
                bestY = edge.y;
                horizonsMap[bestY] = [];
              }
              horizonsMap[bestY] = linesAddHorizon(horizonsMap[bestY], edge.x, edge.x + edge.width);
            }
            horizons = Object.keys(horizonsMap).map(hy => ({ y: +hy, lines: horizonsMap[hy] })).sort((a, b) => b.y - a.y);

            if (verticles.length === 0 || horizons.length === 0) {
              return {};
            }
            horizons.push({ y: current['y'], lines: lines });

            function areCellsAdjacent(cell1, cell2) {
              const [row1, col1] = cell1;
              const [row2, col2] = cell2;
              let h, v;
              // Check if the cells are identical
              if (col1 === col2 && row1 === row2) {
                h = true;
                v = true;
              }
              // Check if the cells are horizontally or vertically adjacent
              if (Math.abs(row1 - row2) === 1 && col1 === col2) {
                h = true;
              }
              if (Math.abs(col1 - col2) === 1 && row1 === row2) {
                v = true;
              }
              // Check if the cells are diagonally adjacent to each other
              // if (Math.abs(row1 - row2) === 1 && Math.abs(col1 - col2) === 1) {
              //     return true;
              // }

              return [h, v];
            }

            // A header label that stands in a lower header row, while the cells above it are empty and no
            // rule separates them in this column, belongs to one cell spanning the header rows
            // ("Indicators", "Offense charged").
            function inferHeaderRowSpans(options: {
              tableGroup: any;
              verticles: any[];
              horizons: any[];
              merges: Record<string, any>;
              mergeAlias: Record<string, string>;
              lineMaxWidth: number;
            }) {
              const { tableGroup, verticles, horizons, merges, mergeAlias, lineMaxWidth } = options;
              const rowsCount = horizons.length - 1;
              const colsCount = verticles.length - 1;
              if (!tableGroup?.headerRows || rowsCount < 2 || colsCount < 1) {
                return;
              }

              // Number of header rows at the top of the table (the same chain as topHeaderRowCount).
              const ranges = Object.keys(tableGroup.headerRows)
                .map(key => key.split('-').map(Number))
                .filter(range => range.length === 2 && range.every(Number.isFinite))
                .map(([first, second]) => ({ top: Math.max(first, second), bottom: Math.min(first, second) }))
                .sort((a, b) => b.top - a.top);
              let chainEdge = horizons[0].y;
              let headerRowCount = 0;
              for (const range of ranges) {
                if (Math.abs(range.top - chainEdge) > lineMaxWidth) break;
                chainEdge = range.bottom;
                headerRowCount++;
              }
              headerRowCount = Math.min(headerRowCount, rowsCount);
              if (headerRowCount < 2) {
                return;
              }

              const findColumn = (x: number): number => {
                for (let col = 0; col < colsCount; col++) {
                  if (x >= verticles[col].x && x < verticles[col + 1].x) return col;
                }
                return -1;
              };
              const findRow = (y: number): number => {
                for (let row = 0; row < rowsCount; row++) {
                  if (y <= horizons[row].y && y > horizons[row + 1].y) return row;
                }
                return -1;
              };

              const occupied = new Set<string>();
              (tableGroup.coordinates || []).forEach((block: any) => {
                if (!block?.str?.trim()) return;
                const row = findRow(Number(block?.transform?.[5] ?? block.y));
                const col = findColumn(Number(block?.transform?.[4] ?? block.x));
                if (row >= 0 && col >= 0) occupied.add(`${row}-${col}`);
              });

              const realRules = (tableGroup.edges || []).filter(
                (edge: any) =>
                  isVisibleVector(edge) &&
                  !edge['_isFakeLine'] &&
                  edge.height < lineMaxWidth &&
                  edge.width > lineMaxWidth
              );
              const hasRuleAt = (y: number, col: number): boolean => {
                const left = verticles[col].x;
                const right = verticles[col + 1].x;
                let covered = 0;
                realRules.forEach((edge: any) => {
                  if (Math.abs(edge.y + edge.height / 2 - y) > Math.max(lineMaxWidth * 0.5, 1.5)) return;
                  covered += Math.max(0, Math.min(edge.x + edge.width, right) - Math.max(edge.x, left));
                });
                return covered >= (right - left) * 0.5;
              };

              const rulePositionTolerance = Math.max(lineMaxWidth * 0.5, 1.5);
              const tableLeft = verticles[0].x;
              const tableRight = verticles[colsCount].x;
              const tableWidth = Math.max(tableRight - tableLeft, 1);
              const boundaryCoverageCache = new Map<number, number>();

              // Share of the table width covered by real rules on the boundary above `row`.
              // It is the same for every column, so it is computed once per boundary, not once per column.
              const getBoundaryCoverage = (row: number): number => {
                let coverage = boundaryCoverageCache.get(row);
                if (coverage === undefined) {
                  const y = horizons[row].y;
                  let covered = 0;
                  realRules.forEach((edge: any) => {
                    if (Math.abs(edge.y + edge.height / 2 - y) <= rulePositionTolerance) {
                      covered += Math.max(0, Math.min(edge.x + edge.width, tableRight) - Math.max(edge.x, tableLeft));
                    }
                  });
                  coverage = covered / tableWidth;
                  boundaryCoverageCache.set(row, coverage);
                }
                return coverage;
              };

              // One merged cell of a single column, rows firstRow..lastRow.
              const mergeColumnCells = (col: number, firstRow: number, lastRow: number): void => {
                const rootKey = `${firstRow}-${col}`;
                const arr: string[] = [];
                for (let row = firstRow; row <= lastRow; row++) {
                  arr.push(`${row}-${col}`);
                }
                merges[rootKey] = { row: firstRow, col, arr, widthArr: [rootKey], heightArr: arr, width: 1, height: lastRow - firstRow + 1 };
                arr.forEach(cellKey => {
                  if (cellKey !== rootKey) {
                    mergeAlias[cellKey] = rootKey;
                  }
                });
              };

              for (let col = 0; col < colsCount; col++) {
                let textRow = -1;
                for (let row = 0; row < headerRowCount; row++) {
                  if (occupied.has(`${row}-${col}`)) {
                    textRow = row;
                    break;
                  }
                }

                if (textRow >= 1) {
                  // The text sits below empty header cells: the cell grows upwards
                  // The rows above the label must be free and not separated from it by a rule.
                  let free = true;
                  for (let row = 0; row <= textRow && free; row++) {
                    const key = `${row}-${col}`;
                    if (merges[key] || mergeAlias[key]) free = false;
                    if (row > 0 && hasRuleAt(horizons[row].y, col)) free = false;
                  }
                  if (free) {
                    mergeColumnCells(col, 0, textRow);
                    DEBUG_LOG && console.error('[HEADER ROW SPAN]', { col, rows: textRow + 1 });
                  }
                } else if (textRow === 0) {
                  // Text in two header rows and no rule between them under this column
                  // (e.g. "Total Plan &" / "Non-Plan"): one cell written on two lines.
                  for (let row = 0; row < headerRowCount - 1; row++) {
                    const upperKey = `${row}-${col}`;
                    const lowerKey = `${row + 1}-${col}`;
                    if (!occupied.has(upperKey) || !occupied.has(lowerKey)) continue;
                    if (merges[upperKey] || mergeAlias[upperKey] || merges[lowerKey] || mergeAlias[lowerKey]) continue;
                    // cheap cached check first: a boundary without rules gives nothing to compare with
                    if (getBoundaryCoverage(row + 1) < 0.3 || hasRuleAt(horizons[row + 1].y, col)) continue;

                    mergeColumnCells(col, row, row + 1);
                    DEBUG_LOG && console.error('[HEADER ROW SPAN: MISSING RULE]', { col, row });
                  }
                } else if (col === 0 && headerRowCount >= 2) {
                  // The empty top-left corner of a multi-row header spans all its rows when no rule divides them.
                  let free = true;

                  for (let row = 0; row < headerRowCount && free; row++) {
                    const key = `${row}-${col}`;

                    if (merges[key] || mergeAlias[key]) {
                      free = false;
                    }

                    if (row > 0 && hasRuleAt(horizons[row].y, col)) {
                      free = false;
                    }
                  }

                  if (free) {
                    mergeColumnCells(col, 0, headerRowCount - 1);
                    DEBUG_LOG && console.error('[HEADER CORNER SPAN]', { rows: headerRowCount });
                  }
                }
              }


            }

            /**
 * Spanning header cells ("Revenue" over two sub-columns, "States-A" over two header rows) are
 * normally recovered from the grid lines. When the lines survive, the cells stay unmerged and an
 * empty cell remains next to the text. This step derives the spans from the text itself and
 * only touches cells that the matrix left unmerged.
 *   colspan: the VISIBLE text crosses a column boundary and the cells it covers are empty
 *            and not separated by a real vertical rule;
 *   rowspan: the cell below a header cell is empty and no real horizontal rule separates them.
 */
            function inferHeaderSpansFromText(options: {
              tableGroup: any;
              verticles: any[];
              horizons: any[];
              merges: Record<string, any>;
              mergeAlias: Record<string, string>;
              lineMaxWidth: number;
            }): void {
              const { tableGroup, verticles, horizons, merges, mergeAlias, lineMaxWidth } = options;
              const rowsCount = horizons.length - 1;
              const colsCount = verticles.length - 1;

              if (!tableGroup?.headerRows || rowsCount < 2 || colsCount < 2) {
                return;
              }

              const minRuleThickness = 3;
              const tolerance = 1.5;
              const tableWidth = verticles[colsCount].x - verticles[0].x;

              const isNumericLike = (text: string) =>
                /^[-+]?\d{1,3}(?:[,\s]\d{3})+(?:.\d+)?$|^[-+]?\d+[.,]\d+$/.test(text.trim());
              const isDataRow = (blocks: any[]) => {
                const texts = (blocks || []).map((b: any) => String(b?.str || '').trim()).filter(Boolean);
                return texts.length > 0 && texts.filter(isNumericLike).length * 2 > texts.length;
              };

              const ranges = Object.keys(tableGroup.headerRows)
                .map((key) => {
                  const match = /^(-?\d+(?:\.\d+)?)-(-?\d+(?:\.\d+)?)$/.exec(key);
                  if (!match) return null;
                  const first = Number(match[1]);
                  const second = Number(match[2]);
                  return {
                    top: Math.max(first, second),
                    bottom: Math.min(first, second),
                    blocks: tableGroup.headerRows[key],
                  };
                })
                .filter(Boolean)
                .sort((a: any, b: any) => b.top - a.top);

              if (!ranges.length) {
                //no parseable ranges
                return;
              }

              // The anchor of the chain is the top of the FIRST range, not horizons[0].y:
              // headerRows could have been calculated based on a grid different from the final one (trim passes,
              // removeFillPadColumns), so horizons[0] does not necessarily coincide with the top of the header.
              const firstTop = ranges[0].top;
              let chainEdge = firstTop;
              let rangeCount = 0;
              for (const range of ranges as any[]) {
                if (isDataRow(range.blocks)) break;
                if (rangeCount > 0 && Math.abs(range.top - chainEdge) > lineMaxWidth) break;
                chainEdge = range.bottom;
                rangeCount++;
              }
              if (!rangeCount) {
                //all leading ranges look like data rows
                return;
              }

              // Number of header rows—based on the geometry: grid lines intersecting [chainEdge, firstTop].
              const headerRowCount = horizons.slice(0, -1).filter(
                (h: any, i: number) =>
                  h.y > chainEdge + lineMaxWidth && horizons[i + 1].y <= firstTop + lineMaxWidth
              ).length;
              if (!headerRowCount) {
                //no grid rows intersect the header span
                return;
              }

              const findColumn = (x: number): number => {
                for (let col = 0; col < colsCount; col++) {
                  if (x >= verticles[col].x && x < verticles[col + 1].x) return col;
                }
                return -1;
              };
              const findRow = (y: number): number => {
                for (let row = 0; row < rowsCount; row++) {
                  if (y <= horizons[row].y && y > horizons[row + 1].y) return row;
                }
                return -1;
              };
              const getVisibleExtent = (block: any) => {
                const glyphs = (block.chars || []).filter(
                  (glyph: any) =>
                    glyph &&
                    typeof glyph === 'object' &&
                    typeof glyph.unicode === 'string' &&
                    glyph.unicode.trim() &&
                    Number.isFinite(glyph.x) &&
                    Number.isFinite(glyph.charWidth)
                );
                if (!glyphs.length) return { left: block.x, right: block.x + block.width };
                return {
                  left: Math.min(...glyphs.map((g: any) => g.x)),
                  right: Math.max(...glyphs.map((g: any) => g.x + g.charWidth)),
                };
              };

              // Actual color rules—one segment per header cell.
              const rules = (tableGroup.edges || [])
                .filter(
                  (edge: any) =>
                    hasVectorColor(edge) &&
                    !edge._isFakeLine &&
                    edge.height < minRuleThickness &&
                    edge.width > lineMaxWidth
                )
                .map((edge: any) => ({ y: edge.y + edge.height / 2, from: edge.x, to: edge.x + edge.width }));

              const horizontalRuleCoverage = (boundaryY: number, left: number, right: number): number => {
                let covered = 0;
                rules.forEach((rule: any) => {
                  if (Math.abs(rule.y - boundaryY) > tolerance) return;
                  covered += Math.max(0, Math.min(rule.to, right) - Math.max(rule.from, left));
                });
                return covered / Math.max(right - left, 1);
              };

              const textBlocks = (tableGroup.coordinates || [])
                .filter((block: any) => block?.str?.trim() && Number.isFinite(block.y))
                .map((block: any) => {
                  const extent = getVisibleExtent(block);
                  const colFrom = findColumn(extent.left + 0.01);
                  const colTo = findColumn(extent.right - 0.5);
                  return {
                    text: String(block.str).trim().slice(0, 24),
                    row: findRow(Number(block.y)),
                    colFrom,
                    colTo: colTo >= 0 ? colTo : colFrom,
                    right: extent.right,
                    left: extent.left,
                  };
                })
                .filter((info: any) => info.row >= 0 && info.row < headerRowCount && info.colFrom >= 0);

              const rootOf = (key: string) => mergeAlias[key] || key;
              const textRoots = new Set<string>(
                textBlocks.map((info: any) => rootOf(`${info.row}-${info.colFrom}`))
              );
              const isFree = (key: string) => !mergeAlias[key] && !merges[key] && !textRoots.has(key);

              const createMerge = (rowStart: number, rowEnd: number, colStart: number, colEnd: number) => {
                const rootKey = `${rowStart}-${colStart}`;
                if (merges[rootKey] || mergeAlias[rootKey]) return false;
                const arr: string[] = [];
                for (let row = rowStart; row < rowEnd; row++) {
                  for (let col = colStart; col < colEnd; col++) {
                    const key = `${row}-${col}`;
                    if (mergeAlias[key] || (merges[key] && key !== rootKey)) return false;
                    arr.push(key);
                  }
                }
                const widthArr: string[] = [];
                for (let col = colStart; col < colEnd; col++) widthArr.push(`${rowStart}-${col}`);
                const heightArr: string[] = [];
                for (let row = rowStart; row < rowEnd; row++) heightArr.push(`${row}-${colStart}`);
                merges[rootKey] = {
                  row: rowStart, col: colStart, arr, widthArr, heightArr,
                  width: colEnd - colStart, height: rowEnd - rowStart,
                };
                arr.forEach((key) => { if (key !== rootKey) mergeAlias[key] = rootKey; });
                return true;
              };

              const created: Array<{ root: string; rows: number; cols: number; kind: string }> = [];
              const candidates: any[] = [];

              // Colspan
              const seen = new Set<string>();
              textBlocks.forEach((info: any) => {
                const rootKey = `${info.row}-${info.colFrom}`;
                if (seen.has(rootKey)) return;
                seen.add(rootKey);
                if (mergeAlias[rootKey] || (merges[rootKey]?.width || 1) > 1) {
                  candidates.push({ cell: rootKey, text: info.text, result: 'already merged' });
                  return;
                }
                // [FIX 3] Полноширинный блок (title/caption) не объединяем.
                if (info.right - verticles[info.colFrom].x >= tableWidth * 0.9) {
                  candidates.push({ cell: rootKey, text: info.text, result: 'full-width block, skipped' });
                  return;
                }

                const cellLeft = verticles[info.colFrom].x;
                const rowTopY = horizons[info.row].y;
                const segment = rules.find(
                  (rule: any) =>
                    Math.abs(rule.y - rowTopY) <= tolerance &&
                    Math.abs(rule.from - cellLeft) <= tolerance &&
                    rule.to - rule.from < tableWidth * 0.9
                );
                // Text centred over several columns: the rule above it starts to the left of the column the text is in,
                // but it holds the whole text.
                const holdingSegment = segment
                  ? null
                  : rules.find(
                    (rule: any) =>
                      Math.abs(rule.y - rowTopY) <= tolerance &&
                      rule.from < cellLeft - tolerance &&
                      rule.from <= info.left + tolerance &&
                      rule.to >= info.right - tolerance &&
                      rule.to - rule.from < tableWidth * 0.9
                  );

                if (holdingSegment) {
                  let startCol = info.colFrom;
                  while (startCol > 0 && verticles[startCol].x > holdingSegment.from + tolerance) {
                    startCol--;
                  }
                  let endCol = info.colFrom;
                  for (let col = info.colFrom + 1; col < colsCount; col++) {
                    if (verticles[col + 1].x <= holdingSegment.to + tolerance) endCol = col;
                    else break;
                  }

                  const spanFree = (): boolean => {
                    for (let col = startCol; col <= endCol; col++) {
                      if (col !== info.colFrom && !isFree(`${info.row}-${col}`)) return false;
                    }
                    return true;
                  };

                  if (endCol > startCol && spanFree() && createMerge(info.row, info.row + 1, startCol, endCol + 1)) {
                    created.push({ root: `${info.row}-${startCol}`, rows: 1, cols: endCol - startCol + 1, kind: 'colspan-centred' });
                    candidates.push({ cell: rootKey, text: info.text, result: 'colspan from the rule holding the text' });
                    return;
                  }
                }
                let ruleEndCol = info.colFrom;
                if (segment) {
                  for (let col = info.colFrom + 1; col < colsCount; col++) {
                    if (verticles[col + 1].x <= segment.to + tolerance) ruleEndCol = col;
                    else break;
                  }
                }
                const textEndCol = info.right - verticles[info.colTo].x >= 1.5 ? info.colTo : info.colFrom;
                const endCol = Math.max(ruleEndCol, textEndCol);

                const entry: any = {
                  cell: rootKey, text: info.text, colFrom: info.colFrom,
                  ruleEndCol, textEndCol, textRight: +info.right.toFixed(2),
                  segment: segment ? [+segment.from.toFixed(2), +segment.to.toFixed(2)] : null,
                };
                if (endCol <= info.colFrom) {
                  candidates.push({ ...entry, result: 'single column' });
                  return;
                }
                for (let col = info.colFrom + 1; col <= endCol; col++) {
                  if (!isFree(`${info.row}-${col}`)) {
                    candidates.push({ ...entry, result: `blocked by ${info.row}-${col}` });
                    return;
                  }
                }
                if (createMerge(info.row, info.row + 1, info.colFrom, endCol + 1)) {
                  created.push({ root: rootKey, rows: 1, cols: endCol - info.colFrom + 1, kind: 'colspan' });
                  candidates.push({ ...entry, result: 'colspan created' });
                } else {
                  candidates.push({ ...entry, result: 'createMerge refused' });
                }
              });

              // Rowspan — can EXTEND existing merge matrices downward.
              // Without this, “Capital” (691.08) and the phantom row 700.2 would remain outside,
              // and the rowspan of the header cells would be one row shorter.
              Array.from(textRoots).forEach((key) => {
                const [row, col] = key.split('-').map(Number);
                if (!(row >= 0 && row < headerRowCount - 1)) return;
                if (mergeAlias[key]) return;
                const existing = merges[key];
                const width = existing?.width || 1;
                const currentEnd = row + (existing?.height || 1);
                let endRow = currentEnd;
                while (endRow < headerRowCount) {
                  let free = true;
                  for (let c = col; c < col + width; c++) free = free && isFree(`${endRow}-${c}`);
                  if (
                    !free ||
                    horizontalRuleCoverage(horizons[endRow].y, verticles[col].x, verticles[col + width].x) >= 0.5
                  ) {
                    break;
                  }
                  endRow++;
                }
                if (endRow <= currentEnd) return;
                if (existing) {
                  for (let r = currentEnd; r < endRow; r++) {
                    for (let c = col; c < col + width; c++) {
                      const cellKey = `${r}-${c}`;
                      existing.arr.push(cellKey);
                      mergeAlias[cellKey] = key;
                    }
                    existing.heightArr.push(`${r}-${col}`);
                  }
                  existing.height = endRow - row;
                  created.push({ root: key, rows: existing.height, cols: width, kind: 'rowspan-extended' });
                } else if (createMerge(row, endRow, col, col + width)) {
                  created.push({ root: key, rows: endRow - row, cols: width, kind: 'rowspan' });
                }
              });

            }

            function inferGroupedHeaderSpans(options: {
              tableGroup: any;
              verticles: any[];
              horizons: any[];
              merges: Record<string, any>;
              mergeAlias: Record<string, string>;
              lineMaxWidth: number;
            }): void {
              const { tableGroup, verticles, horizons, merges, mergeAlias, lineMaxWidth } = options;
              const MAX_LABEL_ROW = 2;
              const rowsCount = horizons.length - 1;
              const colsCount = verticles.length - 1;

              if (rowsCount < 3 || colsCount < 6) {
                return;
              }

              const borders: number[] = verticles.map((vertical: any) => vertical.x);

              const findColumn = (x: number): number => {
                for (let col = 0; col < colsCount; col++) {
                  if (x >= verticles[col].x && x < verticles[col + 1].x) {
                    return col;
                  }
                }
                return -1;
              };

              const findRow = (y: number): number => {
                for (let row = 0; row < rowsCount; row++) {
                  if (y <= horizons[row].y && y > horizons[row + 1].y) {
                    return row;
                  }
                }
                return -1;
              };

              const getVisibleExtent = (block: any): { left: number; right: number } => {
                const glyphs = (block.chars || []).filter(
                  (glyph: any) =>
                    glyph &&
                    typeof glyph === 'object' &&
                    typeof glyph.unicode === 'string' &&
                    glyph.unicode.trim() &&
                    Number.isFinite(glyph.x) &&
                    Number.isFinite(glyph.charWidth),
                );
                if (!glyphs.length) {
                  return { left: block.x, right: block.x + block.width };
                }
                return {
                  left: Math.min(...glyphs.map((glyph: any) => glyph.x)),
                  right: Math.max(...glyphs.map((glyph: any) => glyph.x + glyph.charWidth)),
                };
              };

              const placedBlocks = (tableGroup.coordinates || [])
                .filter((block: any) => block?.str?.trim() && [block.x, block.y, block.width].every(Number.isFinite))
                .map((block: any) => {
                  const extent = getVisibleExtent(block);
                  return {
                    block,
                    row: findRow(Number(block.y)),
                    col: findColumn(extent.left + 0.01),
                    left: extent.left,
                    right: extent.right,
                  };
                })
                .filter((item: any) => item.row >= 0 && item.col >= 0);

              const getCellText = (row: number, col: number): string =>
                placedBlocks
                  .filter((item: any) => item.row === row && item.col === col)
                  .sort((a: any, b: any) => b.block.y - a.block.y || a.left - b.left)
                  .map((item: any) => String(item.block.str).trim())
                  .join('\n');

              const rootOf = (row: number, col: number): string => mergeAlias[`${row}-${col}`] || `${row}-${col}`;

              const addMerge = (rowStart: number, rowEnd: number, colStart: number, colEnd: number): void => {
                const rootKey = `${rowStart}-${colStart}`;
                const arr: string[] = [];
                for (let row = rowStart; row < rowEnd; row++) {
                  for (let col = colStart; col < colEnd; col++) {
                    arr.push(`${row}-${col}`);
                  }
                }
                const widthArr: string[] = [];
                for (let col = colStart; col < colEnd; col++) {
                  widthArr.push(`${rowStart}-${col}`);
                }
                const heightArr: string[] = [];
                for (let row = rowStart; row < rowEnd; row++) {
                  heightArr.push(`${row}-${colStart}`);
                }
                merges[rootKey] = {
                  row: rowStart,
                  col: colStart,
                  arr,
                  widthArr,
                  heightArr,
                  width: colEnd - colStart,
                  height: rowEnd - rowStart,
                };
                arr.forEach(cellKey => {
                  if (cellKey !== rootKey) {
                    mergeAlias[cellKey] = rootKey;
                  }
                });
              };

              const registerHeaderRow = (row: number): void => {
                const top = horizons[row].y;
                const bottom = horizons[row + 1].y;
                const headerRows = tableGroup.headerRows || {};
                const isRegistered = Object.keys(headerRows).some(key => {
                  const [first, second] = key.split('-').map(Number);
                  return Math.abs(Math.max(first, second) - top) <= lineMaxWidth;
                });
                if (!isRegistered) {
                  tableGroup.headerRows = {
                    ...headerRows,
                    [`${top}-${bottom}`]: placedBlocks.filter((item: any) => item.row === row).map((item: any) => item.block),
                  };
                }
              };

              for (let labelRow = 1; labelRow <= Math.min(MAX_LABEL_ROW, rowsCount - 2); labelRow++) {
                const groupRow = labelRow - 1;
                const labels = Array.from({ length: colsCount }, (_, col) => getCellText(labelRow, col));
                const run = findRepeatedLabelRun(labels);
                if (!run) {
                  continue;
                }

                const groupLabels = placedBlocks.filter((item: any) => item.row === groupRow);
                const groupLabelCenters = groupLabels.map((item: any) => (item.left + item.right) / 2);
                if (!isOneLabelPerRepetition(run, borders, groupLabelCenters)) {
                  DEBUG_LOG &&
                    console.error('[REPEATED HEADERS WITHOUT GROUP LABELS]', {
                      labelRow,
                      run,
                      labelsInRowAbove: groupLabels.length,
                    });
                  continue;
                }

                // Nothing to do when the merges already put every repetition under its own label cell.
                const repetitionRoots = Array.from({ length: run.repeats }, (_, index) =>
                  new Set(
                    Array.from({ length: run.period }, (_, offset) =>
                      rootOf(groupRow, run.start + index * run.period + offset),
                    ),
                  ),
                );
                const isAlreadyGrouped =
                  repetitionRoots.every(roots => roots.size === 1) &&
                  new Set(repetitionRoots.map(roots => [...roots][0])).size === run.repeats;
                if (isAlreadyGrouped) {
                  return;
                }

                // Unknown structure: merges rooted above the label rows or reaching below them stay untouched.
                const ownMergeKeys = Object.keys(merges).filter(key => merges[key].row === groupRow);
                const reachesPastLabelRow = ownMergeKeys.some(key => merges[key].row + merges[key].height - 1 > labelRow);
                const isCoveredFromAbove = Array.from({ length: colsCount }, (_, col) => col).some(col =>
                  [groupRow, labelRow].some(row => {
                    const root = mergeAlias[`${row}-${col}`];
                    return !!root && (merges[root]?.row ?? Infinity) < groupRow;
                  }),
                );
                if (reachesPastLabelRow || isCoveredFromAbove) {
                  continue;
                }

                // Merges rooted in the group row were inferred without knowing the header structure.
                ownMergeKeys.forEach(key => {
                  merges[key].arr.forEach((cellKey: string) => {
                    if (mergeAlias[cellKey] === key) {
                      delete mergeAlias[cellKey];
                    }
                  });
                  delete merges[key];
                });

                // Every group label spans the whole repetition it stands above.
                for (let index = 0; index < run.repeats; index++) {
                  const firstColumn = run.start + index * run.period;
                  addMerge(groupRow, groupRow + 1, firstColumn, firstColumn + run.period);
                }

                // Columns outside the repetitions have no group label: their header cell spans both header rows.
                const runEnd = run.start + run.repeats * run.period;
                for (let col = 0; col < colsCount; col++) {
                  const isOutsideRun = col < run.start || col >= runEnd;
                  const labelCellKey = `${labelRow}-${col}`;
                  if (isOutsideRun && !mergeAlias[labelCellKey] && !merges[labelCellKey]) {
                    addMerge(groupRow, labelRow + 1, col, col + 1);
                  }
                }

                [groupRow, labelRow].forEach(registerHeaderRow);

                DEBUG_LOG && console.error('[GROUPED HEADER]', { groupRow, labelRow, run });
                return;
              }
            }

            function inferMergesFromFillRectangles(options: {
              tableGroup: any;
              pageGroup: any;
              verticles: any[];
              horizons: any[];
              merges: Record<string, any>;
              mergeAlias: Record<string, string>;
              lineMaxWidth: number;
            }) {
              const {
                tableGroup,
                pageGroup,
                verticles,
                horizons,
                merges,
                mergeAlias,
                lineMaxWidth,
              } = options;

              if (
                !tableGroup ||
                !verticles?.length ||
                !horizons?.length
              ) {
                return;
              }

              const borderSize = tableGroup.borderSize || 0.57;
              const tolerance = Math.max(1, borderSize * 3);

              const rectangles = uniqueArr(
                [
                  ...(tableGroup.rectangles || []),
                  ...(pageGroup?.rectangles || []),
                ]
                  .filter((rect: any) =>
                    rect &&
                    rect.fillColor &&
                    isVisibleVector(rect) &&
                    Number(rect.width) > 0 &&
                    Number(rect.height) > 0
                  ),
                ['x', 'y', 'width', 'height']
              );

              if (!rectangles.length) {
                return;
              }

              const realEdges = uniqueArr(
                [
                  ...(tableGroup.edges || []),
                  ...(pageGroup?.edges || []),
                ].filter((edge: any) =>
                  edge &&
                  isVisibleVector(edge) &&
                  !edge._isFakeLine
                ),
                ['x', 'y', 'width', 'height']
              );

              const coordinates = (tableGroup.coordinates || [])
                .filter((item: any) =>
                  item &&
                  (
                    item.str?.trim() ||
                    item.imageName
                  )
                );

              function getVerticalCoordinate(index: number) {
                return Number(verticles[index]?.x);
              }

              function getHorizontalCoordinate(index: number) {
                return Number(horizons[index]?.y);
              }

              function normalizeRect(rect: any) {
                return {
                  x1: Math.min(
                    Number(rect.x),
                    Number(rect.x) + Number(rect.width)
                  ),
                  x2: Math.max(
                    Number(rect.x),
                    Number(rect.x) + Number(rect.width)
                  ),
                  y1: Math.min(
                    Number(rect.y),
                    Number(rect.y) + Number(rect.height)
                  ),
                  y2: Math.max(
                    Number(rect.y),
                    Number(rect.y) + Number(rect.height)
                  ),
                };
              }

              /**
               * verticles/horizons contain objects:
               *
               * verticles -> { x, lines }
               * horizons  -> { y, lines }
               *
               * Therefore, we intentionally compare the coordinate
               * with the .x/.y property here.
               */
              function findGridIndex(
                grid: any[],
                value: number,
                axis: 'x' | 'y'
              ) {
                let result = -1;
                let minDistance = Infinity;

                for (let index = 0; index < grid.length; index++) {
                  const gridValue = Number(
                    axis === 'x'
                      ? grid[index]?.x
                      : grid[index]?.y
                  );

                  if (!Number.isFinite(gridValue)) {
                    continue;
                  }

                  const distance = Math.abs(
                    gridValue - value
                  );

                  if (distance < minDistance) {
                    minDistance = distance;
                    result = index;
                  }
                }

                return minDistance <= tolerance
                  ? result
                  : -1;
              }

              function getRectGridSpan(rect: any) {
                const normalized = normalizeRect(rect);

                const colStartIndex = findGridIndex(
                  verticles,
                  normalized.x1,
                  'x'
                );

                const colEndIndex = findGridIndex(
                  verticles,
                  normalized.x2,
                  'x'
                );

                const rowStartIndex = findGridIndex(
                  horizons,
                  normalized.y1,
                  'y'
                );

                const rowEndIndex = findGridIndex(
                  horizons,
                  normalized.y2,
                  'y'
                );

                if (
                  colStartIndex === -1 ||
                  colEndIndex === -1 ||
                  rowStartIndex === -1 ||
                  rowEndIndex === -1
                ) {
                  return null;
                }

                return {
                  x1: normalized.x1,
                  x2: normalized.x2,
                  y1: normalized.y1,
                  y2: normalized.y2,

                  colStart: Math.min(
                    colStartIndex,
                    colEndIndex
                  ),

                  colEnd: Math.max(
                    colStartIndex,
                    colEndIndex
                  ),

                  rowStart: Math.min(
                    rowStartIndex,
                    rowEndIndex
                  ),

                  rowEnd: Math.max(
                    rowStartIndex,
                    rowEndIndex
                  ),
                };
              }

              function getCellBounds(
                row: number,
                col: number
              ) {
                if (
                  row < 0 ||
                  col < 0 ||
                  row >= horizons.length - 1 ||
                  col >= verticles.length - 1
                ) {
                  return null;
                }

                const x1 = getVerticalCoordinate(col);
                const x2 = getVerticalCoordinate(col + 1);

                const y1 = getHorizontalCoordinate(row);
                const y2 = getHorizontalCoordinate(row + 1);

                if (
                  !Number.isFinite(x1) ||
                  !Number.isFinite(x2) ||
                  !Number.isFinite(y1) ||
                  !Number.isFinite(y2)
                ) {
                  return null;
                }

                return {
                  x1: Math.min(x1, x2),
                  x2: Math.max(x1, x2),
                  y1: Math.min(y1, y2),
                  y2: Math.max(y1, y2),
                };
              }

              function findCoordinateCell(coordinate: any) {
                const coordinateX1 = Number(coordinate.x);
                const coordinateX2 =
                  coordinateX1 + Number(coordinate.width);

                const coordinateY1 = Number(coordinate.y);
                const coordinateY2 =
                  coordinateY1 + Number(coordinate.height);

                const centerX =
                  (coordinateX1 + coordinateX2) / 2;

                const centerY =
                  (coordinateY1 + coordinateY2) / 2;

                let bestCell: {
                  row: number;
                  col: number;
                  overlap: number;
                } | null = null;

                for (
                  let row = 0;
                  row < horizons.length - 1;
                  row++
                ) {
                  for (
                    let col = 0;
                    col < verticles.length - 1;
                    col++
                  ) {
                    const cell = getCellBounds(row, col);

                    if (!cell) {
                      continue;
                    }

                    const overlapX = Math.max(
                      0,
                      Math.min(cell.x2, coordinateX2) -
                      Math.max(cell.x1, coordinateX1)
                    );

                    const overlapY = Math.max(
                      0,
                      Math.min(cell.y2, coordinateY2) -
                      Math.max(cell.y1, coordinateY1)
                    );

                    const overlap =
                      overlapX * overlapY;

                    if (overlap > 0) {
                      if (
                        !bestCell ||
                        overlap > bestCell.overlap
                      ) {
                        bestCell = {
                          row,
                          col,
                          overlap,
                        };
                      }
                    }

                    if (
                      centerX >= cell.x1 - tolerance &&
                      centerX <= cell.x2 + tolerance &&
                      centerY >= cell.y1 - tolerance &&
                      centerY <= cell.y2 + tolerance
                    ) {
                      if (!bestCell) {
                        bestCell = {
                          row,
                          col,
                          overlap: 0,
                        };
                      }
                    }
                  }
                }

                return bestCell
                  ? {
                    row: bestCell.row,
                    col: bestCell.col,
                  }
                  : null;
              }

              function getOccupiedCells(span: any) {
                if (!span) {
                  return [];
                }

                const cells = new Map<
                  string,
                  { row: number; col: number }
                >();

                coordinates.forEach((coordinate: any) => {
                  const cell =
                    findCoordinateCell(coordinate);

                  if (!cell) {
                    return;
                  }

                  if (
                    cell.row < span.rowStart ||
                    cell.row >= span.rowEnd ||
                    cell.col < span.colStart ||
                    cell.col >= span.colEnd
                  ) {
                    return;
                  }

                  cells.set(
                    `${cell.row}-${cell.col}`,
                    cell
                  );
                });

                return [...cells.values()];
              }

              function hasHorizontalEdge(
                y: number,
                x1: number,
                x2: number
              ) {
                const requiredOverlap = Math.max(
                  lineMaxWidth,
                  (x2 - x1) * 0.5
                );

                return realEdges.some((edge: any) => {
                  const isHorizontal =
                    edge.height < lineMaxWidth &&
                    edge.width > lineMaxWidth;

                  if (!isHorizontal) {
                    return false;
                  }

                  if (
                    Math.abs(edge.y - y) >
                    tolerance
                  ) {
                    return false;
                  }

                  const overlap = Math.max(
                    0,
                    Math.min(
                      edge.x + edge.width,
                      x2
                    ) -
                    Math.max(
                      edge.x,
                      x1
                    )
                  );

                  return overlap >= requiredOverlap;
                });
              }

              function hasVerticalEdge(
                x: number,
                y1: number,
                y2: number
              ) {
                const requiredOverlap = Math.max(
                  lineMaxWidth,
                  (y2 - y1) * 0.5
                );

                return realEdges.some((edge: any) => {
                  const isVertical =
                    edge.width < lineMaxWidth &&
                    edge.height > lineMaxWidth;

                  if (!isVertical) {
                    return false;
                  }

                  if (
                    Math.abs(edge.x - x) >
                    tolerance
                  ) {
                    return false;
                  }

                  const overlap = Math.max(
                    0,
                    Math.min(
                      edge.y + edge.height,
                      y2
                    ) -
                    Math.max(
                      edge.y,
                      y1
                    )
                  );

                  return overlap >= requiredOverlap;
                });
              }

              function hasMergeConflict(
                rowStart: number,
                rowEnd: number,
                colStart: number,
                colEnd: number
              ) {
                for (
                  let row = rowStart;
                  row < rowEnd;
                  row++
                ) {
                  for (
                    let col = colStart;
                    col < colEnd;
                    col++
                  ) {
                    const key = `${row}-${col}`;

                    if (mergeAlias[key]) {
                      return true;
                    }

                    if (
                      merges[key] &&
                      key !== `${rowStart}-${colStart}`
                    ) {
                      return true;
                    }
                  }
                }

                return false;
              }

              function createMerge(
                rowStart: number,
                rowEnd: number,
                colStart: number,
                colEnd: number
              ) {
                const rootKey =
                  `${rowStart}-${colStart}`;

                if (
                  merges[rootKey] ||
                  mergeAlias[rootKey]
                ) {
                  return false;
                }

                if (
                  hasMergeConflict(
                    rowStart,
                    rowEnd,
                    colStart,
                    colEnd
                  )
                ) {
                  return false;
                }

                const arr: string[] = [];
                const widthArr: string[] = [];
                const heightArr: string[] = [];

                for (
                  let row = rowStart;
                  row < rowEnd;
                  row++
                ) {
                  for (
                    let col = colStart;
                    col < colEnd;
                    col++
                  ) {
                    arr.push(`${row}-${col}`);
                  }
                }

                for (
                  let col = colStart;
                  col < colEnd;
                  col++
                ) {
                  widthArr.push(
                    `${rowStart}-${col}`
                  );
                }

                for (
                  let row = rowStart;
                  row < rowEnd;
                  row++
                ) {
                  heightArr.push(
                    `${row}-${colStart}`
                  );
                }

                merges[rootKey] = {
                  row: rowStart,
                  col: colStart,
                  arr: uniqueArr(arr),
                  widthArr: uniqueArr(widthArr),
                  heightArr: uniqueArr(heightArr),
                  width: colEnd - colStart,
                  height: rowEnd - rowStart,
                };

                arr.forEach(cellKey => {
                  if (cellKey !== rootKey) {
                    mergeAlias[cellKey] =
                      rootKey;
                  }
                });

                return true;
              }

              for (const rectangle of rectangles) {
                const span = getRectGridSpan(rectangle);

                if (!span) {
                  continue;
                }

                const rowSpan = span.rowEnd - span.rowStart;
                const colSpan = span.colEnd - span.colStart;



                if (
                  rowSpan <= 1 &&
                  colSpan <= 1
                ) {
                  continue;
                }

                const occupiedCells =
                  getOccupiedCells(span);

                /*
               * The merged rectangle must have one anchor-content.
               * This cuts off the usual large background rectangles.
               */
                if (
                  occupiedCells.length !== 1
                ) {
                  continue;
                }

                const anchor = occupiedCells[0];

                // if (
                //   anchor.row !== span.rowStart ||
                //   anchor.col !== span.colStart
                // ) {
                //   continue;
                // }

                // The label may sit anywhere inside the filled cell (e.g. in the lower row of a
                // two-row header cell); it is still one merged cell. Tall fills are ignored
                // so that a background rectangle cannot swallow a whole column.
                if (rowSpan > 3) {
                  continue;
                }


                //Check the actual internal horizontal boundaries.
                let hasInternalHorizontalEdge = false;

                for (
                  let row = span.rowStart + 1;
                  row < span.rowEnd;
                  row++
                ) {
                  const y = getHorizontalCoordinate(row);

                  if (
                    hasHorizontalEdge(
                      y,
                      span.x1,
                      span.x2
                    )
                  ) {
                    hasInternalHorizontalEdge = true;
                    break;
                  }
                }

                if (hasInternalHorizontalEdge) {
                  continue;
                }

                // Check the actual internal vertical boundaries.
                let hasInternalVerticalEdge = false;

                for (
                  let col = span.colStart + 1;
                  col < span.colEnd;
                  col++
                ) {
                  const x = getVerticalCoordinate(col);

                  if (
                    hasVerticalEdge(
                      x,
                      span.y1,
                      span.y2
                    )
                  ) {
                    hasInternalVerticalEdge = true;
                    break;
                  }
                }

                if (hasInternalVerticalEdge) {
                  continue;
                }

                const created =
                  createMerge(
                    span.rowStart,
                    span.rowEnd,
                    span.colStart,
                    span.colEnd
                  );

              }
            }

            /**
 * Склейка по цвету: серия одноцветных ячеек одной колонки, нарисованных
 * отдельными прямоугольниками (по одному на строку), - это одна объединённая
 * ячейка, если в ней одна подпись, стоящая посередине области.
 *
 * Условия:
 *  - не меньше MIN_RUN_ROWS строк подряд с одной и той же заливкой;
 *  - между строками нет настоящей (не поддельной) горизонтальной линии;
 *  - в серии ровно один текстовый блок (в одной строке);
 *  - подпись по вертикали в центре области.
 */
            function inferMergesFromAdjacentFills(options: {
              tableGroup: any;
              pageGroup: any;
              verticles: any[];
              horizons: any[];
              merges: Record<string, any>;
              mergeAlias: Record<string, string>;
              lineMaxWidth: number;
            }): void {
              const { tableGroup, pageGroup, verticles, horizons, merges, mergeAlias, lineMaxWidth } = options;

              const MIN_RUN_ROWS = 3;

              const rowsCount = horizons.length - 1;
              const colsCount = verticles.length - 1;

              if (!tableGroup || rowsCount < MIN_RUN_ROWS || colsCount < 1) {
                return;
              }

              const borderSize = tableGroup.borderSize || 0.57;
              const tolerance = Math.max(1, borderSize * 3);

              const fillRectangles = uniqueArr(
                [...(tableGroup.rectangles || []), ...(pageGroup?.rectangles || [])].filter(
                  (rect: any) =>
                    rect?.fillColor &&
                    isVisibleVector(rect) &&
                    Number(rect.width) > 0 &&
                    Number(rect.height) > 0
                ),
                ['x', 'y', 'width', 'height']
              );

              if (!fillRectangles.length) {
                return;
              }

              const findGridIndex = (grid: any[], value: number, axis: 'x' | 'y'): number => {
                let result = -1;
                let minDistance = Infinity;

                for (let index = 0; index < grid.length; index++) {
                  const gridValue = Number(axis === 'x' ? grid[index]?.x : grid[index]?.y);

                  if (!Number.isFinite(gridValue)) {
                    continue;
                  }

                  const distance = Math.abs(gridValue - value);

                  if (distance < minDistance) {
                    minDistance = distance;
                    result = index;
                  }
                }

                return minDistance <= tolerance ? result : -1;
              };

              // заливка ячеек, нарисованных ровно одним прямоугольником на одну ячейку
              const cellFill: Array<Array<string | null>> = Array.from(
                { length: rowsCount },
                () => Array(colsCount).fill(null)
              );

              fillRectangles.forEach((rect: any) => {
                const x1 = Math.min(rect.x, rect.x + rect.width);
                const x2 = Math.max(rect.x, rect.x + rect.width);
                const y1 = Math.min(rect.y, rect.y + rect.height);
                const y2 = Math.max(rect.y, rect.y + rect.height);

                const colA = findGridIndex(verticles, x1, 'x');
                const colB = findGridIndex(verticles, x2, 'x');
                const rowA = findGridIndex(horizons, y1, 'y');
                const rowB = findGridIndex(horizons, y2, 'y');

                if ([colA, colB, rowA, rowB].some((index) => index < 0)) {
                  return;
                }

                const colStart = Math.min(colA, colB);
                const colEnd = Math.max(colA, colB);
                const rowStart = Math.min(rowA, rowB);
                const rowEnd = Math.max(rowA, rowB);

                if (rowEnd - rowStart === 1 && colEnd - colStart === 1) {
                  cellFill[rowStart][colStart] = rect.fillColor;
                }
              });

              const realHorizontalEdges = uniqueArr(
                [...(tableGroup.edges || []), ...(pageGroup?.edges || [])].filter(
                  (edge: any) =>
                    edge &&
                    isVisibleVector(edge) &&
                    !edge._isFakeLine &&
                    edge.height < lineMaxWidth &&
                    edge.width > lineMaxWidth
                ),
                ['x', 'y', 'width', 'height']
              );

              const hasRealLineAt = (y: number, x1: number, x2: number): boolean => {
                const requiredOverlap = Math.max(lineMaxWidth, (x2 - x1) * 0.5);

                return realHorizontalEdges.some((edge: any) => {
                  if (Math.abs(edge.y + edge.height / 2 - y) > tolerance) {
                    return false;
                  }

                  const overlap = Math.max(
                    0,
                    Math.min(edge.x + edge.width, x2) - Math.max(edge.x, x1)
                  );

                  return overlap >= requiredOverlap;
                });
              };

              const textBlocks = (tableGroup.coordinates || []).filter(
                (block: any) =>
                  block?.str?.trim() &&
                  [block.x, block.y, block.width, block.height].every(Number.isFinite)
              );

              const getBlockCell = (block: any): { row: number; col: number } | null => {
                const centerX = block.x + block.width / 2;
                const centerY = block.y + block.height / 2;

                let row = -1;
                let col = -1;

                for (let index = 0; index < rowsCount; index++) {
                  if (centerY <= horizons[index].y && centerY > horizons[index + 1].y) {
                    row = index;
                    break;
                  }
                }

                for (let index = 0; index < colsCount; index++) {
                  if (centerX >= verticles[index].x && centerX < verticles[index + 1].x) {
                    col = index;
                    break;
                  }
                }

                return row >= 0 && col >= 0 ? { row, col } : null;
              };

              const createMerge = (
                rowStart: number,
                rowEnd: number,
                colStart: number,
                colEnd: number
              ): boolean => {
                const rootKey = `${rowStart}-${colStart}`;

                if (merges[rootKey] || mergeAlias[rootKey]) {
                  return false;
                }

                const arr: string[] = [];

                for (let row = rowStart; row < rowEnd; row++) {
                  for (let col = colStart; col < colEnd; col++) {
                    const key = `${row}-${col}`;

                    if (mergeAlias[key] || (merges[key] && key !== rootKey)) {
                      return false;
                    }

                    arr.push(key);
                  }
                }

                const widthArr: string[] = [];
                const heightArr: string[] = [];

                for (let col = colStart; col < colEnd; col++) {
                  widthArr.push(`${rowStart}-${col}`);
                }

                for (let row = rowStart; row < rowEnd; row++) {
                  heightArr.push(`${row}-${colStart}`);
                }

                merges[rootKey] = {
                  row: rowStart,
                  col: colStart,
                  arr,
                  widthArr,
                  heightArr,
                  width: colEnd - colStart,
                  height: rowEnd - rowStart,
                };

                arr.forEach((key) => {
                  if (key !== rootKey) {
                    mergeAlias[key] = rootKey;
                  }
                });

                return true;
              };

              const isMerged = (key: string): boolean => !!mergeAlias[key] || !!merges[key];

              const tryMerge = (col: number, first: number, last: number): void => {
                const labels = textBlocks.filter((block: any) => {
                  const cell = getBlockCell(block);

                  return !!cell && cell.col === col && cell.row >= first && cell.row <= last;
                });

                if (labels.length !== 1) {
                  return;
                }

                // подпись должна быть в центре цветной области
                const runTop = horizons[first].y;
                const runBottom = horizons[last + 1].y;
                const runHeight = runTop - runBottom;
                const rowHeight = runHeight / (last - first + 1);
                const labelCenter = labels[0].y + labels[0].height / 2;
                const runCenter = (runTop + runBottom) / 2;

                if (Math.abs(labelCenter - runCenter) > Math.max(rowHeight * 0.75, runHeight * 0.15)) {
                  return;
                }

                if (createMerge(first, last + 1, col, col + 1)) {
                  DEBUG_LOG &&
                    console.error('[FILL RUN MERGED]', {
                      col,
                      rows: last - first + 1,
                      label: String(labels[0].str).trim(),
                      fill: cellFill[first][col],
                    });
                }
              };

              for (let col = 0; col < colsCount; col++) {
                let runStart = -1;

                const closeRun = (runEnd: number): void => {
                  if (runStart >= 0 && runEnd - runStart + 1 >= MIN_RUN_ROWS) {
                    tryMerge(col, runStart, runEnd);
                  }

                  runStart = -1;
                };

                for (let row = 0; row < rowsCount; row++) {
                  const fill = cellFill[row][col];
                  const key = `${row}-${col}`;

                  const continuesRun =
                    runStart >= 0 &&
                    !!fill &&
                    fill === cellFill[row - 1][col] &&
                    !isMerged(key) &&
                    !hasRealLineAt(horizons[row].y, verticles[col].x, verticles[col + 1].x);

                  if (continuesRun) {
                    continue;
                  }

                  closeRun(row - 1);
                  runStart = fill && !isMerged(key) ? row : -1;
                }

                closeRun(rowsCount - 1);
              }
            }

            function validateColumnMerges(options: {
              merges: Record<string, any>;
              mergeAlias: Record<string, string>;
              verticles: any[];
              horizons: any[];
              coordinates: any[];
            }) {
              const { merges, mergeAlias, verticles, coordinates } = options;
              const sortedV = [...verticles].sort((a, b) => a.x - b.x);
              const colBounds = (colIndex: number) => [sortedV[colIndex]?.x, sortedV[colIndex + 1]?.x];
              const ySorted = [...options.horizons].sort((a, b) => b.y - a.y);

              // Visible horizontal extent of a text block: from its first to the end of its last
              // visible glyph. block.width may include trailing word spacing, which makes a value
              // like "7.0" look as if it stretches into the neighbouring column.
              const getVisibleExtent = (block: any): { left: number; right: number } => {
                const glyphs = (block.chars || []).filter(
                  (glyph: any) =>
                    glyph &&
                    typeof glyph === 'object' &&
                    typeof glyph.unicode === 'string' &&
                    glyph.unicode.trim() &&
                    Number.isFinite(glyph.x) &&
                    Number.isFinite(glyph.charWidth)
                );
                if (!glyphs.length) {
                  return { left: block.x, right: block.x + block.width };
                }
                return {
                  left: Math.min(...glyphs.map((glyph: any) => glyph.x)),
                  right: Math.max(...glyphs.map((glyph: any) => glyph.x + glyph.charWidth))
                };
              };

              Object.keys(merges).forEach(rootKey => {
                const merge = merges[rootKey];
                if (merge.width <= 1) return;

                const colFrom = merge.col;
                const colTo = merge.col + merge.width;
                const xFrom = sortedV[colFrom]?.x;
                const xTo = sortedV[colTo]?.x;
                if (!Number.isFinite(xFrom) || !Number.isFinite(xTo)) return;

                const rowFrom = merge.row;
                const rowTo = merge.row + merge.height;
                const yTop = ySorted[rowFrom]?.y;
                const yBottom = ySorted[rowTo]?.y;
                if (!Number.isFinite(yTop) || !Number.isFinite(yBottom)) return;

                const itemsInSpan = (coordinates || []).filter(item => {
                  if (!item?.str?.trim()) return false;
                  const { left, right } = getVisibleExtent(item);
                  return (
                    left >= xFrom - 1 &&
                    right <= xTo + 1 &&
                    item.y <= yTop + 1 &&
                    item.y > yBottom - 1
                  );
                });
                if (itemsInSpan.length < 2) return;

                const subColumnsUsed = new Set<number>();
                let anyItemSpansMultipleColumns = false;

                itemsInSpan.forEach(item => {
                  const { left: itemLeft, right: itemRight } = getVisibleExtent(item);
                  const itemWidth = itemRight - itemLeft;
                  const touchedCols: number[] = [];

                  for (let c = colFrom; c < colTo; c++) {
                    const [cxFrom, cxTo] = colBounds(c);
                    const overlap = Math.min(itemRight, cxTo) - Math.max(itemLeft, cxFrom);
                    if (overlap > Math.min(itemWidth, cxTo - cxFrom) * 0.5) {
                      touchedCols.push(c);
                    }
                  }

                  if (touchedCols.length > 1) anyItemSpansMultipleColumns = true;
                  touchedCols.forEach(c => subColumnsUsed.add(c));
                });

                if (!anyItemSpansMultipleColumns && subColumnsUsed.size > 1) {

                  delete merges[rootKey];
                  (merge.arr || []).forEach((cellKey: string) => {
                    if (mergeAlias[cellKey] === rootKey) delete mergeAlias[cellKey];
                  });

                  if (merge.height > 1) {
                    for (let c = colFrom; c < colTo; c++) {
                      const newRootKey = `${rowFrom}-${c}`;
                      const arr: string[] = [];
                      for (let r = rowFrom; r < rowTo; r++) arr.push(`${r}-${c}`);
                      merges[newRootKey] = {
                        row: rowFrom,
                        col: c,
                        arr,
                        widthArr: [newRootKey],
                        heightArr: arr,
                        width: 1,
                        height: merge.height
                      };
                      arr.forEach(cellKey => {
                        if (cellKey !== newRootKey) mergeAlias[cellKey] = newRootKey;
                      });
                    }
                  }
                }
              });

              return { merges, mergeAlias };
            }

            function createMatrix(verticles, horizons) {
              verticles = verticles.sort(function (a, b) { return a.x - b.x; });
              horizons = horizons.sort(function (a, b) { return b.y - a.y; });
              let mergesArrays = [];
              //let previousMergeArrayIndex;

              let xList = verticles.map(function (a) { return a.x; });
              var yList = horizons.map(function (a) { return a.y; });

              const headerSegments = (tableGroup.edges || [])
                .filter((edge: any) =>
                  hasVectorColor(edge) &&
                  !edge._isFakeLine &&
                  edge.height < 3 &&
                  edge.width > lineMaxWidth &&
                  Math.abs(edge.y + edge.height / 2 - yList[0]) <= 1.5
                )
                .map((edge: any) => ({
                  left: edge.x,
                  right: edge.x + edge.width,
                }));

              const hasHeaderSegmentBoundary = (x: number) => {
                const tolerance = 1.5;

                return (
                  headerSegments.some(segment => Math.abs(segment.right - x) <= tolerance) &&
                  headerSegments.some(segment => Math.abs(segment.left - x) <= tolerance)
                );
              };

              // Create a matrix 1 larger in width and height for correct border processing
              const matrix = Array.from({ length: yList.length * 2 - 1 }, () =>
                Array(xList.length * 2 - 1).fill(0)
              );

              for (var h = 0; h < matrix.length; h++) {
                let horizonIndex = Math.floor(h / 2);
                let currentHorizon = horizons[horizonIndex];
                let isHorizonBorder = !(h % 2);
                matrix[h]['name'] = isHorizonBorder ? currentHorizon.y : horizonIndex;
                for (var v = 0; v < matrix[h].length; v++) {
                  let verticleIndex = Math.floor(v / 2);
                  let currentVerticle = verticles[verticleIndex];
                  let isVerticleBorder = !(v % 2);
                  if (isVerticleBorder || isHorizonBorder) {
                    let hasLine = (() => {
                      // The outer border is always present so that the absence of a line at the edge
                      // does not result in a merge with a nonexistent cell
                      const isOuterVerticleBorder =
                        isVerticleBorder && !isHorizonBorder &&
                        (v === 0 || v === matrix[h].length - 1);
                      const isOuterHorizonBorder =
                        !isVerticleBorder && isHorizonBorder &&
                        (h === 0 || h === matrix.length - 1);

                      if (isOuterVerticleBorder || isOuterHorizonBorder) {
                        return 1;
                      }

                      let hCondition = (isVerticleBorder && [xList[0], xList[xList.length - 1]].includes(currentVerticle.x)) || currentHorizon.lines.some(item => {
                        return (checkRectangleRanges(
                          { x: [item.left, item.right] },
                          { x: !isVerticleBorder ? currentVerticle.x + 1 : currentVerticle.x },
                          { axis: ['x'], strict: true, strictIntersecting: true }
                        ) as Array<any>).every(item => item.inRange);
                      });
                      let vCondition = (isHorizonBorder && [yList[0], yList[yList.length - 1]].includes(currentHorizon.y)) || currentVerticle.lines.some(item => {
                        return (checkRectangleRanges(
                          { y: [item.top, item.bottom] },
                          { y: !isHorizonBorder ? currentHorizon.y - 1 : currentHorizon.y },
                          { axis: ['y'], strict: true, strictIntersecting: true }
                        ) as Array<any>).every(item => item.inRange);
                      })
                      if (isVerticleBorder && isHorizonBorder) { //horizontal and vertical border
                        return Number(hCondition || vCondition);
                      } else if (isVerticleBorder && !isHorizonBorder) {
                        return Number(
                          vCondition ||
                          (horizonIndex === 0 && hasHeaderSegmentBoundary(currentVerticle.x))
                        );
                      } else if (!isVerticleBorder && isHorizonBorder) {
                        return Number(hCondition);
                      } else {
                        return Number(hCondition && vCondition);
                      }
                    })();
                    matrix[h][v] = hasLine;

                    //let closedIndexes;
                    let previousCells;
                    let previousMatrixItems;
                    (() => {
                      if (isVerticleBorder && isHorizonBorder) {
                        previousCells = [];
                        if (horizonIndex > 0) previousCells.push([horizonIndex - 1, verticleIndex]);
                        if (verticleIndex > 0) previousCells.push([horizonIndex, verticleIndex - 1]);

                        previousMatrixItems = [];
                        if (h > 0) previousMatrixItems.push([h - 1, v]);
                        if (v > 0) previousMatrixItems.push([h, v - 1]);
                      } else if (isVerticleBorder && !isHorizonBorder) {
                        previousCells = [];
                        if (verticleIndex > 0) previousCells.push([horizonIndex, verticleIndex - 1]);

                        previousMatrixItems = [];
                        if (v > 0) previousMatrixItems.push([h, v - 1]);
                      } else if (!isVerticleBorder && isHorizonBorder) {
                        previousCells = [];
                        if (horizonIndex > 0) previousCells.push([horizonIndex - 1, verticleIndex]);

                        previousMatrixItems = [];
                        if (h > 0) previousMatrixItems.push([h - 1, v]);
                      } else {
                        previousCells = [[horizonIndex, verticleIndex]];
                        previousMatrixItems = [[h, v]];
                      }
                    })();

                    if (!hasLine) {
                      let adjacentValue;
                      let mergeMatrixNeighborValue;
                      let needFilteringAgain;
                      let currentMergeArray = (() => {
                        let filtered = mergesArrays.filter(arr => {
                          return arr.some(item => {
                            let cells = [[horizonIndex, verticleIndex]];//old:previousCells;
                            let isNeighbor = cells.some(p => (adjacentValue = areCellsAdjacent(item, p)).some(c => c));
                            return isNeighbor;
                          })
                        });
                        let neighborH = (adjacentValue || [])[0] ? h - 1 : h;
                        let neighborV = (adjacentValue || [])[1] ? v - 1 : v;
                        let neighborHIndex = Math.floor(neighborH / 2);
                        let neighborVIndex = Math.floor(neighborV / 2);
                        mergeMatrixNeighborValue = adjacentValue ? matrix[neighborH][neighborV] : 0;

                        //!BUGFIX (correct filtering)
                        needFilteringAgain = (
                          mergeMatrixNeighborValue &&
                          (neighborHIndex == horizonIndex && neighborHIndex != 0) &&
                          (neighborVIndex == verticleIndex && neighborVIndex != 0)
                        );
                        if (needFilteringAgain) {
                          neighborHIndex = (adjacentValue || [])[0] ? neighborHIndex - 1 : neighborHIndex;
                          neighborVIndex = (adjacentValue || [])[1] ? neighborVIndex - 1 : neighborVIndex;

                          neighborH = (adjacentValue || [])[0] ? neighborH - 1 : h;
                          neighborV = (adjacentValue || [])[1] ? neighborV - 1 : v;
                          //mergeMatrixNeighborValue = adjacentValue ? matrix[neighborH][neighborV] : 0;
                        }
                        //filter out those cells that are blocked by the line
                        filtered = mergeMatrixNeighborValue ? filtered.filter(arr => {
                          return !arr.some(item => {
                            return item[0] == neighborHIndex && item[1] == neighborVIndex
                          });
                        }) : filtered;

                        return filtered[filtered.length - 1];
                      })();

                      function addNewMergeArray() {
                        currentMergeArray = [...previousCells, [horizonIndex, verticleIndex]];
                        //previousMergeArrayIndex = mergesArrays.length;
                        //currentMergeArray.closed = [...Array(2)].map((item,index)=>currentMergeArray?.closed?.[index] || false);
                        mergesArrays.push(currentMergeArray);
                      }



                      if (currentMergeArray) { //&& (closedIndexes.length ? closedIndexes.every(i=>currentMergeArray.closed[i] == false): true)
                        if (!mergeMatrixNeighborValue || needFilteringAgain) {
                          if (previousMatrixItems.every(arr => matrix[arr[0]][arr[1]] == 0)) {
                            currentMergeArray.push([horizonIndex, verticleIndex]);
                          } else {
                            //closedIndexes.forEach(item=>currentMergeArray.closed[item]=true);
                          }
                        } else {
                          //currentMergeArray.closed = [...Array(2)].map((item,index)=>currentMergeArray?.closed?.[index] || adjacentValue?.[index] || false);
                          addNewMergeArray();
                        }
                      } else {
                        addNewMergeArray();
                      }
                    }
                  }
                }
              }

              // Creates merges from a matrix: adjacent cells are merged if there is no line between them.
              // Returns null if any group of cells is not a rectangle.
              function buildMergesFromMatrix(
                matrix: number[][],
                rowsCount: number,
                colsCount: number
              ): Record<string, any> | null {
                const parent = Array.from({ length: rowsCount * colsCount }, (_, index) => index);
                const cellId = (row: number, col: number) => row * colsCount + col;

                const find = (id: number): number => {
                  while (parent[id] !== id) {
                    parent[id] = parent[parent[id]];
                    id = parent[id];
                  }
                  return id;
                };

                const union = (first: number, second: number) => {
                  const firstRoot = find(first);
                  const secondRoot = find(second);
                  if (firstRoot !== secondRoot) {
                    parent[Math.max(firstRoot, secondRoot)] = Math.min(firstRoot, secondRoot);
                  }
                };

                for (let row = 0; row < rowsCount; row++) {
                  for (let col = 0; col < colsCount; col++) {
                    // right boundary: matrix[2*row+1][2*(col+1)]
                    if (col + 1 < colsCount && !matrix[2 * row + 1][2 * (col + 1)]) {
                      union(cellId(row, col), cellId(row, col + 1));
                    }
                    // bottom boundary: matrix[2*(row+1)][2*col+1]
                    if (row + 1 < rowsCount && !matrix[2 * (row + 1)][2 * col + 1]) {
                      union(cellId(row, col), cellId(row + 1, col));
                    }
                  }
                }

                const groups: Record<number, number[][]> = {};
                for (let row = 0; row < rowsCount; row++) {
                  for (let col = 0; col < colsCount; col++) {
                    const root = find(cellId(row, col));
                    (groups[root] = groups[root] || []).push([row, col]);
                  }
                }

                const merges: Record<string, any> = {};

                for (const cells of Object.values(groups)) {
                  if (cells.length < 2) {
                    continue;
                  }

                  const rowStart = Math.min(...cells.map((cell) => cell[0]));
                  const rowEnd = Math.max(...cells.map((cell) => cell[0]));
                  const colStart = Math.min(...cells.map((cell) => cell[1]));
                  const colEnd = Math.max(...cells.map((cell) => cell[1]));

                  const height = rowEnd - rowStart + 1;
                  const width = colEnd - colStart + 1;

                  // Non-rectangular areas cannot be combined
                  if (height * width !== cells.length) {
                    return null;
                  }

                  const arr: string[] = [];
                  for (let row = rowStart; row <= rowEnd; row++) {
                    for (let col = colStart; col <= colEnd; col++) {
                      arr.push(`${row}-${col}`);
                    }
                  }

                  const widthArr: string[] = [];
                  for (let col = colStart; col <= colEnd; col++) {
                    widthArr.push(`${rowStart}-${col}`);
                  }

                  const heightArr: string[] = [];
                  for (let row = rowStart; row <= rowEnd; row++) {
                    heightArr.push(`${row}-${colStart}`);
                  }

                  merges[`${rowStart}-${colStart}`] = {
                    row: rowStart,
                    col: colStart,
                    arr,
                    widthArr,
                    heightArr,
                    width,
                    height,
                  };
                }

                return merges;
              }

              let merges = mergesArrays.reduce((prev, cur) => {
                let widthArr = cur.reduce((p, c) => {
                  if (!p.some(item => item[1] == c[1])) {
                    p.push(c);
                  }
                  return p;
                }, []);
                let heightArr = cur.reduce((p, c) => {
                  if (!p.some(item => item[0] == c[0])) {
                    p.push(c);
                  }
                  return p;
                }, []);
                prev[cur[0].join('-')] = {
                  row: cur[0][0],
                  col: cur[0][1],
                  arr: uniqueArr(cur.map(item => item.join('-'))),
                  widthArr: uniqueArr(widthArr.map(item => item.join('-'))),
                  heightArr: uniqueArr(heightArr.map(item => item.join('-'))),
                  width: widthArr.length,
                  height: heightArr.length,
                }
                return prev;
              }, {})

              let mergeAlias = Object.keys(merges).reduce((prev, cur) => {
                merges[cur].arr.forEach(item => {
                  if (cur != item) {
                    prev[item] = cur;
                  }
                })
                return prev;
              }, {})


              // The greedy merge may produce overlapping rectangles (one cell owned by two merges).
              // Text of such cells ends up in a hidden alias cell, so they are treated as broken too.
              const cellOwner = new Map<string, string>();
              const hasOverlappingMerge = Object.keys(merges).some(rootKey =>
                merges[rootKey].arr.some((cellKey: string) => {
                  const owner = cellOwner.get(cellKey);
                  if (owner !== undefined && owner !== rootKey) {
                    return true;
                  }
                  cellOwner.set(cellKey, rootKey);
                  return false;
                })
              );
              // Non-rectangular merges (arr.length != width * height) always result in broken HTML
              // (cells are lost or duplicated). We rebuild them directly from the matrix.
              const hasBrokenMerge =
                hasOverlappingMerge ||
                Object.keys(merges).some(key => {
                  const merge = merges[key];
                  return merge.arr.length !== merge.width * merge.height;
                });

              if (hasBrokenMerge) {
                const rebuiltMerges = buildMergesFromMatrix(
                  matrix,
                  yList.length - 1,
                  xList.length - 1
                );

                if (rebuiltMerges) {
                  merges = rebuiltMerges;
                  mergeAlias = Object.keys(merges).reduce((prev, cur) => {
                    merges[cur].arr.forEach((item) => {
                      if (cur != item) {
                        prev[item] = cur;
                      }
                    });
                    return prev;
                  }, {} as Record<string, string>);
                }
              }

              return { matrix, merges, mergeAlias };
            }

            horizons = horizons.filter(item => Number.isFinite(item.y));
            verticles = verticles.filter(item => Number.isFinite(item.x));

            const textAlignedGrid = inferTextAlignedGrid(tableGroup, verticles.length - 1, lineMaxWidth);

            if (textAlignedGrid) {
              verticles = textAlignedGrid.verticles;
              horizons = textAlignedGrid.horizons;
              Object.assign(tableGroup, {
                cols: textAlignedGrid.cols,
                rows: textAlignedGrid.rows,
                x: textAlignedGrid.x,
                y: textAlignedGrid.y,
                headerRows: textAlignedGrid.headerRows
              });
              // tableGroup.coordinates DO NOT touch it.
            }

            let matrixData = createMatrix(
              verticles,
              horizons
            );

            inferMergesFromFillRectangles({
              tableGroup,
              pageGroup: pageGroups[0],
              verticles,
              horizons,
              merges: matrixData.merges,
              mergeAlias: matrixData.mergeAlias,
              lineMaxWidth,
            });

            inferMergesFromAdjacentFills({
              tableGroup,
              pageGroup: pageGroups[0],
              verticles,
              horizons,
              merges: matrixData.merges,
              mergeAlias: matrixData.mergeAlias,
              lineMaxWidth,
            });

            inferHeaderRowSpans({
              tableGroup,
              verticles,
              horizons,
              merges: matrixData.merges,
              mergeAlias: matrixData.mergeAlias,
              lineMaxWidth
            });

            inferHeaderSpansFromText({
              tableGroup,
              verticles,
              horizons,
              merges: matrixData.merges,
              mergeAlias: matrixData.mergeAlias,
              lineMaxWidth,
            });

            validateColumnMerges({
              merges: matrixData.merges,
              mergeAlias: matrixData.mergeAlias,
              verticles, horizons,
              coordinates: tableGroup.coordinates || [],
            });

            inferGroupedHeaderSpans({
              tableGroup,
              verticles,
              horizons,
              merges: matrixData.merges,
              mergeAlias: matrixData.mergeAlias,
              lineMaxWidth,
            });

            Object.assign(tableGroup, {
              verticles,
              horizons,
              merges: matrixData.merges,
              mergeAlias: matrixData.mergeAlias,
              matrix: matrixData.matrix,
              filledRectangles,
              cellFills: computeCellFills({
                verticles,
                horizons,
                merges: matrixData.merges,
                mergeAlias: matrixData.mergeAlias,
                rectangles,
              }),
            });
          }

          return {
            tableGroups,
            pageGroups,
            pageBlocks: coordinates
          };
        }).then(function ({ tableGroups, pageGroups, pageBlocks }) {

          for (let tableIndex = 0; tableIndex < tableGroups.length; tableIndex++) {
            let tableGroup = tableGroups[tableIndex];

            function extractTableData(options) {
              let { verticles, horizons, coordinates, merges = {}, mergeAlias = {}, headerRows = {}, edges, tableGroup, pageGroup, lineMaxWidth, rectangles = [] } = options;
              // Sorting by requirements
              verticles = verticles.sort((a, b) => a.x - b.x);
              horizons = horizons.sort((a, b) => b.y - a.y); // Inverted y-axis
              // One visual line: baseline values within the margin of error (112.974 vs. 112.975).
              const SAME_BASELINE_TOLERANCE = 0.25;

              const sortedByY = [...coordinates].sort((a, b) => b.y - a.y);
              const visualLines: any[][] = [];

              for (const item of sortedByY) {
                const currentLine = visualLines[visualLines.length - 1];
                if (currentLine && Math.abs(currentLine[0].y - item.y) <= SAME_BASELINE_TOLERANCE) {
                  currentLine.push(item);
                } else {
                  visualLines.push([item]);
                }
              }

              coordinates = visualLines.flatMap(line => line.sort((a, b) => a.x - b.x));

              // Superscripts: a small raised block glued to the right edge of a bigger block
              // ("24.91" + raised "2"). It belongs to the same cell and must follow the host
              // text instead of being placed before it (which gives "224.91").
              const normalTextHeight = +findMod(coordinates.map(item => item.height)) || 0;
              const superscriptBlocks = new Set<any>();
              const superscriptsByHost = new Map<any, any[]>();

              if (normalTextHeight > 0) {
                coordinates.forEach(candidate => {
                  if (!candidate?.str?.trim() || !(candidate.height < normalTextHeight * 0.75)) {
                    return;
                  }

                  const gapLimit = Math.max(candidate.height * 0.75, 1);

                  const host = coordinates.find(other => {
                    if (other === candidate || !other?.str?.trim()) {
                      return false;
                    }

                    if (!(other.height >= candidate.height * 1.25)) {
                      return false;
                    }

                    const raised = candidate.y - other.y;
                    const hostRight = getBlockBottomLineRight(other);

                    return raised > 0.5
                      && raised <= other.height * 0.7
                      && Math.abs(candidate.x - hostRight) <= gapLimit;
                  });

                  if (host) {
                    superscriptBlocks.add(candidate);
                    superscriptsByHost.set(host, [...(superscriptsByHost.get(host) || []), candidate]);
                  }
                });
              }

              const rowsCount = horizons.length - 1;
              const colsCount = verticles.length - 1;
              const table = {
                array: Array.from({ length: rowsCount }, () => [...Array(colsCount)].map(i => ({ str: '' }))),
                html: null,
                json: null,
                htmlRows: null as HtmlRow[] | null,
                headerRowCount: 0,
              };
              const tablePos = Array.from({ length: rowsCount }, () => Array(colsCount).fill(null));
              // Columns where text PHYSICALLY lies. The text of a merged cell is stored in the merge root,
              // which may be a narrow pad column; that must not keep the pad column visible.
              const physicalTextColumns = new Set<number>();

              // ===== DIAGNOSTICS: try-catch with precise location =====
              try {
                const tableTop = horizons[0].y;
                const tableBottom = horizons[horizons.length - 1].y;
                const isInsideTableVertically = (value: number) => value <= tableTop && value > tableBottom;
                for (const item of coordinates) {
                  if (superscriptBlocks.has(item)) {
                    continue;
                  }
                  const y = item.transform[5];
                  // A block can start with a whitespace glyph standing far left of the first letter
                  // (" Total": the space is at x=501.6, the word at x=535.2). Place the block by the
                  // left edge of its VISIBLE text, otherwise it falls into the previous column.
                  const transform = item.transform;
                  const isHorizontal =
                    Math.abs(transform[1]) <= Math.abs(transform[0]) * 0.2 &&
                    Math.abs(transform[2]) <= Math.abs(transform[3]) * 0.2;

                  const visibleGlyphs = isHorizontal
                    ? (item.chars || []).filter(
                      (glyph: any) =>
                        glyph &&
                        typeof glyph === 'object' &&
                        typeof glyph.unicode === 'string' &&
                        glyph.unicode.trim() &&
                        Number.isFinite(glyph.x)
                    )
                    : [];
                  const visibleGlyphXs = visibleGlyphs.map((glyph: any) => glyph.x);
                  const x = visibleGlyphXs.length ? Math.min(...visibleGlyphXs) : transform[4];
                  const visibleRight = visibleGlyphs.length
                    ? Math.max(...visibleGlyphs.map((glyph: any) => glyph.x + (glyph.charWidth || 0)))
                    : x + (Number(item?.width) || 0);
                  // Looking for the column
                  // Column boundaries are averaged values of several actual lines and may be
                  // shifted by ~1pt from the actual line. Text that starts slightly to the left of the border
                  // (zero padding; for example, a caption in a 46.6-point box with a 47.5-point border)
                  // is assigned to the right-hand column. Set this to 0 to disable it.
                  const columnSnapTolerance = 1.5;
                  let col = -1;

                  for (let i = 0; i < verticles.length - 1; i++) {
                    if (x >= verticles[i].x && x < verticles[i + 1].x) {
                      const nextBorder = verticles[i + 1].x;
                      const hasNextColumn = i + 1 < verticles.length - 1;
                      const isJustBeforeNextBorder = nextBorder - x <= columnSnapTolerance;

                      // The snap is meant for text that starts a hair before its own cell. A fragment
                      // lying mostly on the left side of the border (an opening bracket under the rule)
                      // stays in the left cell.
                      const liesMostlyAfterBorder = !visibleGlyphs.length || (x + visibleRight) / 2 >= nextBorder;

                      col = hasNextColumn && isJustBeforeNextBorder && liesMostlyAfterBorder ? i + 1 : i;
                      break;
                    }
                  }

                  // Fallback: the text origin is outside the grid, but most of its
                  // horizontal extent belongs to a column.
                  if (col === -1 && Number.isFinite(x)) {
                    const itemWidth = Number(item?.width);

                    if (Number.isFinite(itemWidth) && itemWidth > 0) {
                      const itemLeft = Math.min(x, x + itemWidth);
                      const itemRight = Math.max(x, x + itemWidth);
                      const itemExtent = itemRight - itemLeft;

                      let bestCol = -1;
                      let bestOverlap = 0;

                      for (let i = 0; i < verticles.length - 1; i++) {
                        const overlap = Math.max(
                          0,
                          Math.min(itemRight, verticles[i + 1].x) -
                          Math.max(itemLeft, verticles[i].x)
                        );

                        if (overlap > bestOverlap) {
                          bestOverlap = overlap;
                          bestCol = i;
                        }
                      }

                      // Require most of the text extent to belong to one column.
                      if (bestCol !== -1 && bestOverlap / itemExtent >= 0.5) {
                        col = bestCol;
                      }
                    }
                  }

                  if (col === -1) {
                    continue;
                  }

                  // Looking for the row
                  let row = -1;
                  const lastRowIndex = horizons.length - 2;
                  const lastRowBottomTolerance = 0.5;

                  // A baseline that lies on an inner row boundary does not say which row the line belongs to.
                  // Text-only tables take their row borders from the edges of text boxes, and the bottom edge of
                  // a text box is its baseline, so the glyph box is entirely above the boundary and its middle decides.
                  const baselineBoundaryTolerance = 0.5;
                  const textHeight = Math.abs(transform[3]) || item.height || 0;
                  const isOnInnerRowBoundary =
                    isHorizontal &&
                    horizons.slice(1, -1).some((horizon: any) => Math.abs(horizon.y - y) <= baselineBoundaryTolerance);
                  const rowProbeY = isOnInnerRowBoundary ? y + textHeight / 2 : y;

                  for (let i = 0; i < horizons.length - 1; i++) {
                    const bottomBoundary = horizons[i + 1].y;
                    const lowerLimit = i === lastRowIndex ? bottomBoundary - lastRowBottomTolerance : bottomBoundary;
                    if (rowProbeY <= horizons[i].y && rowProbeY > lowerLimit) {
                      row = i;
                      break;
                    }
                  }
                  if (row === -1) {
                    continue;
                  }

                  // Follow alias chains to the visible root cell, so that text is never
                  // stored in a hidden alias cell.
                  physicalTextColumns.add(col);
                  let aliasCellKey = `${row}-${col}`;
                  for (let guard = 0; mergeAlias[aliasCellKey] && guard < 32; guard++) {
                    aliasCellKey = mergeAlias[aliasCellKey];
                  }
                  const rootMatch = /^(-?\d+)-(-?\d+)$/.exec(aliasCellKey);
                  if (rootMatch) {
                    row = Number(rootMatch[1]);
                    col = Number(rootMatch[2]);
                  }

                  // Protection from going abroad
                  if (row < 0 || row >= rowsCount || col < 0 || col >= colsCount || !table.array[row] || !table.array[row][col]) {
                    continue;
                  }

                  // Add text to the table
                  const cell = table.array[row][col];
                  const previousY = tablePos[row][col];
                  if (previousY !== null && Math.abs(previousY - y) > 5) {
                    cell['str'] += '\n';
                  } else if (
                    previousY !== null &&
                    cell['str'] &&
                    !/\s$/.test(cell['str']) &&
                    !/^\s/.test(item?.str || '')
                  ) {
                    // two separate blocks on one line in one cell: keep them apart
                    cell['str'] += ' ';
                  }
                  tablePos[row][col] = y;
                  cell['str'] += item?.str || '';


                  const attachedSuperscripts = superscriptsByHost.get(item);

                  if (attachedSuperscripts?.length) {
                    const cell = table.array[row][col];

                    attachedSuperscripts.forEach(superscript => {
                      const start = cell['str'].length;

                      cell['str'] += (superscript?.str || '').trim();
                      (cell['sup'] = cell['sup'] || []).push([start, cell['str'].length]);
                    });
                  }
                  if (item.fillColor) {
                    table.array[row][col]['fillColor'] = item.fillColor;
                  }
                  if (item.textColor) {
                    table.array[row][col]['textColor'] = item.textColor;
                  }

                  // Fallback for cell fill color:
                  // when the coordinate itself has no fillColor,
                  // find the rectangle matching the actual cell boundaries.
                  if (table.array[row][col]['fillColor'] == null) {
                    const mergeKey = `${row}-${col}`;
                    const mergeInfo = merges[mergeKey];

                    const rowSpan = mergeInfo?.height || 1;
                    const colSpan = mergeInfo?.width || 1;

                    const left = verticles[col]?.x;
                    const right = verticles[col + colSpan]?.x;
                    const top = horizons[row]?.y;
                    const bottom = horizons[row + rowSpan]?.y;

                    if (
                      Number.isFinite(left) &&
                      Number.isFinite(right) &&
                      Number.isFinite(top) &&
                      Number.isFinite(bottom)
                    ) {
                      const cellX1 = Math.min(left, right);
                      const cellX2 = Math.max(left, right);
                      const cellY1 = Math.min(top, bottom);
                      const cellY2 = Math.max(top, bottom);

                      const tolerance = Math.max(
                        1,
                        tableGroup?.borderSize || 0.57
                      );

                      const cellArea =
                        (cellX2 - cellX1) * (cellY2 - cellY1);

                      const fillRectangle = (rectangles || [])
                        .map(rectangle => {
                          const fillColor =
                            rectangle?.fillColor ??
                            (Array.isArray(rectangle?.fillRGBColor)
                              ? `rgb(${rectangle.fillRGBColor.join(',')})`
                              : null);

                          if (!fillColor) {
                            return null;
                          }

                          const x1 = Number(rectangle?.x ?? rectangle?.transform?.[4]);
                          const y1 = Number(rectangle?.y ?? rectangle?.transform?.[5]);
                          const width = Math.abs(Number(rectangle?.width) || 0);
                          const height = Math.abs(Number(rectangle?.height) || 0);

                          if (
                            !Number.isFinite(x1) ||
                            !Number.isFinite(y1) ||
                            width <= 0 ||
                            height <= 0 ||
                            cellArea <= 0
                          ) {
                            return null;
                          }

                          const overlapWidth = Math.max(
                            0,
                            Math.min(cellX2, x1 + width) - Math.max(cellX1, x1)
                          );

                          const overlapHeight = Math.max(
                            0,
                            Math.min(cellY2, y1 + height) - Math.max(cellY1, y1)
                          );

                          const coverage =
                            overlapWidth * overlapHeight / cellArea;

                          return { fillColor, coverage };
                        })
                        .filter(
                          (candidate): candidate is {
                            fillColor: string;
                            coverage: number;
                          } => candidate !== null && candidate.coverage >= 0.75
                        )
                        .sort((a, b) => b.coverage - a.coverage)[0];



                      if (fillRectangle) {
                        table.array[row][col]['fillColor'] = //old:fillRectangle.fillColor;
                          fillRectangle.fillColor ??
                          (
                            Array.isArray(fillRectangle.fillRGBColor)
                              ? `rgb(${fillRectangle.fillRGBColor.join(',')})`
                              : null
                          );
                      }
                    }
                  }

                }
              } catch (err) {
                throw err;
              }

              // Арабский и иврит лежат в PDF в визуальном порядке - приводим к логическому.
              // Каждая визуальная строка ячейки (разделитель \n) обрабатывается отдельно.
              table.array.forEach((row: any[]) => {
                row.forEach((cell: any) => {
                  if (!cell?.str || cell['sup']?.length) {
                    return;
                  }

                  cell.str = cell.str
                    .split('\n')
                    .map((line: string) => bidiVisualToLogical(line))
                    .join('\n');
                });
              });

              // A cell without its own fill inherits the fill of the rectangle
              // that completely encloses it (header background: fill + stroke path).
              {
                const filledRectangles = tableGroup?.filledRectangles || [];
                const containTolerance = lineMaxWidth / 2;

                if (filledRectangles.length) {
                  for (let r = 0; r < rowsCount; r++) {
                    for (let c = 0; c < colsCount; c++) {
                      const key = `${r}-${c}`;
                      if (mergeAlias[key]) {
                        continue;
                      }

                      const cell = table.array[r]?.[c];
                      if (!cell || cell['fillColor'] != null) {
                        continue;
                      }

                      const mergeInfo = merges[key];
                      const rowSpan = mergeInfo?.height || 1;
                      const colSpan = mergeInfo?.width || 1;

                      const left = verticles[c]?.x;
                      const right = verticles[c + colSpan]?.x;
                      const top = horizons[r]?.y;
                      const bottom = horizons[r + rowSpan]?.y;

                      if (![left, right, top, bottom].every(Number.isFinite)) {
                        continue;
                      }

                      const cellX1 = Math.min(left, right);
                      const cellX2 = Math.max(left, right);
                      const cellY1 = Math.min(top, bottom);
                      const cellY2 = Math.max(top, bottom);

                      // The last rectangle drawn (the top one) wins
                      let container = null;
                      for (const rect of filledRectangles) {
                        const isInside =
                          cellX1 >= rect.x - containTolerance &&
                          cellX2 <= rect.x + rect.width + containTolerance &&
                          cellY1 >= rect.y - containTolerance &&
                          cellY2 <= rect.y + rect.height + containTolerance;

                        if (isInside) {
                          container = rect;
                        }
                      }

                      if (container) {
                        cell['fillColor'] = container.fillColor;
                      }
                    }
                  }
                }
              }

              // Cells without a text based fill: empty cells and cells whose text sticks out of the
              // filled rectangle (computed from the page rectangles in the first pass)
              const cellFills = tableGroup?.cellFills || {};

              for (let r = 0; r < rowsCount; r++) {
                for (let c = 0; c < colsCount; c++) {
                  const cell = table.array[r]?.[c];
                  const fill = cellFills[`${r}-${c}`];

                  if (cell && cell['fillColor'] == null && fill) {
                    cell['fillColor'] = fill;
                  }
                }
              }

              // An HTML rowspan cannot cross the <thead>/<tbody> boundary, so every row covered
              // by a rowspan that starts inside the header must belong to the header as well.
              const extendHeaderRowCountOverRowSpans = (headerRowCount: number): number => {
                const spans = Object.values(merges) as Array<{ row: number; height: number }>;
                let extendedCount = headerRowCount;
                let changed = true;

                while (changed) {
                  changed = false;
                  for (const span of spans) {
                    const spanEnd = span.row + span.height;
                    if (span.row < extendedCount && spanEnd > extendedCount) {
                      extendedCount = spanEnd;
                      changed = true;
                    }
                  }
                }

                return Math.min(extendedCount, rowsCount);
              };

              // We consider only the sequence of ranges starting at the top of the table to be headers.
              // False “headers” in the middle of the table should not cause the first N rows to be converted to <th>.
              const topHeaderRowCount = (() => {
                const tolerance = lineMaxWidth;

                // Grouped ("47,824,589") or decimal ("12.5") numbers: a row mostly made of them is data.
                const isNumericLike = (text: string) =>
                  /^[-+]?\d{1,3}(?:[,\s]\d{3})+(?:\.\d+)?$|^[-+]?\d+[.,]\d+$/.test(text.trim());
                const isDataRow = (blocks: any[]) => {
                  const texts = (blocks || [])
                    .map(block => String(block?.str || '').trim())
                    .filter(Boolean);
                  return texts.length > 0 && texts.filter(isNumericLike).length * 2 > texts.length;
                };

                const ranges = Object.keys(headerRows)
                  .map(key => {
                    const match = /^(-?\d+(?:\.\d+)?)-(-?\d+(?:\.\d+)?)$/.exec(key);
                    if (!match) {
                      return null;
                    }
                    const first = Number(match[1]);
                    const second = Number(match[2]);
                    return {
                      top: Math.max(first, second),
                      bottom: Math.min(first, second),
                      blocks: headerRows[key],
                    };
                  })
                  .filter(Boolean)
                  .sort((a, b) => b.top - a.top);

                let chainEdge = horizons[0]?.y;
                let count = 0;
                for (const range of ranges) {
                  if (!Number.isFinite(chainEdge) || Math.abs(range.top - chainEdge) > tolerance) {
                    break;
                  }
                  if (isDataRow(range.blocks)) {
                    break;
                  }
                  chainEdge = range.bottom;
                  count++;
                }

                // `count` is the number of header RANGES, measured on group rows. The grid can have fewer
                // rows than that: horizon clustering merges boundaries closer than lineMaxWidth.
                // Never report more header rows than the grid rows that start above the end of the chain.
                const gridRowsInChain = horizons
                  .slice(0, -1)
                  .filter((horizon: any) => horizon.y > chainEdge + tolerance).length;

                return extendHeaderRowCountOverRowSpans(Math.min(count, gridRowsInChain));
              })();

              table.headerRowCount = topHeaderRowCount;

              const COLLAPSE_GUTTER_COLUMNS = true;
              const modalTextHeight = +findMod(coordinates.map(item => item.height)) || 0;
              const gutterColumns = new Set<number>();

              // A panel table is a text-aligned table inside a ruled frame. When the frame is its only ruling,
              // its columns are not ruled either, so an empty column between text columns is plain whitespace.
              const hasInnerRule = (values: number[] = [], bounds: number[] = []): boolean => {
                if (!bounds.length) {
                  return false;
                }
                const low = Math.min(...bounds) + lineMaxWidth;
                const high = Math.max(...bounds) - lineMaxWidth;
                return values.some(value => value > low && value < high);
              };
              const isRuledOnlyByFrame =
                !!tableGroup?.isPanelTable &&
                !hasInnerRule(tableGroup.edgesRows, tableGroup.rows) &&
                !hasInnerRule(tableGroup.edgesCols, tableGroup.cols) &&
                !(tableGroup.rectanglesRows || []).length;
              // Without any rules or fills an empty column is only an artefact of the column borders.
              const isTextOnlyTable =
                (!(tableGroup?.edgesRows || []).length && !(tableGroup?.rectanglesRows || []).length) || isRuledOnlyByFrame;

              if (COLLAPSE_GUTTER_COLUMNS && modalTextHeight > 0) {
                for (let c = 1; c < colsCount - 1; c++) {
                  const width = verticles[c + 1].x - verticles[c].x;

                  const isEmpty = !physicalTextColumns.has(c); //old:table.array.every(row => !(row[c]?.str || '').trim());


                  if (isEmpty && (width <= modalTextHeight * 1.2 || isTextOnlyTable)) {
                    gutterColumns.add(c);
                  }
                }
              }

              // Generate HTML table
              table.html = (() => {
                try {

                  DEBUG_LOG &&
                    console.error('[LAST ROW EDGES]', {
                      bottom: Math.min(...tableGroup.rows),
                      inGroup: (edges || [])
                        .filter(
                          (edge: any) =>
                            edge.width < lineMaxWidth &&
                            edge.height > lineMaxWidth &&
                            edge.y < Math.min(...tableGroup.rows) + 25
                        )
                        .map((edge: any) => ({
                          x: +edge.x.toFixed(3),
                          y: edge.y,
                          height: +edge.height.toFixed(3),
                          fake: !!edge._isFakeLine,
                          visible: isVisibleVector(edge),
                        })),
                    });

                  const headerRowCount = topHeaderRowCount; //Object.keys(headerRows).length;

                  const bandRectangles = uniqueArr(
                    [...(tableGroup?.rectangles || []), ...(pageGroup?.rectangles || [])].filter(
                      (rect: any) => rect?.fillColor && isVisibleVector(rect) && rect.width > 0 && rect.height > 0
                    ),
                    ['x', 'y', 'width', 'height']
                  );
                  const isBorderCarrier = (item: any): boolean =>
                    isVisibleVector(item) && !item['_isFakeLine'] && !isFillBandRemnant(item, bandRectangles);

                  // --- EDGES LOGIC ---

                  // We collect ALL visible real lines: group + page lines (in case of a split)
                  let groupEdges = [
                    ...(edges || []),
                    ...(tableGroup?.rectanglesEdges || [])
                  ].filter(isBorderCarrier);

                  // Adaptive tolerance: the thinner the real boundaries, the more accurate the matching
                  let borderSize = tableGroup?.borderSize || 0.57;
                  let tolerance = Math.max(lineMaxWidth * 2, borderSize * 4, 2);

                  // Bounding box of the current table — protection from neighboring tables/graphs
                  let tableBBox = {
                    x: [Math.min(...tableGroup.cols), Math.max(...tableGroup.cols)],
                    y: [Math.min(...tableGroup.rows), Math.max(...tableGroup.rows)]
                  };

                  // Fallback lines from the page, but only those that intersect with this table
                  let pageEdgesFiltered = [];

                  // the page-level rules around a table that sits inside a container belong to the container
                  if (pageGroup && !tableGroup?.hasContainerFrame) {
                    let candidates = [
                      ...(pageGroup.edges || []),
                      ...(pageGroup.rectanglesEdges || [])
                    ].filter(isBorderCarrier);

                    pageEdgesFiltered = candidates.filter((item) => {
                      // With several axes the function returns one result per axis: the edge belongs to the table
                      // when it intersects the table box along every one of them.
                      const ranges: any[] = checkRectangleRanges(item, tableBBox, {
                        axis: ['x', 'y'],
                        strict: false,
                        strictIntersecting: true,
                        tolerance
                      }) as any;

                      return ranges.every((range) => range.isIntersecting);
                    });

                    const bottomY = Math.min(...tableGroup.rows);
                    const isNearBottom = (edge: any): boolean => Math.abs(edge.y - bottomY) <= 3;
                    const describeEdge = (edge: any) => ({
                      x: +edge.x.toFixed(3),
                      y: +edge.y.toFixed(4),
                      width: +edge.width.toFixed(3),
                      height: +edge.height.toFixed(3),
                    });

                    DEBUG_LOG &&
                      console.error('[BOTTOM BORDER POOL]', {
                        bottom: bottomY,
                        bbox: tableBBox,
                        onPage: candidates.filter(isNearBottom).map(describeEdge),
                        passedBBox: pageEdgesFiltered.filter(isNearBottom).map(describeEdge),
                      });
                  }

                  let allEdges = uniqueArr([...groupEdges, ...pageEdgesFiltered], ['x', 'y', 'width', 'height']);
                  let hasAnyBorders = groupEdges.length > 0 || pageEdgesFiltered.length > 0;

                  // Thin fill stripes (rendering artifacts over lines, thickness ~0.03)
                  // should not be taken into account when selecting the modal table frame color —
                  // otherwise, the white “covers” of the cells override the actual border color.
                  const minCarrierThickness = 0.1;
                  let tableBorderColor = hasAnyBorders ? findMod(
                    allEdges
                      .filter(item => Math.min(item.width, item.height) >= minCarrierThickness)
                      .map(item => item.strokeColor || item.fillColor)
                      .filter(Boolean)
                  ) : null;

                  const THIN_EDGE_THICKNESS = 0.3; // тот же порог, что и в collectBorderColors
                  const thinEdgeTolerance = Math.max(borderSize * 3, 1.5);

                  const horizontalAxes: number[] = horizons.map((horizon: any) => horizon.y);
                  const verticalAxes: number[] = verticles.map((vertical: any) => vertical.x);

                  // An edge refers only to the nearest grid line. Otherwise, for lines that are closer to each other
                  // than the tolerance, a single edge would fall on two boundaries at once.
                  function isNearestGridAxis(edgeAxis: number, lineAxis: number, axes: number[]): boolean {
                    const distance = Math.abs(edgeAxis - lineAxis);
                    return axes.every((axis: number) => Math.abs(edgeAxis - axis) >= distance - 1e-6);
                  }
                  const borderAxisTolerance = Math.max(
                    1.5,
                    Math.min(borderSize * 3, 2)
                  );



                  const LINE_PATTERN_MIN_COVERAGE = 0.75;
                  const borderCandidatesCache: Record<string, Array<[string, number]>> = {};

                  // Colours of visible rules lying on an ideal segment, ordered by covered length.
                  function collectBorderColors(
                    idealLine: any,
                    pool: any[],
                    isHorizontalIdeal: boolean,
                    idealLength: number
                  ): Array<[string, number]> {
                    const overlapByColor: Record<string, number> = {};

                    // A line that merely touches a segment with its edge (0.24pt from the adjacent column) is not considered its boundary.
                    // The threshold is applied to each line separately: the sum of multiple touches exceeded it
                    const minimalOverlap = Math.min(idealLength * 0.05, 1);

                    for (const edge of pool) {
                      const edgeColor = edge.isLinePath ? edge.strokeColor : edge.strokeColor || edge.fillColor;
                      if (!edgeColor) continue;

                      const isHorizontalEdge = edge.height < lineMaxWidth && edge.width > lineMaxWidth;
                      const isVerticalEdge = edge.width < lineMaxWidth && edge.height > lineMaxWidth;
                      if (isHorizontalIdeal ? !isHorizontalEdge : !isVerticalEdge) continue;

                      const lineAxis = isHorizontalIdeal ? idealLine.y1 : idealLine.x1;
                      const edgeCenter = isHorizontalIdeal ? edge.y + edge.height / 2 : edge.x + edge.width / 2;
                      const axisMatch =
                        Math.abs((isHorizontalIdeal ? edge.y : edge.x) - lineAxis) <= tolerance &&
                        isNearestGridAxis(edgeCenter, lineAxis, isHorizontalIdeal ? horizontalAxes : verticalAxes);
                      if (!axisMatch) continue;

                      const overlap = isHorizontalIdeal
                        ? Math.min(edge.x + edge.width, Math.max(idealLine.x1, idealLine.x2)) -
                        Math.max(edge.x, Math.min(idealLine.x1, idealLine.x2))
                        : Math.min(edge.y + edge.height, Math.max(idealLine.y1, idealLine.y2)) -
                        Math.max(edge.y, Math.min(idealLine.y1, idealLine.y2));
                      if (!(overlap > 0)) continue;
                      if (overlap < minimalOverlap) continue; // NEW

                      // Zero-thickness fills are artefacts; a stroked hairline is a real rule.
                      const thickness = isHorizontalIdeal ? edge.height : edge.width;
                      const isHairlineStroke = thickness === 0 && !!edge.strokeColor;
                      if (thickness > 0.3 || isHairlineStroke) {
                        overlapByColor[edgeColor] = (overlapByColor[edgeColor] || 0) + overlap;
                      }
                    }

                    return Object.entries(overlapByColor)
                      .filter(([, overlap]) => overlap >= minimalOverlap)
                      .sort((first, second) => second[1] - first[1]);
                  }

                  // A rule that only ends next to the segment is not its border: require that
                  // it really covers a part of the segment.
                  function hasRuleNearSegment(idealLine: any, isHorizontalIdeal: boolean, idealLength: number): boolean {
                    let coverage = 0;
                    const minimalOverlap = Math.min(idealLength * 0.05, 1);
                    allEdges.forEach(edge => {
                      const isHorizontalEdge = edge.height < lineMaxWidth && edge.width > lineMaxWidth;
                      const isVerticalEdge = edge.width < lineMaxWidth && edge.height > lineMaxWidth;
                      if (isHorizontalIdeal ? !isHorizontalEdge : !isVerticalEdge) return;

                      const lineAxis = isHorizontalIdeal ? idealLine.y1 : idealLine.x1;
                      const edgeAxis = isHorizontalIdeal ? edge.y : edge.x;
                      const edgeCenter = isHorizontalIdeal ? edge.y + edge.height / 2 : edge.x + edge.width / 2;
                      const recordedThickness = isHorizontalIdeal ? edge.height : edge.width;

                      // Fill without outline with a thin specified thickness—weak indication of a line:
                      // We accept it only if it lies exactly on the grid line.
                      const allowedOffset = !edge.strokeColor && recordedThickness <= THIN_EDGE_THICKNESS ? thinEdgeTolerance : tolerance;

                      const axisMatch =
                        Math.abs(edgeAxis - lineAxis) <= allowedOffset &&
                        isNearestGridAxis(edgeCenter, lineAxis, isHorizontalIdeal ? horizontalAxes : verticalAxes);

                      if (!axisMatch) return;


                      const from = isHorizontalIdeal ? Math.min(idealLine.x1, idealLine.x2) : Math.min(idealLine.y1, idealLine.y2);
                      const to = isHorizontalIdeal ? Math.max(idealLine.x1, idealLine.x2) : Math.max(idealLine.y1, idealLine.y2);
                      const start = isHorizontalIdeal ? edge.x : edge.y;
                      const end = start + (isHorizontalIdeal ? edge.width : edge.height);

                      const overlap = Math.max(0, Math.min(end, to) - Math.max(start, from));
                      if (overlap >= minimalOverlap) {
                        coverage += overlap;
                      }
                    });
                    return coverage >= idealLength * 0.25;
                  }

                  function explainSegment(idealLine: any, isHorizontalIdeal: boolean) {
                    return allEdges
                      .filter(edge => {
                        const isHorizontalEdge = edge.height < lineMaxWidth && edge.width > lineMaxWidth;
                        const isVerticalEdge = edge.width < lineMaxWidth && edge.height > lineMaxWidth;
                        if (isHorizontalIdeal ? !isHorizontalEdge : !isVerticalEdge) return false;

                        const offset = isHorizontalIdeal ? Math.abs(edge.y - idealLine.y1) : Math.abs(edge.x - idealLine.x1);
                        return offset <= tolerance;
                      })
                      .map(edge => ({
                        axisOffset: +(isHorizontalIdeal ? Math.abs(edge.y - idealLine.y1) : Math.abs(edge.x - idealLine.x1)).toFixed(2),
                        from: +(isHorizontalIdeal ? edge.x : edge.y).toFixed(2),
                        length: +(isHorizontalIdeal ? edge.width : edge.height).toFixed(2),
                        thickness: +(isHorizontalIdeal ? edge.height : edge.width).toFixed(2),
                        color: edge.strokeColor || edge.fillColor || null,
                      }));
                  }

                  function getSegmentColorCandidates(idealLine: any, isHorizontalIdeal: boolean): Array<[string, number]> {
                    const cacheKey = `${isHorizontalIdeal ? 'h' : 'v'}:${idealLine.x1.toFixed(2)},${idealLine.y1.toFixed(2)},${idealLine.x2.toFixed(2)},${idealLine.y2.toFixed(2)}`;
                    if (borderCandidatesCache[cacheKey]) {
                      return borderCandidatesCache[cacheKey];
                    }

                    const idealLength = isHorizontalIdeal
                      ? Math.abs(idealLine.x2 - idealLine.x1)
                      : Math.abs(idealLine.y2 - idealLine.y1);
                    let candidates: Array<[string, number]> = [];

                    if (idealLength > 0) {
                      candidates = collectBorderColors(idealLine, groupEdges, isHorizontalIdeal, idealLength);
                      if (!candidates.length && pageEdgesFiltered.length > 0) {
                        candidates = collectBorderColors(idealLine, pageEdgesFiltered, isHorizontalIdeal, idealLength);
                      }
                      if (
                        !candidates.length &&
                        hasAnyBorders &&
                        tableBorderColor &&
                        hasRuleNearSegment(idealLine, isHorizontalIdeal, idealLength)
                      ) {
                        candidates = [[tableBorderColor, idealLength]];
                      }
                    }

                    borderCandidatesCache[cacheKey] = candidates;
                    return candidates;
                  }

                  // Fill of a grid cell (merged cells resolve to their root).
                  // Outside the table, and cells without fill, are the page itself.
                  function getCellFillAt(row: number, col: number): string | null {
                    if (row < 0 || col < 0 || row >= rowsCount || col >= colsCount) {
                      return null;
                    }
                    const rootKey = mergeAlias[`${row}-${col}`] || `${row}-${col}`;
                    const [rootRow, rootCol] = rootKey.split('-').map(Number);
                    return table.array[rootRow]?.[rootCol]?.['fillColor'] ?? null;
                  }

                  // Внешние линии таблицы (верх и низ) могут лежать за границей строк сетки
                  // на толщину линии. В group.edges они не попадают, а контур заливки шапки
                  // того же цвета, что и заливка, отбрасывается как "поглощённый".
                  // Берём такие линии со страницы - только для самой верхней и самой нижней линии.
                  const outerRuleReach = Math.max(lineMaxWidth * 2, borderSize * 4, 2);
                  const outerTableWidth = tableBBox.x[1] - tableBBox.x[0];

                  const outerRuleEdges = tableGroup?.hasContainerFrame ? [] : (pageGroup?.edges || []).filter((edge: any) => {
                    if (!isBorderCarrier(edge)) {
                      return false;
                    }

                    if (!(edge.height < lineMaxWidth && edge.width > lineMaxWidth)) {
                      return false;
                    }

                    const center = edge.y + edge.height / 2;
                    const nearTop = Math.abs(center - tableBBox.y[1]) <= outerRuleReach;
                    const nearBottom = Math.abs(center - tableBBox.y[0]) <= outerRuleReach;

                    if (!nearTop && !nearBottom) {
                      return false;
                    }

                    const overlap =
                      Math.min(edge.x + edge.width, tableBBox.x[1]) -
                      Math.max(edge.x, tableBBox.x[0]);

                    return outerTableWidth > 0 && overlap >= outerTableWidth * 0.85;
                  });

                  // One colour per slot of a grid line. A slot is the stretch of the line
                  // between two neighbouring cells; the fills of both are known.
                  function planGridLine(isHorizontalLine: boolean, lineIndex: number): Array<string | null> {
                    const axis = isHorizontalLine ? horizons[lineIndex].y : verticles[lineIndex].x;
                    const slots: Array<{ from: number; to: number; fills: Array<string | null> }> = [];

                    if (isHorizontalLine) {
                      for (let col = 0; col < colsCount; col++) {
                        const centerX = (verticles[col].x + verticles[col + 1].x) / 2;
                        slots.push({
                          from: verticles[col].x,
                          to: verticles[col + 1].x,
                          fills: [
                            ...getSideFills(
                              lineIndex - 1,
                              col,
                              centerX,
                              axis + outsideProbeOffset,
                              true,
                              axis
                            ),
                            ...getSideFills(
                              lineIndex,
                              col,
                              centerX,
                              axis - outsideProbeOffset,
                              true,
                              axis
                            )
                          ]
                        });
                      }
                    } else {
                      for (let row = 0; row < rowsCount; row++) {
                        const centerY = (horizons[row].y + horizons[row + 1].y) / 2;
                        slots.push({
                          from: horizons[row + 1].y,
                          to: horizons[row].y,
                          fills: [
                            ...getSideFills(
                              row,
                              lineIndex - 1,
                              axis - outsideProbeOffset,
                              centerY,
                              false,
                              axis
                            ),
                            ...getSideFills(
                              row,
                              lineIndex,
                              axis + outsideProbeOffset,
                              centerY,
                              false,
                              axis
                            )
                          ]
                        });
                      }
                    }

                    // A genuine border is the first candidate colour that is not just the
                    // edge of a neighbouring fill.

                    const isOuterHorizontalLine =
                      isHorizontalLine && (lineIndex === 0 || lineIndex === horizons.length - 1);

                    const genuine = slots.map((slot) => {
                      const idealLine = isHorizontalLine
                        ? { x1: slot.from, y1: axis, x2: slot.to, y2: axis }
                        : { x1: axis, y1: slot.from, x2: axis, y2: slot.to };

                      const isNotAbsorbed = ([color]: [string, number]): boolean =>
                        !isBorderAbsorbedByFills(color, slot.fills);

                      let candidates = getSegmentColorCandidates(idealLine, isHorizontalLine).filter(
                        isNotAbsorbed
                      );

                      // верх/низ: единственный найденный цвет совпал с заливкой шапки
                      if (!candidates.length && isOuterHorizontalLine && outerRuleEdges.length) {
                        candidates = collectBorderColors(
                          idealLine,
                          outerRuleEdges,
                          true,
                          Math.abs(idealLine.x2 - idealLine.x1)
                        ).filter(isNotAbsorbed);
                      }

                      // A color that matches the fill of one of the adjacent cells is the edge of that fill itself
                      // (legend below the table), not the table border; it is used only if there are no other candidates
                      const ownBorder = candidates.find(
                        ([color]) => !slot.fills.some((fill) => fill && fill === color)
                      );
                      const candidate = ownBorder || candidates[0];

                      return candidate ? candidate[0] : null;
                    });

                    const lengthOf = (slot: { from: number; to: number }) => Math.max(0, slot.to - slot.from);
                    const totalLength = slots.reduce((sum, slot) => sum + lengthOf(slot), 0);
                    const weights: Record<string, number> = {};
                    genuine.forEach((color, index) => {
                      if (color) weights[color] = (weights[color] || 0) + lengthOf(slots[index]);
                    });
                    const coveredLength = Object.values(weights).reduce((sum, value) => sum + value, 0);

                    if (coveredLength === 0) {
                      return genuine;
                    }
                    // The line clearly has a rule: bridge holes in the middle of it, so that cells that lost
                    // their share of the rule do not produce 1px shifts. The line is never extended beyond
                    // its first and last genuine segment: a boundary that is absent at the end of a line
                    // (e.g. in the last row of a table) is really absent.
                    if (coveredLength >= totalLength * LINE_PATTERN_MIN_COVERAGE) {//!BUGFIX row_span.pdf footer border-color
                      const dominant = Object.entries(weights).sort((a, b) => b[1] - a[1])[0][0];
                      const firstGenuine = genuine.findIndex(color => color !== null);
                      const lastGenuine =
                        genuine.length - 1 - [...genuine].reverse().findIndex(color => color !== null);

                      return genuine.map((color, index) =>
                        color !== null
                          ? color
                          : index > firstGenuine && index < lastGenuine
                            ? dominant
                            : null
                      );
                    }

                    return genuine;
                  }

                  function pickSideColor(colors: Array<string | null>): string | null {
                    if (!colors?.length) {
                      return null;
                    }
                    const weights: Record<string, number> = {};
                    colors.forEach(color => {
                      if (color) weights[color] = (weights[color] || 0) + 1;
                    });
                    const best = Object.entries(weights).sort((a, b) => b[1] - a[1])[0];
                    return best ? best[0] : null;
                  }

                  // Filled rectangles that lie right beyond the table (a footer, a title band, ...).
                  // They were cut off from the table, but their outline is painted in their fill colour
                  // and must not become the colour of the table border.
                  const outsideFillRects = (pageGroup?.rectangles || []).filter(
                    (rect: any) => rect?.fillColor && Number(rect.width) > 0 && Number(rect.height) > 0
                  );
                  const outsideProbeOffset = Math.max((tableGroup?.borderSize || 0.57) * 3, 2);

                  function getFillsAtPoint(
                    x: number,
                    y: number,
                    isHorizontalLine: boolean,
                    axis: number
                  ): Array<string | null> {
                    // The direction of the outer side relative to the line.
                    const side = Math.sign((isHorizontalLine ? y : x) - axis);

                    if (!side) {
                      return [null];
                    }

                    // A fill can adjoin a line within the thickness of its outline.
                    // This has nothing to do with the distance by which the probe point is offset.
                    const fillContactTolerance = Math.max(
                      Number(tableGroup?.borderSize) || 0.57,
                      0.5
                    );

                    const along = isHorizontalLine ? x : y;

                    const fills = outsideFillRects
                      .filter((rect: any) => {
                        if (!rect?.fillColor) {
                          return false;
                        }

                        const rectAlongStart = isHorizontalLine
                          ? Math.min(rect.x, rect.x + rect.width)
                          : Math.min(rect.y, rect.y + rect.height);

                        const rectAlongEnd = isHorizontalLine
                          ? Math.max(rect.x, rect.x + rect.width)
                          : Math.max(rect.y, rect.y + rect.height);

                        // The projection of a point on a line must fall within the rectangle.
                        if (along < rectAlongStart || along > rectAlongEnd) {
                          return false;
                        }

                        const rectNormalStart = isHorizontalLine
                          ? Math.min(rect.y, rect.y + rect.height)
                          : Math.min(rect.x, rect.x + rect.width);

                        const rectNormalEnd = isHorizontalLine
                          ? Math.max(rect.y, rect.y + rect.height)
                          : Math.max(rect.x, rect.x + rect.width);

                        // The rectangle must be on the correct side of the line
                        // or cross it.
                        const hasAreaOnSide =
                          side > 0
                            ? rectNormalEnd >= axis
                            : rectNormalStart <= axis;

                        if (!hasAreaOnSide) {
                          return false;
                        }

                        // The distance from the line to the nearest edge of the rectangle.
                        // If the rectangle intersects the line, the distance is zero.
                        const distance =
                          side > 0
                            ? Math.max(0, rectNormalStart - axis)
                            : Math.max(0, axis - rectNormalEnd);

                        return distance <= fillContactTolerance;
                      })
                      .map((rect: any) => rect.fillColor as string);

                    return fills.length ? fills : [null];
                  }

                  // Fill(s) of one side of a grid line: the cell inside the table, or whatever
                  // is painted at the probe point when the side lies beyond the table.
                  function getSideFills(
                    row: number,
                    col: number,
                    probeX: number,
                    probeY: number,
                    isHorizontalLine: boolean,
                    axis: number
                  ): Array<string | null> {
                    const inside =
                      row >= 0 &&
                      col >= 0 &&
                      row < rowsCount &&
                      col < colsCount;

                    return inside
                      ? [getCellFillAt(row, col)]
                      : getFillsAtPoint(probeX, probeY, isHorizontalLine, axis);
                  }



                  const horizontalPlan = horizons.map((_: any, index: number) => planGridLine(true, index));
                  const verticalPlan = verticles.map((_: any, index: number) => planGridLine(false, index));
                  // --- END EDGES LOGIC ---

                  // A row carries nothing: no text, no fill, no side borders, and no merged cell of another row reaches into it.
                  // Its top and bottom lines stay on the neighbouring rows (their own borders), so nothing visible is lost.
                  const isBlankRow = (r: number): boolean => {
                    for (let c = 0; c < colsCount; c++) {
                      const key = `${r}-${c}`;
                      const root = mergeAlias[key];
                      if (root) {
                        if (!root.startsWith(`${r}-`)) return false; // covered by a cell from another row
                        continue;
                      }
                      const cell = table.array[r]?.[c];
                      if (!cell || (cell['str'] || '').trim() || cell['fillColor'] || cell['images']?.length) return false;

                      const merge = merges[key];
                      if (merge && merge.height > 1) return false;
                      const colSpan = merge?.width || 1;
                      if (pickSideColor(verticalPlan[c]?.slice(r, r + 1)) || pickSideColor(verticalPlan[c + colSpan]?.slice(r, r + 1))) {
                        return false;
                      }
                    }
                    return true;
                  };

                  // Only the blank rows right after the header (the case at hand). Remove `break` to drop blank rows anywhere in the body.
                  const blankRows = new Set<number>();
                  for (let r = headerRowCount; r < table.array.length; r++) {
                    if (!isBlankRow(r)) break;
                    blankRows.add(r);
                  }


                  const htmlRows: HtmlRow[] = [];

                  for (let r = 0; r < table.array.length; r++) {
                    if (!table.array[r] || blankRows.has(r)) {
                      continue;
                    }

                    const tagName = r < headerRowCount ? 'th' : 'td';
                    const cells: HtmlCell[] = [];

                    for (let c = 0; c < table.array[r].length; c++) {
                      const r_c = `${r}-${c}`;

                      if (mergeAlias[r_c]) continue;
                      if (!table.array[r][c]) continue;

                      const spanWidth = merges[r_c]?.width || 1;
                      let visibleSpan = spanWidth;

                      for (let k = c; k < c + spanWidth; k++) {
                        if (gutterColumns.has(k)) {
                          visibleSpan--;
                        }
                      }

                      if (visibleSpan <= 0) continue;

                      const fillColor = table.array[r][c]['fillColor'];
                      const textColor = table.array[r][c]['textColor'];
                      const cellBorders = { top: null, right: null, bottom: null, left: null };
                      const mergeInfo = merges[r_c];
                      const rowSpan = mergeInfo ? mergeInfo.height : 1;
                      const colSpan = mergeInfo ? mergeInfo.width : 1;

                      cellBorders.top = pickSideColor(horizontalPlan[r]?.slice(c, c + colSpan));
                      cellBorders.bottom = pickSideColor(horizontalPlan[r + rowSpan]?.slice(c, c + colSpan));
                      cellBorders.left = pickSideColor(verticalPlan[c]?.slice(r, r + rowSpan));
                      cellBorders.right = pickSideColor(verticalPlan[c + colSpan]?.slice(r, r + rowSpan));

                      let borderStyle = '';

                      if (cellBorders.top) borderStyle += `border-top: 1px solid ${cellBorders.top};`;
                      if (cellBorders.right) borderStyle += `border-right: 1px solid ${cellBorders.right};`;
                      if (cellBorders.bottom) borderStyle += `border-bottom: 1px solid ${cellBorders.bottom};`;
                      if (cellBorders.left) borderStyle += `border-left: 1px solid ${cellBorders.left};`;
                      if (textColor) borderStyle += `color: ${textColor};`;

                      const cellData = table.array[r][c];
                      const lineBreaksToHtml = (value: string) => value.replace(/\n/gim, '<br>');
                      const text = cellData['str'] || ' ';
                      let safeStr = lineBreaksToHtml(text);

                      if (cellData['sup']?.length) {
                        let markup = '';
                        let position = 0;

                        cellData['sup'].forEach(([start, end]) => {
                          markup += lineBreaksToHtml(text.slice(position, start)) + '<sup>' + text.slice(start, end) + '</sup>';
                          position = end;
                        });

                        safeStr = markup + lineBreaksToHtml(text.slice(position));
                      }

                      cells.push({
                        col: c,
                        tagName,
                        style: `${borderStyle}${fillColor ? ` background-color: ${fillColor};` : ''}`,
                        colSpan: visibleSpan,
                        rowSpan: merges[r_c]?.height || 1,
                        content: safeStr,
                      });
                    }

                    htmlRows.push({ row: r, isHeader: r < headerRowCount, cells });
                  }

                  table.htmlRows = htmlRows;

                  return renderTableHtml(htmlRows);
                } catch (err) {
                  throw err;
                }
              })();

              // Generate JSON table
              table.json = buildTableJson(table.array, merges, topHeaderRowCount);

              return {
                table,
                width: colsCount,
                height: rowsCount
              };
            }

            let tableData = extractTableData({
              verticles: tableGroup.verticles,
              horizons: tableGroup.horizons,
              coordinates: tableGroup.coordinates,
              merges: tableGroup.merges,
              mergeAlias: tableGroup.mergeAlias,
              headerRows: tableGroup.headerRows,
              edges: tableGroup.edges,
              tableGroup: tableGroup,
              pageGroup: pageGroups[0],
              lineMaxWidth: lineMaxWidth,
              rectangles: tableGroup.rectangles,
            });

            // A table needs at least a header and one body row: a single line of text is not a table.
            const nonEmptyRows = tableData.table.array.filter(row =>
              row.some(cell => (cell?.str || '').trim().length > 0)
            ).length;
            // a continuation can legitimately hold a single row (the last one that did not fit on the previous page)
            const minNonEmptyRows = tableGroup.isContinuationCandidate ? 1 : 2;

            // A grid without any text is a decoration (a filled box, a frame, shadows), not a table
            if (tableData.table.array.length && nonEmptyRows >= minNonEmptyRows) {
              tableGroup.tableData = tableData;
            }
          }

          if (debugTrace?.options?.onReport) {

            function stripDebugMetadata(roots: unknown[]): void {
              const seen = new WeakSet<object>();

              const visit = (value: any): void => {
                if (!value || typeof value !== 'object' || seen.has(value)) return;
                seen.add(value);
                delete value.__pdfTraceOpIndex;
                delete value.__pdfTraceOpIndexes;
                for (const key of Object.keys(value)) visit(value[key]);
              };

              for (const root of roots) visit(root);
            }

            const options = debugTrace.options;
            const expectedHtml = typeof options.expectedHtml === 'string'
              ? options.expectedHtml
              : options.expectedHtml?.[debugTrace.pageNumber];

            const groups = debugTrace.tableGroups || [];
            const tables = groups
              .filter((group: any) => !!group?.tableData?.table?.array)
              .map((group: any) => ({
                group,
                array: group.tableData.table.array,
              }));

            const text = buildDebugReport({
              pageNumber: debugTrace.pageNumber,
              pageSize: debugTrace.pageSize,
              opList: debugTrace.opList,
              pdfjsOps: debugTrace.pdfjsOps,
              pdfjsItems: debugTrace.pdfjsItems,
              items: debugTrace.items,
              edges: debugTrace.edges,
              rectangles: debugTrace.rectangles,
              lineMaxWidth: debugTrace.lineMaxWidth,
              tableGroups: groups,
              tables,
              level: options.level,
              region: options.region,
              maxItems: options.maxItems,
              numberDigits: options.numberDigits,
              minify: options.minify,
              opWindow: options.opWindow,
              compareTextPositions: options.compareTextPositions,
              expectedHtml,
            });

            try {
              options.onReport({ page: debugTrace.pageNumber, text });
            } finally {
              stripDebugMetadata(debugTrace.cleanupRoots);
            }
          }

          const ownGroups = tableGroups.filter(group => group.tableData);

          return {
            page: pageNum,
            pageSize: { width: pageWidth, height: pageHeight },
            pageBlocks,
            tableGroups: ownGroups.filter(group => !group.isContinuationCandidate),
            candidates: ownGroups.filter(group => group.isContinuationCandidate),
            pageGroup: pageGroups[0],
          } as ParsedPage;

        });
      });
    };

    async function runPages() {
      const pageLinker = linkPages
        ? createPageLinker({
          numPages,
          parsePage: loadPage,
          findRegions: (hints, page) =>
            searchContinuationRegions(hints, page.pageGroup?.rectangles || [], page.pageGroup?.edges || []),
          trace: DEBUG_LOG ? (message, details) => console.error('[PAGE LINK]', message, details) : undefined,
        })
        : null;

      for (let idx = 0; idx < pagesToProcess.length; idx++) {
        const pageNum = pagesToProcess[idx];
        const parsed = pageLinker ? await pageLinker.getLinkedPage(pageNum) : await loadPage(pageNum);

        result.pageTables.push({ page: pageNum, tableGroups: parsed.tableGroups, pageGroup: parsed.pageGroup });
        result.currentPage++;

        if ('function' === typeof onProgress) {
          onProgress(result);
        }

        await yieldToMain();// we give control to the browser between the pages — the tab does not hang
      }

      return result;
    }
    return runPages();
  };

  async function extractorRun(options) {
    const { dataArray, onProgress, onSuccess, onError, pages, debug, linkPages } = options;

    let docParams: any = { data: dataArray };
    if (standardFontDataUrl) {
      docParams.standardFontDataUrl = standardFontDataUrl;
    }
    let documentLoadingTask = await pdfjs.getDocument(docParams);
    let documentProxy = await documentLoadingTask.promise;
    try {
      const extractorResults = await extractor({ doc: documentProxy, onProgress, pages, debugOptions: debug, linkPages });
      let results = { extractorResults, documentProxy };
      if (onSuccess) {
        onSuccess(results);
      }
      return results;
    } catch (err) {
      if (onError) {
        onError(err);
      }
      throw err;
    }
  }

  return { extractorRun };
}
