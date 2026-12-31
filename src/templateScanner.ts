/**
 * Recognizes Go template actions (`{{ ... }}`) without mistaking delimiters
 * inside Go strings or comments for endings.
 * Port of TemplateScanner from the IntelliJ plugin.
 */

export interface TemplateAction {
    /** Offset of the opening `{{`. */
    readonly start: number;
    /** Offset of the first character after `{{` / `{{-`. */
    readonly bodyStart: number;
    /** Offset just past the last body character (before trim marker / `}}`). */
    readonly bodyEnd: number;
    /** Offset just past `}}`, or text length for unclosed actions. */
    readonly end: number;
    readonly closed: boolean;
}

export class TemplateScanner {
    private constructor() {}

    static scan(text: string): TemplateAction[] {
        const actions: TemplateAction[] = [];
        const length = text.length;
        for (let i = 0; i + 1 < length; i++) {
            if (text[i] !== '{' || text[i + 1] !== '{') continue;
            const start = i;
            let body = i + 2;
            if (body + 1 < length && text[body] === '-' && isWhitespace(text.charCodeAt(body + 1))) body++;
            let j = body;
            let quote = '';
            let comment = false;
            for (; j < length; j++) {
                const c = text[j];
                if (comment) {
                    if (c === '*' && j + 1 < length && text[j + 1] === '/') {
                        comment = false;
                        j++;
                    }
                } else if (quote) {
                    if (c === '\\' && quote !== '`') j++;
                    else if (c === quote) quote = '';
                } else if (c === '"' || c === "'" || c === '`') quote = c;
                else if (c === '/' && j + 1 < length && text[j + 1] === '*') {
                    comment = true;
                    j++;
                } else if (c === '}' && j + 1 < length && text[j + 1] === '}') break;
            }
            const closed = j + 1 < length;
            const end = closed ? j + 2 : length;
            let bodyEnd = closed ? j : length;
            if (closed && bodyEnd > body && text[bodyEnd - 1] === '-' && isWhitespace(text.charCodeAt(bodyEnd - 2))) bodyEnd--;
            actions.push({ start, bodyStart: body, bodyEnd, end, closed });
            i = end - 1;
        }
        return actions;
    }

    /** The action whose body contains the offset (inclusive), or null. */
    static at(text: string, offset: number): TemplateAction | null {
        for (const action of TemplateScanner.scan(text)) {
            if (offset >= action.bodyStart && offset <= action.bodyEnd) return action;
        }
        return null;
    }

    /** Equal-length YAML projection used only for incomplete-key completion. */
    static mask(text: string): string {
        const result = text.split('');
        for (const action of TemplateScanner.scan(text)) {
            for (let i = action.start; i < action.end; i++) {
                if (result[i] !== '\n' && result[i] !== '\r') result[i] = ' ';
            }
        }
        return result.join('');
    }

    /**
     * YAML projection for syntax checking, built in three steps:
     *
     * 1. Fold. `{{- if .x }}` swallows the whitespace before it, newline
     *    included, so its line does not exist in the output. Those newlines
     *    become spaces and the line merges into the previous one — inside
     *    a block scalar a leftover empty line indented deeper than the
     *    content is a parser error.
     * 2. Layout. With every action in place (folded ones blank, the others
     *    filled) locate block scalars (`key: |`) so action lines inside
     *    them count as content.
     * 3. Fill. An action inside a flow collection, or an unfolded action
     *    inside a block scalar (where a blank could be a more-indented
     *    leading empty line), becomes `x`; folded actions and block-level
     *    actions stay blank so their lines stay empty.
     */
    static maskForYaml(text: string): string {
        const actions = TemplateScanner.scan(text);
        const result = text.split('');
        const folded = new Set<TemplateAction>();
        for (const action of actions) {
            if (action.bodyStart !== action.start + 3) continue;
            folded.add(action);
            for (let w = action.start - 1; w >= 0 && isWhitespace(text.charCodeAt(w)); w--) {
                if (text[w] === '\n' || text[w] === '\r') result[w] = ' ';
            }
        }
        const layout = result.slice();
        for (const action of actions) {
            const fill = folded.has(action) ? ' ' : 'x';
            for (let j = action.start; j < action.end; j++) {
                if (layout[j] !== '\n' && layout[j] !== '\r') layout[j] = fill;
            }
        }
        const layoutText = layout.join('');
        const lineStarts = lineStartOffsets(layoutText);
        const blockParents = blockScalarParents(layoutText);
        let depth = 0;
        let quote = '';
        let comment = false;
        let i = 0;
        for (const action of actions) {
            for (; i < action.start; i++) {
                const c = layoutText[i];
                // Brackets inside quoted scalars and comments do not open
                // flow collections; stray quotes reset at end of line.
                if (comment) {
                    if (c === '\n') comment = false;
                } else if (quote) {
                    if (quote === '"' && c === '\\') i++;
                    else if (c === quote || c === '\n') quote = '';
                } else if (c === '"' || c === "'") quote = c;
                else if (c === '#' && (i === 0 || layoutText[i - 1] === ' ' || layoutText[i - 1] === '\t')) comment = true;
                else if (c === '[' || c === '{') depth += opensFlow(result, i) ? 1 : 0;
                else if (c === ']' || c === '}') depth = Math.max(0, depth - 1);
            }
            const inBlockScalar = blockParents[lineOf(lineStarts, action.start)] >= 0;
            const fill = depth > 0 || (inBlockScalar && !folded.has(action)) ? 'x' : ' ';
            for (let j = action.start; j < action.end; j++) {
                if (result[j] !== '\n' && result[j] !== '\r') result[j] = fill;
            }
            // Glue colons — a ':' hugging an action boundary is template
            // glue (`image: {{ .repo }}:{{ .tag }}`, `image: nginx:{{ .tag }}`,
            // `image: {{ .repo }}:latest`), not YAML structure: a real
            // separator ':' is always followed by a space or a line end.
            // Fill it so the masked text keeps parsing as one plain scalar.
            // A colon at line end is a real separator: `{{ $key }}:` is a
            // templated key with a block (or null) value. Leave it in place
            // so fillMaskedTemplateKeys() can rebuild the key — filling it
            // turned `{{ range }}`-generated keys into stray plain scalars.
            if (depth === 0) {
                if (isGlueColon(text, action.end)) result[action.end] = 'x';
                if (action.start > 0 && isGlueColon(text, action.start - 1)) result[action.start - 1] = 'x';
            }
            // Resume strictly after the action: the inner loop reads text[i]
            // before incrementing, so `end - 1` would re-read the closing
            // '}' and wrongly close an enclosing flow collection.
            i = Math.max(i, action.end);
        }
        return result.join('');
    }
}

function isWhitespace(c: number): boolean {
    return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || (c >= 0x1c && c <= 0x20);
}

/**
 * A ':' at `offset` that glues an action to an adjacent token
 * (`{{ .repo }}:{{ .tag }}`, `{{ .repo }}:latest`, `nginx:{{ .tag }}`).
 * A real YAML separator is followed by a space, tab or line end — or ends
 * the text — and is never glue, so `{{ $key }}:` at line end stays a key.
 */
function isGlueColon(text: string, offset: number): boolean {
    return text[offset] === ':' && offset + 1 < text.length && !isWhitespace(text.charCodeAt(offset + 1));
}

/**
 * Whether the `[` / `{` at `i` opens a flow collection. It must begin a
 * node — at line start, or after `: `, `- `, `? `, `,`, `[`, `{` — rather
 * than sit inside a plain scalar (`desc: see docs[1]`, `{{ .x }}{y}`),
 * otherwise the stray depth would make later block-level actions fill
 * with `x` and surface as stray scalars. Reads the masked text so far.
 */
function opensFlow(result: string[], i: number): boolean {
    let j = i - 1;
    while (j >= 0 && (result[j] === ' ' || result[j] === '\t')) j--;
    if (j < 0 || result[j] === '\n' || result[j] === '\r') return true;
    const previous = result[j];
    if (previous === ':' || previous === ',' || previous === '[' || previous === '{') return true;
    if (previous === '-' || previous === '?') return j === 0 || /\s/.test(result[j - 1]);
    return false;
}

function lineStartOffsets(text: string): number[] {
    const starts = [0];
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '\n') starts.push(i + 1);
    }
    return starts;
}

/** Index of the line containing `offset` (lineStarts ascending, starting at 0). */
function lineOf(lineStarts: number[], offset: number): number {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
        const mid = (low + high + 1) >> 1;
        if (lineStarts[mid] <= offset) low = mid;
        else high = mid - 1;
    }
    return low;
}

function indentOf(line: string): number {
    let n = 0;
    while (n < line.length && (line[n] === ' ' || line[n] === '\t')) n++;
    return n;
}

/**
 * Per-line indent of the enclosing block scalar header (`key: |`), or -1
 * when the line is outside any block scalar. The header line itself is -1.
 * A non-blank line at or left of the header's indent closes the scalar.
 */
function blockScalarParents(text: string): number[] {
    const lines = text.split('\n');
    const parents = new Array<number>(lines.length).fill(-1);
    let current = -1;
    for (let n = 0; n < lines.length; n++) {
        const line = lines[n];
        if (current >= 0) {
            if (line.trim() && indentOf(line) <= current) current = -1;
            else parents[n] = current;
        }
        if (current < 0 && isBlockScalarHeader(line)) current = indentOf(line);
    }
    return parents;
}

/**
 * `key: |`, `key: >-`, `- |2`, `key: |+ # keep`: a block scalar header.
 * The indicator must be the last token before an optional comment, outside
 * quotes, and introduced by `: `, `- `, `? ` or the line start — a plain
 * scalar may legitimately contain or end with '|' (`desc: a |`).
 */
function isBlockScalarHeader(line: string): boolean {
    let end = -1;
    let quote = '';
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (quote) {
            if (quote === '"' && c === '\\') i++;
            else if (c === quote) quote = '';
        } else if (c === '"' || c === "'") quote = c;
        else if (c === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
            end = i;
            break;
        }
    }
    let j = (end < 0 ? line.length : end) - 1;
    while (j >= 0 && (line[j] === ' ' || line[j] === '\t' || line[j] === '\r')) j--;
    let k = j;
    while (k >= 0 && /[|>+\-\d]/.test(line[k])) k--;
    if (!/^[|>](?:[+-]?\d*|\d+[+-]?)$/.test(line.slice(k + 1, j + 1))) return false;
    let p = k;
    while (p >= 0 && (line[p] === ' ' || line[p] === '\t')) p--;
    return p < 0 || line[p] === ':' || line[p] === '-' || line[p] === '?';
}

/**
 * Equal-length filler for template-derived mapping keys: `  {{ $key }}:`
 * masks to `        :` (a null key misaligned with its siblings); replacing
 * the blank key with `x` characters keeps the parse valid and offsets
 * unchanged. Only whitespace-only keys are touched.
 *
 * With a sequence indicator (`- {{ $key }}:` → `-         :`) the key
 * is filled right after the `- ` so nested lines line up with the key's
 * column; without one the whole blank run is the key. The prefix group is
 * optional and must end in `-` plus exactly one space, so the blank group
 * can never be starved by backtracking (`{{ $key }}:` → `       x:`).
 */
export function fillMaskedTemplateKeys(masked: string): string {
    return masked.replace(
        /^((?:[ \t]*(?:-[ \t]+)*-[ \t])?)([ \t]+):(?=\s|$)/gm,
        (_line, prefix: string | undefined, blank: string) => (prefix ?? '') + 'x'.repeat(blank.length) + ':',
    );
}
