/**
 * Named-template index: scans Go template actions for `{{ define "name" }}`
 * … `{{ end }}` (and `block`) so `include`/`template` calls get completion,
 * hover, navigation and outline symbols — both in Helm charts (every file
 * under `<chart>/templates/`) and in Helmfile state documents that declare
 * helpers inline.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { TemplateScanner } from './templateScanner';
import { CHART_MARKERS, type ChartTemplateContext } from './chartContext';
import { openChartArchive, type ChartArchive } from './chartArchive';
import { archiveEntryPath } from './chartArchivePath';

export interface ChartDefine {
    /** Template name as written in the declaration, e.g. `mychart.name`. */
    readonly name: string;
    /** Absolute path of the declaring file. */
    readonly file: string;
    /** Offset of the `{{ define` action. */
    readonly start: number;
    /** Offset just past the matching `{{ end }}` (or end of text when unclosed). */
    readonly end: number;
    /** Template body between `}}` and `{{ end }}`, for hover previews (capped). */
    readonly body: string;
}

export interface TemplateCall {
    readonly name: string;
    /** Range of the quoted name literal (without quotes). */
    readonly start: number;
    readonly end: number;
}

/** An `include`/`template` call site, attributed to its file. */
export interface ChartCall extends TemplateCall {
    readonly file: string;
}

/** Upper bounds keeping the index cheap on pathological charts. */
const MAX_FILES = 200;
const MAX_DEFINES = 500;
const MAX_FILE_BYTES = 512 * 1024;
/** Upper bounds for the whole chart tree (parent + subcharts). */
const MAX_TREE_ROOTS = 32;
const MAX_TREE_DEFINES = 1000;

const OPENERS = new Set(['if', 'range', 'with', 'define', 'block']);

/** First word of an action body: `define`, `else`, `end`, a function name… */
function headWord(body: string): string {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(body);
    return match ? match[1] : '';
}

/** First quoted string literal of an action body with its absolute range, if any. */
function quotedArg(action: { readonly bodyStart: number; readonly bodyEnd: number }, text: string): { value: string; start: number; end: number } | null {
    const body = text.slice(action.bodyStart, action.bodyEnd);
    const match = /"((?:[^"\\]|\\.)*)"/.exec(body);
    if (!match || match.index === undefined) return null;
    return {
        value: match[1],
        start: action.bodyStart + match.index + 1,
        end: action.bodyStart + match.index + 1 + match[1].length,
    };
}

/**
 * All `define`/`block` declarations of a document, nesting-aware: `end`
 * closes the innermost opener, so defines inside `if`/`range`/`with` blocks
 * are attributed to the right span. Unclosed defines run to the end of text
 * (the file is being edited).
 */
export function scanDefines(text: string, file: string): readonly ChartDefine[] {
    const defines: ChartDefine[] = [];
    const stack: { word: string; name: string | null; actionStart: number; actionEnd: number }[] = [];
    for (const action of TemplateScanner.scan(text)) {
        const body = text.slice(action.bodyStart, action.bodyEnd);
        const word = headWord(body);
        if (word === 'else') continue; // `else` / `else if …` never changes depth
        if (OPENERS.has(word)) {
            const name = word === 'define' || word === 'block' ? quotedArg(action, text)?.value ?? null : null;
            stack.push({ word, name, actionStart: action.start, actionEnd: action.end });
        } else if (word === 'end') {
            const open = stack.pop();
            if (open && open.name !== null) {
                defines.push({ name: open.name, file, start: open.actionStart, end: action.end, body: boundedBody(text.slice(open.actionEnd, action.start)) });
            }
        }
    }
    // Unclosed declarations (still typing): attribute them with the rest of
    // the file so navigation keeps working on partial documents.
    for (const open of stack) {
        if (open.name !== null) defines.push({ name: open.name, file, start: open.actionStart, end: text.length, body: boundedBody(text.slice(open.actionEnd, text.length)) });
    }
    return defines;
}

/** Keep hover previews small even for large helper templates. */
function boundedBody(body: string): string {
    const trimmed = body.trim();
    return trimmed.length > 400 ? trimmed.slice(0, 400) + '…' : trimmed;
}

/** `include "name"` / `template "name"` call sites of a document. */
export function templateCalls(text: string): readonly TemplateCall[] {
    const calls: TemplateCall[] = [];
    for (const action of TemplateScanner.scan(text)) {
        const body = text.slice(action.bodyStart, action.bodyEnd);
        if (!/^\s*(?:include|template)\s/.test(body)) continue;
        const arg = quotedArg(action, text);
        if (arg) calls.push({ name: arg.value, start: arg.start, end: arg.end });
    }
    return calls;
}

/** The template-name literal of an include/template call containing `offset`, if any. */
export function templateCallAt(text: string, offset: number): TemplateCall | null {
    for (const call of templateCalls(text)) {
        if (offset >= call.start - 1 && offset <= call.end + 1) return call; // include the quotes
    }
    return null;
}

let memo: { stamp: number; root: string; current: string; value: readonly ChartDefine[] } = { stamp: -1, root: '', current: '', value: [] };

/**
 * Named templates of a whole chart: every file under `<root>/templates/`.
 * `current` replaces the on-disk content of its file, so unsaved buffers
 * participate.
 */
export function chartDefinesFor(
    context: ChartTemplateContext,
    stamp: number,
    current?: { readonly file: string; readonly text: string } | null,
): readonly ChartDefine[] {
    const cur = current ?? null;
    if (memo.stamp !== stamp || memo.root !== context.root || memo.current !== cur?.file) {
        memo = { stamp, root: context.root, current: cur?.file ?? '', value: collectDefines(context.root, cur) };
    }
    return memo.value;
}

let callMemo: { stamp: number; root: string; current: string; value: readonly ChartCall[] } = { stamp: -1, root: '', current: '', value: [] };

/** `include`/`template` call sites across every template file of the chart. */
export function chartCallsFor(
    context: ChartTemplateContext,
    stamp: number,
    current?: { readonly file: string; readonly text: string } | null,
): readonly ChartCall[] {
    const cur = current ?? null;
    if (callMemo.stamp !== stamp || callMemo.root !== context.root || callMemo.current !== cur?.file) {
        callMemo = { stamp, root: context.root, current: cur?.file ?? '', value: collectCalls(context.root, cur) };
    }
    return callMemo.value;
}

function collectDefines(root: string, current: { readonly file: string; readonly text: string } | null, archive: ChartArchive | null = null): readonly ChartDefine[] {
    const defines: ChartDefine[] = [];
    for (const entry of templateFileTexts(root, current, archive)) {
        defines.push(...scanDefines(entry.text, entry.file));
        if (defines.length >= MAX_DEFINES) break;
    }
    return defines;
}

function collectCalls(root: string, current: { readonly file: string; readonly text: string } | null, archive: ChartArchive | null = null): readonly ChartCall[] {
    const calls: ChartCall[] = [];
    for (const entry of templateFileTexts(root, current, archive)) {
        for (const call of templateCalls(entry.text)) calls.push({ ...call, file: entry.file });
        if (calls.length >= MAX_DEFINES) break;
    }
    return calls;
}

/* ------------------------- chart-tree scope ------------------------- */

/** A chart root: a directory on disk, or a packaged `*.tgz` read through the archive reader. */
export interface ChartTreeRoot {
    /** Absolute path of the chart directory, or of the `.tgz` file. */
    readonly dir: string;
    readonly archive: ChartArchive | null;
}

/** True when `dir` itself is a chart root (holds a Chart.yaml/Chart.yml). */
function isChartRoot(dir: string): boolean {
    return CHART_MARKERS.some(marker => fs.existsSync(path.join(dir, marker)));
}

function archiveRoot(file: string): ChartTreeRoot | null {
    const archive = openChartArchive(file);
    if (!archive || !CHART_MARKERS.some(marker => archive.entries.includes(marker))) return null;
    return { dir: file, archive };
}

/**
 * Chart roots visible from `root`: the chart itself, its ancestors
 * (nearest first) and every vendored subchart under `charts/` — unpacked
 * directories and packaged `.tgz` archives alike. Helm compiles named
 * templates into one shared template set for the whole chart tree, so an
 * `include` in a subchart can reach a `define` in the parent and vice versa.
 */
export function chartTreeRoots(root: string): readonly ChartTreeRoot[] {
    const roots: ChartTreeRoot[] = [{ dir: root, archive: null }];
    let dir = path.dirname(path.resolve(root));
    for (let depth = 0; depth < 16; depth++) {
        if (isChartRoot(dir)) roots.push({ dir, archive: null });
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    for (let index = 0; index < roots.length && roots.length < MAX_TREE_ROOTS; index++) {
        const chartsDir = path.join(roots[index].dir, 'charts');
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(chartsDir, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (roots.length >= MAX_TREE_ROOTS) break;
            const child = path.join(chartsDir, entry.name);
            if (entry.isDirectory()) {
                if (isChartRoot(child)) roots.push({ dir: child, archive: null });
            } else if (entry.isFile() && entry.name.endsWith('.tgz')) {
                const packed = archiveRoot(child);
                if (packed) roots.push(packed);
            }
        }
    }
    return roots;
}

let treeMemo: { stamp: number; root: string; current: string; value: readonly ChartDefine[] } = { stamp: -1, root: '', current: '', value: [] };

/**
 * Named templates of the whole chart tree — the current chart's files
 * first (lookups prefer them), then ancestors, then subcharts.
 */
export function chartTreeDefinesFor(
    context: ChartTemplateContext,
    stamp: number,
    current?: { readonly file: string; readonly text: string } | null,
): readonly ChartDefine[] {
    const cur = current ?? null;
    if (treeMemo.stamp !== stamp || treeMemo.root !== context.root || treeMemo.current !== cur?.file) {
        const defines: ChartDefine[] = [];
        for (const root of chartTreeRoots(context.root)) {
            defines.push(...collectDefines(root.dir, cur, root.archive));
            if (defines.length >= MAX_TREE_DEFINES) break;
        }
        treeMemo = { stamp, root: context.root, current: cur?.file ?? '', value: defines.slice(0, MAX_TREE_DEFINES) };
    }
    return treeMemo.value;
}

let treeCallMemo: { stamp: number; root: string; current: string; value: readonly ChartCall[] } = { stamp: -1, root: '', current: '', value: [] };

/** `include`/`template` call sites across the whole chart tree's template files. */
export function chartTreeCallsFor(
    context: ChartTemplateContext,
    stamp: number,
    current?: { readonly file: string; readonly text: string } | null,
): readonly ChartCall[] {
    const cur = current ?? null;
    if (treeCallMemo.stamp !== stamp || treeCallMemo.root !== context.root || treeCallMemo.current !== cur?.file) {
        const calls: ChartCall[] = [];
        for (const root of chartTreeRoots(context.root)) {
            calls.push(...collectCalls(root.dir, cur, root.archive));
            if (calls.length >= MAX_TREE_DEFINES) break;
        }
        treeCallMemo = { stamp, root: context.root, current: cur?.file ?? '', value: calls.slice(0, MAX_TREE_DEFINES) };
    }
    return treeCallMemo.value;
}

/** Every readable file under `<root>/templates/` with its text; `current` overrides its own file. */
function* templateFileTexts(root: string, current: { readonly file: string; readonly text: string } | null, archive: ChartArchive | null = null): Generator<{ file: string; text: string }> {
    if (archive) {
        // Packaged chart: template files carry virtual paths (no open buffer
        // can be one of them).
        for (const entry of archive.entries) {
            if (!entry.startsWith('templates/') || entry.endsWith('/')) continue;
            const text = archive.read(entry);
            if (text !== null) yield { file: archiveEntryPath(archive.file, entry), text };
        }
        return;
    }
    const templatesDir = path.join(root, 'templates');
    let files: string[];
    try {
        files = listFiles(templatesDir, '', 0, { count: 0 });
    } catch {
        return;
    }
    for (const file of files) {
        const absolute = path.join(templatesDir, file);
        const text = current && absolute === current.file ? current.text : readBounded(absolute);
        if (text !== null) yield { file: absolute, text };
    }
}

/** Recursive file list under `dir` (relative, `/`-joined) within the bounds. */
function listFiles(dir: string, prefix: string, depth: number, budget: { count: number }): string[] {
    if (depth > 8 || budget.count > MAX_FILES) return [];
    const result: string[] = [];
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return result;
    }
    for (const entry of entries) {
        if (++budget.count > MAX_FILES) return result;
        if (entry.isDirectory()) {
            result.push(...listFiles(path.join(dir, entry.name), prefix + entry.name + '/', depth + 1, budget));
        } else if (entry.isFile()) {
            result.push(prefix + entry.name);
        }
    }
    return result;
}

function readBounded(file: string): string | null {
    try {
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
        return fs.readFileSync(file, 'utf8');
    } catch {
        return null;
    }
}
