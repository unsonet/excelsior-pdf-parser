export type TextLine = {
  baseline: number;
  bottom: number;
  top: number;
  height: number;
  blocks: any[];
};

/** Groups text blocks into visual lines by baseline; a superscript joins the line of its host. */
export function buildTextLines(blocks: any[]): TextLine[] {
  const lines: TextLine[] = [];

  [...blocks]
    .sort((first, second) => second.y - first.y || first.x - second.x)
    .forEach(block => {
      const line = lines[lines.length - 1];
      if (line && Math.abs(line.baseline - block.y) <= Math.max(block.height * 0.6, 1.5)) {
        line.blocks.push(block);
        line.bottom = Math.min(line.bottom, block.y);
        line.top = Math.max(line.top, block.y + block.height);
        line.height = Math.max(line.height, block.height);
      } else {
        lines.push({
          baseline: block.y,
          bottom: block.y,
          top: block.y + block.height,
          height: block.height,
          blocks: [block],
        });
      }
    });

  return lines;
}

/** Row borders between neighbouring lines; a border never cuts through a multi-line block. */
export function getLineSeparators(lines: TextLine[], multiLineBlocks: any[]): number[] {
  const separators: number[] = [];

  for (let index = 0; index < lines.length - 1; index++) {
    const upper = lines[index];
    const lower = lines[index + 1];

    // A multi-line cell starting on the upper line reaches below that line's baseline,
    // so the upper row ends at the bottom of the cell, not at the baseline of its first line.
    const upperBottom = Math.min(
      upper.bottom,
      ...multiLineBlocks
        .filter((block) => block.y <= upper.baseline && block.y + block.height >= upper.baseline)
        .map((block) => block.y)
    );

    if (upperBottom <= lower.top) {
      continue;
    }

    const separator = (upperBottom + lower.top) / 2;
    const cutsMultiLineBlock = multiLineBlocks.some(
      (block) => separator > block.y && separator < block.y + block.height
    );

    if (!cutsMultiLineBlock) {
      separators.push(separator);
    }
  }

  return separators;
}

/** Row borders between paragraphs: only where the gap between lines is wider than a blank line. */
export function getParagraphSeparators(lines: TextLine[], minGapRatio: number): number[] {
  const separators: number[] = [];

  for (let index = 0; index < lines.length - 1; index++) {
    const upper = lines[index];
    const lower = lines[index + 1];
    const gap = upper.bottom - lower.top;
    if (gap > Math.max(upper.height, lower.height) * minGapRatio) {
      separators.push((upper.bottom + lower.top) / 2);
    }
  }

  return separators;
}