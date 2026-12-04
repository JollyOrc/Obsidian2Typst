// US-007 AC-1, AC-1b, AC-3, AC-4: one export run: write the .typ, the assets
// and the template, compile, write the PDF, then the warnings report. The host,
// the compiler and the file reader are injected; nothing here imports Obsidian.
import {
  FIT_COMPILE_LIMIT,
  IMAGE_FIT_OFF_WARNING,
  LAYOUT_NOT_SETTLED_WARNING,
  exportNames,
  nextFitCompile,
  unsettledFitWarnings,
  withFitHints,
  type CompileRequest,
  type CompileResult,
  type FitStep,
} from '../core/compile';
import type {AssetUse} from '../core/assets';
import type {ExportProgress} from '../core/export-progress';
import {CANCELLED_NOTICE, failedNotice} from '../core/report';
import {
  entryPages,
  imageFacts,
  lowDpiWarnings,
  pixelWidths,
} from '../core/checks/print';
import {
  FIT_HINT_LINES,
  fitDecisionWarnings,
  fitKindWarnings,
  type ImageFact,
  type Warning,
} from '../core/emit';
import {sheetFailedWarning} from '../core/entries/sheet';
import {MIN_DPI_BUILTIN} from '../core/layout/page-setup';
import {
  pageLayoutFailedWarning,
  withTwoPageRight,
} from '../core/pdf/page-layout';
import {
  entryLayoutWarnings,
  sectionWarnings,
  sheetWarnings,
  type EntryEndFact,
  type EntryPlaceFact,
  type SectionFact,
  type SheetFact,
} from '../core/entries/report';
import {ENTRY_BUILTINS} from '../core/markers';
import type {TypstCompiler} from './compiler';
import {copyAssets} from './copy-assets';
import {
  finishExport,
  type ExportHost,
  type ExportSource,
  type WarningSettings,
} from './warning-flow';
import {STRINGS} from './strings';

/** What a run needs from the plugin: the host of US-006 plus byte output. */
export interface RunExportHost extends ExportHost {
  /** Writes a binary file below the export folder (creates folders). */
  writeExportBytes(path: string, data: Uint8Array): Promise<void>;
}

/** Allows one export at a time (US-007 AC-3). */
export interface ExportLock {
  /** A release function, or null while another export holds the lock. */
  tryAcquire(): (() => void) | null;
}

/** US-007 AC-3: a lock; a release frees only the hold it belongs to. */
export function createExportLock(): ExportLock {
  let holder: object | null = null;
  return {
    tryAcquire() {
      if (holder !== null) return null;
      const mine = {};
      holder = mine;
      return () => {
        if (holder === mine) holder = null;
      };
    },
  };
}

export interface RunExportOptions {
  /** The note's file name without extension. */
  noteName: string;
  source: ExportSource;
  typ: string;
  warnings: readonly Warning[];
  /** The assets to copy (US-003). */
  uses: readonly AssetUse[];
  /** Reads an asset from the vault. */
  readAsset: (vaultPath: string) => Promise<Uint8Array>;
  /** The text of the template copy, if one is configured (US-008). */
  template: string | null;
  /** Absolute path of the export folder. */
  exportDir: string;
  settings: WarningSettings;
  host: RunExportHost;
  compiler: TypstCompiler;
  fonts: readonly Uint8Array[];
  lock: ExportLock;
  /**
   * US-028 AC-16: the same note converted with `images.minScale: 100`, for
   * when the image fit does not settle; null when it cannot be converted.
   * Without it the last compile is kept.
   */
  fallback?: () => Promise<FallbackNote | null>;
  /** US-028 AC-18: the most compiles before the fallback (tests only). */
  fitCompileLimit?: number;
  /** US-032 AC-9: `entries.emptyWarn` (built-in 50). */
  entryEmptyWarn?: number;
  /** US-034 AC-1: `images.minDpi` (built-in 300; 0 = off). */
  minDpi?: number;
  /** US-034 AC-2: the block images whose drawn width the conversion fixes. */
  fixedImages?: readonly ImageFact[];
  /** US-034 AC-5, AC-8: `entries.maxWordGap` (built-in 200; 0 = no scan). */
  maxWordGap?: number;
  /** US-036 AC-5: the A4 encounter sheet's source; null or absent: none. */
  sheetTyp?: string | null;
  /**
   * US-037 AC-4: the effective `page.facingPages`; on, the book's PDF is
   * written to open as spreads. Absent: as compiled.
   */
  facingPages?: boolean;
  /**
   * US-048 AC-7 (#214): the preset `images.kinds`, to list the defined kinds
   * in the `IMAGE_KIND_UNDEFINED` warnings read from the fit records.
   */
  imageKinds?: Record<string, number>;
  /** US-042 AC-7 to AC-9: the export's progress (steps, warnings, cancel). */
  progress?: ExportProgress;
}

/** US-028 AC-16: the note converted again without image fit. */
export interface FallbackNote {
  typ: string;
  /** US-034 AC-2: its fixed-width images (sized images lose `fit-flow`). */
  images?: readonly ImageFact[];
}

/** How a run ended. */
export interface ExportResult {
  status:
    | 'exported'
    | 'aborted'
    | 'busy'
    | 'compile-error'
    | 'compiler-failed'
    | 'cancelled';
}

/**
 * US-007 AC-1 to AC-4: runs an export. The lock is released however the run
 * ends; an error of the host or the compiler reaches the caller. US-028
 * AC-15, AC-16: the compile is repeated until the layout settles, else the
 * note at 100 (`fallback`) is compiled (`compileSettled`). US-042 AC-7 to
 * AC-11: with a `progress`, each step is announced and the warnings are
 * passed on as they are known (the conversion's first); a cancel ends the
 * running compile (`compiler.dispose()`), nothing is written after it (what
 * was written before stays, P4), and the run ends `cancelled` with its
 * notice. The run never ends the progress: the command does. US-028 AC-19:
 * the loop, the fallback and the sheet compile in one compile session (one
 * worker), ended once after the sheet or however the run ends; a compiler
 * without `session` compiles each request on its own.
 */
export async function runExport(
  options: RunExportOptions,
): Promise<ExportResult> {
  const {host} = options;
  const release = options.lock.tryAcquire();
  if (release === null) {
    host.notice(STRINGS.notices.busy);
    return {status: 'busy'};
  }
  const {progress} = options;
  // US-042 AC-9: a cancel ends the running compile at once.
  const stopListening =
    progress?.onCancel(() => options.compiler.dispose()) ?? (() => undefined);
  const cancelled = (): boolean => progress?.cancelled === true;
  // US-028 AC-19: one worker for the export's compiles; it starts at the
  // first compile, so a run that ends before compiling starts none.
  const session = options.compiler.session?.() ?? null;
  const compile = (request: CompileRequest): Promise<CompileResult> =>
    session === null
      ? options.compiler.compile(request)
      : session.compile(request);
  try {
    const names = exportNames(options.noteName);
    // US-042 AC-8: the conversion's warnings first.
    progress?.warnings(options.warnings);
    const dir = options.exportDir.replace(/\/+$/, '');
    let status: ExportResult['status'] = 'exported';

    const writeOutput = async (): Promise<
      void | {failed: true} | {cancelled: true} | {warnings: Warning[]}
    > => {
      if (cancelled()) return {cancelled: true};
      await host.writeExportFile(`${dir}/${names.typ}`, options.typ);
      const files: Record<string, Uint8Array> = {};
      await copyAssets(
        options.uses,
        {
          read: options.readAsset,
          write: async (path, data) => {
            await host.writeExportBytes(path, data);
            files[path.slice(dir.length + 1)] = data;
          },
        },
        dir,
      );
      if (options.template !== null) {
        await host.writeExportFile(
          `${dir}/${names.template}`,
          options.template,
        );
        files[names.template] = new TextEncoder().encode(options.template);
      }
      let fallbackImages: readonly ImageFact[] = [];
      // US-028 AC-15, AC-16: compile until the layout settles, else fall
      // back to the note at 100 (`compileSettled`); one compile without the
      // hints lines (the rule is off) as before.
      const done = await compileSettled({
        typ: options.typ,
        compile: (source) =>
          compile({
            file: names.typ,
            source,
            files,
            fonts: options.fonts,
          }),
        step: (n, limit) => progress?.step({kind: 'compile', n, limit}),
        cancelled,
        // AC-16: the note at 100 uses the same images as compile 1 (image
        // fit changes no image list; a US-008 test pins it), so nothing more
        // is copied.
        fallback:
          options.fallback === undefined
            ? undefined
            : async () => {
                const note = await options.fallback?.();
                fallbackImages = note?.images ?? [];
                return note?.typ ?? null;
              },
        limit: options.fitCompileLimit ?? FIT_COMPILE_LIMIT,
      });
      if (done === null || cancelled()) return {cancelled: true};
      const {result} = done;
      if (!result.ok) {
        status = result.kind === 'typst' ? 'compile-error' : 'compiler-failed';
        host.notice(failedNotice(result.error));
        return {failed: true};
      }
      // US-028 AC-17: the .typ of the result, when it is not the one written.
      if (done.source !== options.typ) {
        await host.writeExportFile(`${dir}/${names.typ}`, done.source);
      }
      // US-037 AC-4 to AC-10: the book's PDF opens as spreads when it has
      // facing pages; the sheet below is written as compiled (AC-5). The
      // scan reads the bytes written (AC-8).
      const spreads =
        options.facingPages === true ? withTwoPageRight(result.pdf) : null;
      const bookPdf = spreads?.pdf ?? result.pdf;
      progress?.step({kind: 'write'});
      await host.writeExportBytes(`${dir}/${names.pdf}`, bookPdf);
      // US-028 AC-5: the image fit warnings of the result; AC-20: of a
      // pinned result also the images it kept where they would rather not
      // be; AC-16: none after the fallback, which reports IMAGE_FIT_OFF;
      // AC-14: a layout that did not settle.
      const warnings = done.fellBack
        ? [IMAGE_FIT_OFF_WARNING]
        : [
            ...fitDecisionWarnings(result.fitDecisions ?? []),
            // US-048 AC-7 (#214): an undefined `kind <name>` warns once per
            // picture, read from the same records (post-compile: strict mode
            // reports it but never stops, as the other image warnings).
            ...fitKindWarnings(
              result.fitDecisions ?? [],
              Object.keys(options.imageKinds ?? {}),
            ),
            ...(done.pinned
              ? unsettledFitWarnings(result.fitDecisions ?? [])
              : []),
          ];
      if (result.settled === false) warnings.push(LAYOUT_NOT_SETTLED_WARNING);
      if (spreads?.status === 'failed') {
        warnings.push(pageLayoutFailedWarning(spreads.reason));
      }
      // US-032 AC-10: the entries' layout warnings, from the compile's facts.
      warnings.push(
        ...entryLayoutWarnings(
          (result.entryPlaces ?? []) as EntryPlaceFact[],
          (result.entryEnds ?? []) as EntryEndFact[],
          {emptyWarn: options.entryEmptyWarn ?? ENTRY_BUILTINS.emptyWarn},
        ),
        // US-036 AC-3 (decision 2): the sheet page's small boxes.
        ...sheetWarnings((result.sheets ?? []) as SheetFact[]),
        // US-033 AC-13: the openers' and unpaired pages' warnings.
        ...sectionWarnings(
          (result.entrySections ?? []) as SectionFact[],
          (result.entryPlaces ?? []) as EntryPlaceFact[],
          (result.entryEnds ?? []) as EntryEndFact[],
        ),
      );
      // US-034 AC-2, AC-3, decision 1: images below the print resolution
      // (after the strict check: never stops an export).
      warnings.push(
        ...lowDpiWarnings(
          [
            ...(done.fellBack ? fallbackImages : (options.fixedImages ?? [])),
            ...imageFacts(result.images ?? []),
          ],
          pixelWidths(files),
          options.minDpi ?? MIN_DPI_BUILTIN,
        ),
      );
      // US-036 AC-5: the A4 encounter sheet, a second compile after the
      // book's with the same files and fonts; a failure never stops the book.
      if (options.sheetTyp !== undefined && options.sheetTyp !== null) {
        progress?.step({kind: 'sheet'});
        await host.writeExportFile(
          `${dir}/${names.sheetTyp}`,
          options.sheetTyp,
        );
        const sheet = await compile({
          file: names.sheetTyp,
          source: options.sheetTyp,
          files,
          fonts: options.fonts,
        });
        // US-042 AC-9: a cancel during the sheet writes nothing more.
        if (cancelled()) return {cancelled: true};
        if (sheet.ok) {
          await host.writeExportBytes(`${dir}/${names.sheetPdf}`, sheet.pdf);
          warnings.push(...sheetWarnings((sheet.sheets ?? []) as SheetFact[]));
        } else {
          warnings.push(sheetFailedWarning(sheet.error));
        }
      }
      // US-028 AC-19: the compiles are done; the worker goes before the scan.
      session?.end();
      // US-034 AC-7, AC-8, AC-11: the word-gap scan of the last compile's
      // PDF, in a worker; export only, never stops it (decision 1).
      const maxWordGap = options.maxWordGap ?? ENTRY_BUILTINS.maxWordGap;
      if (maxWordGap > 0 && options.compiler.scanWordGaps !== undefined) {
        progress?.step({kind: 'gaps'});
        warnings.push(
          ...(await options.compiler.scanWordGaps(bookPdf, {
            maxWordGap,
            entries: entryPages(
              (result.entryPlaces ?? []) as EntryPlaceFact[],
              (result.entryEnds ?? []) as EntryEndFact[],
            ),
          })),
        );
      }
      // US-042 AC-9: a cancel during the gap scan writes nothing more.
      if (cancelled()) return {cancelled: true};
      // US-042 AC-8: the run's own warnings, after it.
      progress?.warnings(warnings);
      return {warnings};
    };

    const flow = await finishExport({
      warnings: options.warnings,
      source: options.source,
      exportDir: options.exportDir,
      settings: options.settings,
      host,
      writeOutput,
      pdfName: names.pdf,
    });
    if (flow.cancelled === true) {
      host.notice(CANCELLED_NOTICE);
      return {status: 'cancelled'};
    }
    return {status: flow.aborted ? 'aborted' : status};
  } finally {
    session?.end();
    stopListening();
    release();
  }
}

/** What `compileSettled` needs. */
interface SettleOptions {
  /** The converted text; the hints lines make it loop (AC-15). */
  typ: string;
  compile: (source: string) => Promise<CompileResult>;
  /** US-042 AC-7: announces compile `n` of up to `limit` (the progress). */
  step: (n: number, limit: number) => void;
  /** US-042 AC-9: true once the export was cancelled. */
  cancelled: () => boolean;
  /** The text at 100, or null; none: keep the last compile. */
  fallback: (() => Promise<string | null>) | undefined;
  limit: number;
}

/** The compile that ends the loop and the text it compiled. */
interface Settled {
  result: CompileResult;
  source: string;
  fellBack: boolean;
  /** US-028 AC-20: the result is a pinned compile of the loop that settled. */
  pinned: boolean;
}

/**
 * US-028 | AC-15, AC-16: Compiles `typ` until the layout settles. Compile 1
 * is `typ` as converted (seeded, no hints); a text without the hints lines
 * (`FIT_HINT_LINES`, the rule off) is compiled once. After each compile
 * `nextFitCompile` picks the result, the next compile (`withFitHints` on
 * `typ`) or `'stuck'`; at `'stuck'` or after `limit` compiles the fallback's
 * text is compiled once (`fellBack`), or, without one, the last compile is
 * kept. A failed compile ends the loop at once. `pinned` is true only for a
 * pinned compile of the loop that settled and is the result (AC-20); a kept
 * last compile that did not settle is never `pinned`. US-042 AC-7, AC-9: each
 * compile is announced as a step (`n` of up to `limit`; the fallback's as
 * compile 1, a new compile, not a further try); a cancel seen before or
 * after a compile ends the loop with null. Assumes `limit` ≥ 1.
 */
async function compileSettled(options: SettleOptions): Promise<Settled | null> {
  const {typ, compile, step: announce, fallback, limit, cancelled} = options;
  const looping = typ.includes(FIT_HINT_LINES);
  let step: FitStep = {mode: 'seeded', hints: []};
  let source = typ;
  for (let n = 1; ; n++) {
    if (cancelled()) return null;
    announce(n, limit);
    const result = await compile(source);
    if (cancelled()) return null;
    if (!result.ok || !looping) {
      return {result, source, fellBack: false, pinned: false};
    }
    const next = nextFitCompile(step, result.settled, result.fitDecisions);
    if (next === null) {
      const pinned = step.mode === 'pinned' && result.settled === true;
      return {result, source, fellBack: false, pinned};
    }
    if (next === 'stuck' || n >= limit) {
      const at100 = fallback === undefined ? null : await fallback();
      if (at100 === null) {
        return {result, source, fellBack: false, pinned: false};
      }
      if (cancelled()) return null;
      announce(1, limit);
      return {
        result: await compile(at100),
        source: at100,
        fellBack: true,
        pinned: false,
      };
    }
    step = next;
    source = withFitHints(typ, next.hints, next.mode === 'pinned');
  }
}
