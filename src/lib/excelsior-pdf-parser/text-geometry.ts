import { DEBUG_LOG } from "./pdf-log";

export function isRotatedText(item) {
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

export function isRotatedTextItem(item) {
    const t = item?.transform;
    if (!t || t.length < 4) return false;
    return (
        Math.abs(t[0]) < 0.01 &&
        Math.abs(t[3]) < 0.01 &&
        (Math.abs(t[1]) > 0.01 || Math.abs(t[2]) > 0.01)
    );
}


export function isRotated90(item) {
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

export function normalizeRotatedAnchor(item) {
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

export function isHorizontalText(item: any) {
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

export function getTextAnchor(item) {
    return {
        x: Number(item?.transform?.[4] || 0),
        y: Number(item?.transform?.[5] || 0)
    };
}

export function getTextTransformDirection(item) {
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

export function getTextNormal(item) {
    const [x, y] = getTextTransformDirection(item);

    return [
        -y,
        x
    ];
}

export function getTextLineDistance(firstItem, secondItem) {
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

/**
 * A pdf.js element can be considered a fragment pair only if it appears on the same line:
 * A match of tokens (periods, spaces, numbers) without this condition is not considered “the same text.”
 */
export function isOnSameTextLine(candidate: any, fragment: any): boolean {
    if (!candidate?.transform || !fragment?.transform) return true;
    if (isRotatedTextItem(candidate) || isRotatedTextItem(fragment)) return true;

    const tolerance = Math.max(Math.max(candidate.height || 0, fragment.height || 0) * 0.75, 1);
    return Math.abs(candidate.transform[5] - fragment.transform[5]) <= tolerance;
}

export function isSameFont(a, b) {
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
export function isNumericDataText(text: string): boolean {
  return /^(?:[-+]?\d+[.,]\d+|[△▲]\d+(?:[.,]\d+)*|[―—–])$/u.test(text.trim());
}

export function getItemRight(item: any): number {
    const rights = (item?.chars || [])
        .filter(
            (glyph: any) =>
                glyph && typeof glyph === 'object' && Number.isFinite(glyph.x) && Number.isFinite(glyph.charWidth)
        )
        .map((glyph: any) => glyph.x + glyph.charWidth);
    return rights.length ? Math.max(...rights) : item.transform[4] + (item.width || 0);
}

export function getTextContentItemId(textContentItem) {
    return textContentItem ? [textContentItem.transform[5], textContentItem.transform[4]].join('-') : null;
}


export type TextBox = { left: number; right: number; bottom: number; top: number; h: number };

export function isPlainHorizontalText(item: any): boolean {
  return (
    !!item?.transform &&
    !item.imageName &&
    (item.str || '').trim().length > 0 &&
    isHorizontalText(item) &&
    !isRotatedText(item)
  );
}

/**
 * Whitespace at the start of a fragment is evidence that it continues the previous one only
 * when the PDF itself contains it. A space the interpreter inserted while merging two
 * fragments has no position of its own (extractCoordinates strips it for the same reason).
 */
export function startsWithRealWhitespace(item: any): boolean {
  const firstGlyph = (item?.chars || []).find((glyph: any) => glyph && typeof glyph === 'object');
  const isInterpreterSpace = !!firstGlyph?.isSpace && !Number.isFinite(firstGlyph.x);

  return !isInterpreterSpace && /^[^\S\r\n]/u.test(item?.str || '');
}

/**
 * Does whitespace between two fragments prove that they belong to one cell?
 *
 * - Whitespace that the PDF itself contains: always yes.
 * - A leading space without a position of its own was inserted by the interpreter. PDF.js saw a gap
 *   between the fragments, but the space says nothing about its size. It is accepted only while the gap
 *   still looks like a word space: justified text stretches it to ~2 heights of the font,
 *   a gap between columns is wider.
 */
export function hasInlineWhitespaceBetween(previousItem: any, currentItem: any): boolean {
  const WORD_SPACE_GAP_IN_HEIGHTS = 3;

  if (/[^\S\r\n]$/u.test(previousItem?.str || '') || startsWithRealWhitespace(currentItem)) {
    return true;
  }

  if (!/^[^\S\r\n]/u.test(currentItem?.str || '')) {
    return false;
  }

  if (!previousItem?.transform || !currentItem?.transform) {
    return true;
  }

  const getHeight = (item: any): number => Math.abs(item.transform[3]) || item.height || 1;
  const previousLeft = previousItem.transform[4];
  const previousRight = previousLeft + (previousItem.width || 0);
  const currentLeft = currentItem.transform[4];
  const currentRight = currentLeft + (currentItem.width || 0);
  const gap = Math.max(0, currentLeft - previousRight, previousLeft - currentRight);
  const maxHeight = Math.max(getHeight(previousItem), getHeight(currentItem));
  const isWordSpace = gap <= maxHeight * WORD_SPACE_GAP_IN_HEIGHTS;

  DEBUG_LOG &&
    isWordSpace &&
    gap > maxHeight * 1.5 &&
    console.error('[WIDE GAP KEPT IN ONE CELL]', {
      gap: +gap.toFixed(2),
      height: +maxHeight.toFixed(2),
      text: `${previousItem.str}|${currentItem.str}`,
    });

  return isWordSpace;
}

/** A stray space between fragments: it has no geometry that could decide anything. */
export function isBlankText(item: any): boolean {
  return !!item?.transform && !item.imageName && typeof item.str === 'string' && item.str.trim().length === 0;
}

export function getTextBox(item: any): TextBox {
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
export function isSuperscriptOf(candidate: any, host: any, normalHeight: number): boolean {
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
