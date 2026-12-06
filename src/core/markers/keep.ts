// US-052 AC-1 (read half), AC-2, AC-6 to AC-8: the keep-together markers.
// In the vault the writer writes `%% keep %%` / `%% /keep %%`; Obsidian
// delivers them as comment nodes (`%% … %%` → `<!-- … -->`, parse/build.ts).
// This scan takes every keep marker out of the tree (a marker is never
// printed and never counts as a dropped comment), computes the keep regions,
// and warns on the edge cases. Pure: no Obsidian, Node, or I/O imports. The
// only place in `src` that reads keep markers (SCAR-039); the regions are
// emitted as unbreakable blocks by #226.
import type {BlockNode, CommentNode, HeadingNode} from '../parse';

/** US-052 AC-6 to AC-8: one warning of the scan. */
export interface KeepWarning {
  code: 'KEEP_NESTED' | 'KEEP_IN_CONTAINER' | 'KEEP_UNCLOSED';
  message: string;
  line: number;
}

/** US-052 AC-1, AC-2: one keep region. */
export interface KeepRegion {
  /** The opening marker's source line (for KEEP_TOO_LONG, #227). */
  openLine: number;
  /** The heading the region is attached to, when heading-attached (AC-2). */
  heading?: HeadingNode;
  /** The region's top-level blocks, in order (references into `root`). */
  blocks: BlockNode[];
}

/** US-052 AC-1: what the scan returns. */
export interface KeepScan {
  /** The tree with every keep marker taken out. */
  root: BlockNode[];
  regions: KeepRegion[];
  warnings: KeepWarning[];
}

/** The comment's inner text, trimmed and lower-cased (`<!-- keep -->` → `keep`). */
const innerText = (value: string): string =>
  value.replace(/^<!--/, '').replace(/-->$/, '').trim().toLowerCase();

const KEEP = 'keep';
const END_KEEP = '/keep';

const markerOf = (node: CommentNode): 'keep' | 'end' | null => {
  const text = innerText(node.value);
  if (text === KEEP) return 'keep';
  if (text === END_KEEP) return 'end';
  return null;
};

const same = (a: readonly unknown[], b: readonly unknown[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** The heading's inline keep marker, if any (AC-2). */
const headingMarker = (heading: HeadingNode): CommentNode | null =>
  heading.children.find(
    (c): c is CommentNode => c.kind === 'comment' && markerOf(c) !== null,
  ) ?? null;

/** The heading without its keep marker; text and label unchanged (AC-2). */
const cleanHeading = (
  heading: HeadingNode,
  marker: CommentNode,
): HeadingNode => {
  const children = heading.children.filter((c) => c !== marker);
  return same(children, heading.children) ? heading : {...heading, children};
};

/**
 * US-052 AC-1, AC-2, AC-6 to AC-8: takes every keep marker out of `root` and
 * computes the regions:
 * - a block-level `keep` comment on its own line opens a region, `/keep`
 *   closes it; the region is the top-level blocks between the markers;
 * - a `keep` comment on a heading line opens a region from after that heading
 *   to the next heading of the same or higher level (sub-headings included);
 * - a `keep` marker inside an open region → `KEEP_NESTED`, ignored;
 * - a marker inside a quote, callout, list item or footnote definition (any
 *   depth) → `KEEP_IN_CONTAINER`, not read and not printed (SCAR-041);
 * - an opener with no closer → the region runs to the note's end plus one
 *   `KEEP_UNCLOSED` at the opener's line; a stray closer → one
 *   `KEEP_UNCLOSED` at its line, nothing kept.
 * Runs after the other marker scans, before any step reads the tree
 * (SCAR-034). #225 computes and removes; #226 emits the regions.
 */
export function scanKeepRegions(root: readonly BlockNode[]): KeepScan {
  const warnings: KeepWarning[] = [];
  const regions: KeepRegion[] = [];
  let open: {
    openLine: number;
    heading?: HeadingNode;
    blocks: BlockNode[];
  } | null = null;

  const close = (): void => {
    if (open !== null) {
      regions.push({
        openLine: open.openLine,
        heading: open.heading,
        blocks: open.blocks,
      });
      open = null;
    }
  };

  const level = (
    blocks: readonly BlockNode[],
    inContainer: boolean,
  ): BlockNode[] => {
    const out: BlockNode[] = [];
    for (const block of blocks) {
      if (block.kind === 'comment') {
        const marker = markerOf(block);
        if (marker === null) {
          out.push(block);
          continue;
        }
        if (inContainer) {
          warnings.push({
            code: 'KEEP_IN_CONTAINER',
            message:
              '%% keep %% inside a quote or callout; not read and not printed',
            line: block.line,
          });
          continue;
        }
        if (marker === 'keep') {
          if (open !== null) {
            warnings.push({
              code: 'KEEP_NESTED',
              message:
                'A %% keep %% marker inside another keep region is ignored',
              line: block.line,
            });
          } else {
            open = {openLine: block.line, blocks: []};
          }
        } else if (open !== null) {
          close();
        } else {
          warnings.push({
            code: 'KEEP_UNCLOSED',
            message:
              'A %% /keep %% marker with no open keep region; the marker is dropped',
            line: block.line,
          });
        }
        continue;
      }
      if (!inContainer && block.kind === 'heading') {
        const marker = headingMarker(block);
        if (marker !== null) {
          // A heading closes a heading-attached region of its own level or
          // higher; the marker's heading opens a new one after it.
          if (open?.heading != null && block.depth <= open.heading.depth)
            close();
          const cleaned = cleanHeading(block, marker);
          out.push(cleaned);
          open = {openLine: block.line, heading: cleaned, blocks: []};
          continue;
        }
        if (open?.heading != null && block.depth <= open.heading.depth) close();
        if (open !== null) open.blocks.push(block);
        out.push(block);
        continue;
      }
      const kept = inner(block, inContainer);
      if (!inContainer && open !== null) open.blocks.push(kept);
      out.push(kept);
    }
    return out;
  };

  const inner = (block: BlockNode, inContainer: boolean): BlockNode => {
    switch (block.kind) {
      case 'blockquote':
      case 'footnote-def': {
        const children = level(block.children, true);
        return same(children, block.children) ? block : {...block, children};
      }
      case 'list': {
        const children = block.children.map(
          (item) => inner(item, true) as typeof item,
        );
        return same(children, block.children) ? block : {...block, children};
      }
      case 'item': {
        const children = level(block.children, true);
        return same(children, block.children) ? block : {...block, children};
      }
      case 'heading': {
        // A keep marker on a heading inside a container (AC-7).
        const marker = headingMarker(block);
        if (marker === null || !inContainer) return block;
        warnings.push({
          code: 'KEEP_IN_CONTAINER',
          message:
            '%% keep %% inside a quote or callout; not read and not printed',
          line: block.line,
        });
        return cleanHeading(block, marker);
      }
      case 'paragraph': {
        if (!inContainer) return block;
        const children = block.children.filter((c) => {
          if (c.kind === 'comment' && markerOf(c) !== null) {
            warnings.push({
              code: 'KEEP_IN_CONTAINER',
              message:
                '%% keep %% inside a quote or callout; not read and not printed',
              line: c.line,
            });
            return false;
          }
          return true;
        });
        return same(children, block.children) ? block : {...block, children};
      }
      default:
        return block;
    }
  };

  const out = level(root, false);
  // Read through an un-narrowed alias: `open` is assigned inside `level`'s
  // closures, which the control-flow analysis does not see. A heading-attached
  // region ends at the note's end without a warning (AC-2); only a block
  // opener without `/keep` warns (AC-8).
  const stillOpen = open as {openLine: number; heading?: HeadingNode} | null;
  if (stillOpen !== null) {
    if (stillOpen.heading === undefined) {
      warnings.push({
        code: 'KEEP_UNCLOSED',
        message:
          'A %% keep %% marker with no %% /keep %% before the end of the note; the keep region runs to the end',
        line: stillOpen.openLine,
      });
    }
    close();
  }
  return {root: out, regions, warnings};
}
