/**
 * Editor-neutral parsing of `helmfile lint` / `helm lint` output. Both tools
 * print the same helm lines (`[ERROR] templates/: <chart>/<file>:<line>:<col>`
 * followed by an indented Go template backtrace); helmfile prefixes each chart
 * with `==> Linting <path>` and, when a chart fails, dumps the child output a
 * second time under `COMBINED OUTPUT:` (deduplicated here).
 */
import * as path from 'node:path';
import { mappingGet, scalarPathText, walkAll, type YPair, type YTree } from './yamlTree';
import { isRelease } from './releaseTarget';

export type LintSeverity = 'error' | 'warning' | 'info';

export interface LintFinding {
    readonly severity: LintSeverity;
    readonly message: string;
    /** Absolute file when the finding names a chart file, else null (chart-level). */
    readonly file: string | null;
    /** 1-based line, when known. */
    readonly line: number | null;
    /** 1-based column, when known. */
    readonly column: number | null;
    /** The template backtrace printed under the finding, when any. */
    readonly detail: readonly string[];
}

export interface LintReport {
    readonly findings: readonly LintFinding[];
    /** `1 chart(s) linted, 1 chart(s) failed`, or null when not reported. */
    readonly summary: string | null;
    /** How many of the findings are errors. */
    readonly errors: number;
    /** How many of the findings are warnings. */
    readonly warnings: number;
}

const FINDING = /^\[(ERROR|WARNING|INFO)\] (.*)$/;
const LINTING = /^\s*==> Linting (.+)$/;
const SUMMARY = /^\s*(?:Error: )?(\d+ chart\(s\) linted, \d+ chart\(s\) failed)\s*$/;
// `templates/: app/templates/bad.yaml:6:8` and `templates/: app/values.yaml:3:7`.
const TEMPLATE_LOCATION = /^templates\/: ([^:\s]+):(\d+):(\d+)$/;
// `templates/: parse error at (app/templates/x.yaml:3): unexpected EOF`.
const PARSE_ERROR = /^templates\/: parse error at \(([^:()\s]+):(\d+)\): (.*)$/;
// `Chart.yaml: icon is recommended`, `values.yaml: file does not exist`.
const CHART_FILE = /^([\w.-]+\.(?:yaml|yml|json)): (.*)$/;
// Helmfile's failure dump: a labelled section header, its body indented.
const DUMP_HEADER = /^\s{2,}(PATH|ARGS|ERROR|EXIT STATUS|STDERR|COMBINED OUTPUT):\s*$/;
const FAILURE_HEADER = /^Failed with \d+ errors?:/;

interface Builder {
    readonly severity: LintSeverity;
    readonly message: string;
    readonly file: string | null;
    readonly line: number | null;
    readonly column: number | null;
    readonly detail: string[];
}

/**
 * Parse the combined output of a lint run. `chartRoots` maps chart directory
 * names (`app` for `/x/charts/app`) to absolute roots so template locations
 * (`app/templates/x.yaml`, relative to the chart's parent as helm renders
 * them) resolve to openable files.
 */
export function parseLintOutput(stdout: string, stderr: string, chartRoots: ReadonlyMap<string, string> = new Map()): LintReport {
    const findings: Builder[] = [];
    let summary: string | null = null;
    let chartName: string | null = null;
    // Findings take indented continuation lines as their backtrace until a
    // blank line or the next finding.
    let open: Builder | null = null;
    let inDump = false;

    const add = (severity: LintSeverity, message: string, file: string | null, line: number | null, column: number | null): Builder => {
        const finding: Builder = { severity, message, file, line, column, detail: [] };
        findings.push(finding);
        return finding;
    };
    const rootFor = (name: string | null): string | undefined => (name ? chartRoots.get(name) : undefined);

    for (const raw of [...stdout.split(/\r?\n/), ...stderr.split(/\r?\n/)]) {
        const linting = LINTING.exec(raw);
        if (linting) {
            chartName = basename(linting[1].replace(/[\\/]+$/, ''));
            open = null;
            continue;
        }
        const finding = FINDING.exec(raw);
        if (finding) {
            const severity = finding[1].toLowerCase() as LintSeverity;
            const rest = finding[2];
            const location = TEMPLATE_LOCATION.exec(rest);
            const parseError = location ? null : PARSE_ERROR.exec(rest);
            const printed = location ? location[1] : parseError ? parseError[1] : null;
            const line = location ? location[2] : parseError ? parseError[2] : null;
            const column = location ? location[3] : null;
            if (printed && line) {
                // helm renders the path relative to the chart's parent:
                // `<chart>/<file>`.
                const slash = printed.indexOf('/');
                const chart = slash > 0 ? printed.slice(0, slash) : null;
                const relative = slash > 0 ? printed.slice(slash + 1) : printed;
                const root = rootFor(chart && chartRoots.has(chart) ? chart : chartName);
                const message = parseError ? `parse error: ${parseError[3]}` : 'template error';
                open = add(severity, message, root ? joinPath(root, relative) : null, Number(line), column === null ? null : Number(column));
            } else {
                const chartFile = CHART_FILE.exec(rest);
                const root = chartFile ? rootFor(chartName) : undefined;
                open = add(severity, chartFile ? chartFile[2] : rest, root && chartFile ? joinPath(root, chartFile[1]) : null, null, null);
            }
            continue;
        }
        const summed = SUMMARY.exec(raw);
        if (summed) {
            summary = summed[1];
            open = null;
            continue;
        }
        if (FAILURE_HEADER.test(raw)) {
            inDump = true;
            open = null;
            continue;
        }
        if (inDump) {
            // The dump body is indented; its `Error N:` lines are not.
            if (DUMP_HEADER.test(raw) || /^\s{2,}/.test(raw) || raw.trim() === '' || /^Error \d+:/.test(raw)) continue;
            inDump = false;
        }
        if (open && raw.trim().length > 0 && (/^\s/.test(raw) || /^template: /.test(raw))) {
            open.detail.push(raw.trim());
            continue;
        }
        open = null;
    }
    const unique = dedupe(findings).map(headline);
    return {
        findings: unique,
        summary,
        errors: unique.filter(f => f.severity === 'error').length,
        warnings: unique.filter(f => f.severity === 'warning').length,
    };
}

/**
 * Chart directories a state's releases point at, keyed by directory name
 * (how helm names templates in lint output). Templated `chart:` values are
 * skipped; helmfile resolves them at run time.
 */
export function chartRootsFor(stateDir: string, tree: YTree, isDirectory: (dir: string) => boolean): Map<string, string> {
    const roots = new Map<string, string>();
    for (const doc of tree.docs) {
        if (!doc.root) continue;
        walkAll(doc.root, node => {
            if (node.kind !== 'pair') return;
            const pair = node as YPair;
            if (!isRelease(pair)) return;
            const mapping = pair.parent && pair.parent.kind === 'mapping' ? pair.parent : null;
            const chart = scalarPathText(mappingGet(mapping, 'chart')?.value ?? null);
            if (!chart || chart.includes('{{') || /^[a-z][a-z0-9+.-]*:\/\//i.test(chart)) return;
            const root = path.resolve(stateDir, chart);
            if (isDirectory(root)) roots.set(path.basename(root), root);
        });
    }
    return roots;
}

/** The headline of a template finding is the root cause: the `template: …` line or the text after `error calling x:`. */
function headline(finding: LintFinding): LintFinding {
    if (finding.message !== 'template error' || finding.detail.length === 0) return finding;
    const last = finding.detail[finding.detail.length - 1];
    const templateAt = last.indexOf('template: ');
    const cause = templateAt >= 0 ? last.slice(templateAt) : last.replace(/^.*?error calling \w+: /, '');
    return { ...finding, message: cause };
}

function basename(p: string): string {
    const parts = p.split(/[\\/]/).filter(part => part.length > 0);
    return parts[parts.length - 1] ?? '';
}

function dedupe(findings: readonly Builder[]): LintFinding[] {
    const seen = new Set<string>();
    const result: LintFinding[] = [];
    for (const finding of findings) {
        const key = [finding.severity, finding.file ?? '', finding.line ?? '', finding.column ?? '', finding.message, finding.detail.join('\n')].join('\u001f');
        if (seen.has(key)) continue;
        seen.add(key);
        result.push({ ...finding, detail: [...finding.detail] });
    }
    return result;
}

function joinPath(root: string, relative: string): string {
    const separator = root.includes('\\') && !root.includes('/') ? '\\' : '/';
    return `${root.replace(/[\\/]+$/, '')}${separator}${relative.replace(/^\.?\//, '')}`;
}
