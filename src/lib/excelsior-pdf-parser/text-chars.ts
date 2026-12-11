import { findMod, getSplitEdgeRange } from "@unsonet/js-utils";
import { isLeaderGlyph } from "../constants";

type BidiType = 'L' | 'R' | 'EN' | 'CS' | 'ES' | 'ET' | 'N';
type ResolvedBidiType = 'L' | 'R' | 'EN' | 'N';
type Direction = 'L' | 'R';

const MIRRORED_CHARS: Record<string, string> = {
    '(': ')',
    ')': '(',
    '[': ']',
    ']': '[',
    '{': '}',
    '}': '{',
    '<': '>',
    '>': '<',
    '«': '»',
    '»': '«',
};

/**
 * Класс символа для упрощённого Unicode Bidi.
 *  R  - арабское/ивритское письмо (блоки 0590-08FF, FB1D-FDFF, FE70-FEFF)
 *  EN - цифры (в том числе арабо-индийские): внутри RTL-текста идут слева направо
 *  L  - буквы других письменностей
 *  N  - пробелы и знаки препинания
 */
function getBidiType(char: string): BidiType {
    const code = char.codePointAt(0) as number;

    if ((code >= 0x30 && code <= 0x39) || (code >= 0x0660 && code <= 0x0669) || (code >= 0x06f0 && code <= 0x06f9)) {
        return 'EN';
    }
    if ((code >= 0x0590 && code <= 0x08ff) || (code >= 0xfb1d && code <= 0xfdff) || (code >= 0xfe70 && code <= 0xfeff)) {
        return 'R';
    }
    if ('.,:/'.includes(char)) {
        return 'CS';
    }
    if ('+-\u2212'.includes(char)) {
        return 'ES';
    }
    if ('%$€£¥#°'.includes(char)) {
        return 'ET';
    }
    return /[\p{L}\p{M}]/u.test(char) ? 'L' : 'N';
}

/** Punctuation that belongs to a number becomes part of it, all the rest turns into a plain neutral. */
function resolveNumberPunctuation(types: BidiType[]): ResolvedBidiType[] {
    const resolved = [...types];

    types.forEach((type, index) => {
        const previous = types[index - 1];
        const next = types[index + 1];

        // "31.12.14", "1,000", "2013-2017": a separator between two digits
        if ((type === 'CS' || type === 'ES') && previous === 'EN' && next === 'EN') {
            resolved[index] = 'EN';
        }
        // "-1.7": a sign in front of a number
        if (type === 'ES' && next === 'EN' && (previous === undefined || previous === 'N')) {
            resolved[index] = 'EN';
        }
    });

    // "50%", "$10": a terminator next to a number
    for (let index = 1; index < resolved.length; index++) {
        if (resolved[index] === 'ET' && resolved[index - 1] === 'EN') {
            resolved[index] = 'EN';
        }
    }
    for (let index = resolved.length - 2; index >= 0; index--) {
        if (resolved[index] === 'ET' && resolved[index + 1] === 'EN') {
            resolved[index] = 'EN';
        }
    }

    return resolved.map(type => (type === 'CS' || type === 'ES' || type === 'ET' ? 'N' : type));
}

const getStrongDirection = (type: ResolvedBidiType): Direction | null =>
    type === 'L' ? 'L' : type === 'R' || type === 'EN' ? 'R' : null;


/**
 * PDF хранит текст в визуальном порядке (слева направо на странице).
 * Для арабского и иврита это порядок "наоборот". Возвращает строку в логическом
 * порядке чтения - так же, как это делает pdf.js (bidi.js).
 *
 * Без RTL-символов строка возвращается без изменений.
 */
export function bidiVisualToLogical(text: string): string {
    if (!text) {
        return text;
    }

    const chars = Array.from(text);
    const rawTypes = chars.map(getBidiType);
    const rtlCount = rawTypes.filter(type => type === 'R').length;
    if (!rtlCount) {
        return text;
    }

    const types = resolveNumberPunctuation(rawTypes);
    // как в pdf.js: меньше 30% RTL-символов - абзац левый, иначе правый
    const baseLevel = rtlCount / chars.length < 0.3 ? 0 : 1;
    const baseDirection: Direction = baseLevel === 0 ? 'L' : 'R';

    // strong direction that follows each character, found in one backward pass
    const nextStrong: Array<Direction | null> = new Array(chars.length).fill(null);
    let upcoming: Direction | null = null;
    for (let index = chars.length - 1; index >= 0; index--) {
        nextStrong[index] = upcoming;
        upcoming = getStrongDirection(types[index]) ?? upcoming;
    }

    const levels: number[] = [];
    let previousStrong: Direction = baseDirection;

    for (let index = 0; index < chars.length; index++) {
        const type = types[index];
        const direction = getStrongDirection(type);
        if (direction && type !== 'EN') {
            previousStrong = direction;
        }

        let level: number;
        if (type === 'R') {
            level = 1;
        } else if (type === 'L') {
            level = baseLevel === 1 ? 2 : 0;
        } else if (type === 'EN') {
            // цифры после арабского - внутри RTL-пробега, порядок цифр сохраняется
            level = baseLevel === 1 || previousStrong === 'R' ? 2 : 0;
        } else {
            const side = previousStrong === nextStrong[index] ? previousStrong : baseDirection;
            level = side === 'R' ? 1 : baseLevel === 1 ? 2 : 0;
        }
        levels.push(level);
    }

    const items = chars.map((char, index) => ({ char, level: levels[index] }));
    const maxLevel = Math.max(...levels);
    const oddLevels = levels.filter(level => level % 2 === 1);
    if (!oddLevels.length) {
        return text;
    }
    const minOddLevel = Math.min(...oddLevels);

    // L2: от самого высокого уровня к самому низкому нечётному
    // разворачиваем каждую подряд идущую группу символов с уровнем >= текущего
    for (let level = maxLevel; level >= minOddLevel; level--) {
        let start = -1;
        for (let index = 0; index <= items.length; index++) {
            const inside = index < items.length && items[index].level >= level;
            if (inside && start === -1) {
                start = index;
            }
            if (!inside && start !== -1) {
                const reversed = items.slice(start, index).reverse();
                items.splice(start, index - start, ...reversed);
                start = -1;
            }
        }
    }

    // a glyph in a right-to-left run is drawn mirrored, so its logical character is the paired one
    return items
        .map(item => (item.level % 2 === 1 ? (MIRRORED_CHARS[item.char] ?? item.char) : item.char))
        .join('')
        .replace(/^[\s\u00a0]+|[\s\u00a0]+$/g, '');
}

export function updateChars(options) {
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

export function removeLineBreak(lastItem) {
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

export function clearChars(options) {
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

export function isEmptyCoordinate(item) {
    return !(clearChars({ chars: item.chars, fullClear: true })?.length || item?.imageName)
}

export function clearEmptyCoordinateItems(array) {
    array = Array.isArray(array) ? array : [array];
    return array.filter(item => {
        return !isEmptyCoordinate(item);
    })
}

export function getSymbolsBetween(
    relatedStr: string,
    prevStr: string,
    curStr: string
): string {
    if (!relatedStr || !prevStr || !curStr) {
        return '';
    }

    const prevIndex = relatedStr.indexOf(prevStr);

    if (prevIndex === -1) {
        return '';
    }

    const prevEnd = prevIndex + prevStr.length;

    // Spaces at the boundaries of a preliminary fragment are not
    // necessarily present in the related text item.
    const curContent = curStr.trim();

    if (!curContent) {
        return '';
    }

    const curIndex = relatedStr.indexOf(curContent, prevEnd);

    if (curIndex === -1) {
        return '';
    }

    return relatedStr.slice(prevEnd, curIndex);
}

export function getBoundaryGlyph(chars: any[], fromEnd: boolean): any | null {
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
export function createLeaderGapGlyph(previousChars: any[], nextChars: any[], fontHeight: number): any | null {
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


// Advance of a glyph as it is seen on the page.
//  - Char spacing (Tc) is never part of it.
//  - A very wide word spacing (Tw >= 1.5 text heights) is not part of it either:
//    such a Tw pushes the next word into another table cell ("1." + Tw + "1967").
//    A small Tw (justified text) stays in the advance, so words are not split.
export function getVisibleAdvance(glyph: any, textHeight: number): number {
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

