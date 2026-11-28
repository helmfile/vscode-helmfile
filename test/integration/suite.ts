/**
 * Integration suite that runs INSIDE a real VSCode instance (driven by
 * test/integration/run.ts through @vscode/test-electron). Verifies language
 * assignment and go-to-definition against examples/helmfile.yaml.gotmpl.
 */
import * as vscode from 'vscode';
import * as path from 'node:path';
import * as assert from 'node:assert';

async function main(): Promise<void> {
    const examplesDir = path.resolve(__dirname, '../../examples');
    const file = vscode.Uri.file(path.join(examplesDir, 'helmfile.yaml.gotmpl'));
    const doc = await vscode.workspace.openTextDocument(file);
    await vscode.window.showTextDocument(doc);
    const text = doc.getText();

    const log = (message: string): void => { console.log(`[it] ${message}`); };
    const failures: string[] = [];
    const check = (name: string, ok: boolean, detail: string): void => {
        log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
        if (!ok) failures.push(name);
    };
    const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

    // 0. Language assignment: the file must be claimed by our 'helmfile' language.
    check('languageId=helmfile', doc.languageId === 'helmfile', `got '${doc.languageId}'`);

    // 0b. Release lenses include the non-mutating lint action next to template.
    const stateLenses = (await vscode.commands.executeCommand('vscode.executeCodeLensProvider', file)) as vscode.CodeLens[];
    const stateLensCommands = (stateLenses ?? []).map(l => l.command?.command);
    check('state lenses include lint per release', stateLensCommands.filter(c => c === 'helmfile.lintRelease').length > 0 && stateLensCommands.filter(c => c === 'helmfile.lintRelease').length === stateLensCommands.filter(c => c === 'helmfile.templateRelease').length, JSON.stringify(stateLensCommands));

    // 1. Extension activated.
    const ext = vscode.extensions.getExtension('helmfile.vscode-helmfile');
    if (ext && !ext.isActive) {
        try { await ext.activate(); } catch (e) { log('activate() threw: ' + String(e)); }
    }
    check('extension active', !!ext?.isActive, String(ext?.isActive));
    await new Promise(resolve => setTimeout(resolve, 1500));

    const definitionsAt = async (offset: number): Promise<vscode.Location[]> =>
        (await vscode.commands.executeCommand('vscode.executeDefinitionProvider', doc.uri, doc.positionAt(offset))) as vscode.Location[];

    // 2. Values path navigation: {{ .StateValues.namespace }} → environment values definitions.
    const stateValuesOffset = text.indexOf('.StateValues.namespace');
    if (stateValuesOffset < 0) {
        check('.StateValues.namespace found in fixture', false, 'fixture content mismatch');
    } else {
        const defs = await definitionsAt(stateValuesOffset + '.StateValues.names'.length);
        check('StateValues.namespace definition', defs.length > 0, `offset=${stateValuesOffset} defs=${defs.length}`);
        if (defs.length) log(`  → ${defs.map(d => `${vscode.workspace.asRelativePath(d.uri)}:${d.range.start.line + 1}`).join(', ')}`);
    }

    // 3. Chart alias navigation: chart: fluent-bit/fluent-bit → repositories[].name declaration.
    const chartOffset = text.indexOf('chart: fluent-bit/fluent-bit');
    const chartValueOffset = chartOffset >= 0 ? chartOffset + 'chart: '.length + 'fluent'.length : -1;
    if (chartValueOffset < 0) {
        check('chart: fluent-bit/fluent-bit found in fixture', false, 'fixture content mismatch');
    } else {
        const defs = await definitionsAt(chartValueOffset);
        check('chart alias definition', defs.length > 0, `defs=${defs.length}`);
        if (defs.length) {
            const line = doc.lineAt(defs[0].range.start).text;
            log(`  → ${vscode.workspace.asRelativePath(defs[0].uri)}:${defs[0].range.start.line + 1} ${line.trim()}`);
            check('chart alias target is repository declaration', /name:\s*fluent-bit/.test(line), line.trim());
        }
    }

    // 4. Template inheritance navigation: inherit template `simple`.
    const inheritOffset = text.indexOf('template: simple');
    if (inheritOffset < 0) {
        check('template: simple found in fixture', false, 'fixture content mismatch');
    } else {
        const defs = await definitionsAt(inheritOffset + 'template: '.length + 1);
        check('inherit template definition', defs.length > 0, `defs=${defs.length}`);
        if (defs.length) log(`  → line ${defs[0].range.start.line + 1}`);
    }

    // 5. Hover on a values path resolves a definition markdown.
    const hoverOffset = text.indexOf('.StateValues.versions.utils');
    if (hoverOffset >= 0) {
        const hovers = (await vscode.commands.executeCommand('vscode.executeHoverProvider', doc.uri, doc.positionAt(hoverOffset + 3))) as vscode.Hover[];
        check('hover on values path', (hovers?.length ?? 0) > 0, `hovers=${hovers?.length ?? 0}`);
    }

    // 6. Syntax diagnostics on a scratch copy with an unclosed {{ action and
    //    a broken YAML indent: tracked documents must report both.
    const fs = await import('node:fs');
    const scratch = path.join(examplesDir, 'helmfile-diag-check.yaml.gotmpl');
    fs.writeFileSync(scratch, text + '\n  - name: zz\n    routerInstances:  .Values | get "mysql.routerInstances" 2 }}\n    chart: {{ if .Values.x }} {{ .Values.y\n');
    try {
        const scratchUri = vscode.Uri.file(scratch);
        const sdoc = await vscode.workspace.openTextDocument(scratchUri);
        await vscode.window.showTextDocument(sdoc);
        await new Promise(resolve => setTimeout(resolve, 1500));
        const scratchDiags = vscode.languages.getDiagnostics(scratchUri);
        check('unclosed {{ warned', scratchDiags.some(d => d.message.includes('Unclosed Go template action')), JSON.stringify(scratchDiags.map(d => d.message.slice(0, 40))));
        check('unclosed block warned', scratchDiags.some(d => d.message.includes('Unclosed Go template block')), JSON.stringify(scratchDiags.map(d => d.message.slice(0, 40))));
        check('orphan }} warned', scratchDiags.some(d => d.message.includes('Unmatched Go template closing')), JSON.stringify(scratchDiags.map(d => d.message.slice(0, 40))));
    } finally {
        fs.unlinkSync(scratch);
    }

    // 6b. Completion replace ranges: accepting `.Values` after typing `.`
    //     must replace the dot (regression: `..Values` doubling).
    const dotScratch = path.join(examplesDir, 'helmfile-dot-completion-check.yaml.gotmpl');
    fs.writeFileSync(dotScratch, 'releases:\n  - name: a\n    chart: b\n    values:\n      - x: {{ .');
    try {
        const dotUri = vscode.Uri.file(dotScratch);
        const ddoc = await vscode.workspace.openTextDocument(dotUri);
        await vscode.window.showTextDocument(ddoc);
        const pos = ddoc.positionAt(ddoc.getText().length);
        const items = (await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', dotUri, pos)) as { items?: vscode.CompletionItem[] };
        const dotItem = (items?.items ?? []).find(i => (typeof i.label === 'string' ? i.label : String((i.label as { label: string }).label)) === '.Values');
        check('dot path completion offered', dotItem != null, `labels=${(items?.items ?? []).slice(0, 6).map(i => i.label).join(',')}`);
        if (dotItem) {
            const range = dotItem.range as vscode.Range | { inserting: vscode.Range; replacing: vscode.Range } | undefined;
            const replacing = range && 'start' in range ? range : range?.replacing;
            const line = ddoc.lineAt(pos.line);
            const startChar = replacing?.start.character ?? -1;
            // The replace range must start at the typed dot (last char of the line).
            check('dot completion replaces the dot', line.text.endsWith('.') && startChar === line.text.length - 1, `startChar=${startChar} line='${line.text}'`);
        }
    } finally {
        fs.unlinkSync(dotScratch);
    }

    // 6c. Semantic tokens on an unterminated string action must terminate
    //     (regression: extension host froze at 100% CPU after save).
    const semScratch = path.join(examplesDir, 'helmfile-sem-tokens-check.yaml.gotmpl');
    fs.writeFileSync(semScratch, 'a:\n  b: {{ .Vaules | get \"\"\" }}\nc: more\nlast');
    try {
        const semUri = vscode.Uri.file(semScratch);
        const semDoc = await vscode.workspace.openTextDocument(semUri);
        await vscode.window.showTextDocument(semDoc);
        // Opening the document triggers the real semantic tokens provider in
        // the extension host; before the fix this wedged the host at 100%
        // CPU and even diagnostics queries below never answered.
        await new Promise(r => setTimeout(r, 1500));
        const diags = vscode.languages.getDiagnostics(semUri);
        check('host alive after semantic tokens on pathological input', diags.length >= 0 && semDoc.languageId === 'helmfile', `lang=${semDoc.languageId}`);
    } finally {
        fs.unlinkSync(semScratch);
    }

    // 7. VSCode-native features: symbols, folding, smart select, code actions.
    // (Semantic tokens have no built-in execute command; covered by unit tests.)
    const actionOffset = text.indexOf('{{ if or .Values.x .Values.y }}');
    const probeOffset = actionOffset >= 0 ? actionOffset + 6 : text.indexOf('{{');
    const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', doc.uri);
    check('document symbols produced', (symbols?.length ?? 0) > 0 && symbols.some(s => s.kind === vscode.SymbolKind.Package), JSON.stringify(symbols?.map(s => s.name).slice(0, 5)));
    const folds = await vscode.commands.executeCommand<vscode.FoldingRange[]>('vscode.executeFoldingRangeProvider', doc.uri);
    check('folding ranges produced', (folds?.length ?? 0) > 0, `folds=${folds?.length ?? 0}`);
    const selection = await vscode.commands.executeCommand<vscode.SelectionRange[]>('vscode.executeSelectionRangeProvider', doc.uri, [doc.positionAt(probeOffset)]);
    check('selection range chain grows', (selection?.length ?? 0) === 1 && !!selection[0].parent, `chain=${!!selection?.[0]?.parent}`);
    const codeActions = await vscode.commands.executeCommand<vscode.CodeAction[]>('vscode.executeCodeActionProvider', doc.uri, new vscode.Range(doc.positionAt(probeOffset), doc.positionAt(probeOffset)));
    check('code actions resolve', Array.isArray(codeActions), `actions=${codeActions?.length ?? 0}`);

    // 8. Chart-aware assistance: a chart fixture next to a helmfile state
    //    file must get language claiming, chart completion (with the release
    //    values overlay), hover, define navigation and outline symbols.
    const fs2 = await import('node:fs');
    const os = await import('node:os');
    const chartWs = fs2.mkdtempSync(path.join(os.tmpdir(), 'it-chart-'));
    fs2.mkdirSync(path.join(chartWs, 'charts', 'demo', 'templates'), { recursive: true });
    fs2.mkdirSync(path.join(chartWs, 'charts', 'demo', 'charts', 'sidecar'), { recursive: true });
    fs2.writeFileSync(path.join(chartWs, 'helmfile.yaml'),
        'releases:\n  - name: demo\n    chart: ./charts/demo\n    values:\n      - ./demo-values.yaml\n    set:\n      - name: replicaCount\n        value: 3\n');
    fs2.writeFileSync(path.join(chartWs, 'demo-values.yaml'), 'image:\n  tag: overlay-tag\nsidecar:\n  port: 7070\n');
    fs2.writeFileSync(path.join(chartWs, 'charts', 'demo', 'Chart.yaml'), 'apiVersion: v2\nname: demo\nversion: 0.1.0\n');
    fs2.writeFileSync(path.join(chartWs, 'charts', 'demo', 'values.yaml'), 'image:\n  repository: nginx\n  tag: default-tag\nports:\n  - name: http\n    port: 80\n  - name: https\n    port: 443\n');
    fs2.writeFileSync(path.join(chartWs, 'charts', 'demo', 'values.schema.json'), JSON.stringify({
        properties: { image: { type: 'object', properties: { repository: { type: 'string' }, tag: { type: 'string' } }, additionalProperties: false } },
    }, null, 2));
    fs2.writeFileSync(path.join(chartWs, 'charts', 'demo', 'charts', 'sidecar', 'Chart.yaml'), 'apiVersion: v2\nname: sidecar\nversion: 0.1.0\n');
    fs2.writeFileSync(path.join(chartWs, 'charts', 'demo', 'charts', 'sidecar', 'values.yaml'), 'port: 9090\n');
    fs2.mkdirSync(path.join(chartWs, 'charts', 'demo', 'charts', 'sidecar', 'templates'));
    fs2.writeFileSync(path.join(chartWs, 'charts', 'demo', 'charts', 'sidecar', 'templates', '_helpers.tpl'), '{{- define "sidecar.greet" -}}hi{{- end -}}\n');
    fs2.writeFileSync(path.join(chartWs, 'charts', 'demo', 'charts', 'sidecar', 'templates', 'cm.yaml'), 'note: {{ include "demo.name" . }}\n');
    fs2.writeFileSync(path.join(chartWs, 'charts', 'demo', 'templates', '_helpers.tpl'),
        '{{- define "demo.name" -}}\n{{ .Chart.Name }}\n{{- end -}}\n' +
        '{{- define "demo.idList" -}}\n{{- $ids := . | default list -}}\n{{- if not (kindIs "slice" $ids) -}}{{- $ids = list $ids -}}{{- end -}}\n[{{ range $i, $v := $ids }}{{ if $i }},{{ end }}{{ printf "%q" (toString $v) }}{{ end }}]\n{{- end -}}\n');
    const chartTemplate = path.join(chartWs, 'charts', 'demo', 'templates', 'deployment.yaml');
    fs2.writeFileSync(chartTemplate, 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: {{ include "demo.name" . }}\nspec:\n  replicas: {{ .Values.replicaCount }}\n  args: [{{ range $i, $v := .Values.ports }}{{ if $i }},{{ end }}{{ $v.port }}{{ end }}]\nnote: {{ include "sidecar.greet" . }}\n');
    try {
        const chartUri = vscode.Uri.file(chartTemplate);
        const cdoc = await vscode.workspace.openTextDocument(chartUri);
        await vscode.window.showTextDocument(cdoc);
        await new Promise(resolve => setTimeout(resolve, 1200));
        check('chart template languageId=helmfile', cdoc.languageId === 'helmfile', `got '${cdoc.languageId}'`);
        const chartDiags = vscode.languages.getDiagnostics(chartUri).filter(d => d.source === 'helmfile');
        check('chart template clean diagnostics', chartDiags.length === 0, JSON.stringify(chartDiags.map(d => d.message.slice(0, 40))));

        let probeIndex = 0;
        const chartCompleteAt = async (snippet: string): Promise<string[]> => {
            const scratch = path.join(chartWs, 'charts', 'demo', 'templates', `complete-probe-${probeIndex++}.yaml`);
            fs2.writeFileSync(scratch, snippet);
            const sdoc = await vscode.workspace.openTextDocument(vscode.Uri.file(scratch));
            const items = (await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', sdoc.uri, sdoc.positionAt(snippet.length))) as { items?: vscode.CompletionItem[] };
            return (items?.items ?? []).map(i => (typeof i.label === 'string' ? i.label : String((i.label as { label: string }).label)));
        };
        const builtinKeys = await chartCompleteAt('{{ .Chart.N');
        check('chart builtin completion', builtinKeys.includes('Name'), `labels=${builtinKeys.slice(0, 6).join(',')}`);
        const valueKeys = await chartCompleteAt('{{ .Values.image.');
        check('chart values completion includes chart default', valueKeys.includes('tag'), `labels=${valueKeys.slice(0, 6).join(',')}`);
        const overlayKeys = await chartCompleteAt('{{ .Values.re');
        check('chart values completion includes release overlay', overlayKeys.includes('replicaCount'), `labels=${overlayKeys.slice(0, 6).join(',')}`);
        const subchartKeys = await chartCompleteAt('{{ .Subcharts.sidecar.Values.');
        check('subchart values completion', subchartKeys.includes('port'), `labels=${subchartKeys.slice(0, 6).join(',')}`);
        const subHoverPath = path.join(chartWs, 'charts', 'demo', 'templates', 'sub-hover.yaml');
        fs2.writeFileSync(subHoverPath, '{{ .Subcharts.sidecar.Values.port }}\n');
        const subchartHoverDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(subHoverPath));
        const subHovers = (await vscode.commands.executeCommand('vscode.executeHoverProvider', subchartHoverDoc.uri, subchartHoverDoc.positionAt('{{ .Subcharts.sidecar.Values.port }}'.indexOf('port') + 1))) as vscode.Hover[];
        const subHoverText = (subHovers ?? []).map(h => (Array.isArray(h.contents) ? h.contents : [h.contents]).map(c => (c && typeof c === 'object' && 'value' in c ? String(c.value) : String(c))).join('|')).join(' || ');
        check('subchart hover previews parent override', subHoverText.includes('7070') && subHoverText.includes('demo-values.yaml'), subHoverText.slice(0, 120));
        fs2.rmSync(subHoverPath, { force: true });
        for (const probe of fs2.readdirSync(path.join(chartWs, 'charts', 'demo', 'templates')).filter(f => f.startsWith('complete-probe-'))) {
            fs2.rmSync(path.join(chartWs, 'charts', 'demo', 'templates', probe), { force: true });
        }

        const overlayOffset = cdoc.getText().indexOf('.Values.replicaCount');
        const chartHovers = (await vscode.commands.executeCommand('vscode.executeHoverProvider', chartUri, cdoc.positionAt(overlayOffset + 10))) as vscode.Hover[];
        const hoverTexts = (chartHovers ?? []).map(h =>
            (Array.isArray(h.contents) ? h.contents : [h.contents]).map(c => (c && typeof c === 'object' && 'value' in c ? String(c.value) : String(c))).join('|'));
        check('chart hover previews overlay value', hoverTexts.some(t => t.includes('3') && t.includes('set: replicaCount')), hoverTexts.join(' || ').slice(0, 120));

        const includeOffset = cdoc.getText().indexOf('"demo.name"') + 1;
        const includeDefs = (await vscode.commands.executeCommand('vscode.executeDefinitionProvider', chartUri, cdoc.positionAt(includeOffset))) as vscode.Location[];
        check('include definition jumps to define', includeDefs.length > 0 && includeDefs[0].uri.fsPath.endsWith('_helpers.tpl'), `defs=${includeDefs.length}`);

        // Named templates are shared across the whole chart tree: the
        // subchart reaches the parent's define and vice versa.
        const sidecarCmUri = vscode.Uri.file(path.join(chartWs, 'charts', 'demo', 'charts', 'sidecar', 'templates', 'cm.yaml'));
        const sidecarCmDoc = await vscode.workspace.openTextDocument(sidecarCmUri);
        await vscode.window.showTextDocument(sidecarCmDoc);
        await sleep(600);
        check('sidecar template languageId=helmfile', sidecarCmDoc.languageId === 'helmfile', `got '${sidecarCmDoc.languageId}'`);
        const sidecarDiags = vscode.languages.getDiagnostics(sidecarCmUri).filter(d => d.source === 'helmfile');
        check('subchart include of parent define stays clean', sidecarDiags.length === 0, JSON.stringify(sidecarDiags.map(d => d.message.slice(0, 60))));
        const sidecarIncludeOffset = sidecarCmDoc.getText().indexOf('"demo.name"') + 1;
        const sidecarDefs = (await vscode.commands.executeCommand('vscode.executeDefinitionProvider', sidecarCmUri, sidecarCmDoc.positionAt(sidecarIncludeOffset))) as vscode.Location[];
        check('subchart include definition jumps to parent define',
            sidecarDefs.length > 0 && sidecarDefs[0].uri.fsPath.endsWith(path.join('charts', 'demo', 'templates', '_helpers.tpl')),
            `defs=${sidecarDefs.length} ${sidecarDefs[0]?.uri.fsPath ?? ''}`);
        const parentIncludeOffset = cdoc.getText().indexOf('"sidecar.greet"') + 1;
        const parentSideDefs = (await vscode.commands.executeCommand('vscode.executeDefinitionProvider', chartUri, cdoc.positionAt(parentIncludeOffset))) as vscode.Location[];
        check('parent include definition jumps to subchart define',
            parentSideDefs.length > 0 && parentSideDefs[0].uri.fsPath.endsWith(path.join('sidecar', 'templates', '_helpers.tpl')),
            `defs=${parentSideDefs.length} ${parentSideDefs[0]?.uri.fsPath ?? ''}`);
        await vscode.window.showTextDocument(cdoc);

        const helpersUri = vscode.Uri.file(path.join(chartWs, 'charts', 'demo', 'templates', '_helpers.tpl'));
        const helpersDoc = await vscode.workspace.openTextDocument(helpersUri);
        const defineSymbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', helpersUri);
        check('define symbols in outline', (defineSymbols ?? []).some(s => s.name === 'demo.name'), JSON.stringify(defineSymbols?.map(s => s.name)));

        const helperTplDiags = vscode.languages.getDiagnostics(helpersUri).filter(d => d.source === 'helmfile');
        check('helpers tpl clean diagnostics', helperTplDiags.length === 0, JSON.stringify(helperTplDiags.map(d => d.message.slice(0, 60))));

        const brokenVarsUri = vscode.Uri.file(path.join(chartWs, 'charts', 'demo', 'templates', 'broken-vars.tpl'));
        fs2.writeFileSync(brokenVarsUri.fsPath, '{{- $ids := .Values.replicaCount -}}\n{{ if $missing }}{{ $ids }}{{ end }}\n');
        const brokenVarsDoc = await vscode.workspace.openTextDocument(brokenVarsUri);
        await sleep(400);
        const varDiags = vscode.languages.getDiagnostics(brokenVarsUri).filter(d => d.source === 'helmfile');
        check('undefined variable flagged in tpl', varDiags.length === 1 && varDiags[0].message.includes('Undefined variable $missing'), JSON.stringify(varDiags.map(d => d.message.slice(0, 60))));
        void brokenVarsDoc;

        const sigHelp = (await vscode.commands.executeCommand('vscode.executeSignatureHelpProvider', chartUri, cdoc.positionAt(cdoc.getText().indexOf('include "demo.name" ') + 'include "demo.name" '.length))) as vscode.SignatureHelp | undefined;
        check('signature help for include', (sigHelp?.signatures?.length ?? 0) > 0 && String(sigHelp!.signatures[0].label).startsWith('include('), `sig=${sigHelp?.signatures?.[0]?.label ?? 'none'}`);
        void helpersDoc;

        // UX round 2: inlay hints, YAML outline, render lens, missing-define fix.
        const inlayHints = (await vscode.commands.executeCommand('vscode.executeInlayHintProvider', chartUri, new vscode.Range(0, 0, cdoc.lineCount, 0))) as vscode.InlayHint[] | undefined;
        const hintLabels = (inlayHints ?? []).map(h => typeof h.label === 'string' ? h.label : String(h.label));
        check('inlay hints show effective values', hintLabels.some(l => l.includes('3') || l.includes('nginx')), `hints=${JSON.stringify(hintLabels)}`);

        const chartSymbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', chartUri);
        const chartSymbolNames = (chartSymbols ?? []).map(s => s.name);
        check('chart template outline shows YAML keys', chartSymbolNames.includes('apiVersion') && chartSymbolNames.includes('kind'), JSON.stringify(chartSymbolNames));

        const chartLenses = (await vscode.commands.executeCommand('vscode.executeCodeLensProvider', chartUri)) as vscode.CodeLens[];
        check('render chart template lens', (chartLenses ?? []).some(l => l.command?.command === 'helmfile.renderChartTemplate'), `lenses=${JSON.stringify(chartLenses?.map(l => l.command?.command))}`);
        check('lint chart lens precedes render', chartLenses?.[0]?.command?.command === 'helmfile.lintChart' && chartLenses?.[1]?.command?.command === 'helmfile.renderChartTemplate', `lenses=${JSON.stringify(chartLenses?.map(l => l.command?.command))}`);

        const brokenUri = vscode.Uri.file(path.join(chartWs, 'charts', 'demo', 'templates', 'broken.yaml'));
        fs2.writeFileSync(brokenUri.fsPath, 'note: {{ include "demo.missing" . }}\n');
        const brokenDoc = await vscode.workspace.openTextDocument(brokenUri);
        await sleep(1200);
        const brokenDiags = vscode.languages.getDiagnostics().filter(([uri]) => uri.toString() === brokenUri.toString());
        const missingDiags = (brokenDiags[0]?.[1] ?? []).filter(d => d.source === 'helmfile');
        check('missing define diagnostic', missingDiags.some(d => d.message.includes('demo.missing')), JSON.stringify(missingDiags.map(d => d.message)));
        const brokenActions = (await vscode.commands.executeCommand('vscode.executeCodeActionProvider', brokenUri, new vscode.Range(0, 20, 0, 24))) as vscode.CodeAction[];
        check('missing define quick fix', (brokenActions ?? []).some(a => a.title === 'Create define "demo.missing"'), JSON.stringify(brokenActions?.map(a => a.title)));
        void brokenDoc;

        // Schema unknown-key validation + quick fix.
        const schemaUri = vscode.Uri.file(path.join(chartWs, 'charts', 'demo', 'templates', 'schema-check.yaml'));
        fs2.writeFileSync(schemaUri.fsPath, 'note: {{ .Values.image.repo }}\n');
        await vscode.workspace.openTextDocument(schemaUri);
        await sleep(1200);
        const schemaDiags = (vscode.languages.getDiagnostics().filter(([uri]) => uri.toString() === schemaUri.toString())[0]?.[1] ?? []).filter(d => d.source === 'helmfile');
        check('schema unknown key diagnostic', schemaDiags.some(d => d.message.includes('values.schema.json')), JSON.stringify(schemaDiags.map(d => d.message)));
        const schemaActions = (await vscode.commands.executeCommand('vscode.executeCodeActionProvider', schemaUri, new vscode.Range(0, 20, 0, 24))) as vscode.CodeAction[];
        check('schema quick fix', (schemaActions ?? []).some(a => a.title === 'Declare "image.repo" in values.schema.json'), JSON.stringify(schemaActions?.map(a => a.title)));
        fs2.rmSync(schemaUri.fsPath);

        // Chart.yaml dependency completion (pattern-registered provider).
        const chartYamlUri = vscode.Uri.file(path.join(chartWs, 'charts', 'demo', 'Chart.yaml'));
        fs2.appendFileSync(chartYamlUri.fsPath, 'dependencies:\n  - name: side\n');
        const chartYamlDoc = await vscode.workspace.openTextDocument(chartYamlUri);
        const chartYamlItems = (await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', chartYamlUri, new vscode.Position(4, 13))) as { items?: vscode.CompletionItem[] };
        const chartYamlLabels = (chartYamlItems?.items ?? []).map(i => typeof i.label === 'string' ? i.label : String((i.label as { label: string }).label));
        check('Chart.yaml dependency name completion', chartYamlLabels.includes('sidecar'), `labels=${chartYamlLabels.slice(0, 6).join(',')}`);
        void chartYamlDoc;

        // Value provenance jump-to-source (define/origin navigation).
        const tagOffset = cdoc.getText().indexOf('.Values.replicaCount');
        const originDefs = (await vscode.commands.executeCommand('vscode.executeDefinitionProvider', chartUri, cdoc.positionAt(tagOffset + 2))) as vscode.Location[];
        const originFiles = (originDefs ?? []).map(l => l.uri.fsPath);
        check('values origin jumps to state set entry', originFiles.some(f => f.endsWith('helmfile.yaml')), JSON.stringify(originFiles));

        // Iteration variable awareness: completion + hover.
        const varLabels = await chartCompleteAt('{{ range $i, $p := .Values.ports }}{{ $p.');
        check('iteration variable completes element keys', varLabels.includes('name') && varLabels.includes('port'), `labels=${varLabels.slice(0, 6).join(',')}`);
        const varScratch = path.join(chartWs, 'charts', 'demo', 'templates', `complete-probe-${probeIndex++}.yaml`);
        fs2.writeFileSync(varScratch, '{{ range $i, $p := .Values.ports }}{{ $p }}{{ end }}\n');
        const varDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(varScratch));
        const varHoverOffset = varDoc.getText().indexOf('$p }}');
        const varHovers = (await vscode.commands.executeCommand('vscode.executeHoverProvider', vscode.Uri.file(varScratch), varDoc.positionAt(varHoverOffset + 1))) as vscode.Hover[];
        const varHoverText = (varHovers ?? []).map(h => (h.contents as { value?: string }[]).map(c => c.value ?? '').join(' ')).join(' || ');
        check('iteration variable hover shows collection', varHoverText.includes('element of') && varHoverText.includes('ports'), varHoverText.slice(0, 160));
        void varDoc;

        // helmfile.d/ fragments are state files (language claiming).
        fs2.mkdirSync(path.join(chartWs, 'helmfile.d'));
        const fragmentUri = vscode.Uri.file(path.join(chartWs, 'helmfile.d', '00-defaults.yaml'));
        fs2.writeFileSync(fragmentUri.fsPath, 'releases: []\n');
        const fragmentDoc = await vscode.workspace.openTextDocument(fragmentUri);
        check('helmfile.d fragment languageId=helmfile', fragmentDoc.languageId === 'helmfile', `got '${fragmentDoc.languageId}'`);
        void fragmentDoc;

        // Chart.yaml dependency diagnostics (the appended `side` dep is neither
        // vendored nor given a repository).
        await sleep(1200);
        const manifestDiags = (vscode.languages.getDiagnostics().filter(([uri]) => uri.toString() === chartYamlUri.toString())[0]?.[1] ?? []).filter(d => d.source === 'helmfile');
        check('Chart.yaml dependency diagnostic', manifestDiags.some(d => d.message.includes('Dependency "side"')), JSON.stringify(manifestDiags.map(d => d.message)));

        // F2 rename of a named template: declaration + usages.
        const renameEdit = (await vscode.commands.executeCommand('vscode.executeDocumentRenameProvider', chartUri, cdoc.positionAt(includeOffset), 'demo.name.full')) as vscode.WorkspaceEdit | null;
        const renameEntries = renameEdit?.entries?.() ?? [];
        check('rename define produces edits', renameEntries.length >= 1 && renameEntries.some(([uri, edits]) => uri.fsPath.endsWith('deployment.yaml') && edits.some(e => e.newText === 'demo.name.full')), JSON.stringify(renameEntries.map(([u, e]) => `${path.basename(u.fsPath)}:${e.length}`)));

        // Extract-to-define code action on a selection.
        const extractActions = (await vscode.commands.executeCommand('vscode.executeCodeActionProvider', chartUri, new vscode.Range(cdoc.positionAt(includeOffset - 8), cdoc.positionAt(includeOffset + 12)))) as vscode.CodeAction[];
        check('extract to named template action', (extractActions ?? []).some(a => a.title === 'Extract to named template'), JSON.stringify(extractActions?.map(a => a.title)));

        // Unused define diagnostic in a fresh scratch template.
        const unusedScratch = path.join(chartWs, 'charts', 'demo', 'templates', `unused-probe-${probeIndex++}.yaml`);
        fs2.writeFileSync(unusedScratch, '{{- define "demo.lonely" -}}unused{{- end -}}\n');
        const unusedDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(unusedScratch));
        await sleep(1200);
        const unusedDiags = (vscode.languages.getDiagnostics().filter(([uri]) => uri.toString() === unusedDoc.uri.toString())[0]?.[1] ?? []).filter(d => d.source === 'helmfile');
        check('unused define diagnostic', unusedDiags.some(d => d.message.includes('demo.lonely')), JSON.stringify(unusedDiags.map(d => d.message)));
        const unusedActions = (await vscode.commands.executeCommand('vscode.executeCodeActionProvider', unusedDoc.uri, new vscode.Range(0, 12, 0, 16))) as vscode.CodeAction[];
        check('remove unused define quick fix', (unusedActions ?? []).some(a => a.title === 'Remove unused define "demo.lonely"'), JSON.stringify(unusedActions?.map(a => a.title)));
    } finally {
        fs2.rmSync(chartWs, { recursive: true, force: true });
    }

    if (failures.length) {
        console.error(`[it] ${failures.length} failure(s): ${failures.join(', ')}`);
        process.exitCode = 1;
    } else {
        log('all integration checks passed');
    }
}

export function run(): Promise<void> {
    return main().catch(error => {
        console.error('[it] suite crashed:', error);
        process.exitCode = 1;
    });
}
