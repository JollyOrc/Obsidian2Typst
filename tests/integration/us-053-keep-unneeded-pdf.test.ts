// US-053 AC-7b (amendment 2026-12-08, #235) against the real compiler
// through the export run: the pre record's values (page, y, em, text area)
// as the story defines them, and a sweep of invented books (SCAR-021) in
// which a tall kept region's break can make the break of a short region
// after it unneeded — the 0.27.1 defect that left right-hand pages empty.
// Each final break is checked the way it was measured at G0: removed alone,
// the region must cross, or fit with no more than the fit test's margin to
// spare. No real book text (SCAR-035).
// Source of truth: docs/user-stories/US-053-keep-together-reliably.md AC-7b.
// Red until #235 is implemented (G2, 2026-12-08).
import {readFileSync} from 'node:fs';
import {afterAll, describe, expect, it} from 'vitest';
import type {Warning} from '../../src/core/emit';
import {createTypstCompiler} from '../../src/plugin/compiler';
import {
  createExportLock,
  runExport,
  type RunExportHost,
  type RunExportOptions,
} from '../../src/plugin/run-export';
import {DEFAULT_WARNING_SETTINGS} from '../../src/plugin/warning-flow';
import {
  BOOK_FONTS,
  BOOK_IMAGES,
  bookCompiler,
  convertBook,
  disposeBookCompiler,
  filler,
} from '../support/book';
import {LoopbackWorker} from '../support/fake-worker';

const wasm = new Uint8Array(
  readFileSync(
    'node_modules/@myriaddreamin/typst-ts-web-compiler/pkg/typst_ts_web_compiler_bg.wasm',
  ),
);

class Host implements RunExportHost {
  readonly notices: string[] = [];
  readonly text = new Map<string, string>();
  readonly bytes = new Map<string, Uint8Array>();
  notice(text: string): void {
    this.notices.push(text);
  }
  async writeExportFile(path: string, text: string): Promise<void> {
    this.text.set(path, text);
  }
  async writeExportBytes(path: string, data: Uint8Array): Promise<void> {
    this.bytes.set(path, data);
  }
  async writeVaultFile(): Promise<void> {}
}

interface Pre {
  page: number;
  y: number;
  em: number;
  top: number;
  bottom: number;
}
interface Span {
  line: number;
  start: number;
  end: number;
  over?: boolean;
  startY: number;
  endY: number;
  pre?: Pre;
}

const PT_PER_MM = 72 / 25.4;
const spreadOf = (p: number): number => Math.floor(p / 2);
const BREAKS = /^#let o2t-keep-break-before = \(([^)]*)\)$/m;

/** The page height and the top and bottom margins of `typ`, in pt. */
function pageArea(typ: string): {top: number; bottom: number} {
  const line = /^#set page\((.*)\)$/m.exec(typ)?.[1] ?? '';
  const mm = (name: string): number => {
    const m = new RegExp(`${name}: ([0-9.]+)mm`).exec(line);
    if (m === null) throw new Error(`no ${name} in #set page(${line})`);
    return Number(m[1]);
  };
  return {
    top: mm('top') * PT_PER_MM,
    bottom: (mm('height') - mm('bottom')) * PT_PER_MM,
  };
}

/** The body text size of `typ` in pt (Typst's default 11 pt when unset). */
function bodySize(typ: string): number {
  const m = /^#set text\([^\n]*size: ([0-9.]+)pt/m.exec(typ);
  return m === null ? 11 : Number(m[1]);
}

/** The export's written .typ, its asset files, the report, the compiles. */
interface Exported {
  typ: string;
  files: Record<string, Uint8Array>;
  report: string;
}

async function exportBook(source: string): Promise<Exported> {
  const result = await convertBook(source, {facingPages: true});
  const compiler = createTypstCompiler({
    createWorker: () => new LoopbackWorker(),
    compilerWasm: async () => wasm,
  });
  const host = new Host();
  try {
    await runExport({
      noteName: 'Rules',
      source: {path: 'Sample/Rules.md', inVault: true},
      typ: result.typ,
      warnings: result.warnings as Warning[],
      uses: result.assets,
      readAsset: async (from: string) => BOOK_IMAGES[from] as Uint8Array,
      template: null,
      exportDir: '/out',
      settings: {...DEFAULT_WARNING_SETTINGS},
      host,
      compiler,
      fonts: [...BOOK_FONTS],
      lock: createExportLock(),
      facingPages: true,
    } as RunExportOptions);
  } finally {
    compiler.dispose();
  }
  const files: Record<string, Uint8Array> = {};
  for (const [path, data] of host.bytes) {
    if (path.startsWith('/out/assets/')) files[path.slice(5)] = data;
  }
  return {
    typ: host.text.get('/out/Rules.typ') ?? '',
    files,
    report: host.text.get('/out/export-warnings.md') ?? '',
  };
}

/** Compiles `typ` and returns its keep spans (records read back). */
async function spansOf(
  typ: string,
  files: Record<string, Uint8Array>,
): Promise<Span[]> {
  const compiled = await bookCompiler().compile({
    file: 'Rules.typ',
    source: typ,
    files,
    fonts: [...BOOK_FONTS],
  });
  if (!compiled.ok) throw new Error(compiled.error);
  return (compiled.keepSpans ?? []) as Span[];
}

/** `typ` with `line` taken out of its break list. */
function withoutBreak(typ: string, line: number): string {
  return typ.replace(BREAKS, (_, list: string) => {
    const rest = list
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '' && Number(s) !== line);
    const arr = rest.length === 1 ? `(${rest[0]},)` : `(${rest.join(', ')})`;
    return `#let o2t-keep-break-before = ${arr}`;
  });
}

const breaksOf = (typ: string): number[] =>
  (BREAKS.exec(typ)?.[1] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '')
    .map(Number);

/**
 * How much taller the region could be without crossing its spread, read from
 * its records: the room below its end on its page, plus a whole text area
 * when it ends on a left page.
 */
function spare(span: Span, top: number, bottom: number): number {
  const below = bottom - span.endY;
  return span.end % 2 === 0 ? below + (bottom - top) : below;
}

afterAll(() => disposeBookCompiler());

/**
 * Sweep cases: filler before the tall region, between the regions, and in
 * the short region (the tall region holds 16 filler paragraphs). Explored at
 * G2 (2026-12-08) over 858 books: in this neighbourhood both regions cross in
 * the first compile and the tall region's break alone puts the short one on
 * one spread (lead 9 and 12, mid 12) — the stale break of the 0.27.1 book.
 */
const CASES: [number, number, number][] = [];
for (let lead = 6; lead <= 14; lead++) {
  for (const mid of [9, 12, 15]) {
    for (const short of [4, 8]) CASES.push([lead, mid, short]);
  }
}

// SCAR-030: each export is up to six real compiles of a small book, plus one
// compile per final break; generous limits for a loaded machine.
describe('US-053 AC-7b against the real compiler', {timeout: 600_000}, () => {
  it('US-053 AC-7b: the pre record reads the page, y, text size and text area; without a break it reads the region’s own start', async () => {
    const source = `# Book\n\n${filler(3)}\n\n### Sample Skill %% keep %%\n\nKeptText alpha.`;
    const result = await convertBook(source, {facingPages: true});
    const files: Record<string, Uint8Array> = {};
    for (const use of result.assets) {
      files[use.to] = BOOK_IMAGES[use.from] as Uint8Array;
    }
    const spans = await spansOf(result.typ, files);
    expect(spans).toHaveLength(1);
    const span = spans[0] as Span;
    const {top, bottom} = pageArea(result.typ);
    expect(span.pre).toBeDefined();
    const pre = span.pre as Pre;
    expect(pre.page).toBe(span.start);
    expect(pre.top).toBeCloseTo(top, 1);
    expect(pre.bottom).toBeCloseTo(bottom, 1);
    expect(pre.em).toBeCloseTo(bodySize(result.typ), 2);
    expect(pre.y).toBeGreaterThan(top);
    expect(pre.y).toBeLessThan(bottom);
    expect(span.startY).toBeCloseTo(pre.y, 2);
    expect(span.endY).toBeGreaterThan(span.startY);
  });

  it('US-053 AC-7b: a tall region then a short one, swept over 54 books — every region on one spread or warned, and no final break that is unneeded by more than the fit test’s margin', async () => {
    const problems: string[] = [];
    let breaksSeen = 0;
    for (const [lead, mid, short] of CASES) {
      const k = `${lead}/${mid}/${short}`;
      const source = [
        '# Book',
        filler(lead, 'Lead'),
        `### Tall Skill %% keep %%`,
        `TallStart.`,
        filler(16, 'Tall'),
        `TallEnd.`,
        filler(mid, 'Mid'),
        `### Short Skill %% keep %%`,
        `ShortStart.`,
        filler(short, 'Short'),
        `ShortEnd.`,
        '### After',
        filler(3, 'Tail'),
      ].join('\n\n');
      const {typ, files, report} = await exportBook(source);
      expect(typ, `k=${k}`).not.toBe('');
      expect(report, `k=${k}`).not.toContain('KEEP_NOT_SETTLED');
      expect(report, `k=${k}`).not.toContain('KEEP_RECOMPILE_FAILED');
      const final = await spansOf(typ, files);
      for (const s of final) {
        const ok = spreadOf(s.start) === spreadOf(s.end) && s.over !== true;
        if (!ok && !report.includes(`| ${s.line} |`)) {
          problems.push(
            `k=${k}: region ${s.line} crosses ${s.start}→${s.end} unwarned`,
          );
        }
      }
      const {top, bottom} = pageArea(typ);
      const margin = 2.4 * bodySize(typ);
      for (const line of breaksOf(typ)) {
        breaksSeen++;
        const alone = (await spansOf(withoutBreak(typ, line), files)).find(
          (s) => s.line === line,
        );
        if (alone === undefined) continue;
        const crosses =
          spreadOf(alone.start) !== spreadOf(alone.end) || alone.over === true;
        if (!crosses && typeof alone.endY !== 'number') {
          // 0.27.x records carry no positions: report the fit, unjudged.
          problems.push(
            `k=${k}: break ${line} — without it ${alone.start}→${alone.end}, no position records`,
          );
        } else if (!crosses && spare(alone, top, bottom) > margin) {
          problems.push(
            `k=${k}: break ${line} unneeded (without it ${alone.start}→${alone.end}, ${Math.round(spare(alone, top, bottom))} pt to spare)`,
          );
        }
      }
    }
    // The sweep must reach forced breaks at all, or it checks nothing.
    expect(breaksSeen).toBeGreaterThan(0);
    expect(problems).toEqual([]);
  });
});
