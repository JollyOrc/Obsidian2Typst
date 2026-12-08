// US-053 AC-7, AC-16 — the plugin side of keep-together, reliably: spreads
// counted as floor(p / 2) (odd pages are right-hand pages), the forced break
// to the next left page, passes until no region newly crosses (at most 5),
// too long inside the loop, KEEP_NOT_SETTLED after the cap, one-entry line
// lists as valid Typst arrays, a failed re-compile warned; preview parity
// (the written .typ is the final pass). Fake host and scripted compiler as in
// tests/plugin/us-052-keep-too-long.test.ts.
// Source of truth: docs/user-stories/US-053-keep-together-reliably.md.
// Test plan: docs/drafts/US-053-test-plan.md. Red until US-053 is implemented
// (G2, 2026-12-08).
import {describe, expect, it} from 'vitest';
import type {CompileRequest, CompileResult} from '../../src/core/compile';
import {
  keepTooLongLines,
  withKeepBreakBefore,
  withKeepDropped,
} from '../../src/core/compile';
import type {Warning} from '../../src/core/emit';
import {keepBreakBeforeLine} from '../../src/core/emit/breaks';
import type {TypstCompiler} from '../../src/plugin/compiler';
import {
  createExportLock,
  runExport,
  type RunExportHost,
  type RunExportOptions,
} from '../../src/plugin/run-export';
import {DEFAULT_WARNING_SETTINGS} from '../../src/plugin/warning-flow';

const PDF = (n: number) => new Uint8Array([37, 80, 68, 70, n]);
const TYP =
  '#set page()\n#let o2t-keep-dropped = ()\n#let o2t-keep-break-before = ()\nBody with kept regions.\n';

type Span = {line: number; spread: boolean; start: number; end: number};
type Scripted =
  {keepSpans?: Span[]} | {ok: false; kind: 'typst'; error: string};

class FakeHost implements RunExportHost {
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

/** A compiler answering compile `i` with `script[i]` (the last answer repeats). */
function scripted(script: Scripted[]) {
  const sources: string[] = [];
  const compiler: TypstCompiler = {
    fontInfo: () => Promise.resolve([]),
    compile: async (request: CompileRequest): Promise<CompileResult> => {
      sources.push(request.source);
      const answer = script[Math.min(sources.length, script.length) - 1] ?? {};
      if ('ok' in answer) return answer as CompileResult;
      return {ok: true, pdf: PDF(sources.length), ...answer} as CompileResult;
    },
    dispose: () => undefined,
  };
  return {compiler, sources};
}

function options(
  host: FakeHost,
  compiler: TypstCompiler,
  facingPages: boolean,
): RunExportOptions {
  return {
    noteName: 'Rules',
    source: {path: 'Sample/Rules.md', inVault: true},
    typ: TYP,
    warnings: [] as Warning[],
    uses: [],
    readAsset: async () => new Uint8Array(0),
    template: null,
    exportDir: '/out/run1',
    settings: {...DEFAULT_WARNING_SETTINGS},
    host,
    compiler,
    fonts: [],
    lock: createExportLock(),
    facingPages,
  } as RunExportOptions;
}

const report = (host: FakeHost) =>
  host.text.get('/out/run1/export-warnings.md') ?? '';
const span = (line: number, start: number, end: number): Span => ({
  line,
  spread: true,
  start,
  end,
});

describe('US-053 AC-7 spreads are floor(p / 2); the break goes to the next left page', () => {
  it('US-053 AC-7: (2→3) is one spread, (3→4) and (1→2) cross', () => {
    expect(keepTooLongLines([span(10, 2, 3)], true)).toEqual([]);
    expect(keepTooLongLines([span(11, 3, 4)], true)).toEqual([11]);
    expect(keepTooLongLines([span(12, 1, 2)], true)).toEqual([12]);
    expect(keepTooLongLines([span(13, 4, 5)], true)).toEqual([]);
  });

  it('US-053 AC-7 guard: facing pages off, any page change crosses', () => {
    expect(keepTooLongLines([span(10, 2, 3)], false)).toEqual([10]);
    expect(keepTooLongLines([span(10, 2, 2)], false)).toEqual([]);
  });

  it('US-053 AC-7: the break line asks for the next left (even) page', () => {
    expect(keepBreakBeforeLine(7)).toBe(
      '#if o2t-keep-break-before.contains(7) [#pagebreak(to: "even", weak: true)]',
    );
  });

  it('US-053 AC-7: a one-entry list is a valid Typst array `(n,)`; several stay `(a, b)`', () => {
    expect(withKeepDropped(TYP, [3])).toContain('#let o2t-keep-dropped = (3,)');
    expect(withKeepBreakBefore(TYP, [3])).toContain(
      '#let o2t-keep-break-before = (3,)',
    );
    expect(withKeepDropped(TYP, [3, 9])).toContain(
      '#let o2t-keep-dropped = (3, 9)',
    );
  });
});

describe('US-053 AC-7 passes until nothing newly crosses', () => {
  it('US-053 AC-7: a break shifts a later region across a spread → a second pass adds its break; 3 compiles, no warning', async () => {
    const host = new FakeHost();
    const {compiler, sources} = scripted([
      {keepSpans: [span(5, 3, 4), span(9, 4, 5)]},
      {keepSpans: [span(5, 4, 5), span(9, 5, 6)]},
      {keepSpans: [span(5, 4, 5), span(9, 6, 7)]},
    ]);
    await runExport(options(host, compiler, true));
    expect(sources).toHaveLength(3);
    expect(sources[1]).toContain('#let o2t-keep-break-before = (5,)');
    expect(sources[2]).toContain('#let o2t-keep-break-before = (5, 9)');
    expect(report(host)).not.toContain('KEEP_');
  });

  it('US-053 AC-7: a region that still crosses after its break is too long → KEEP_TOO_LONG, break removed, keep dropped, one more compile', async () => {
    const host = new FakeHost();
    const {compiler, sources} = scripted([
      {keepSpans: [span(5, 3, 4)]},
      {keepSpans: [span(5, 4, 7)]},
      {keepSpans: [span(5, 3, 6)]},
    ]);
    await runExport(options(host, compiler, true));
    expect(sources).toHaveLength(3);
    expect(sources[2]).toContain('#let o2t-keep-dropped = (5,)');
    // An empty list is `()`: `(:)` is an empty dictionary, which has no
    // `.contains` (measured G4 #232, 2026-12-08; G2 wrote `(:)`).
    expect(sources[2]).toContain('#let o2t-keep-break-before = ()');
    expect(report(host)).toContain('KEEP_TOO_LONG');
    expect(report(host)).not.toContain('KEEP_NOT_SETTLED');
  });

  it('US-053 AC-7: still newly crossing after 5 passes → KEEP_NOT_SETTLED at the opener line; 6 compiles at most', async () => {
    const host = new FakeHost();
    // Every compile moves a new region across a spread boundary.
    const script: Scripted[] = Array.from({length: 10}, (_, i) => ({
      keepSpans: Array.from({length: i + 1}, (_, j) =>
        j === i ? span(10 + j, 3, 4) : span(10 + j, 4, 5),
      ),
    }));
    const {compiler, sources} = scripted(script);
    await runExport(options(host, compiler, true));
    expect(sources.length).toBeLessThanOrEqual(6);
    expect(report(host)).toContain('KEEP_NOT_SETTLED');
    expect(report(host)).toContain(
      'could not be placed within 5 passes; it may be split',
    );
  });

  it('US-053 AC-7: facing pages off — a crossing region is dropped (`(n,)`), a newly crossing one after that is dropped too', async () => {
    const host = new FakeHost();
    const off = (line: number, start: number, end: number): Span => ({
      line,
      spread: false,
      start,
      end,
    });
    const {compiler, sources} = scripted([
      {keepSpans: [off(3, 1, 2), off(7, 2, 2)]},
      {keepSpans: [off(3, 1, 2), off(7, 2, 3)]},
      {keepSpans: [off(3, 1, 2), off(7, 2, 3)]},
    ]);
    await runExport(options(host, compiler, false));
    expect(sources[1]).toContain('#let o2t-keep-dropped = (3,)');
    expect(sources[2]).toContain('#let o2t-keep-dropped = (3, 7)');
    // Detail rows only (the summary table names the code once more; G2
    // counted it too — corrected at G4 #232, 2026-12-08).
    expect(
      report(host).split('| KEEP_TOO_LONG | The keep-together').length - 1,
    ).toBe(2);
  });

  it('US-053 AC-7: a re-compile that fails keeps the previous result and warns KEEP_RECOMPILE_FAILED with Typst’s message', async () => {
    const host = new FakeHost();
    const {compiler} = scripted([
      {keepSpans: [span(5, 3, 4)]},
      {ok: false, kind: 'typst', error: 'type integer has no method contains'},
    ]);
    await runExport(options(host, compiler, true));
    expect(report(host)).toContain('KEEP_RECOMPILE_FAILED');
    expect(report(host)).toContain('type integer has no method contains');
    expect(host.bytes.size).toBeGreaterThan(0);
  });

  it('US-053 AC-7: a region on one spread (2→3) → one compile', async () => {
    const host = new FakeHost();
    const {compiler, sources} = scripted([{keepSpans: [span(5, 2, 3)]}]);
    await runExport(options(host, compiler, true));
    expect(sources).toHaveLength(1);
    expect(report(host)).not.toContain('KEEP_');
  });
});

describe('US-053 AC-16 preview parity', () => {
  it('US-053 AC-16: the written .typ is the last pass, which the preview builds from', async () => {
    const host = new FakeHost();
    const {compiler, sources} = scripted([
      {keepSpans: [span(5, 3, 4), span(9, 4, 5)]},
      {keepSpans: [span(5, 4, 5), span(9, 5, 6)]},
      {keepSpans: [span(5, 4, 5), span(9, 6, 7)]},
    ]);
    await runExport(options(host, compiler, true));
    expect(host.text.get('/out/run1/Rules.typ')).toBe(
      sources[sources.length - 1],
    );
  });
});
