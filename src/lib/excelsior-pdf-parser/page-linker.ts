import type { ContinuationAxis, ContinuationHint, ContinuationRegion } from './continuation-regions';
import {
  buildFragmentProfile,
  ChainFragment,
  ContinuationLink,
  createContinuationHint,
  createLinkedTable,
  FragmentProfile,
  matchContinuation,
  PageGeometry,
} from './table-continuation';

/** Result of parsing one page. */
export interface ParsedPage extends PageGeometry {
  page: number;
  /** Tables recognised on the page (only groups that have `tableData`). */
  tableGroups: any[];
  /** Fragments rebuilt from the hints; they are used only if they turn out to continue a table. */
  candidates: any[];
  pageGroup: any;
}

export interface PageLinkerOptions {
  numPages: number;
  /** Parses a page; with hints it also builds continuation candidates. */
  parsePage: (pageNum: number, hints: ContinuationHint[]) => Promise<ParsedPage>;
  /** Cheap geometry search over the shapes of an already parsed page. */
  findRegions: (hints: ContinuationHint[], page: ParsedPage) => ContinuationRegion[];
  /** How many pages back the search for the beginning of a table may go. */
  maxLookBehind?: number;
  /** Diagnostics: every decision of the linker is reported here. */
  trace?: (message: string, details?: unknown) => void;
}

export interface PageLinker {
  /** Returns the page with `linkedTable` attached to every group that belongs to a table split between pages. */
  getLinkedPage(pageNum: number): Promise<ParsedPage>;
}

interface HintEntry {
  hint: ContinuationHint;
  group: any;
  profile: FragmentProfile;
  first: FragmentProfile;
  allowedAxis?: ContinuationAxis;
}

interface FoundLink {
  entry: HintEntry;
  group: any;
  link: ContinuationLink;
}

interface LinkInfo {
  group: any;
  link: ContinuationLink;
}

const DEFAULT_LOOK_BEHIND = 25;
/** Pages without any recognised table that may still hold a fragment the parser could not recognise on its own. */
const UNRECOGNISED_LOOK_BEHIND = 3;

export function createPageLinker(options: PageLinkerOptions): PageLinker {
  const { numPages, parsePage, findRegions, maxLookBehind = DEFAULT_LOOK_BEHIND } = options;
  const trace = options.trace ?? ((): void => undefined);

  /** Pages parsed without hints. */
  const probes = new Map<number, ParsedPage>();
  /** Final pages: parsed with hints when a continuation was expected. */
  const pages = new Map<number, ParsedPage>();
  const profiles = new WeakMap<object, FragmentProfile | null>();
  const pageOf = new WeakMap<object, number>();
  const incoming = new WeakMap<object, LinkInfo>();
  const outgoing = new WeakMap<object, LinkInfo>();

  async function getProbe(pageNum: number): Promise<ParsedPage> {
    let probe = probes.get(pageNum);

    if (!probe) {
      probe = await parsePage(pageNum, []);
      probes.set(pageNum, probe);
    }

    return probe;
  }

  function getProfile(group: any): FragmentProfile | null {
    if (!profiles.has(group)) {
      profiles.set(group, buildFragmentProfile(group));
    }

    return profiles.get(group) ?? null;
  }

  function getChainStart(group: any): any {
    let start = group;

    while (incoming.has(start)) {
      start = incoming.get(start)!.group;
    }

    return start;
  }

  function collectHintEntries(page: ParsedPage): HintEntry[] {
    const entries: HintEntry[] = [];

    page.tableGroups.forEach(group => {
      const profile = getProfile(group);
      const first = profile && getProfile(getChainStart(group));

      if (!profile || !first) {
        return;
      }

      const allowedAxis = incoming.get(group)?.link.axis;
      const hint = createContinuationHint(first, profile, page, allowedAxis);

      if (hint) {
        entries.push({ hint, group, profile, first, allowedAxis });
      }
    });

    return entries;
  }

  /** Which groups of `parsed` continue which tables of `previous`. Does not change anything. */
  function findLinks(entries: HintEntry[], previous: ParsedPage, parsed: ParsedPage): FoundLink[] {
    const claimed = new Set<any>();
    const found: FoundLink[] = [];

    entries.forEach((entry, index) => {
      const rebuilt = parsed.candidates.filter(candidate => candidate.continuationOf === index);

      for (const group of [...rebuilt, ...parsed.tableGroups]) {
        const next = claimed.has(group) ? null : getProfile(group);
        const link =
          next &&
          matchContinuation({
            first: entry.first,
            last: entry.profile,
            next,
            previousPage: previous,
            nextPage: parsed,
            allowedAxis: entry.allowedAxis,
             onReject: (axis, reason) =>
              trace('rejected', {
                from: previous.page,
                to: parsed.page,
                axis,
                candidate: group.isContinuationCandidate === true,
                reason,
              }),
          });

        if (link) {
          claimed.add(group);
          found.push({ entry, group, link });
          trace('linked', { from: previous.page, to: parsed.page, axis: link.axis, skip: link.skip, candidate: group.isContinuationCandidate === true });
          break;
        }
      }
    });

    return found;
  }

  function overlaps(first: FragmentProfile, second: FragmentProfile): boolean {
    return (
      first.left < second.right && second.left < first.right && first.bottom < second.top && second.bottom < first.top
    );
  }

  function applyLinks(found: FoundLink[], previousNumber: number, parsed: ParsedPage): void {
    found.forEach(({ entry, group, link }) => {
      outgoing.set(entry.group, { group, link });
      incoming.set(group, { group: entry.group, link });
      pageOf.set(entry.group, previousNumber);
      pageOf.set(group, parsed.page);

      if (!parsed.tableGroups.includes(group)) {
        // A rebuilt fragment replaces the tables the parser found in the same place.
        const profile = getProfile(group)!;

        parsed.tableGroups = [
          ...parsed.tableGroups.filter(other => {
            const otherProfile = getProfile(other);

            return !otherProfile || !overlaps(otherProfile, profile);
          }),
          group,
        ].sort((a, b) => (getProfile(b)?.top ?? 0) - (getProfile(a)?.top ?? 0));
      }
    });
  }

  /** Can the tables of `previousProbe` flow into the page behind it? */
  function canFlowInto(previousProbe: ParsedPage, probe: ParsedPage, depth: number): boolean {
    const entries = collectHintEntries(previousProbe);

    if (entries.length) {
      return (
        findRegions(
          entries.map(entry => entry.hint),
          probe
        ).length > 0 || findLinks(entries, previousProbe, probe).length > 0
      );
    }

    // No table on the previous page: it may be a fragment the parser could not recognise on its own.
    return (
      depth < UNRECOGNISED_LOOK_BEHIND &&
      previousProbe.tableGroups.length === 0 &&
      (previousProbe.pageGroup?.rectangles?.length ?? 0) > 0
    );
  }

  async function getPrecedingPage(pageNum: number, probe: ParsedPage, depth: number): Promise<ParsedPage | null> {
    const known = pages.get(pageNum - 1);

    if (known) {
      return known;
    }

    if (depth >= maxLookBehind) {
      return null;
    }

    const previousProbe = await getProbe(pageNum - 1);

    const flows = canFlowInto(previousProbe, probe, depth);

    trace('flow', { from: pageNum - 1, to: pageNum, flows });

    return flows ? loadLinkedPage(pageNum - 1, depth + 1) : null;
  }

  async function loadLinkedPage(pageNum: number, depth: number): Promise<ParsedPage> {
    const known = pages.get(pageNum);

    if (known) {
      return known;
    }

    const probe = await getProbe(pageNum);
    const previous = pageNum > 1 ? await getPrecedingPage(pageNum, probe, depth) : null;
    const entries = previous ? collectHintEntries(previous) : [];
    let parsed = probe;

    trace('page', {
      page: pageNum,
      preceding: previous?.page ?? null,
      tables: probe.tableGroups.length,
      hints: entries.map(entry => ({ rows: entry.hint.tryRows, columns: entry.hint.tryColumns })),
    });

    if (previous && entries.length) {
      const hints = entries.map(entry => entry.hint);
      const regions = findRegions(hints, probe);

      trace('regions', { page: pageNum, regions: regions.map(region => ({ axis: region.axis, rows: region.rows.length - 1, columns: region.cols.length - 1 })) });

      if (regions.length) {
        parsed = await parsePage(pageNum, hints);
        trace('candidates', { page: pageNum, built: parsed.candidates.length, requested: regions.length });
      }

      applyLinks(findLinks(entries, previous, parsed), previous.page, parsed);
    }

    pages.set(pageNum, parsed);

    return parsed;
  }

  /** Loads the pages that follow while the table keeps flowing into them. */
  async function extendForward(pageNum: number): Promise<void> {
    for (let current = pageNum; current < numPages; current++) {
      const page = pages.get(current)!;

      if (!collectHintEntries(page).length) {
        return;
      }

      await loadLinkedPage(current + 1, 0);

      if (!page.tableGroups.some(group => outgoing.has(group))) {
        return;
      }
    }
  }

  function getChain(group: any): { fragments: ChainFragment[]; axis: ContinuationAxis } {
    const fragments: ChainFragment[] = [];
    let current: any = getChainStart(group);
    let skip = 0;
    let axis: ContinuationAxis = 'rows';

    for (;;) {
      fragments.push({ page: pageOf.get(current)!, profile: getProfile(current)!, skip });

      const next = outgoing.get(current);

      if (!next) {
        return { fragments, axis };
      }

      ({ axis } = next.link);
      skip = next.link.skip;
      current = next.group;
    }
  }

  function decorate(page: ParsedPage): void {
    page.tableGroups.forEach(group => {
      if (!incoming.has(group) && !outgoing.has(group)) {
        return;
      }

      const { fragments, axis } = getChain(group);

      group.linkedTable = createLinkedTable(fragments, axis, page.page);
    });
  }

  return {
    async getLinkedPage(pageNum: number): Promise<ParsedPage> {
      const page = await loadLinkedPage(pageNum, 0);

      await extendForward(pageNum);
      decorate(page);

      return page;
    },
  };
}
