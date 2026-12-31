/**
 * Functional tests for the extension's core modules, driven by the same
 * example helmfile state the IntelliJ plugin ships. Runs under plain Node
 * with the vscode mock — no extension host, no cluster, no apply/sync.
 */
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import * as vscode from 'vscode';
import { TemplateScanner } from '../src/templateScanner';
import { templateBlocks, unclosedActions } from '../src/inspection';
import { unknownFieldDiagnostics, missingFileDiagnostics, repositoryDiagnostics, outdatedVersions, chartYamlDependencyDiagnostics, isChartManifestName } from '../src/inspection';
import { envVarSuggestions } from '../src/envVars';
import { chartValueKeys, chartValuePaths, chartValuesContextFor } from '../src/chartValues';
import { repositoryService } from '../src/repositoryService';
import { contextualCompletions } from '../src/contextualCompletion';
import { fillMaskedTemplateKeys } from '../src/templateScanner';
import { allFunctions, findFunction } from '../src/functionCatalog';
import { readSource, stateFor, valuesModel, allDefinitions, childKeys, resolveValueFiles, SEPARATOR, bumpContentVersion, isStateFileName } from '../src/values';
import { repositoryModel, query, alias } from '../src/repositories';
import { ChartIndex, compareVersions } from '../src/chartIndex';
import { parseTemplateOutput, parseDiffOutput, diffPartial, OutputViewer, disposeOutputProvider } from '../src/outputs';
import { commandProblem, buildCommand, protectionProblem, isProtectedEnvironment, selectorOf } from '../src/execution';
import { valuePathAt } from '../src/valuePath';
import { schemaContext } from '../src/schema';
import { parseCompletionPath, parseTree } from '../src/yamlTree';
import { tokenizeAction, SEMANTIC_TOKEN_TYPES, HelmfileSemanticTokensProvider } from '../src/semanticTokens';
import { helmfileSymbols } from '../src/symbolEngine';
import { HelmfileCodeActionProvider } from '../src/codeActions';
import { chartTemplateContextFor, isChartTemplateFile } from '../src/chartContext';
import { chartModelFor } from '../src/chartModel';

const EXAMPLES = path.resolve(__dirname, '../examples');
const STATE = vscode.Uri.file(path.join(EXAMPLES, 'helmfile.yaml.gotmpl'));

let failures = 0;
let checks = 0;
function check(name: string, ok: boolean, detail = ''): void {
    checks++;
    if (!ok) {
        failures++;
        console.log(`FAIL ${name}${detail ? ' :: ' + detail : ''}`);
    }
}
function eq(actual: unknown, expected: unknown, name: string): void {
    check(name, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

// ---------------------------------------------------------------- scanner
{
    const source = readSource(STATE)!;
    check('readSource(example)', source != null && source.text.length > 0);
    const actions = TemplateScanner.scan(source.text);
    check('scanner finds actions', actions.length > 10, `count=${actions.length}`);
    check('all actions closed', actions.every(a => a.closed), JSON.stringify(actions.filter(a => !a.closed).slice(0, 2)));
    const masked = TemplateScanner.mask(source.text);
    eq(masked.length, source.text.length, 'mask preserves length');
    check('mask blanks actions', !masked.includes('{{'));
    const inner = source.text.indexOf('.StateValues.namespace');
    check('at() inside action', TemplateScanner.at(source.text, inner) != null);
    check('at() outside action', TemplateScanner.at(source.text, source.text.indexOf('releases:')) == null);
}

// ---------------------------------------------------------------- schema
{
    const source = readSource(STATE)!;
    eq(schemaContext(['releases']), 'releases', 'schemaContext(releases)');
    eq(schemaContext(['repositories']), 'repositories', 'schemaContext(repositories)');
    eq(schemaContext(['releases', 'dependencies']), 'dependencies', 'schemaContext(dependencies)');
    eq(schemaContext(['environments', 'prod']), 'environment', 'schemaContext(environment)');
    eq(schemaContext(['templates', 'simple']), 'releases', 'schemaContext(templates.x)');
    // completion path: caret on the key of a list item
    const at = source.text.indexOf('- name: oauth2-proxy') + '- '.length;
    eq(parseCompletionPath(source.text, at)?.join('/'), 'repositories', 'completionPath in repositories item');
    const releaseAt = source.text.indexOf('- name: fluentbit') + '- '.length;
    eq(parseCompletionPath(source.text, releaseAt)?.join('/'), 'releases', 'completionPath in releases item');
    const envAt = source.text.indexOf('environments:');
    eq(parseCompletionPath(source.text, envAt + 2)?.length, 0, 'completionPath at root key');
    eq(parseCompletionPath(source.text, source.text.indexOf('chart: charts/') + 'chart: charts'.length), null, 'completionPath on value');
}

// ---------------------------------------------------------------- values
{
    const model = valuesModel(STATE, 'prod')!;
    check('valuesModel(prod)', model != null);
    const namespace = model.definitions.get(['namespace'].join(SEPARATOR));
    check('prod namespace = prod', namespace?.preview === 'prod', `preview=${namespace?.preview}`);
    eq(model.environments.size, 3, 'model environments count (default+prod+preprod)');
    check('environments include default/prod/preprod', model.environments.has('default') && model.environments.has('prod') && model.environments.has('preprod'));

    const defaults = valuesModel(STATE, 'default')!;
    check('default env falls back to completion definitions', defaults.completionDefinitions.length > 0);
    const utils = defaults.completionDefinitions.filter(d => d.path === ['versions', 'utils'].join(SEPARATOR));
    check('versions.utils from undeclared envs', utils.length === 2 && utils.every(d => d.environment != null), JSON.stringify(utils.map(d => d.preview + '/' + d.environment)));

    const all = allDefinitions(STATE, 'prod');
    const storage = all.filter(d => d.path === ['versions', 'storage'].join(SEPARATOR));
    check('allDefinitions spans envs (prod+preprod)', storage.length === 2 && storage.every(d => d.preview === '1.3.0'), JSON.stringify(storage.map(d => d.preview + '@' + d.environment)));

    const children = childKeys(defaults, ['versions'].join(SEPARATOR));
    check('childKeys(versions) → default/storage/utils', children.length === 3 && children.every(d => d.path.split(SEPARATOR).length === 2), JSON.stringify(children.map(d => d.path.split(SEPARATOR)[1])));

    // values file resolution: prod envPath k8s/prod → values/production.yaml
    const source = readSource(STATE)!;
    const envPath = source.text.indexOf('k8s/prod');
    check('example envPath found', envPath > 0);
    const files = resolveValueFiles(source, 'values/common.yaml', 'prod');
    eq(files.length, 1, 'resolveValueFiles common.yaml');
    check('resolved under values/', files[0]?.fsPath.endsWith(path.join('values', 'common.yaml')) === true, files[0]?.fsPath);
}

// ---------------------------------------------------------------- repositories
{
    const model = repositoryModel(STATE, 'prod');
    eq(model.entries.length, 3, 'repository entries');
    check('model incomplete (missing base.yaml)', model.incomplete === true);
    const oci = model.entries.find(r => r.name === 'spark-web-proxy');
    check('spark-web-proxy is OCI', oci?.access.oci === true && oci?.access.url === 'quay.io/okdp/charts', JSON.stringify(oci?.access));
    const http = model.entries.find(r => r.name === 'fluent-bit');
    check('fluent-bit http', http?.access.url.startsWith('https://'), http?.access.url);
    const ociQuery = query(STATE, 'spark-web-proxy/spark-web-proxy', 'prod');
    check('query maps OCI chart', ociQuery?.access.oci === true && ociQuery?.chart === 'spark-web-proxy', JSON.stringify(ociQuery && { url: ociQuery.access.url, chart: ociQuery.chart }));
    const httpQuery = query(STATE, 'fluent-bit/fluent-bit', 'prod');
    check('query maps HTTP chart', httpQuery?.access.name === 'fluent-bit' && httpQuery?.chart === '', JSON.stringify(httpQuery && { name: httpQuery.access.name, chart: httpQuery.chart }));
    eq(alias(STATE, 'local-chart'), null, 'alias(local-chart)');
    eq(alias(STATE, 'fluent-bit/fluent-bit'), 'fluent-bit', 'alias(fluent-bit/...)');
}

// ------------------------------------------------------- contextual completion
{
    const { parseTree } = require('../src/yamlTree') as typeof import('../src/yamlTree');
    const { fieldContextAt, releaseNames, contextualCompletions, kubeContexts, stateRelativeFiles } = require('../src/contextualCompletion') as typeof import('../src/contextualCompletion');
    const ctxText = [
        'releases:',
        '  - name: grafana',
        '    chart: grafana/grafana',
        '    needs:',
        '      - lo',
        '    condition: ',
        '    values:',
        '      - va',
        'templates:',
        '  logging:',
        '    chart: fluent-bit/fluent-bit',
        'environments:',
        '  production:',
        '    values: []',
    ].join('\n');
    const ctxSource = { uri: vscode.Uri.file(path.join(path.dirname(STATE.fsPath), 'helmfile.yaml')), text: ctxText, tree: parseTree(ctxText) };

    eq(releaseNames(ctxSource).join(','), 'grafana', 'releaseNames static');
    const needsOffset = ctxText.indexOf('- lo') + '- l'.length;
    const needsField = fieldContextAt(ctxSource, needsOffset);
    check('fieldContextAt resolves needs item', needsField?.key === 'needs' && needsField.path.includes('releases'), JSON.stringify(needsField));
    eq(needsField?.typed ?? '', 'l', 'needs typed text');
    const needsList = contextualCompletions(ctxSource, needsOffset, 'production');
    check('needs offers release names', needsList != null && needsList.some(i => i.label === 'grafana'), JSON.stringify(needsList?.map(i => i.label)));

    const conditionOffset = ctxText.indexOf('condition: ') + 'condition: '.length;
    const conditionList = contextualCompletions(ctxSource, conditionOffset, 'production');
    check('condition offers release flags', conditionList != null && conditionList.some(i => i.label === 'grafana.enabled'), JSON.stringify(conditionList?.map(i => i.label)));

    const valuesOffset = ctxText.indexOf('- va') + '- v'.length;
    const valuesField = fieldContextAt(ctxSource, valuesOffset);
    check('fieldContextAt resolves values item', valuesField?.key === 'values' && valuesField.path.includes('releases'), JSON.stringify(valuesField));
    const valuesList = contextualCompletions(ctxSource, valuesOffset, 'production');
    check('values offers files from disk', valuesList != null && valuesList.some(i => String(i.label).startsWith('values/')), JSON.stringify(valuesList?.slice(0, 3).map(i => i.label)));

    const inheritOffset = ctxText.indexOf('  logging:') + 3;
    const inheritSource = { ...ctxSource, text: ctxText.replace('    needs:\n      - lo', '    inherit:\n      - log'), tree: parseTree(ctxText.replace('    needs:\n      - lo', '    inherit:\n      - log')) };
    // template declarations resolve through the values module: register the
    // synthetic file as an open document, exactly like the real editor does.
    const { setOpenDocument, closeOpenDocument } = require('../src/values') as typeof import('../src/values');
    setOpenDocument(inheritSource.uri, 1, inheritSource.text);
    const inheritList = contextualCompletions(inheritSource, inheritSource.text.indexOf('- log') + 2, 'production');
    check('inherit offers template declarations', inheritList != null && inheritList.some(i => i.label === 'logging'), JSON.stringify(inheritList?.map(i => i.label)));
    closeOpenDocument(inheritSource.uri);

    const kubeFixture = path.join(fs.mkdtempSync('helmfile-kube-'), 'config');
    fs.writeFileSync(kubeFixture, 'contexts:\n  - name: zeta\n  - name: alpha\n');
    eq(kubeContexts([kubeFixture]).join(','), 'alpha,zeta', 'kubeContexts sorted');
    fs.rmSync(path.dirname(kubeFixture), { recursive: true, force: true });

    const files = stateRelativeFiles(STATE.fsPath, ['.yaml'], 'values/');
    check('stateRelativeFiles lists values dir', files.some(f => f.relative === 'values/common.yaml'), JSON.stringify(files.map(f => f.relative)));
}

// ---------------------------------------------------------------- chart index
{
    const index = ChartIndex.parse(`
apiVersion: v1
entries:
  fluent-bit:
    - name: fluent-bit
      version: 2.1.0
      description: old
    - name: fluent-bit
      version: v2.2.0+build.1
      description: new
      deprecated: false
`);
    const charts = index?.charts.get('fluent-bit') ?? [];
    eq(charts.length, 2, 'index dedupes/sorts entries');
    eq(charts[0]?.version, 'v2.2.0+build.1', 'newest first (raw version kept)');
    check('containsVersion normalizes v/+build', index?.containsVersion('fluent-bit', '2.2.0') === true);
    check('containsVersion misses unknown', index?.containsVersion('fluent-bit', '9.9.9') === false);
    eq(compareVersions('2.10.0', '2.9.0') > 0, true, 'numeric compare');
    let threw = false;
    try { ChartIndex.parse('not: [valid'); } catch { threw = true; }
    eq(threw, true, 'index parse failure throws');
}

// ---------------------------------------------------------------- outputs
{
    const template = parseTemplateOutput([
        '# Source: charts/utils/templates/cm.yaml',
        'apiVersion: v1',
        'kind: ConfigMap',
        'metadata:',
        '  name: shared',
        '  namespace: ops',
        '---',
        '# Source: charts/utils/templates/cm.yaml',
        'apiVersion: v1',
        'kind: ConfigMap',
        'metadata:',
        '  name: shared',
        '  namespace: ops',
        '--- # trailing comment',
        'apiVersion: v1',
        'kind: Secret',
        'metadata:',
        '  name: bare',
    ].join('\n') + '\n---\n');
    eq(template.resources.length, 3, 'template resources count');
    eq(template.resources[0].path, 'ops/ConfigMap/shared.yaml', 'namespaced resource path');
    check('duplicate gets suffix', template.resources[1].path === 'ops/ConfigMap/shared (2).yaml', template.resources[1].path);
    check('no-namespace bucket', template.resources[2].path.startsWith('_no-namespace/Secret/'), template.resources[2].path);
    eq(template.unrecognized, false, 'template output recognized');
    eq(parseTemplateOutput('not yaml: [').unrecognized, true, 'non-resource output flagged');
    eq(parseTemplateOutput('plain text').resources.length, 0, 'plain text has no resources');

    const diff = parseDiffOutput([
        'Comparing release=app, chart=app-0.1.0',
        'ns, app, Deployment (apps) has changed:',
        '  # Source: app/templates/deploy.yaml',
        '-  replicas: 1',
        '+  replicas: 2',
        '',
        'Comparing release=db, chart=db-0.1.0',
        'ns, db, Secret (v1) has been added:',
        '+  kind: Secret',
        '+  metadata:',
        '+    name: db',
        '',
        'Comparing release=gone, chart=gone-0.1.0',
        ', gone, Service (v1) has been removed:',
        '-  kind: Service',
        '',
        'Comparing release=quiet, chart=quiet-0.1.0',
        'ns, quiet, ConfigMap (v1) has changed, but diff is empty after suppression.',
        '',
        'helmfile: some progress line',
    ].join('\n'));
    eq(diff.resources.length, 4, 'diff resources count');
    eq(diff.resources[0].status, 'modified', 'modified status');
    eq(diff.resources[0].release, 'app', 'release tracked');
    check('added has empty before', diff.resources[1].status === 'added' && diff.resources[1].before === '', JSON.stringify(diff.resources[1].before));
    check('deleted keeps before, drops after', diff.resources[2].status === 'deleted' && diff.resources[2].after === '' && diff.resources[2].before.includes('Service'));
    check('cluster namespace bucket', diff.resources[2].namespace === '' , 'empty namespace group');
    eq(diff.resources[3].status, 'suppressed', 'suppressed status');
    check('unparsed progress captured', diff.unparsed.includes('helmfile: some progress line'), JSON.stringify(diff.unparsed));
    check('partial via unparsed', diffPartial(diff) === true);
    check('clean diff not partial', diffPartial(parseDiffOutput('ns, app, Deployment (apps) has changed:\n+  x: 1\n')) === false);

    // Shared content provider (H1 regression): both viewers must serve their
    // documents through the single scheme-wide provider, and a new run of a
    // kind must evict only that kind's previous documents (M2).
    const templateViewer = new OutputViewer('template');
    const diffViewer = new OutputViewer('diff');
    const provider = (vscode as unknown as { _contentProviders: Map<string, { provideTextDocumentContent: (uri: { path: string }) => string }> })._contentProviders.get('helmfile-output');
    check('provider registered', provider != null);
    const doc = (label: string): string => provider.provideTextDocumentContent({ path: '/' + encodeURIComponent(label) });
    const manifest = ['apiVersion: v1', 'kind: ConfigMap', 'metadata:', '  name: m'].join('\n') + '\n';
    void templateViewer.showTemplate(parseTemplateOutput(manifest), 'default');
    void diffViewer.showDiff(parseDiffOutput('ns, app, Deployment (apps) has changed:\n+  x: 1\n'), 'release app', 'default');
    check('template doc served', doc('template:All manifests.yaml') === manifest, JSON.stringify(doc('template:All manifests.yaml')));
    check('diff doc served', doc('diff:all-before').includes('Deployment'), JSON.stringify(doc('diff:all-before')));
    const manifest2 = manifest.replace('name: m', 'name: m2');
    void templateViewer.showTemplate(parseTemplateOutput(manifest2), 'default');
    check('template rerun evicts old doc', doc('template:All manifests.yaml') === manifest2, JSON.stringify(doc('template:All manifests.yaml')));
    check('diff docs survive template rerun', doc('diff:all-before').includes('Deployment'), 'diff kind untouched');
    templateViewer.dispose();
    check('diff doc survives template viewer dispose', doc('diff:all-before').includes('Deployment'), 'dispose is per-kind');
    disposeOutputProvider();
    check('provider disposed clears docs', doc('diff:all-before') === '', 'shared store cleared');
}

// ---------------------------------------------------------------- execution
{
    const spec = { file: '/states/helmfile.yaml', release: 'app', namespace: 'ns', environment: 'prod', operation: 'diff' as const };
    eq(commandProblem(spec), null, 'valid command');
    const built = buildCommand(spec);
    eq(built.args[0], '--file', 'diff argv starts with --file');
    check('diff flags', built.args.includes('diff') && built.args.includes('--detailed-exitcode') && built.args.includes('--output') && built.args.includes('diff'));
    eq(built.args[built.args.indexOf('--selector') + 1], selectorOf(spec), 'selector argument');
    check('diff env', built.env['HELM_DIFF_COLOR'] === 'false' && built.env['HELM_DIFF_OUTPUT_CONTEXT'] === '-1' && built.env['HELM_DIFF_TOOL'] === '');
    eq(buildCommand({ ...spec, release: '', operation: 'template' }).args.includes('--selector'), false, 'whole state has no selector');
    check('template subcommand', buildCommand({ ...spec, release: '', operation: 'template' }).args.includes('template'));
    check('destroy subcommand', buildCommand({ ...spec, release: '', operation: 'destroy' }).args.includes('destroy'));
    eq(built.cwd, '/states', 'cwd is state dir');
    check('bad release rejected', commandProblem({ ...spec, release: 'a b' }) != null);
    check('bad env rejected', commandProblem({ ...spec, environment: 'two words' }) != null);
    eq(protectionProblem('prod.*'), null, 'valid protection regex');
    check('invalid regex rejected', protectionProblem('(') != null);
    eq(isProtectedEnvironment('prod', 'prod.*'), true, 'prod protected');
    eq(isProtectedEnvironment('preprod', 'prod.*'), false, 'preprod not protected (full match)');
    eq(isProtectedEnvironment('anything', ''), false, 'empty regex disables');
}

// ---------------------------------------------------------------- references + catalog
{
    const text = 'namespace: {{ .StateValues.namespace }}';
    const ref = valuePathAt(text, text.indexOf('namespace }}') - 3);
    check('valuePathAt .StateValues', ref != null && ref.key === ['namespace'].join(SEPARATOR), JSON.stringify(ref));
    const indexRef = valuePathAt('{{ index .Values "image-tag" }}', 12);
    check('valuePathAt index quoted key', indexRef != null && indexRef.key === ['image-tag'].join(SEPARATOR), JSON.stringify(indexRef));
    eq(valuePathAt('key: value', 5), null, 'valuePathAt outside action');

    eq(findFunction('toYaml')?.family, 'Helmfile', 'catalog toYaml');
    eq(findFunction('b64enc')?.family, 'Sprig', 'catalog b64enc');
    eq(findFunction('printf')?.family, 'Go template', 'catalog printf');
    let count = 0;
    for (const _ of allFunctions()) count++;
    check('catalog size >= 90', count >= 90, String(count));
    eq(findFunction('nope'), undefined, 'catalog miss');
}

// ---------------------------------------------------------------- state discovery
{
    const nested = vscode.Uri.file(path.join(EXAMPLES, 'values', 'common.yaml'));
    const state = stateFor(nested);
    check('stateFor walks up from values/', state?.uri.fsPath.endsWith('helmfile.yaml.gotmpl') === true, state?.uri.fsPath);
    eq(stateFor(vscode.Uri.file('/tmp/other.yaml')), null, 'stateFor unrelated file');

    eq(isStateFileName(path.join('ws', 'helmfile.d', '10-ingress.yaml')), true, 'helmfile.d fragment is a state file');
    eq(isStateFileName(path.join('ws', 'helmfile.d', 'app.yml')), true, 'helmfile.d yml fragment');
    eq(isStateFileName(path.join('ws', 'helmfile.d', 'README.md')), false, 'helmfile.d non-yaml is not a state file');
    eq(isStateFileName(path.join('ws', 'helmfile.d', 'sub', 'frag.yaml')), false, 'nested helmfile.d file is not a state file');
    eq(isStateFileName('helmfile.yaml'), true, 'classic state name');

    const hdRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'helmfile-d-'));
    fs.mkdirSync(path.join(hdRoot, 'helmfile.d'));
    fs.writeFileSync(path.join(hdRoot, 'helmfile.d', '00-defaults.yaml'), 'releases:\n  - name: app\n    chart: ./charts/app\n');
    fs.writeFileSync(path.join(hdRoot, 'helmfile.d', '10-extra.yaml'), 'releases:\n  - name: web\n    chart: ./charts/web\n');
    fs.mkdirSync(path.join(hdRoot, 'applications', 'values'), { recursive: true });
    const fragValues = vscode.Uri.file(path.join(hdRoot, 'applications', 'values', 'app.yaml'));
    fs.writeFileSync(fragValues.fsPath, 'replicas: 2\n');
    const hdState = stateFor(fragValues);
    check('stateFor anchors on helmfile.d fragment', hdState?.uri.fsPath.endsWith(path.join('helmfile.d', '00-defaults.yaml')) === true, hdState?.uri.fsPath);

    // helmfile.d wins over a sibling helmfile.yaml (helmfile ignores the flat
    // file when the directory exists).
    fs.writeFileSync(path.join(hdRoot, 'helmfile.yaml'), 'releases:\n  - name: flat\n');
    const hdState2 = stateFor(fragValues);
    check('helmfile.d beats sibling helmfile.yaml', hdState2?.uri.fsPath.endsWith(path.join('helmfile.d', '00-defaults.yaml')) === true, hdState2?.uri.fsPath);

    // helmfile.d fragments are separate states (verified against helmfile
    // v1.7.1): an environment declared in one file does not apply to a
    // release in another, so a chart under this layout resolves against the
    // anchored fragment only — never against a merged view of the directory.
    fs.mkdirSync(path.join(hdRoot, 'charts', 'app', 'templates'), { recursive: true });
    fs.writeFileSync(path.join(hdRoot, 'charts', 'app', 'Chart.yaml'), 'name: app\nversion: 0.1.0\n');
    fs.writeFileSync(path.join(hdRoot, 'charts', 'app', 'values.yaml'), 'replicas: 1\n');
    fs.writeFileSync(path.join(hdRoot, 'helmfile.d', '00-defaults.yaml'), 'releases:\n  - name: app\n    chart: ../charts/app\n    values:\n      - ../applications/values/app.yaml\n');
    bumpContentVersion();
    const hdTpl = path.join(hdRoot, 'charts', 'app', 'templates', 'd.yaml');
    fs.writeFileSync(hdTpl, '');
    const hdContext = chartTemplateContextFor(hdTpl, 1) as unknown as import('../src/chartContext').ChartTemplateContext;
    const hdModel = chartModelFor(hdContext, 1, 'default');
    check('chart values resolve against the anchored helmfile.d fragment', hdModel?.valueAt(['replicas'])?.preview === '2', JSON.stringify(hdModel?.valueAt(['replicas'])));
    check('helmfile.d chart files are chart templates', hdContext != null && isChartTemplateFile(hdTpl), hdTpl);
    fs.rmSync(hdRoot, { recursive: true, force: true });
}

// ---------------------------------------------------------------- dirty-cache invariant
{
    const before = valuesModel(STATE, 'prod')!;
    const changed = before.definitions.get(['namespace'].join(SEPARATOR));
    check('baseline before bump', changed != null);
    bumpContentVersion();
    const model = valuesModel(STATE, 'prod')!;
    check('model rebuilt after bump', model !== before);
}

// ---------------------------------------------------------------- template blocks
{
    const actions = (text: string): { message: string }[] => {
        const out: { message: string }[] = [];
        unclosedActions(text, out as vscode.Diagnostic[]);
        return out;
    };
    eq(actions('{{}}').length, 1, 'empty action {{}} flagged');
    eq(actions('{{ }}').length, 1, 'blank action {{ }} flagged');
    eq(actions('{{- -}}').length, 1, 'trim-marker blank action flagged');
    check('empty action message', actions('{{ .x }}').length === 0 && actions('{{}}')[0].message.includes('Empty'), 'non-empty actions pass');
    eq(actions('routerInstances:  .Values | get "mysql.routerInstances" 2 }}').length, 1, 'orphan }} without {{ flagged');
    check('orphan message', actions('x: }}')[0].message.includes('Unmatched Go template closing'), 'orphan message text');
    eq(actions('a: {{ .x }}').length, 0, 'closed actions add no orphan warnings');
    eq(actions('{{ if .x }} tail }}').length, 1, '}} outside action span flagged once');
    eq(actions('}}}').length, 1, 'triple brace flagged once');
    const docker = `dockerconfigjson: '{"auths":{"xxxx":{"username":"xxxx","password":"xxxx","auth":"xxxx"}}}'`;
    eq(actions(docker).length, 0, 'json blob }} inside single quotes ignored');
    eq(actions('cfg: "a}}"').length, 0, '}} inside double quotes ignored');
    eq(actions('quoted: \'}}\' after }}').length, 1, '}} after closing quote still flagged');
    eq(actions("it\'s ok }}").length, 1, 'apostrophe does not open a quote span');
    const blocks = (text: string): { message: string }[] => {
        const out: { message: string }[] = [];
        templateBlocks(text, out as vscode.Diagnostic[]);
        return out;
    };
    eq(blocks('{{ if .Values.a }}x{{ end }}').length, 0, 'balanced if/end');
    eq(blocks('{{ range $i, $v := .list }}{{ else }}{{ end }}').length, 0, 'range with else');
    eq(blocks('{{ if .a }}{{ else if .b }}y{{ end }}').length, 0, 'else if reuses end');
    eq(blocks('{{ define "x" }}{{ end }}{{ block "y" . }}{{ end }}').length, 0, 'define and block');
    eq(blocks('{{ with .a }}{{ end }}{{/* comment */}}').length, 0, 'with + comment action');
    const unclosed = blocks('{{ if .Values.a }}x');
    check('unclosed if flagged', unclosed.length === 1 && unclosed[0].message.includes('Unclosed Go template block'), JSON.stringify(unclosed));
    const strayEnd = blocks('plain text {{ end }}');
    check('stray end flagged', strayEnd.length === 1 && strayEnd[0].message.includes('without a matching'), JSON.stringify(strayEnd));
    const strayElse = blocks('{{ define "x" }}{{ else }}{{ end }}');
    check('else outside if/range/with flagged', strayElse.length === 1 && strayElse[0].message.includes('outside of an'), JSON.stringify(strayElse));
    eq(blocks('{{ if .a').length, 0, 'unclosed action not double-reported as block');
    eq(blocks('{{ if .a }}x{{ end }} tail').length, 0, 'balanced with trailing text');
}

// ---------------------------------------------------------------- semantic tokens
{
    const text = 'releases:\n  - name: x\n    values:\n      - {{ if .Values.db.host }}{{ .Values.db.host | quote }}{{ end }}\n';
    const actions = TemplateScanner.scan(text);
    const tokens = actions.flatMap(action => tokenizeAction(text, action));
    const typeOf = (word: string): string | undefined =>
        tokens.find(token => text.slice(token.start, token.end) === word)?.type;
    eq(typeOf('if'), 'keyword', 'if is keyword');
    eq(typeOf('end'), 'keyword', 'end is keyword');
    eq(typeOf('quote'), 'function', 'sprig function');
    eq(typeOf('.Values.db.host'), 'property', 'dotted path');
    check('token legend ordered', SEMANTIC_TOKEN_TYPES.indexOf('function') > 0 && SEMANTIC_TOKEN_TYPES.length === 9, `${SEMANTIC_TOKEN_TYPES.length} types`);
    const str = tokenizeAction('a {{ "x}}y" }} b', TemplateScanner.scan('a {{ "x}}y" }} b')[0]);
    check('string with }} stays one token', str.length === 1 && str[0].type === 'string', JSON.stringify(str));
    const varCase = tokenizeAction('{{ $x := .a }}', TemplateScanner.scan('{{ $x := .a }}')[0]);
    check('$var is variable', varCase.some(t => t.type === 'variable' && t.end - t.start === 2), JSON.stringify(varCase));

    // Regression (extension host freeze): an unterminated string action token
    // (e.g. `{{ .Vaules | get """ }}`) spans the rest of the file including
    // newlines; the per-line split must always advance and never emit a token
    // that crosses or covers a newline.
    {
        const provider = new HelmfileSemanticTokensProvider();
        const cases: string[] = [
            'a:\n  b: {{ .Vaules | get """ }}\nc: more\nlast line no newline',
            'x: {{ "unterminated\nnext line\n}} more',
            'k: {{ `multi\nline` }}\nz: 1\n',
            'q: {{ """ }}\n', // third quote swallows everything incl. trailing \n
        ];
        let worst = 0;
        for (const text of cases) {
            const doc = { getText: () => text, uri: { fsPath: '/tmp/sem.yaml.gotmpl' } } as never;
            const t0 = Date.now();
            const result = provider.provideDocumentSemanticTokens(doc) as { data: number[] };
            const dt = Date.now() - t0;
            if (dt > worst) worst = dt;
            // decode delta-encoded tokens and validate line/col/length
            const lines = text.split('\n');
            let line = 0;
            let col = 0;
            for (let i = 0; i < result.data.length; i += 5) {
                line += result.data[i];
                col = result.data[i] === 0 ? col + result.data[i + 1] : result.data[i + 1];
                const len = result.data[i + 2];
                check('token within one line', col + len <= lines[line].length, `case=${JSON.stringify(text.slice(0, 24))} line=${line} col=${col} len=${len}`);
            }
        }
        check('semantic tokens terminate fast', worst < 2000, `worst=${worst}ms`);
    }
}

// ---------------------------------------------------------------- document symbols
{
    const symbols = helmfileSymbols(fs.readFileSync(path.join(EXAMPLES, 'helmfile.yaml.gotmpl'), 'utf8'));
    check('release symbols found', symbols.some(s => s.kind === 'release' && (s.name === 'fluentbit' || s.name === 'spark-web-proxy')), JSON.stringify(symbols.map(s => `${s.kind}:${s.name}`)));
    check('repository symbols found', symbols.some(s => s.kind === 'repository'), JSON.stringify(symbols.map(s => `${s.kind}:${s.name}`)));
    check('environment symbols found', symbols.some(s => s.kind === 'environment'), JSON.stringify(symbols.map(s => `${s.kind}:${s.name}`)));
    check('template symbols found', symbols.some(s => s.kind === 'template'), JSON.stringify(symbols.map(s => `${s.kind}:${s.name}`)));
    check('selection within range', symbols.every(s => s.selectionStart >= s.start && s.selectionEnd <= s.end), 'selection contained');
}

// ---------------------------------------------------------------- code actions
{
    const provider = new HelmfileCodeActionProvider();
    const mkDoc = (text: string): unknown => ({
        uri: vscode.Uri.file('/tmp/helmfile-test.yaml.gotmpl'),
        getText: () => text,
        lineAt: (line: number) => {
            const lines = text.split('\n');
            const content = lines[Math.min(line, lines.length - 1)] ?? '';
            return { range: { end: { line, character: content.length } }, text: content };
        },
    });
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 2 }, intersection: (other: { start: { line: number } }) => other } as never;
    const diag = (message: string): { message: string; source: string; range: unknown } => ({ message, source: 'helmfile', range });
    const doc = mkDoc('a: {{}}') as never;
    const empty = provider.provideCodeActions(doc, range as never, { diagnostics: [diag('Empty Go template action: nothing between {{ and }}')] } as never) as { title: string; isPreferred?: boolean }[];
    check('empty action quick fix', empty.length === 1 && empty[0].title.startsWith('Delete empty') && empty[0].isPreferred === true, JSON.stringify(empty.map(a => a.title)));
    const orphan = provider.provideCodeActions(doc, range as never, { diagnostics: [diag('Unmatched Go template closing: no matching {{')] } as never) as { title: string }[];
    check('orphan quick fix', orphan.length === 1 && orphan[0].title === 'Delete orphan }}', JSON.stringify(orphan.map(a => a.title)));
    const unclosed = provider.provideCodeActions(doc, range as never, { diagnostics: [diag('Unclosed Go template action: expected }}')] } as never) as { title: string }[];
    check('unclosed quick fix', unclosed.length === 1 && unclosed[0].title.startsWith('Insert }}'), JSON.stringify(unclosed.map(a => a.title)));
    const refresh = provider.provideCodeActions(doc, range as never, { diagnostics: [{ ...diag('Chart was not found'), code: 'helmfile.refreshRepositories' }] } as never) as { title: string }[];
    check('refresh quick fix', refresh.length === 1 && refresh[0].title.startsWith('Refresh'), JSON.stringify(refresh.map(a => a.title)));
}

// ---------------------------------------------------------------- masked template keys
// d7y-style states generate whole mapping keys from templates:
// `  {{ $key }}:` under `environments:` masked to a blank key previously
// produced "All mapping items must start at the same column" false positives.
{
    const d7y = [
        '# A workaround for https://github.com/roboll/helmfile/issues/1045',
        'environments:',
        '{{ $environments := (readFile "bases/environments.yaml" | fromYaml) }}',
        '{{ range $key, $env := (index $environments "environments") }}',
        '  {{ $key }}:',
        '    values:',
        '      - "environments/{{ $key }}/*.yaml.gotmpl"',
        '{{- end }}',
        '',
        'helmfiles:',
        '  - path: applications/dragonfly.yaml',
        '',
    ].join('\n');
    const { TemplateScanner } = require('../src/templateScanner') as typeof import('../src/templateScanner');
    const { parseTree } = require('../src/yamlTree') as typeof import('../src/yamlTree');
    const filled = fillMaskedTemplateKeys(TemplateScanner.mask(d7y));
    const errors = parseTree(filled).errors;
    eq(errors.length, 0, `no false YAML errors on template keys: ${JSON.stringify(errors.map(e => e.message))}`);
    const maskedLine = TemplateScanner.mask(d7y).split('\n')[4];
    const filledLine = filled.split('\n')[4];
    check(
        'filler keeps length + colon position',
        filledLine.length === maskedLine.length && filledLine.endsWith(':') && /^x+:$/.test(filledLine),
        `${JSON.stringify(maskedLine)} -> ${JSON.stringify(filledLine)}`,
    );
    // A deliberately broken document still reports the genuine error.
    const broken = fillMaskedTemplateKeys(TemplateScanner.mask('a: 1\n  b: 2'));
    check('genuine YAML errors still reported', parseTree(broken).errors.length > 0, 'expected error');
}

// ------------------------------------------------------------ project entry
{
    const { detectProject, projectFor, isStateFileName, projectScope } = require('../src/project') as typeof import('../src/project');
    const tempRoot = fs.mkdtempSync('helmfile-proj-');
    try {
        eq(detectProject(tempRoot), null, 'empty dir: no project');

        const single = path.join(tempRoot, 'single');
        fs.mkdirSync(single);
        fs.writeFileSync(path.join(single, 'helmfile.yaml'), 'releases: []\n');
        const p1 = detectProject(single)!;
        check('helmfile.yaml entry', p1.entries.length === 1 && p1.entries[0].endsWith('helmfile.yaml') && p1.kind === 'file' && p1.conflict === null, JSON.stringify(p1));

        const gotmpl = path.join(tempRoot, 'gotmpl');
        fs.mkdirSync(gotmpl);
        fs.writeFileSync(path.join(gotmpl, 'helmfile.yaml.gotmpl'), 'releases: []\n');
        const p2 = detectProject(gotmpl)!;
        check('helmfile.yaml.gotmpl fallback entry', p2.entries.length === 1 && p2.entries[0].endsWith('helmfile.yaml.gotmpl'), JSON.stringify(p2));

        const both = path.join(tempRoot, 'both');
        fs.mkdirSync(both);
        fs.writeFileSync(path.join(both, 'helmfile.yaml'), 'releases: []\n');
        fs.writeFileSync(path.join(both, 'helmfile.yaml.gotmpl'), 'releases: []\n');
        const p3 = detectProject(both)!;
        check('yaml + gotmpl conflict', p3.conflict != null && p3.conflict.includes('refuses'), p3.conflict);

        const dirBased = path.join(tempRoot, 'dirbased');
        fs.mkdirSync(path.join(dirBased, 'helmfile.d'), { recursive: true });
        fs.writeFileSync(path.join(dirBased, 'helmfile.d', '20-apps.yaml'), 'releases: []\n');
        fs.writeFileSync(path.join(dirBased, 'helmfile.d', '10-infra.yml'), 'releases: []\n');
        fs.writeFileSync(path.join(dirBased, 'helmfile.d', '30-misc.yaml.gotmpl'), 'releases: []\n');
        fs.writeFileSync(path.join(dirBased, 'helmfile.d', 'README.md'), 'not a state\n');
        const p4 = detectProject(dirBased)!;
        check(
            'helmfile.d sorted entries',
            p4.kind === 'directory' && p4.entries.map(e => path.basename(e)).join(',') === '10-infra.yml,20-apps.yaml,30-misc.yaml.gotmpl',
            JSON.stringify(p4.entries.map(e => path.basename(e))),
        );

        const dirConflict = path.join(tempRoot, 'dirconflict');
        fs.mkdirSync(path.join(dirConflict, 'helmfile.d'), { recursive: true });
        fs.writeFileSync(path.join(dirConflict, 'helmfile.yaml'), 'releases: []\n');
        const p5 = detectProject(dirConflict)!;
        check('helmfile.d + default file conflict', p5.conflict != null && p5.conflict.includes('helmfile.d'), p5.conflict);

        // Nested file resolves up to the nearest project root.
        const nested = path.join(dirBased, 'helmfile.d', '20-apps.yaml');
        const up = projectFor(nested)!;
        check('projectFor walks up', up.root === dirBased && up.kind === 'directory', JSON.stringify(up));
        eq(projectFor(path.join(tempRoot, 'single', 'helmfile.yaml'))?.root, single, 'projectFor exact dir');
        eq(projectFor(path.join(tempRoot, 'elsewhere', 'x.yaml'), tempRoot), null, 'projectFor stops at boundary');
        eq(projectScope(path.join(dirBased, 'helmfile.d', '20-apps.yaml')), dirBased, 'projectScope = project root');
        eq(projectScope(path.join(tempRoot, 'orphan', 'a.yaml')), path.join(tempRoot, 'orphan'), 'projectScope falls back to file dir');

        check('state file names', isStateFileName('a.yaml') && isStateFileName('b.yml') && isStateFileName('c.yaml.gotmpl') && isStateFileName('d.yml.gotmpl') && !isStateFileName('README.md') && !isStateFileName('x.yaml.gotmpl2'), 'isStateFileName');
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
}

// ------------------------------------------------- dynamic environments
{
    const { inferEnvironments } = require('../src/environmentInference') as typeof import('../src/environmentInference');
    const { environmentNames } = require('../src/values') as typeof import('../src/values');
    const d7yHead = [
        '# A workaround for https://github.com/roboll/helmfile/issues/1045',
        'environments:',
        '{{ $environments := (readFile "bases/environments.yaml" | fromYaml) }}',
        '{{ range $key, $env := (index $environments "environments") }}',
        '  {{ $key }}:',
        '    values:',
        '      - "environments/{{ $key }}/*.yaml.gotmpl"',
        '{{- end }}',
        '',
        'helmfiles:',
        '  - path: applications/dragonfly.yaml',
    ].join('\n');

    const temp = fs.mkdtempSync('helmfile-env-');
    try {
        fs.mkdirSync(path.join(temp, 'bases'), { recursive: true });
        fs.mkdirSync(path.join(temp, 'environments', 'dev'), { recursive: true });
        fs.mkdirSync(path.join(temp, 'environments', 'staging'), { recursive: true });
        fs.writeFileSync(path.join(temp, 'bases', 'environments.yaml'), 'environments:\n  dev:\n    values: [../environments/dev/*.yaml.gotmpl]\n  staging:\n    values: []\n');
        fs.writeFileSync(path.join(temp, 'helmfile.yaml.gotmpl'), d7yHead);

        const entry = vscode.Uri.file(path.join(temp, 'helmfile.yaml.gotmpl'));
        const source = { uri: entry, text: d7yHead, tree: parseTree(d7yHead) };
        const tier1 = inferEnvironments(source);
        check(
            'tier 1: readFile+fromYaml+index chain',
            tier1.length === 2 && tier1[0].name === 'dev' && tier1[1].name === 'staging' && tier1[0].origin === 'bases/environments.yaml',
            JSON.stringify(tier1),
        );

        const names = environmentNames(entry, 'default');
        check('environmentNames includes inferred', names.includes('dev') && names.includes('staging') && names.includes('default'), JSON.stringify(names));

        // Tier 2: unreadable source falls back to directory inference.
        fs.renameSync(path.join(temp, 'bases', 'environments.yaml'), path.join(temp, 'bases', 'environments.yaml.bak'));
        const tier2 = inferEnvironments({ uri: entry, text: d7yHead, tree: parseTree(d7yHead) });
        check(
            'tier 2: directory inference fallback',
            tier2.length === 2 && tier2.some(e => e.name === 'dev') && tier2.some(e => e.name === 'staging') && tier2[0].origin === 'environments/',
            JSON.stringify(tier2),
        );

        // Filename templates (not directory segments) must not infer.
        const filenameTemplate = d7yHead.replace('environments/{{ $key }}/*.yaml.gotmpl', 'values-{{ $key }}.yaml');
        fs.renameSync(path.join(temp, 'bases', 'environments.yaml.bak'), path.join(temp, 'bases', 'environments.yaml'));
        eq(inferEnvironments({ uri: entry, text: filenameTemplate, tree: parseTree(filenameTemplate) }).length, 2, 'filename template falls back to tier 1');

        eq(inferEnvironments({ uri: entry, text: 'releases: []\n', tree: parseTree('releases: []\n') }).length, 0, 'no environments mapping');
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
}

// ------------------------------------------------- inferred environment lens
{
    const { HelmfileCodeLensProvider, HELMFILE_SELECT_ENVIRONMENT } = require('../src/codeLens') as typeof import('../src/codeLens');
    const { EnvironmentService } = require('../src/settings') as typeof import('../src/settings');
    const d7yHead = [
        'environments:',
        '{{ $environments := (readFile "bases/environments.yaml" | fromYaml) }}',
        '{{ range $key, $env := (index $environments "environments") }}',
        '  {{ $key }}:',
        '    values:',
        '      - "environments/{{ $key }}/*.yaml.gotmpl"',
        '{{- end }}',
        '',
        'helmfiles:',
        '  - path: applications/dragonfly.yaml',
    ].join('\n');
    const temp = fs.mkdtempSync('helmfile-lens-');
    try {
        fs.mkdirSync(path.join(temp, 'bases'), { recursive: true });
        fs.writeFileSync(path.join(temp, 'bases', 'environments.yaml'), 'environments:\n  dev: {}\n  prod: {}\n');
        const uri = vscode.Uri.file(path.join(temp, 'helmfile.yaml.gotmpl'));
        const document = {
            uri,
            getText: () => d7yHead,
            positionAt: (offset: number) => {
                const before = d7yHead.slice(0, offset);
                return new vscode.Position(before.split('\n').length - 1, offset - before.lastIndexOf('\n') - 1);
            },
        } as unknown as import('vscode').TextDocument;
        const provider = new HelmfileCodeLensProvider(
            new EnvironmentService({ workspaceState: { get: () => 'default', update: async () => undefined } } as unknown as import('vscode').ExtensionContext),
        );
        const lenses = provider.provideCodeLenses(document);
        const inferred = lenses.find(lens => lens.command?.title.includes('(inferred)'));
        check(
            'inferred environment lens on environments key',
            !!inferred && inferred.command!.command === HELMFILE_SELECT_ENVIRONMENT && inferred.command!.title.includes('dev') && inferred.command!.title.includes('prod'),
            JSON.stringify(lenses.map(l => l.command?.title)),
        );
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
}

// ------------------------------------------------- conditional literal environments
{
    const { inferEnvironments } = require('../src/environmentInference') as typeof import('../src/environmentInference');
    const conditional = [
        'environments:',
        '  default:',
        '    values:',
        '      - "defaults.yaml"',
        '{{- if .Values | get "install.mysql_innodbcluster_d7y" false }}',
        '  mysql-innodbcluster:',
        '    values: []',
        '{{- end }}',
        '',
        'releases: []',
    ].join('\n');

    const write = (dir: string, flagValue: string | null) => {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'helmfile.yaml.gotmpl'), conditional);
        fs.writeFileSync(
            path.join(dir, 'defaults.yaml'),
            flagValue === null ? 'other: 1\n' : `install:\n  mysql_innodbcluster_d7y: ${flagValue}\n`,
        );
    };

    // Flag true: the guarded literal entry is offered.
    {
        const temp = fs.mkdtempSync('helmfile-cond-');
        try {
            write(temp, 'true');
            const uri = vscode.Uri.file(path.join(temp, 'helmfile.yaml.gotmpl'));
            const result = inferEnvironments({ uri, text: conditional, tree: parseTree(conditional) }, 'default');
            check(
                'conditional entry offered when flag true',
                result.some(e => e.name === 'mysql-innodbcluster') && result.some(e => e.name === 'default'),
                JSON.stringify(result),
            );
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    }

    // Flag absent, default false: the guarded entry is suppressed.
    {
        const temp = fs.mkdtempSync('helmfile-cond-');
        try {
            write(temp, null);
            const uri = vscode.Uri.file(path.join(temp, 'helmfile.yaml.gotmpl'));
            const result = inferEnvironments({ uri, text: conditional, tree: parseTree(conditional) }, 'default');
            check(
                'conditional entry suppressed when default false',
                !result.some(e => e.name === 'mysql-innodbcluster') && result.some(e => e.name === 'default'),
                JSON.stringify(result),
            );
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    }

    // Unresolvable condition (no environment passed): offered, best-effort.
    {
        const temp = fs.mkdtempSync('helmfile-cond-');
        try {
            write(temp, null);
            const uri = vscode.Uri.file(path.join(temp, 'helmfile.yaml.gotmpl'));
            const result = inferEnvironments({ uri, text: conditional, tree: parseTree(conditional) });
            check('unresolvable condition offered best-effort', result.some(e => e.name === 'mysql-innodbcluster'), JSON.stringify(result));
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    }
}

// ------------------------------------------------- get-form value paths + expression hover
{
    const { evaluateExpressionAt } = require('../src/environmentInference') as typeof import('../src/environmentInference');

    const pipeForm = '{{- if .Values | get "install.mysql_innodbcluster_d7y" false }}';
    const pipeOffset = pipeForm.indexOf('.Values') + 2;
    const pipeRef = valuePathAt(pipeForm, pipeOffset);
    check(
        'valuePathAt get pipe form',
        pipeRef != null && pipeRef.key === ['install', 'mysql_innodbcluster_d7y'].join(SEPARATOR),
        JSON.stringify(pipeRef),
    );
    const callRef = valuePathAt('{{ get .Values "a.b" true }}', 8);
    check('valuePathAt get call form', callRef != null && callRef.key === ['a', 'b'].join(SEPARATOR), JSON.stringify(callRef));
    const quotedOffset = pipeForm.indexOf('mysql_innodbcluster_d7y');
    check('valuePathAt get quoted key cursor', valuePathAt(pipeForm, quotedOffset)?.key === ['install', 'mysql_innodbcluster_d7y'].join(SEPARATOR), 'quoted key cursor');

    const conditional = [
        'environments:',
        '  default:',
        '    values:',
        '      - "defaults.yaml"',
        '{{- if .Values | get "install.mysql_innodbcluster_d7y" false }}',
        '  mysql-innodbcluster:',
        '    values: []',
        '{{- end }}',
        '',
        'releases: []',
    ].join('\n');
    const write = (dir: string, body: string) => {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'helmfile.yaml.gotmpl'), conditional);
        fs.writeFileSync(path.join(dir, 'defaults.yaml'), body);
    };
    const ifOffset = conditional.indexOf('.Values | get');

    {
        const temp = fs.mkdtempSync('helmfile-eval-');
        try {
            write(temp, 'install:\n  mysql_innodbcluster_d7y: true\n');
            const uri = vscode.Uri.file(path.join(temp, 'helmfile.yaml.gotmpl'));
            const evaluated = evaluateExpressionAt({ uri, text: conditional, tree: parseTree(conditional) }, ifOffset, 'default');
            check('evaluate get condition true', evaluated?.value.kind === 'text' && evaluated.value.text === 'true', JSON.stringify(evaluated));
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    }
    {
        const temp = fs.mkdtempSync('helmfile-eval-');
        try {
            write(temp, 'other: 1\n');
            const uri = vscode.Uri.file(path.join(temp, 'helmfile.yaml.gotmpl'));
            const evaluated = evaluateExpressionAt({ uri, text: conditional, tree: parseTree(conditional) }, ifOffset + 20, 'default');
            check(
                'evaluate get condition default false',
                evaluated?.value.kind === 'text' && evaluated.value.text === 'false' && evaluated.value.origin === 'default',
                JSON.stringify(evaluated),
            );
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    }

    // readFile/fromYaml chain with variable accumulation (d7y workaround head).
    {
        const temp = fs.mkdtempSync('helmfile-eval-');
        try {
            fs.mkdirSync(path.join(temp, 'bases'), { recursive: true });
            fs.writeFileSync(path.join(temp, 'bases/environments.yaml'), 'environments:\n  dev: {}\n  prod: {}\n');
            const text = [
                'environments:',
                '{{ $environments := (readFile "bases/environments.yaml" | fromYaml) }}',
                '{{ range $key, $env := (index $environments "environments") }}',
                '  {{ $key }}:',
                '{{- end }}',
            ].join('\n');
            const uri = vscode.Uri.file(path.join(temp, 'helmfile.yaml.gotmpl'));
            const rangeOffset = text.indexOf('index $environments');
            const evaluated = evaluateExpressionAt({ uri, text, tree: parseTree(text) }, rangeOffset, 'default');
            check(
                'evaluate range head via readFile chain',
                evaluated?.value.kind === 'mapping' && evaluated.value.mapping.pairs.length === 2,
                JSON.stringify(evaluated && (evaluated.value.kind === 'mapping' ? evaluated.value.mapping.pairs.map(p => p.key) : evaluated.value)),
            );
            // Hovering the {{- end }} action yields nothing.
            eq(evaluateExpressionAt({ uri, text, tree: parseTree(text) }, text.indexOf('{{- end }}') + 4, 'default'), null, 'evaluate end action null');
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    }
}

// ------------------------------------------------- dynamic environments values resolution
{
    const { valuesModel } = require('../src/values') as typeof import('../src/values');
    const stateText = [
        'environments:',
        '{{ $environments := (readFile "bases/environments.yaml" | fromYaml) }}',
        '{{ range $key, $env := (index $environments "environments") }}',
        '  {{ $key }}:',
        '    values:',
        '      - "environments/{{ $key }}/*.yaml"',
        '{{- end }}',
        '',
        'releases: []',
    ].join('\n');
    const temp = fs.mkdtempSync('helmfile-dynvals-');
    try {
        fs.mkdirSync(path.join(temp, 'bases'), { recursive: true });
        fs.mkdirSync(path.join(temp, 'environments/dev'), { recursive: true });
        fs.mkdirSync(path.join(temp, 'environments/prod'), { recursive: true });
        fs.writeFileSync(path.join(temp, 'helmfile.yaml.gotmpl'), stateText);
        fs.writeFileSync(path.join(temp, 'bases/environments.yaml'), 'environments:\n  dev: {}\n  prod: {}\n');
        fs.writeFileSync(path.join(temp, 'environments/dev/base.yaml'), 'install:\n  mysql: true\n');
        fs.writeFileSync(path.join(temp, 'environments/prod/base.yaml'), 'install:\n  mysql: false\n');
        const uri = vscode.Uri.file(path.join(temp, 'helmfile.yaml.gotmpl'));
        const dev = valuesModel(uri, 'dev');
        const devFlag = dev?.completionDefinitions.find(d => d.path === ['install', 'mysql'].join(SEPARATOR));
        check('dynamic env values resolve for dev', devFlag != null && devFlag.preview === 'true' && devFlag.environment === 'dev', JSON.stringify(devFlag));
        const prod = valuesModel(uri, 'prod');
        const prodFlag = prod?.definitions.get(['install', 'mysql'].join(SEPARATOR));
        check('dynamic env values resolve for prod', prodFlag != null && prodFlag.preview === 'false', JSON.stringify(prodFlag));
        // A values file beside the state inherits the rendered model.
        const valuesFile = vscode.Uri.file(path.join(temp, 'environments/dev/base.yaml'));
        const beside = allDefinitions(valuesFile, 'dev');
        check('values file inherits dynamic model', beside.some(d => d.path === ['install', 'mysql'].join(SEPARATOR)), JSON.stringify(beside.length));
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
}

// ------------------------------------------------- disk edits invalidate caches
{
    const { valuesModel, bumpContentVersion } = require('../src/values') as typeof import('../src/values');
    const temp = fs.mkdtempSync('helmfile-invalidate-');
    try {
        fs.writeFileSync(path.join(temp, 'helmfile.yaml'), 'environments:\n  dev:\n    values:\n      - base.yaml\n');
        fs.writeFileSync(path.join(temp, 'base.yaml'), 'replicas: 1\n');
        const uri = vscode.Uri.file(path.join(temp, 'helmfile.yaml'));
        const before = valuesModel(uri, 'dev');
        check('model reads initial disk value', before?.definitions.get('replicas')?.preview === '1');
        // External edit (not open in an editor): the watcher bumps the
        // content version; the next model reads the new content.
        fs.writeFileSync(path.join(temp, 'base.yaml'), 'replicas: 2\n');
        bumpContentVersion();
        const after = valuesModel(uri, 'dev');
        check('model reflects disk edit after bump', after?.definitions.get('replicas')?.preview === '2');
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
}

/* ---------------- review hardening regressions ---------------- */

// restore() must survive unreadable chart-cache entries without throwing.
{
    const { ChartSourceService } = require('../src/chartNavigation') as typeof import('../src/chartNavigation');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chart-cache-'));
    const previous = process.env['HELMFILE_CHART_CACHE'];
    process.env['HELMFILE_CHART_CACHE'] = root;
    try {
        // A plain file where a hash directory is expected: readdir fails with ENOTDIR.
        fs.writeFileSync(path.join(root, 'not-a-dir'), 'junk');
        // A valid cached chart.
        const dir = path.join(root, 'abc123', 'nginx');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, '.helmfile-vscode-chart'), 'ingress-nginx/ingress-nginx@4.11.0');
        const service = new ChartSourceService();
        service.restore();
        const children = service.getChildren();
        check('chart cache restore skips broken entries', children.length === 1 && children[0].label === 'ingress-nginx/ingress-nginx@4.11.0');
        service.dispose();
    } finally {
        if (previous === undefined) delete process.env['HELMFILE_CHART_CACHE'];
        else process.env['HELMFILE_CHART_CACHE'] = previous;
        fs.rmSync(root, { recursive: true, force: true });
    }
}

// An unreadable helmfile.d/ must not break project detection.
{
    const { detectProject } = require('../src/project') as typeof import('../src/project');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'helmfile-unreadable-'));
    try {
        const dir = path.join(temp, 'helmfile.d');
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'apps.yaml'), 'releases: []\n');
        fs.chmodSync(dir, 0o000);
        try {
            const project = detectProject(temp);
            check('unreadable helmfile.d yields empty entries', project?.kind === 'directory' && project.entries.length === 0);
        } finally {
            fs.chmodSync(dir, 0o755);
        }
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
}


// ------------------------------------------------------- review round 3 fixes
{
    // R1: version completions must be scoped to the target chart only.
    const { chartVersions } = require('../src/completion') as typeof import('../src/completion');
    const { ChartIndex } = require('../src/chartIndex') as typeof import('../src/chartIndex');
    const index: any = {
        charts: new Map<string, any[]>([
            ['fluent-bit', [{ name: 'fluent-bit', version: '3.1.0', description: '', deprecated: false }, { name: 'fluent-bit', version: '2.2.0', description: '', deprecated: true }]],
            ['postgres', [{ name: 'postgres', version: '16.0.0', description: '', deprecated: false }]],
        ]),
    } as unknown as ChartIndex;
    const httpRequest = { access: { name: 'fluent-bit', url: 'https://charts.example.com', oci: false }, chart: '' } as any;
    eq(chartVersions('fluent-bit/fluent-bit', httpRequest, index).map(e => e.version).join(','), '3.1.0,2.2.0', 'chartVersions scopes to the HTTP chart');
    const ociRequest = { access: { name: 'spark', url: 'registry.example.com/charts', oci: true }, chart: 'spark-web-proxy' } as any;
    eq(chartVersions('spark/spark-web-proxy', ociRequest, index).length, 0, 'chartVersions OCI uses request.chart (absent here)');
    eq(chartVersions('unknown/chart', httpQuery0(index), index).length, 0, 'chartVersions unknown chart is empty');

    // R5: only diff may run without a release (whole state).
    const { releaseInputProblem } = require('../src/operations') as typeof import('../src/operations');
    eq(releaseInputProblem('template', ''), 'Release name is required for this action', 'template rejects empty release');
    eq(releaseInputProblem('apply', '  '), 'Release name is required for this action', 'apply rejects blank release');
    eq(releaseInputProblem('destroy', ''), 'Release name is required for this action', 'destroy rejects empty release');
    eq(releaseInputProblem('diff', ''), null, 'diff allows whole state');

    // R3: template declaration cache survives only until content changes.
    const { bumpContentVersion } = require('../src/values') as typeof import('../src/values');
    const { templateDeclarations } = require('../src/templates') as typeof import('../src/templates');
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'helmfile-r3cache-'));
    try {
        const stateFile = path.join(cacheDir, 'helmfile.yaml');
        fs.writeFileSync(stateFile, 'templates:\n  first:\n    chart: a\n');
        const first = templateDeclarations(vscode.Uri.file(stateFile), 'default');
        check('cache sees first template', first.has('first') === true);
        fs.writeFileSync(stateFile, 'templates:\n  second:\n    chart: a\n');
        bumpContentVersion();
        const second = templateDeclarations(vscode.Uri.file(stateFile), 'default');
        check('cache invalidated on content change', second.has('second') === true && second.has('first') === false);
    } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }

    // R7: condition completions include keys merged from environment values files.
    // R8: root `values:` list items complete file names; inline mappings do not.
    const { fieldContextAt, contextualCompletions } = require('../src/contextualCompletion') as typeof import('../src/contextualCompletion');
    const { readSource } = require('../src/values') as typeof import('../src/values');
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'helmfile-r3ctx-'));
    try {
        const statePath = path.join(projectDir, 'helmfile.yaml');
        const text = [
            'values:',
            '  - comm',
            'environments:',
            '  production:',
            '    values:',
            '      - values/env.yaml',
            'releases:',
            '  - name: app',
            '    chart: c',
            '    condition: ',
        ].join('\n');
        fs.writeFileSync(statePath, text);
        fs.mkdirSync(path.join(projectDir, 'values'));
        fs.writeFileSync(path.join(projectDir, 'values', 'env.yaml'), 'install:\n  mysql: true\n');
        fs.writeFileSync(path.join(projectDir, 'values', 'common.yaml'), 'a: 1\n');
        const source = readSource(vscode.Uri.file(statePath))!;
        const rootValuesOffset = text.indexOf('- comm') + '- co'.length;
        const rootValuesField = fieldContextAt(source, rootValuesOffset);
        check('root values list detected as sequence field', rootValuesField?.key === 'values' && rootValuesField.sequenceValue === true, JSON.stringify(rootValuesField));
        const rootValuesList = contextualCompletions(source, rootValuesOffset, 'production');
        check('root values list completes values files', rootValuesList != null && rootValuesList.some(i => String(i.label).startsWith('values/common.yaml')), JSON.stringify(rootValuesList?.slice(0, 3).map(i => i.label)));
        const inlineText = 'values:\n  key: va';
        const inlineSource = { uri: vscode.Uri.file(statePath), text: inlineText, tree: parseTree(inlineText) };
        const inlineField = fieldContextAt(inlineSource, inlineText.indexOf('key:') + 2);
        check('inline root values key is not a file list', inlineField?.key === 'key' && contextualCompletions(inlineSource, inlineText.indexOf('key:') + 2, 'production') === null, JSON.stringify(inlineField));
        const conditionOffset = text.indexOf('condition: ') + 'condition: '.length;
        const conditionList = contextualCompletions(source, conditionOffset, 'production');
        check('condition offers keys from values files', conditionList != null && conditionList.some(i => i.label === '.Values.install.enabled'), JSON.stringify(conditionList?.map(i => i.label)));
    } finally {
        fs.rmSync(projectDir, { recursive: true, force: true });
    }
}


function httpQuery0(_index: unknown): Parameters<typeof import('../src/completion').chartVersions>[1] {
    return { access: { name: 'fluent-bit', url: 'https://charts.example.com', oci: false }, chart: '' } as any;
}

// ---------------------------------------------------------------- env var completion (#3)
{
    process.env['HELMFILE_TEST_ENVVAR'] = 'unit-test-value';
    const suggestions = envVarSuggestions();
    const hit = suggestions.find(s => s.name === 'HELMFILE_TEST_ENVVAR');
    check('process env suggested for {{ env }}', hit != null && hit.value === 'unit-test-value' && hit.source === 'environment', JSON.stringify(hit));
    delete process.env['HELMFILE_TEST_ENVVAR'];
}

// ------------------------------------------------------- unknown field diagnostics (#9)
{
    const text = ['releases:', '  - name: app', '    chart: foo/bar', '    insatlled: true', '    installed: true'].join('\n');
    const source = { uri: vscode.Uri.file('/tmp/helmfile-unknown.yaml'), text, tree: parseTree(text) };
    const diagnostics: vscode.Diagnostic[] = [];
    unknownFieldDiagnostics(source, diagnostics);
    const unknown = diagnostics.find(d => d.message.includes("'insatlled'"));
    check('unknown release field flagged', unknown != null && unknown.message.includes('releases'), diagnostics.map(d => d.message).join('; '));
    check('known fields pass', !diagnostics.some(d => d.message.includes("'installed'")), diagnostics.map(d => d.message).join('; '));
    check('root keys unchecked', !diagnostics.some(d => d.message.includes("'releases'")), diagnostics.map(d => d.message).join('; '));
}

// ------------------------------------------------------- missing values file (#4)
{
    const dir = fs.mkdtempSync('helmfile-missing-');
    try {
        fs.writeFileSync(path.join(dir, 'values.yaml'), 'a: 1\n');
        const text = ['values:', '  - values.yaml', '  - values/nope.yaml', '  - "values/{{ .Environment.Name }}.yaml"', '  - values/*.yaml'].join('\n');
        const source = { uri: vscode.Uri.file(path.join(dir, 'helmfile.yaml')), text, tree: parseTree(text) };
        const diagnostics: vscode.Diagnostic[] = [];
        missingFileDiagnostics(source, 'default', diagnostics);
        const missing = diagnostics.find(d => d.message.includes('nope.yaml'));
        check('missing values file flagged', missing != null && missing.message.includes('Values file does not exist'), diagnostics.map(d => d.message).join('; '));
        check('existing file passes', !diagnostics.some(d => d.message.includes('values.yaml:')), diagnostics.map(d => d.message).join('; '));
        check('templated and glob paths skipped', diagnostics.length === 1, diagnostics.map(d => d.message).join('; '));

        // missingFileHandler: only Error keeps the warning (helmfile semantics).
        const flagged = (lines: string[], environment = 'default'): number => {
            const body = lines.join('\n');
            const doc = { uri: vscode.Uri.file(path.join(dir, 'helmfile.yaml')), text: body, tree: parseTree(body) };
            const found: vscode.Diagnostic[] = [];
            missingFileDiagnostics(doc, environment, found);
            return found.length;
        };
        eq(flagged(['missingFileHandler: Warn', 'values:', '  - nope.yaml']), 0, 'top-level Warn silences missing values files');
        eq(flagged(['missingFileHandler: Info', 'values:', '  - nope.yaml']), 0, 'top-level Info silences missing values files');
        eq(flagged(['missingFileHandler: Error', 'values:', '  - nope.yaml']), 1, 'top-level Error keeps the warning');
        eq(flagged(['missingFileHandler: Warn', 'releases:', '  - name: app', '    missingFileHandler: Error', '    values:', '      - nope.yaml']), 1, 'release-level Error overrides the top-level handler');
        eq(flagged(['releases:', '  - name: app', '    missingFileHandler: Warn', '    values:', '      - nope.yaml', '  - name: other', '    values:', '      - nope.yaml']), 1, 'release-level handler applies to that release only');
        eq(flagged(['environments:', '  staging:', '    missingFileHandler: Warn', '    values:', '      - nope.yaml']), 0, 'environment-level handler silences its entries');
        // `secrets:` entries may name files or non-file references for the secrets backend.
        eq(flagged(['secrets:', '  - vault://secret/app#token', '  - secrets.yaml']), 1, 'only file-like secrets entries are checked');
        check('secrets check names the missing file', (() => {
            const body = ['secrets:', '  - secrets.yaml'].join('\n');
            const doc = { uri: vscode.Uri.file(path.join(dir, 'helmfile.yaml')), text: body, tree: parseTree(body) };
            const found: vscode.Diagnostic[] = [];
            missingFileDiagnostics(doc, 'default', found);
            return found.length === 1 && found[0].message === 'Values file does not exist: secrets.yaml';
        })(), 'secrets.yaml');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

// ------------------------------------------------------- outdated version hint (#2)
{
    const dir = fs.mkdtempSync('helmfile-outdated-');
    try {
        const url = `https://charts-${Date.now()}.example.com`;
        const text = ['repositories:', '  - name: r', `    url: ${url}`, 'releases:', '  - name: app', '    chart: r/foo', '    version: 1.2.3'].join('\n');
        const statePath = path.join(dir, 'helmfile.yaml');
        fs.writeFileSync(statePath, text);
        const source = { uri: vscode.Uri.file(statePath), text, tree: parseTree(text) };
        repositoryService().remember({ access: { name: 'r', url, oci: false, username: '' }, chart: '' }, ChartIndex.parse('apiVersion: v1\nentries:\n  foo:\n    - version: 1.4.0\n    - version: 1.2.3\n'));
        const diagnostics: vscode.Diagnostic[] = [];
        repositoryDiagnostics(source, 'default', diagnostics);
        const outdated = diagnostics.find(d => d.code === 'helmfile.updateVersion');
        check('outdated version hinted', outdated != null && outdated.message.includes('1.4.0'), diagnostics.map(d => d.message).join('; '));
        check('quick fix target recorded', outdated != null && outdatedVersions.get(outdated) === '1.4.0', String(outdated && outdatedVersions.get(outdated)));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

// ------------------------------------------------------- chart-aware values (#1)
{
    const dir = fs.mkdtempSync('helmfile-chartvalues-');
    try {
        fs.mkdirSync(path.join(dir, 'charts/mychart'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'values'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'charts/mychart/values.yaml'), 'image:\n  repository: nginx\n  tag: "1.0"\nreplicas: 2\n');
        fs.writeFileSync(path.join(dir, 'values/app.yaml.gotmpl'), 'image:\n  repository: myrepo\n');
        const text = ['releases:', '  - name: app', '    chart: ./charts/mychart', '    values:', '      - values/app.yaml.gotmpl', '    set:', '      - name: ', '        value: x'].join('\n');
        const statePath = path.join(dir, 'helmfile.yaml');
        fs.writeFileSync(statePath, text);

        const valuesUri = vscode.Uri.file(path.join(dir, 'values/app.yaml.gotmpl'));
        const context = chartValuesContextFor(valuesUri, 'default');
        check('values file resolves to its chart', context != null && context.chart === './charts/mychart' && context.tree != null, JSON.stringify(context && { chart: context.chart, hasTree: context.tree != null }));
        if (context) {
            const rootKeys = chartValueKeys(context, []);
            check('chart root keys offered', rootKeys.some(k => k.key === 'image' && k.preview === 'mapping') && rootKeys.some(k => k.key === 'replicas' && k.preview === '2'), JSON.stringify(rootKeys));
            const nested = chartValueKeys(context, ['image']);
            check('nested chart keys offered', nested.some(k => k.key === 'repository' && k.preview === 'nginx') && nested.some(k => k.key === 'tag' && k.preview === '1.0'), JSON.stringify(nested));
            const flatPaths = chartValuePaths(context);
            check('dotted set paths flattened', flatPaths.some(k => k.key === 'image.tag' && k.preview === '1.0') && flatPaths.some(k => k.key === 'replicas'), JSON.stringify(flatPaths.map(k => k.key)));
        }

        // `set:` name completion pulls the same chart defaults.
        const source = { uri: vscode.Uri.file(statePath), text, tree: parseTree(text) };
        const setOffset = text.indexOf('- name: ', text.indexOf('set:')) + '- name: '.length;
        const setList = contextualCompletions(source, setOffset, 'default');
        check('set name completes chart key paths', setList != null && setList.some(i => i.label === 'image.repository'), JSON.stringify(setList && setList.map(i => i.label)));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}


// ------------------------------------------------- completion replace ranges
// Accepting `.Values` after typing `.` must REPLACE the dot (default word
// definition treats `.` as a separator, so without an explicit range the
// insert appends and produces `..Values`).
{
    const { HelmfileCompletionProvider } = require('../src/completion') as typeof import('../src/completion');
    const mkDoc = (text: string) => ({
        uri: vscode.Uri.file('/tmp/helmfile-range-test.yaml.gotmpl'),
        getText: () => text,
        offsetAt: (pos: { line: number; character: number }) => {
            const lines = text.split('\n');
            let offset = 0;
            for (let i = 0; i < pos.line; i++) offset += (lines[i]?.length ?? 0) + 1;
            return offset + pos.character;
        },
    }) as never;
    const provider = new HelmfileCompletionProvider(() => 'default');
    const completions = (text: string, offset: number) => {
        const doc = mkDoc(text);
        const lines = text.split('\n');
        let line = 0, seen = 0;
        for (let i = 0; i < lines.length; i++) { seen += lines[i].length + 1; if (offset < seen) { line = i; break; } }
        const character = offset - (lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0));
        return provider.provideCompletionItems(doc, new vscode.Position(line, character)) as vscode.CompletionList;
    };
    const rangeOf = (item: vscode.CompletionItem): { start: number; end: number } => {
        const range = item.range as { start: vscode.Position; end: vscode.Position };
        const lines = [];
        return { start: range.start.character, end: range.end.character };
    };

    // `{{ .` — the typed dot must be inside the replace range of `.Values`.
    const dotList = completions('a: {{ .', 7);
    const valuesItem = dotList.items.find(i => i.label === '.Values') as vscode.CompletionItem;
    check('context path item exists after bare dot', valuesItem != null, JSON.stringify(dotList.items.map(i => i.label).slice(0, 5)));
    if (valuesItem) {
        const r = rangeOf(valuesItem);
        check('dot included in replace range', r.start === 6 && r.end === 7, JSON.stringify(r));
    }

    // `{{ .Va` — range covers `.Va` entirely.
    const partial = completions('a: {{ .Va', 9);
    const vaItem = partial.items.find(i => i.label === '.Values') as vscode.CompletionItem;
    if (vaItem) {
        const r = rangeOf(vaItem);
        check('partial token covered', r.start === 6 && r.end === 9, JSON.stringify(r));
    }

    // Root block snippet: typing `rel` at the root replaces it and expands
    // into `releases:` + first item (no doubling of the typed word).
    const rootList = completions('rel', 3);
    const block = rootList.items.find(i => i.label === 'releases (block)') as vscode.CompletionItem;
    check('root block item offered', block != null, JSON.stringify(rootList.items.map(i => i.label).slice(0, 8)));
    if (block) {
        const r = rangeOf(block);
        const snippet = block.insertText as { value: string };
        check('root block replaces typed word', r.start === 0 && r.end === 3, JSON.stringify(r));
        check('root block expands section', snippet.value.startsWith('releases:\n  - name: '), snippet.value);
    }

    // Inside `releases:` typing `- rel` expands the alias into item fields.
    const listText = 'releases:\n  - rel';
    const listList = completions(listText, listText.length);
    const item2 = listList.items.find(i => i.label === 'release (block)') as vscode.CompletionItem;
    check('list block item offered', item2 != null, JSON.stringify(listList.items.map(i => i.label).slice(0, 8)));
    if (item2) {
        const snippet = item2.insertText as { value: string };
        check('list block expands item fields', snippet.value.startsWith('name: ') && snippet.value.includes('\n    chart: '), snippet.value);
    }

    // Field completions replace only the typed key letters.
    const fieldText = 'releases:\n  - name: a\n    nam';
    const fieldList = completions(fieldText, fieldText.length);
    const namespace = fieldList.items.find(i => i.label === 'namespace') as vscode.CompletionItem;
    if (namespace) {
        const r = rangeOf(namespace);
        check('field item covers typed word only', r.end - r.start === 3, JSON.stringify(r));
    }
}
// Chart template files: chart context detection, built-in variable
// completion/hover, values.yaml-backed `.Values` completion, and
// diagnostics that skip Helmfile state checks inside charts.
{
    const { chartRootOf, isChartTemplateFile, chartTemplateContextFor, chartTemplateDetected, chartValuePreview, CHART_BUILTINS } = require('../src/chartContext') as typeof import('../src/chartContext');
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chartctx-'));
    fs.writeFileSync(path.join(root, 'Chart.yaml'), 'apiVersion: v2\nname: mychart\nversion: 0.1.0\n');
    fs.writeFileSync(path.join(root, 'values.yaml'), 'image:\n  repository: nginx\n  tag: latest\nreplicas: 3\n');
    fs.mkdirSync(path.join(root, 'templates'), { recursive: true });
    fs.mkdirSync(path.join(root, 'charts', 'subchart'), { recursive: true });
    const template = path.join(root, 'templates', 'deployment.yaml');
    fs.writeFileSync(template, 'apiVersion: apps/v1\n');
    fs.writeFileSync(path.join(root, 'values-no-chart.yaml'), 'a: 1\n');

    check('chartRootOf finds chart root', chartRootOf(template) === root, String(chartRootOf(template)));
    check('isChartTemplateFile accepts templates/', isChartTemplateFile(template), template);
    check('isChartTemplateFile rejects chart values.yaml', !isChartTemplateFile(path.join(root, 'values.yaml')));
    check('isChartTemplateFile rejects non-chart file', !isChartTemplateFile(path.join(os.tmpdir(), 'plain.yaml')));
    const ymlRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chartctx-'));
    fs.mkdirSync(path.join(ymlRoot, 'templates'), { recursive: true });
    fs.writeFileSync(path.join(ymlRoot, 'Chart.yml'), 'name: y\n');
    check('Chart.yml also marks a chart', isChartTemplateFile(path.join(ymlRoot, 'templates', 'x.yaml')), ymlRoot);

    let stamp = 1;
    const nextStamp = () => ++stamp;
    const context = chartTemplateContextFor(template, nextStamp());
    check('chart context resolves', context != null);
    if (context) {
        check('chart name from Chart.yaml', context.name === 'mychart', context.name);
        check('chart values tree parsed', context.valuesTree != null);
        check('subchart listed', context.subcharts.includes('subchart'), JSON.stringify(context.subcharts));
        check('chartValuePreview resolves scalar', chartValuePreview(context, 'image.repository') === 'nginx', String(chartValuePreview(context, 'image.repository')));
        check('chartValuePreview handles missing key', chartValuePreview(context, 'nope.nope') === null);
        check('chartValuePreview handles missing single key', chartValuePreview(context, 'nope') === null, String(chartValuePreview(context, 'nope')));
        check('chart builtin catalog has Chart.Name', CHART_BUILTINS.some(b => b.path === 'Chart.Name'));
    }
    check('no context for state file outside chart', chartTemplateContextFor(path.join(os.tmpdir(), 'helmfile.yaml'), nextStamp()) === null);

    // Helmfile state files inside a chart keep their state treatment.
    const stateInChart = path.join(root, 'templates', 'helmfile.yaml');
    fs.writeFileSync(stateInChart, 'releases: []\n');
    check('isChartTemplateFile rejects state file inside chart', !isChartTemplateFile(stateInChart), stateInChart);
    check('no chart context for state file inside chart', chartTemplateContextFor(stateInChart, nextStamp()) === null, stateInChart);

    // Completion inside a chart template document.
    const { HelmfileCompletionProvider } = require('../src/completion') as typeof import('../src/completion');
    const mkChartDoc = (text: string) => ({
        uri: vscode.Uri.file(template),
        getText: () => text,
        offsetAt: (pos: { line: number; character: number }) => {
            const lines = text.split('\n');
            let offset = 0;
            for (let i = 0; i < pos.line; i++) offset += (lines[i]?.length ?? 0) + 1;
            return offset + pos.character;
        },
        positionAt: (offset: number) => {
            const lines = text.split('\n');
            let line = 0, seen = 0;
            for (let i = 0; i < lines.length; i++) { seen += lines[i].length + 1; if (offset < seen) { line = i; break; } }
            const character = offset - lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0);
            return new vscode.Position(line, Math.max(0, character));
        },
    }) as never;
    const chartAt = (text: string, index: number) => {
        const doc = mkChartDoc(text);
        const lines = text.split('\n');
        let line = 0, seen = 0;
        for (let i = 0; i < lines.length; i++) { seen += lines[i].length + 1; if (index < seen) { line = i; break; } }
        const character = index - lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0);
        return new HelmfileCompletionProvider(() => 'default').provideCompletionItems(doc, new vscode.Position(line, character)) as vscode.CompletionList;
    };

    const rootList = chartAt('{{ .', 4);
    const rootLabels = rootList.items.map(i => String(i.label));
    check('chart root paths offered', ['.Values', '.Chart', '.Release'].every(p => rootLabels.includes(p)), JSON.stringify(rootLabels.slice(0, 10)));
    check('no state paths in chart actions', !rootLabels.includes('.Environment.Name'), JSON.stringify(rootLabels.slice(0, 14)));

    const valuesList = chartAt('{{ .Values.', 11);
    const valuesLabels = valuesList.items.map(i => String(i.label));
    check('chart values keys from values.yaml', valuesLabels.includes('image') && valuesLabels.includes('replicas'), JSON.stringify(valuesLabels));
    const repository = valuesList.items.find(i => i.label === 'image');
    check('chart values detail mentions chart default', repository != null && String(repository.detail).includes('mychart'), repository ? String(repository.detail) : 'missing');

    const nestedList = chartAt('{{ .Values.image.', 17);
    const nestedLabels = nestedList.items.map(i => String(i.label));
    check('nested chart values keys', nestedLabels.includes('repository') && nestedLabels.includes('tag'), JSON.stringify(nestedLabels));

    const chartList = chartAt('{{ .Chart.', 10);
    const chartLabels = chartList.items.map(i => String(i.label));
    check('.Chart subpaths offered', chartLabels.includes('Name') && chartLabels.includes('AppVersion'), JSON.stringify(chartLabels.slice(0, 8)));
    const kubeList = chartAt('{{ .Capabilities.KubeVersion.', 29);
    check('.Capabilities nested subpaths', kubeList.items.some(i => i.label === 'Version'), JSON.stringify(kubeList.items.map(i => i.label)));
    const subchartList = chartAt('{{ .Subcharts.', 14);
    check('subchart names offered', subchartList.items.some(i => i.label === 'subchart'), JSON.stringify(subchartList.items.map(i => i.label)));

    // Review regressions: builtin completion must complete the NEXT path
    // segment, not the leaf of whatever entry happens to match.
    const capList = chartAt('{{ .Capabilities.', 17);
    const capLabels = capList.items.map(i => String(i.label));
    check('.Capabilities offers KubeVersion', capLabels.includes('KubeVersion'), JSON.stringify(capLabels));
    check('.Capabilities offers no leaf segments', !capLabels.includes('Version'), JSON.stringify(capLabels));
    const partialList = chartAt('{{ .Chart.Nam', 13);
    check('partial builtin completes without trailing dot', partialList.items.some(i => i.label === 'Name'), JSON.stringify(partialList.items.map(i => i.label)));
    const exactList = chartAt('{{ .Chart.Name', 14);
    check('fully typed builtin offers nothing new', exactList.items.length === 0 && !exactList.items.some(i => String(i.label) === ''), JSON.stringify(exactList.items.map(i => i.label)));
    const dollarList = chartAt('{{ $.Values.image.', 18);
    check('$ root context completes chart values', dollarList.items.some(i => i.label === 'repository'), JSON.stringify(dollarList.items.map(i => i.label)));

    const keyList = chartAt('rep', 3);
    check('no state field completion in chart templates', keyList.items.length === 0, JSON.stringify(keyList.items.map(i => i.label)));

    // Hover inside a chart template document.
    const { HelmfileHoverProvider } = require('../src/hover') as typeof import('../src/hover');
    const { EnvironmentService } = require('../src/settings') as typeof import('../src/settings');
    const env = new EnvironmentService({ workspaceState: { get: () => 'default', update: async () => undefined } } as never);
    const hoverAt = (text: string, index: number) => {
        const doc = mkChartDoc(text);
        const lines = text.split('\n');
        let line = 0, seen = 0;
        for (let i = 0; i < lines.length; i++) { seen += lines[i].length + 1; if (index < seen) { line = i; break; } }
        const character = index - lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0);
        return new HelmfileHoverProvider(env).provideHover(doc, new vscode.Position(line, character)) as { contents: { value: string }[] } | null;
    };
    const hoverText = (hover: { contents: unknown } | null): string => {
        if (!hover) return 'null';
        const contents = Array.isArray(hover.contents) ? hover.contents : [hover.contents];
        return contents.map(c => (c && typeof c === 'object' && 'value' in c ? String((c as { value: string }).value) : String(c))).join('|');
    };
    const chartHover = hoverAt('{{ .Chart.Name }}', 8);
    check('.Chart.Name hover documents builtin', chartHover != null && hoverText(chartHover).includes('Name of the chart'), hoverText(chartHover));
    const valuesHover = hoverAt('{{ .Values.image.tag }}', 16);
    check('.Values hover shows chart default', valuesHover != null && hoverText(valuesHover).includes('latest'), hoverText(valuesHover));
    const functionHover = hoverAt('{{ toYaml .Values }}', 5);
    check('function hover still works in chart templates', functionHover != null && !hoverText(functionHover).includes('values.yaml'), hoverText(functionHover));

    // Diagnostics: chart templates skip state checks.
    const { HelmfileDiagnostics } = require('../src/inspection') as typeof import('../src/inspection');
    const diagnostics = new HelmfileDiagnostics(env);
    const captured: unknown[] = [];
    (diagnostics as unknown as { collection: { set: (uri: unknown, list: unknown[]) => void } }).collection = { set: (_uri, list) => captured.push(...list), delete: () => {}, clear: () => {}, dispose: () => {} };
    // State-only content that would flag missing files in a state file.
    const stateish = 'values:\n  - ./nope-missing.yaml\n';
    diagnostics.analyze({ uri: vscode.Uri.file(template), getText: () => stateish } as never);
    check('chart template skips state diagnostics', captured.length === 0, JSON.stringify(captured));
    captured.length = 0;
    const bad = '{{ .Values.x }\n';
    diagnostics.analyze({ uri: vscode.Uri.file(template), getText: () => bad } as never);
    check('chart template keeps template diagnostics', captured.length === 1, JSON.stringify(captured.map(d => (d as { message: string }).message)));

    // Go template fragments (.tpl / NOTES.txt) never get the YAML syntax check,
    // even when their bodies would mask to invalid YAML (e.g. `[ , ]`).
    captured.length = 0;
    const helperBody = [
        '{{- define "demo.idList" -}}',
        '{{- $ids := . | default list -}}',
        '{{- if not (kindIs "slice" $ids) -}}{{- $ids = list $ids -}}{{- end -}}',
        '[{{ range $i, $v := $ids }}{{ if $i }},{{ end }}{{ printf "%q" (toString $v) }}{{ end }}]',
        '{{- end -}}',
        '',
    ].join('\n');
    const helperFile = path.join(root, 'templates', '_probe_helpers.tpl');
    fs.writeFileSync(helperFile, helperBody);
    fs.writeFileSync(path.join(root, 'templates', '_probe_use.tpl'), '{{ include "demo.idList" (list "a") }}\n');
    const mockDoc = (file: string, text: string) => ({ uri: vscode.Uri.file(file), getText: () => text, positionAt: () => new vscode.Position(0, 0) }) as never;
    diagnostics.analyze(mockDoc(helperFile, helperBody));
    check('tpl helper body is not YAML-checked', captured.length === 0, JSON.stringify(captured.map(d => (d as { message: string }).message)));
    // Flow sequences built by template actions stay valid YAML after masking.
    captured.length = 0;
    const flowBody = 'args: [{{ range $i, $v := .Values.list }}{{ if $i }},{{ end }}{{ $v }}{{ end }}]\n';
    const flowFile = path.join(root, 'templates', '_probe_flow.yaml');
    fs.writeFileSync(flowFile, flowBody);
    diagnostics.analyze(mockDoc(flowFile, flowBody));
    check('flow sequence of template actions stays clean', captured.length === 0, JSON.stringify(captured.map(d => (d as { message: string }).message)));
    // Real YAML errors are still reported in .yaml templates, and block
    // actions still mask to blank lines.
    captured.length = 0;
    diagnostics.analyze(mockDoc(flowFile, '{{- if .Values.x }}\nkey: value\n{{- end }}\na: [unclosed\n'));
    check('yaml template still reports real yaml errors', captured.length > 0, JSON.stringify(captured.map(d => (d as { message: string }).message)));
    captured.length = 0;
    const blockOnly = '{{- if .Values.x }}\nkey: value\n{{- end }}\n';
    diagnostics.analyze(mockDoc(flowFile, blockOnly));
    check('block actions mask to blank lines', captured.length === 0, JSON.stringify(captured.map(d => (d as { message: string }).message)));

    // Duplicate keys: named diagnostic pointing at the second occurrence.
    // (mockDoc stubs positionAt at 0,0 — these checks need real offsets.)
    const offsetDoc = (file: string, body: string) => ({
        uri: vscode.Uri.file(file),
        getText: () => body,
        positionAt: (offset: number) => {
            const before = body.slice(0, offset);
            const line = (before.match(/\n/g) ?? []).length;
            return new vscode.Position(line, offset - (before.lastIndexOf('\n') + 1));
        },
    }) as never;
    captured.length = 0;
    const dupBody = [
        'image:',
        '  repository: "registry.example/devops/node-agent"',
        '  tag: {{ .Values | get "node_agent.image.tag" "0.0.1368" }}',
        '  repository: {{ .Values | get "node_agent.image.repository" "registry.example/devops/node-agent" }}',
    ].join('\n');
    diagnostics.analyze(offsetDoc(flowFile, dupBody));
    check(
        'duplicate map key named with first line',
        captured.length === 1 && (captured[0] as { message: string }).message === 'Duplicate map key "repository" — already set at line 2',
        JSON.stringify(captured.map(d => (d as { message: string }).message)),
    );
    const dupRange = (captured[0] as { range: { start: { line: number; character: number } } }).range;
    check('duplicate key range points at second occurrence', dupRange.start.line === 3 && dupRange.start.character === 2, JSON.stringify(dupRange));
    captured.length = 0;
    diagnostics.analyze(offsetDoc(flowFile, 'image:\n  repository: a\n  tag: {{ .Values.tag }}\n'));
    check('distinct keys stay clean', captured.length === 0, JSON.stringify(captured.map(d => (d as { message: string }).message)));

    // Glue colons between actions: `image: {{ .repo }}:{{ .tag }}` must not
    // read as `key: :` once masked.
    captured.length = 0;
    diagnostics.analyze(offsetDoc(flowFile, 'image: {{ .Values.repo }}:{{ .Values.tag }}\nname: "{{ .Values.repo }}:{{ .Values.tag }}"\n'));
    check('glue colon between actions stays clean', captured.length === 0, JSON.stringify(captured.map(d => (d as { message: string }).message)));

    // Half-templated scalars: the glue colon hugs only ONE action. A real
    // YAML separator ':' is always followed by a space or line end, so a
    // boundary-adjacent ':' is template glue and must be filled too.
    captured.length = 0;
    diagnostics.analyze(offsetDoc(flowFile, 'image: {{ .Values.repo }}:latest\n'));
    check('glue colon after action with literal suffix stays clean', captured.length === 0, JSON.stringify(captured.map(d => (d as { message: string }).message)));
    captured.length = 0;
    diagnostics.analyze(offsetDoc(flowFile, 'image: nginx:{{ .Values.tag }}\n'));
    check('glue colon before action with literal prefix stays clean', captured.length === 0, JSON.stringify(captured.map(d => (d as { message: string }).message)));
    captured.length = 0;
    diagnostics.analyze(offsetDoc(flowFile, 'image: {{ .Values.repo }}:{{ .Values.registry }}:latest\n'));
    check('multiple glue colons stay clean', captured.length === 0, JSON.stringify(captured.map(d => (d as { message: string }).message)));
    captured.length = 0;
    diagnostics.analyze(offsetDoc(flowFile, 'image: nginx:1.25\n'));
    check('plain scalar with colon stays clean', captured.length === 0, JSON.stringify(captured.map(d => (d as { message: string }).message)));
    captured.length = 0;
    diagnostics.analyze(offsetDoc(flowFile, '{{ .Values.key }}: value\n'));
    check('templated key line stays clean', captured.length === 0, JSON.stringify(captured.map(d => (d as { message: string }).message)));

    // Templated key with a BLOCK value: the colon sits at line end. This is
    // the `{{ range }}`-generated-keys pattern. A line-end colon is a real
    // separator, not template glue — eating it degraded the key into a stray
    // plain scalar and broke every nested line under it.
    captured.length = 0;
    diagnostics.analyze(offsetDoc(flowFile, [
        'environments:',
        '{{ $environments := (readFile "bases/environments.yaml" | fromYaml) }}',
        '{{ range $key, $env := (index $environments "environments") }}',
        '  {{ $key }}:',
        '    values:',
        '      - "environments/{{ $key }}/*.yaml.gotmpl"',
        '{{- end }}',
        '',
        'helmfiles:',
        '  - path: applications/infra.yaml.gotmpl',
        '',
        'missingFileHandler: Error',
    ].join('\n')));
    check('range-generated key with block value stays clean', captured.length === 0, JSON.stringify(captured.map(d => (d as { message: string }).message)));
    captured.length = 0;
    diagnostics.analyze(offsetDoc(flowFile, '{{ .Values.key }}:\n  nested: 1\n'));
    check('templated key with nested mapping stays clean', captured.length === 0, JSON.stringify(captured.map(d => (d as { message: string }).message)));
    captured.length = 0;
    diagnostics.analyze(offsetDoc(flowFile, 'parent:\n  {{ .Values.key }}:\n'));
    check('indented templated key with null value stays clean', captured.length === 0, JSON.stringify(captured.map(d => (d as { message: string }).message)));
    // Pin the masking itself: a line-end colon survives as a key, glue colons
    // are still filled.
    {
        const { TemplateScanner, fillMaskedTemplateKeys } = require('../src/templateScanner') as typeof import('../src/templateScanner');
        const lines = fillMaskedTemplateKeys(TemplateScanner.maskForYaml('  {{ $key }}:\n    a: b\n')).split('\n');
        check('line-end colon after action is kept as a templated key', /^x+:$/.test(lines[0]), JSON.stringify(lines[0]));
        const glued = TemplateScanner.maskForYaml('image: {{ .repo }}:{{ .tag }}\nimage: {{ .repo }}:latest\nimage: nginx:{{ .tag }}\n').split('\n').map(line => line.trim().replace(/ {2,}/g, ' '));
        check('glue colons are still filled', JSON.stringify(glued) === JSON.stringify(['image: x', 'image: xlatest', 'image: nginxx', '']), JSON.stringify(glued));
    }

    // Masking regressions. The masked projection must parse as YAML for
    // every template that renders to valid YAML: templated keys inside
    // sequence items, brackets inside plain scalars, multi-line flow
    // collections, block scalars whose content is templated.
    {
        const { TemplateScanner, fillMaskedTemplateKeys } = require('../src/templateScanner') as typeof import('../src/templateScanner');
        const analyze = (text: string) => {
            captured.length = 0;
            diagnostics.analyze(offsetDoc(flowFile, text));
            return JSON.stringify(captured.map(d => (d as { message: string }).message));
        };
        const clean = (name: string, text: string) => {
            const detail = analyze(text);
            check(name, detail === '[]', detail);
        };
        const reports = (name: string, text: string) => {
            const detail = analyze(text);
            check(name, detail !== '[]', fillMaskedTemplateKeys(TemplateScanner.maskForYaml(text)));
        };
        const maskIs = (name: string, text: string, expected: string) => {
            const actual = fillMaskedTemplateKeys(TemplateScanner.maskForYaml(text));
            check(name, actual === expected, JSON.stringify(actual));
        };

        // Templated keys in sequence items: `fillMaskedTemplateKeys` fills
        // right after the `- ` so nested lines line up with the key column.
        maskIs('sequence-item templated key is filled after the dash', '- -   {{ .k }}:', '- - xxxxxxxxxx:');
        maskIs('templated key at column 0 keeps its column', '{{ .k }}: |', 'xxxxxxxx: |');
        clean('sequence-item templated key with nested mapping', '- {{ .k }}:\n    a: 1\n');
        clean('sequence-item templated key with deeper nested mapping', '- {{ .k }}:\n      a: 1\n');
        clean('nested sequence-item templated key', '- -   {{ .k }}:\n      a: 1\n');
        clean('sequence-item templated key with templated value', '-   {{ .k }}: {{ .v }}\n');
        clean('sequence-item templated key with CRLF', '- {{ .k }}:\r\n    a: 1\r\n');
        clean('sequence-item templated key inside range', '{{- range .Values.items }}\n- {{ .name }}:\n    a: 1\n{{- end }}\n');

        // Brackets inside plain scalars must not open a flow collection:
        // the stray depth turned later block-level `{{- if }}` lines into
        // stray scalars.
        clean('stray [ in plain scalar then block action', 'desc: see docs[1\n{{- if .x }}\nfoo: 1\n{{- end }}\n');
        clean('stray { in plain scalar then block action', 'desc: a{b\n{{- if .x }}\nfoo: 1\n{{- end }}\n');
        clean('stray [ before an action in the same scalar', 'desc: a{b {{ .x }}\n{{- if .x }}\nfoo: 1\n{{- end }}\n');
        clean('scalar ending in [ then block action', 'desc: a[\n{{- if .x }}\nfoo: 1\n{{- end }}\n');
        clean('flow value then block action', 'a: [b, c]\n{{- if .x }}\nd: e\n{{- end }}\n');
        clean('multi-line flow then block action', 'a: [\n  b,\n]\n{{- if .x }}\nd: e\n{{- end }}\n');
        maskIs('bracket after an action value opens a flow', 'a: {{ .x }} [{{ .y }}]', 'a:          [xxxxxxxx]');

        // Multi-line flow collections: the closing `}` of one action must
        // not be re-read as closing the collection.
        maskIs('every action in a multi-line flow is filled', 'args: [\n  {{ a }},\n  {{ b }},\n]', 'args: [\n  xxxxxxx,\n  xxxxxxx,\n]');
        clean('multi-line flow with three actions', 'args: [\n  {{ a }},\n  {{ b }},\n  {{ c }},\n]\n');
        clean('nested multi-line flows', 'a: [\n  [{{ x }}, {{ y }}],\n  {{ z }},\n]\n');
        clean('single-line flow with templated keys', 'a: [{{ k1 }}: 1, {{ k2 }}: 2, {{ k3 }}: 3]\n');

        // Block scalars: an action-only content line must become content,
        // not a more-indented leading empty line.
        maskIs('action-only block scalar content is filled', 'script: |\n  {{ .x }}\n', 'script: |\n  xxxxxxxx\n');
        clean('block scalar with templated and literal content', 'script: |\n  {{ .Values.script }}\n  echo done\n');
        clean('block scalar with templated content only', 'script: |\n  {{ .Values.script }}\n');
        clean('strip block scalar with templated content', 'script: |-\n  {{ .x }}\n');
        clean('folded block scalar with templated content', 'script: >-\n  {{ .x }}\n');
        clean('block scalar with explicit indent indicator', 'script: |2\n  {{ .x }}\n');
        clean('block scalar header with comment', 'script: | # keep newlines\n  {{ .x }}\n');
        clean('block scalar in sequence item', '- |\n  {{ .x }}\n');
        clean('indented block scalar header', 'a:\n  b: |\n    {{ .x }}\n');
        clean('templated key with block scalar value', '{{ .k }}: |\n  {{ .x }}\n');
        clean('range-generated key with block scalar value', '{{ range .Values.x }}\n{{ .name }}: |\n  {{ .script }}\n{{ end }}\n');
        clean('conditional inside block scalar', 'script: |\n  {{- if .x }}\n  echo a\n  {{- end }}\n');
        clean('action mid-line inside block scalar', 'script: |\n  echo {{ .x }} done\n');
        clean('dedented sibling after block scalar', 'script: |\n  {{ .x }}\nfoo: 1\n');
        clean('trailing | in plain scalar is not a header', 'desc: a |\n  {{ .x }}\n');

        // True positives: a value ending in ':' renders to invalid YAML and
        // must still be reported; genuine indentation errors surface too.
        reports('value ending with a colon is reported', 'foo: {{ .x }}:');
        reports('value ending with a colon and space is reported', 'foo: {{ .x }}: ');
        clean('quoted value ending with a colon is clean', 'foo: "{{ .x }}:"');
        reports('genuine indentation error is reported', 'a: 1\n  b: 2\n');
    }

    // Left-trim markers (`{{- `) swallow the preceding newline, so the
    // action's line does not exist after rendering and must not be masked
    // as a blank line: inside a block scalar a blank line indented deeper
    // than the content is an error, and after a plain scalar it looks like
    // a continuation. Such actions are folded onto the previous line.
    {
        const { TemplateScanner, fillMaskedTemplateKeys } = require('../src/templateScanner') as typeof import('../src/templateScanner');
        const analyze = (text: string) => {
            captured.length = 0;
            diagnostics.analyze(offsetDoc(flowFile, text));
            return JSON.stringify(captured.map(d => (d as { message: string }).message));
        };
        const clean = (name: string, text: string) => {
            const detail = analyze(text);
            check(name, detail === '[]', detail);
        };
        const reports = (name: string, text: string) => {
            const detail = analyze(text);
            check(name, detail !== '[]', detail);
        };
        const maskIs = (name: string, text: string, expected: string) =>
            check(name, fillMaskedTemplateKeys(TemplateScanner.maskForYaml(text)) === expected, fillMaskedTemplateKeys(TemplateScanner.maskForYaml(text)));

        // Block scalars: a left-trimmed control action after the header must not
        // become a leading blank line that is more indented than the content.
        maskIs('left-trimmed action is folded onto the header line',
            'script: |\n{{- if .x }}\n  echo a\n{{- end }}\n',
            'script: |             \n  echo a           \n');
        clean('left-trimmed control actions around block scalar content',
            'script: |\n{{- if .x }}\n  echo a\n{{- end }}\n');
        clean('left-trimmed control actions with templated block scalar content',
            'script: |\n{{- if .x }}\n  {{ .y }}\n  echo a\n{{- end }}\n');
        clean('left-trimmed range around block scalar content',
            'script: |\n{{- range .Values.steps }}\n  {{ . }}\n{{- end }}\n');
        clean('left-trimmed if/else/end around block scalar content',
            'script: |\n{{- if .x }}\n  echo a\n{{- else }}\n  echo b\n{{- end }}\n');
        clean('left-trimmed actions at the content indentation',
            'script: |\n  {{- if .x }}\n  echo a\n  {{- end }}\n');
        clean('left-trimmed action after a blank line in a block scalar',
            'script: |\n\n{{- if .x }}\n  echo a\n{{- end }}\n');
        clean('left-trimmed actions with CRLF line endings',
            'script: |\r\n{{- if .x }}\r\n  echo a\r\n{{- end }}\r\n');
        clean('left-trimmed end action after content',
            'script: |\n  {{- if .x }}\n  echo a\n  {{- end }}\nother: 1\n');
        clean('left-trimmed action after a block scalar header comment',
            'script: | # keep\n{{- if .x }}\n  echo a\n{{- end }}\n');
        clean('nested left-trimmed actions around a block scalar',
            '{{- if .x }}\nscript: |\n  {{- if .y }}\n  echo a\n  {{- end }}\n{{- end }}\n');
        clean('range-generated key with left-trimmed block scalar content',
            '{{ range .Values.x }}\n{{ .name }}: |\n  {{- if .script }}\n  {{ .script }}\n  {{- end }}\n{{ end }}\n');
        clean('non-trimmed control actions inside a block scalar',
            'script: |\n  {{ if .x }}\n  echo a\n  {{ end }}\n');
        clean('left-trimmed output action after block scalar content',
            'script: |\n  echo {{- .x }}\n');

        // Block level: a folded action must not look like a continuation of
        // the previous plain scalar, mapping or comment.
        clean('mapping continues after a left-trimmed control action',
            'a: 1\n{{- if .x }}\nb: 2\n{{- end }}\nc: 3\n');
        clean('plain scalar then left-trimmed control action',
            'desc: foo\n{{- if .x }}\n  bar\n{{- end }}\n');
        clean('comment then left-trimmed control action',
            '# c\n{{- if .x }}\na: 1\n{{- end }}\n');
        clean('sequence items through a left-trimmed control action',
            'items:\n{{- if .x }}\n  - a\n  - b\n{{- end }}\n');
        clean('null key then left-trimmed control action then nested mapping',
            'key:\n{{- if .x }}\n  a: 1\n{{- end }}\n');
        clean('left-trimmed variable declaration',
            '{{- $x := .Values.x }}\na: 1\n');
        clean('left-trimmed variable assignment',
            '{{- $x := .a }}\n{{- $x = .Values.x }}\na: 1\n');
        clean('left-trimmed range variable declaration',
            '{{- $x, $y := range .Values.x }}\na: 1\n');
        clean('left-trimmed control action at file start',
            '{{- if .x }}\na: 1\n{{- end }}\n');
        clean('indented left-trimmed control action then sibling mapping',
            'a: 1\n  {{- if .x }}\nb: 2\n  {{- end }}\n');

        // Flow collections.
        clean('flow entries through a left-trimmed control action',
            'a: [\n  1,\n{{- if .x }}\n  2,\n{{- end }}\n]\n');
        clean('flow entry generated by a left-trimmed control action',
            'a: [\n{{- if .x }}\n  {{ .y }},\n{{- end }}\n]\n');
        clean('flow sequence joined by commas inside a range',
            'args: [{{ range $i, $v := .Values.list }}{{ if $i }},{{ end }}{{ $v }}{{ end }}]\n');
        clean('flow map with control actions',
            'a: {\n  {{ if .x }}\n  k: {{ .y }},\n  {{ end }}\n}\n');

        // The fold is a layout decision only: `|` in a plain scalar value
        // is still not a block scalar header.
        clean('plain scalar ending with a pipe then an action',
            'key: {{ .x }} |\n  {{ .y }}\n');
        clean('action content ending with a pipe then a deeper action',
            'key: |\n  {{ .x }} |\n    {{ .y }}\n');

        // Right-trim markers swallow the following newline, which equal-length
        // masking cannot express; the result is a genuine error either way.
        reports('right-trimmed control action inside a block scalar is reported',
            'script: |\n{{ if .x -}}\n  echo a\n{{ end }}\n');
        reports('left-trimmed control action glued to a mapping key is reported',
            'a:\n{{- if .x }}b: 1\n{{- end }}\n');
        reports('non-trimmed control action indented deeper than block scalar content is reported',
            'script: |\n    {{ if .x }}\n  echo a\n');
    }

    // The same key in two different conditional branches never coexists.
    captured.length = 0;
    diagnostics.analyze(offsetDoc(flowFile, [
        '{{- if .Values.preStop }}',
        'lifecycle:',
        '  preStop: exec',
        '{{- end }}',
        '{{- with .Values.lifecycle }}',
        'lifecycle:',
        '  preStop: httpGet',
        '{{- end }}',
    ].join('\n')));
    check('duplicate key across branches not flagged', captured.length === 0, JSON.stringify(captured.map(d => (d as { message: string }).message)));

    // $variable scoping: undefined uses and assignments to undeclared names.
    captured.length = 0;
    diagnostics.analyze(mockDoc(helperFile, '{{ if $missing }}x{{ end }}\n'));
    check('undefined variable flagged', captured.length === 1 && (captured[0] as { message: string }).message.includes('Undefined variable $missing'), JSON.stringify(captured.map(d => (d as { message: string }).message)));
    captured.length = 0;
    diagnostics.analyze(mockDoc(helperFile, '{{ range $i, $v := .Values.list }}{{ $v }}{{ end }}\n'));
    check('range variables resolve', captured.length === 0, JSON.stringify(captured.map(d => (d as { message: string }).message)));
    captured.length = 0;
    diagnostics.analyze(mockDoc(helperFile, '{{ $y = 1 }}\n'));
    check('assignment to undeclared variable flagged', captured.length === 1 && (captured[0] as { message: string }).message.includes('Assignment to undeclared'), JSON.stringify(captured.map(d => (d as { message: string }).message)));
    captured.length = 0;
    diagnostics.analyze(mockDoc(helperFile, '{{- define "demo.scope" -}}\n{{- $ids := . | default list -}}\n{{- if not (kindIs "slice" $ids) -}}{{- $ids = list $ids -}}{{- end -}}\n[{{ range $i, $v := $ids }}{{ if $i }},{{ end }}{{ printf "%q" (toString $v) }}{{ end }}]\n{{- end -}}\n'));
    check('idList helper passes scope check', captured.length === 0, JSON.stringify(captured.map(d => (d as { message: string }).message)));
    captured.length = 0;
    diagnostics.analyze(mockDoc(helperFile, '{{ $a := 1 }}{{ define "demo.fresh" }}{{ $a }}{{ end }}\n'));
    check('define bodies start a fresh scope', captured.length === 1 && (captured[0] as { message: string }).message.includes('Undefined variable $a'), JSON.stringify(captured.map(d => (d as { message: string }).message)));
    captured.length = 0;
    diagnostics.analyze(mockDoc(helperFile, '{{ if .a }}{{ $t := 1 }}{{ end }}{{ $t }}\n'));
    check('if blocks do not scope variables', captured.length === 0, JSON.stringify(captured.map(d => (d as { message: string }).message)));

    // Duplicate defines within the same chart (two probe files).
    const dupA = path.join(root, 'templates', '_probe_dup.tpl');
    const dupB = path.join(root, 'templates', '_probe_dup2.tpl');
    fs.writeFileSync(dupA, '{{- define "probe.dup" -}}first{{- end -}}\n');
    fs.writeFileSync(dupB, '{{- define "probe.dup" -}}second{{- end -}}\n');
    fs.writeFileSync(path.join(root, 'templates', '_probe_use.tpl'), '{{ include "probe.dup" . }}\n');
    captured.length = 0;
    diagnostics.analyze(mockDoc(dupB, fs.readFileSync(dupB, 'utf8')));
    const dupMessages = captured.map(d => (d as { message: string }).message).join('|');
    check('duplicate define across files flagged', captured.length === 1 && dupMessages.includes('Duplicate define "probe.dup"'), dupMessages);
    captured.length = 0;
    diagnostics.analyze(mockDoc(dupA, fs.readFileSync(dupA, 'utf8')));
    check('first define occurrence stays clean', captured.length === 0, JSON.stringify(captured.map(d => (d as { message: string }).message)));

    // ---- Extended chart fixtures: subchart, schema, defines, list values. ----
    fs.writeFileSync(path.join(root, 'values.yaml'), 'image:\n  repository: nginx\n  tag: latest\nreplicas: 3\nsubchart:\n  port: 9091\nlist:\n  - name: a\n    port: 1\n  - name: b\n    port: 2\n');
    fs.writeFileSync(path.join(root, 'values.schema.json'), JSON.stringify({
        properties: { image: { type: 'object', description: 'Container image of the app.', properties: { repository: { type: 'string' }, tag: { type: 'string' } }, additionalProperties: false } },
    }));
    fs.writeFileSync(path.join(root, 'charts', 'subchart', 'Chart.yaml'), 'name: subchart\nversion: 0.1.0\n');
    fs.writeFileSync(path.join(root, 'charts', 'subchart', 'values.yaml'), 'port: 8080\nmode: sub\n');
    const helpers = path.join(root, 'templates', '_helpers.tpl');
    fs.writeFileSync(helpers, '{{- define "mychart.name" -}}\n{{ .Chart.Name }}\n{{- end -}}\n{{- define "mychart.fullname" -}}\n{{ include "mychart.name" . }}-proxy\n{{- end -}}\n{{ define "unclosed.def" }}\nx');
    const overlay = fs.mkdtempSync(path.join(os.tmpdir(), 'chartmodel-'));
    fs.writeFileSync(path.join(overlay, 'helmfile.yaml'), [
        'releases:',
        '  - name: app',
        '    chart: ./charts/app',
        '    values:',
        '      - ./app-values.yaml',
        '      - port: 9090',
        '    set:',
        '      - name: replicas',
        '        value: 5',
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(overlay, 'app-values.yaml'), 'image:\n  tag: overlay-tag\ndep:\n  port: 5678\n');
    fs.mkdirSync(path.join(overlay, 'charts', 'app', 'templates'), { recursive: true });
    fs.writeFileSync(path.join(overlay, 'charts', 'app', 'Chart.yaml'), 'name: app\nversion: 0.1.0\n');
    fs.writeFileSync(path.join(overlay, 'charts', 'app', 'values.yaml'), 'image:\n  tag: default-tag\nreplicas: 1\nport: 80\ndep:\n  extra: from-parent-default\n');
    fs.writeFileSync(path.join(overlay, 'charts', 'app', 'templates', 'dep.yaml'), 'apiVersion: apps/v1\n');
    const overlayTemplate = path.join(overlay, 'charts', 'app', 'templates', 'dep.yaml');
    fs.mkdirSync(path.join(overlay, 'charts', 'app', 'charts', 'dep'), { recursive: true });
    fs.writeFileSync(path.join(overlay, 'charts', 'app', 'charts', 'dep', 'Chart.yaml'), 'name: dep\nversion: 0.1.0\n');
    fs.writeFileSync(path.join(overlay, 'charts', 'app', 'charts', 'dep', 'values.yaml'), 'port: 1234\nextra: default\n');

    // ---- chartModel: overlay precedence and sources. ----
    const { chartModelFor, subchartModel, iterationBaseModel } = require('../src/chartModel') as typeof import('../src/chartModel');
    const overlayContext = chartTemplateContextFor(overlayTemplate, nextStamp());
    check('overlay context resolves', overlayContext != null);
    if (overlayContext) {
        const model = chartModelFor(overlayContext, nextStamp(), 'default');
        const tag = model.valueAt(['image', 'tag']);
        check('overlay: values file overrides chart default', tag != null && tag.preview === 'overlay-tag', JSON.stringify(tag));
        check('overlay: values file is the source', tag != null && tag.source.includes('app-values.yaml'), tag ? tag.source : 'null');
        const port = model.valueAt(['port']);
        check('overlay: inline values apply', port != null && port.preview === '9090', JSON.stringify(port));
        const replicas = model.valueAt(['replicas']);
        check('overlay: set entry wins', replicas != null && replicas.preview === '5', JSON.stringify(replicas));
        check('overlay: set entry is the source', replicas != null && replicas.source === 'set: replicas', replicas ? replicas.source : 'null');
        const dep = subchartModel(overlayContext, 'dep', nextStamp(), 'default');
        const depPort = dep?.valueAt(['port']) ?? null;
        check('subchart: parent values file overrides dep default', depPort != null && depPort.preview === '5678' && depPort.source.includes('app-values.yaml'), JSON.stringify(depPort));
        const depExtra = dep?.valueAt(['extra']) ?? null;
        check('subchart: parent chart default overrides dep default', depExtra != null && depExtra.preview === 'from-parent-default' && depExtra.source === 'app values.yaml', JSON.stringify(depExtra));
        const stateText = fs.readFileSync(path.join(overlay, 'helmfile.yaml'), 'utf8');
        const replicasOrigin = model.originAt(['replicas']);
        check('origin: set entry points at the state file', replicasOrigin != null && replicasOrigin.file === path.join(overlay, 'helmfile.yaml') && stateText.slice(replicasOrigin.offset).startsWith('name: replicas'), JSON.stringify(replicasOrigin));
        const tagOrigin = model.originAt(['image', 'tag']);
        const tagText = tagOrigin ? fs.readFileSync(tagOrigin.file, 'utf8') : '';
        check('origin: values-file key points at its file', tagOrigin != null && tagOrigin.file === path.join(overlay, 'app-values.yaml') && tagText.slice(tagOrigin.offset).startsWith('tag:'), JSON.stringify(tagOrigin));
        const depOrigin = dep?.originAt(['extra']) ?? null;
        check('origin: threaded through parent overlay', depOrigin != null && depOrigin.file === path.join(overlay, 'charts', 'app', 'values.yaml'), JSON.stringify(depOrigin));
    }
    const freshContext = chartTemplateContextFor(template, nextStamp());
    check('fresh context for main chart', freshContext != null);
    if (freshContext) {
        const model = chartModelFor(freshContext, nextStamp(), 'default');
        const image = model.keysUnder([]).find(k => k.key === 'image');
        check('model: mapping key carries values.yaml source', image != null && image.source === 'mychart values.yaml', image ? image.source : 'null');
        check('model: preview of mapping is inline', image != null && image.preview === '{repository, tag}', image ? String(image.preview) : 'null');
        const sub = subchartModel(freshContext, 'subchart', nextStamp(), 'default');
        check('model: subchart resolves its values', sub != null && sub.valueAt(['mode'])?.preview === 'sub', JSON.stringify(sub?.valueAt(['mode'])));
        check('model: subchart missing chart is null', subchartModel(freshContext, 'nope', nextStamp(), 'default') === null);
        const subOverride = sub?.valueAt(['port']) ?? null;
        check('subchart: parent values.yaml overrides subchart default', subOverride != null && subOverride.preview === '9091' && subOverride.source === 'mychart values.yaml', JSON.stringify(subOverride));
        const base = iterationBaseModel('.Values.list', freshContext, nextStamp(), 'default');
        check('model: iteration base over chart values', base != null && base.segments.join('.') === 'list', base ? base.segments.join('.') : 'null');
        check('model: chart files exclude templates/', model.files.includes('values.yaml') && !model.files.includes('templates/deployment.yaml'), JSON.stringify(model.files));
        check('model: description from values.schema.json', model.schemaDescriptionAt(['image']) === 'Container image of the app.', String(model.schemaDescriptionAt(['image'])));
        check('model: schema rejects unknown key under strict parent', model.schemaRejects(['image', 'tg']) != null, String(model.schemaRejects(['image', 'tg'])));
        check('model: schema allows declared key', model.schemaRejects(['image', 'tag']) === null, String(model.schemaRejects(['image', 'tag'])));
        check('model: schema lenient when additionalProperties unset', model.schemaRejects(['undeclared', 'x']) === null, String(model.schemaRejects(['undeclared', 'x'])));
        const elementKeys = model.elementKeys(['list']).map(k => k.key);
        check('model: elementKeys of a list', elementKeys.includes('name') && elementKeys.includes('port'), JSON.stringify(elementKeys));
        check('model: iteration base rejects non-values path', iterationBaseModel('.Chart.Name', freshContext, nextStamp(), 'default') === null);
    }

    // ---- chartDefines: scanning and calls. ----
    const { scanDefines, chartDefinesFor, chartCallsFor, templateCallAt } = require('../src/chartDefines') as typeof import('../src/chartDefines');
    const scanned = scanDefines(fs.readFileSync(helpers, 'utf8'), helpers);
    check('defines: names scanned', scanned.map(d => d.name).includes('mychart.name') && scanned.map(d => d.name).includes('mychart.fullname'), JSON.stringify(scanned.map(d => d.name)));
    check('defines: unclosed define recorded to EOF', scanned.some(d => d.name === 'unclosed.def' && d.end === fs.readFileSync(helpers, 'utf8').length), JSON.stringify(scanned.map(d => [d.name, d.end])));
    check('defines: body captured', (scanned.find(d => d.name === 'mychart.name')?.body ?? '').includes('.Chart.Name'), scanned.find(d => d.name === 'mychart.name')?.body ?? '');
    if (freshContext) {
        const allDefines = chartDefinesFor(freshContext, nextStamp(), null);
        check('defines: cross-file collection includes helpers', allDefines.some(d => d.name === 'mychart.fullname'), JSON.stringify(allDefines.map(d => d.name)));
        const calls = chartCallsFor(freshContext, nextStamp(), null);
        check('defines: calls collected with file', calls.some(c => c.name === 'mychart.name' && c.file === helpers), JSON.stringify(calls));
        const callText = '{{ include "mychart.name" . }}';
        check('defines: templateCallAt finds name', templateCallAt(callText, 12)?.name === 'mychart.name', JSON.stringify(templateCallAt(callText, 12)));
        check('defines: templateCallAt outside name is null', templateCallAt(callText, 2) === null, JSON.stringify(templateCallAt(callText, 2)));
    }

    // ---- Completion: subcharts, files, defines, iteration, snippets. ----
    const subchartValuesList = chartAt('{{ .Subcharts.subchart.Values.', 30);
    check('.Subcharts.<name>.Values. completes effective subchart keys', subchartValuesList.items.some(i => i.label === 'port' && i.detail === 'mychart values.yaml') && subchartValuesList.items.some(i => i.label === 'mode' && i.detail === 'subchart values.yaml'), JSON.stringify(subchartValuesList.items.map(i => [i.label, i.detail])));
    const filesList = chartAt('{{ .Files.Get "', 15);
    const fileLabels = filesList.items.map(i => String(i.label));
    check('.Files.Get completes chart files', fileLabels.includes('values.yaml') && fileLabels.includes('Chart.yaml'), JSON.stringify(fileLabels));
    check('.Files.Get excludes templates/', !fileLabels.some(f => f.startsWith('templates/')), JSON.stringify(fileLabels));
    const defineList = chartAt('{{ include "', 12);
    const defineLabels = defineList.items.map(i => String(i.label));
    check('include completes define names', defineLabels.includes('mychart.name') && defineLabels.includes('mychart.fullname'), JSON.stringify(defineLabels));
    const includeDetail = defineList.items.find(i => i.label === 'mychart.name');
    check('include completion shows define body', includeDetail != null && String(includeDetail.detail).includes('_helpers.tpl'), includeDetail ? String(includeDetail.detail) : 'null');
    const rangeText = '{{ range .Values.list }}{{ .';
    const rangeList = chartAt(rangeText, rangeText.length);
    const rangeLabels = rangeList.items.map(i => String(i.label));
    check('range element keys complete relative paths', rangeLabels.includes('name') && rangeLabels.includes('port'), JSON.stringify(rangeLabels));
    check('range element completion skips state paths', !rangeLabels.includes('.Environment.Name'), JSON.stringify(rangeLabels));
    const withText = '{{ with .Values.image }}{{ .';
    const withList = chartAt(withText, withText.length);
    check('with scope completes map keys', withList.items.some(i => i.label === 'repository'), JSON.stringify(withList.items.map(i => i.label)));

    // ---- Iteration variables: bindings, completion, hover. ----
    const { variableBindings } = require('../src/chartIteration') as typeof import('../src/chartIteration');
    const bindText = '{{ range $i, $v := .Values.list }}{{ $v.port }}{{ end }}';
    const bindings = variableBindings(bindText, bindText.indexOf('$v.port') + 2);
    check('bindings: range destructuring visible inside block', bindings.length === 2 && bindings[0].name === '$i' && bindings[0].role === 'index' && bindings[1].name === '$v' && bindings[1].role === 'element' && bindings[1].path === '.Values.list', JSON.stringify(bindings));
    check('bindings: outside block none', variableBindings(bindText, 4).length === 0, JSON.stringify(variableBindings(bindText, 4)));
    const withBindText = '{{ with $img := .Values.image }}{{ $img }}{{ end }}';
    const withBindings = variableBindings(withBindText, withBindText.indexOf('$img }}') + 2);
    check('bindings: with declares value variable', withBindings.length === 1 && withBindings[0].role === 'value' && withBindings[0].path === '.Values.image', JSON.stringify(withBindings));
    const varFieldText = '{{ range $v := .Values.list }}{{ $v.';
    const varFieldList = chartAt(varFieldText, varFieldText.length);
    const varFieldLabels = varFieldList.items.map(i => String(i.label));
    check('$var. completes element keys', varFieldLabels.includes('name') && varFieldLabels.includes('port'), JSON.stringify(varFieldLabels));
    check('$var. skips state roots', !varFieldLabels.includes('.Values'), JSON.stringify(varFieldLabels));
    const nestedVarText = '{{ range $e := .Values.list }}{{ with $v := .Values.image }}{{ $v.';
    const nestedVarList = chartAt(nestedVarText, nestedVarText.length);
    check('innermost binding wins for $var', nestedVarList.items.some(i => i.label === 'repository') && !nestedVarList.items.some(i => i.label === 'name'), JSON.stringify(nestedVarList.items.map(i => i.label)));
    const varNameText = '{{ range $i, $v := .Values.list }}{{ $';
    const varNameList = chartAt(varNameText, varNameText.length);
    const varNameLabels = varNameList.items.map(i => String(i.label));
    check('$ completes declared variable names', varNameLabels.includes('$i') && varNameLabels.includes('$v'), JSON.stringify(varNameLabels));
    const varTypedText = '{{ range $i, $v := .Values.list }}{{ $v';
    const varTypedList = chartAt(varTypedText, varTypedText.length);
    const varTypedLabels = varTypedList.items.map(i => String(i.label));
    check('partial $v offers only the variable', varTypedLabels.includes('$v') && !varTypedLabels.includes('$i') && !varTypedLabels.includes('$.Values'), JSON.stringify(varTypedLabels));
    const snippetList = chartAt('{{ ran', 6);
    check('snippet skeleton offered', snippetList.items.some(i => i.kind === vscode.CompletionItemKind.Snippet && i.label === 'range'), JSON.stringify(snippetList.items.filter(i => i.kind === vscode.CompletionItemKind.Snippet).map(i => i.label)));

    // ---- Hover: defines, subchart values, iteration element, schema. ----
    const defineHover = hoverAt('{{ include "mychart.name" . }}', 12);
    check('include hover shows define body', defineHover != null && hoverText(defineHover).includes('named template') && hoverText(defineHover).includes('_helpers.tpl'), hoverText(defineHover));
    const subHover = hoverAt('{{ .Subcharts.subchart.Values.port }}', 31);
    check('subchart values hover resolves effective value', subHover != null && hoverText(subHover).includes('9091'), hoverText(subHover));
    const rangeHoverText = '{{ range .Values.list }}{{ .port }}{{ end }}';
    const rangeHover = hoverAt(rangeHoverText, 29);
    check('range element field hover', rangeHover != null && hoverText(rangeHover).includes('`range` element') && hoverText(rangeHover).includes('name'), hoverText(rangeHover));
    const schemaHover = hoverAt('{{ .Values.image }}', 11);
    check('schema description in values hover', schemaHover != null && hoverText(schemaHover).includes('Container image of the app.'), hoverText(schemaHover));
    const varHover = hoverAt('{{ range $v := .Values.list }}{{ $v }}{{ end }}', 33);
    check('$var hover shows the collection', varHover != null && hoverText(varHover).includes('element of') && hoverText(varHover).includes('list') && hoverText(varHover).includes('[{'), hoverText(varHover));
    const varFieldHover = hoverAt('{{ range $v := .Values.list }}{{ $v.name }}{{ end }}', 36);
    check('$var.field hover lists element keys', varFieldHover != null && hoverText(varFieldHover).includes('field of the range element') && hoverText(varFieldHover).includes('port'), hoverText(varFieldHover));
    const withVarHover = hoverAt('{{ with $img := .Values.image }}{{ $img.tag }}{{ end }}', 40);
    check('with $var.field hover resolves value', withVarHover != null && hoverText(withVarHover).includes('value of') && hoverText(withVarHover).includes('latest'), hoverText(withVarHover));

    // ---- Chart.yaml completion: dependencies. ----
    const { ChartYamlCompletionProvider } = require('../src/chartYaml') as typeof import('../src/chartYaml');
    const depDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chartyaml-'));
    fs.mkdirSync(path.join(depDir, 'charts', 'common'), { recursive: true });
    fs.writeFileSync(path.join(depDir, 'charts', 'common', 'Chart.yaml'), 'name: common\nversion: 1.2.3\n');
    fs.mkdirSync(path.join(depDir, 'charts', 'notachart'), { recursive: true });
    fs.writeFileSync(path.join(depDir, 'values.yaml'), 'common.enabled: true\nsidecar.enabled: false\n');
    fs.writeFileSync(path.join(depDir, 'helmfile.yaml'), 'repositories:\n  - name: team\n    url: https://charts.example.com\n');
    fs.writeFileSync(path.join(depDir, 'Chart.yaml'), 'apiVersion: v2\nname: app\n');
    fs.writeFileSync(path.join(depDir, 'Chart.yml'), 'apiVersion: v2\nname: app\n');
    const chartYamlComplete = (text: string, file: string): string[] => {
        const lines = text.split('\n');
        const line = lines.length - 1;
        const character = lines[lines.length - 1].length;
        const doc = {
            uri: vscode.Uri.file(file),
            getText: () => text,
            offsetAt: (pos: { line: number; character: number }) => {
                let offset = 0;
                for (let i = 0; i < pos.line; i++) offset += (lines[i]?.length ?? 0) + 1;
                return offset + pos.character;
            },
            lineAt: (index: number) => ({ text: lines[index] ?? '' }),
        } as never;
        const list = new ChartYamlCompletionProvider().provideCompletionItems(doc, new vscode.Position(line, character)) as vscode.CompletionList;
        return list.items.map(i => String(i.label));
    };
    const chartYaml = path.join(depDir, 'Chart.yaml');
    const depNames = chartYamlComplete('dependencies:\n  - name: co', chartYaml);
    check('Chart.yaml: dependency names from charts/', depNames.includes('common') && !depNames.includes('notachart'), JSON.stringify(depNames));
    const depVersion = chartYamlComplete('dependencies:\n  - name: common\n    version: ', chartYaml);
    check('Chart.yaml: dependency version from its Chart.yaml', depVersion.includes('1.2.3'), JSON.stringify(depVersion));
    const depRepository = chartYamlComplete('dependencies:\n  - name: common\n    repository: ', chartYaml);
    check('Chart.yaml: repository from helmfile declarations', depRepository.includes('https://charts.example.com'), JSON.stringify(depRepository));
    const depCondition = chartYamlComplete('dependencies:\n  - name: common\n    condition: ', chartYaml);
    check('Chart.yaml: condition keys offered', depCondition.includes('common.enabled') && depCondition.includes('sidecar.enabled'), JSON.stringify(depCondition));
    check('Chart.yaml: no completion outside dependencies', chartYamlComplete('name: co', chartYaml).length === 0, 'expected empty');
    check('Chart.yaml: unhandled dependency fields yield nothing', chartYamlComplete('dependencies:\n  - alias: ', chartYaml).length === 0, 'expected empty');
    const ymlNames = chartYamlComplete('dependencies:\n  - name: ', path.join(depDir, 'Chart.yml'));
    check('Chart.yaml: Chart.yml basename also served', ymlNames.includes('common'), JSON.stringify(ymlNames));

    // ---- Navigation: definition and references. ----
    const { HelmfileDefinitionProvider, chartTemplateReferences } = require('../src/references') as typeof import('../src/references');
    const definition = new HelmfileDefinitionProvider(env).provideDefinition(mkChartDoc('{{ include "mychart.name" . }}') as never, new vscode.Position(0, 12)) as { uri: { fsPath: string } } | null;
    check('include jumps to define', definition != null && definition.uri.fsPath.endsWith('_helpers.tpl'), definition ? definition.uri.fsPath : 'null');
    const originDef = new HelmfileDefinitionProvider(env).provideDefinition(mkChartDoc('{{ .Values.image.tag }}') as never, new vscode.Position(0, 11)) as { uri: { fsPath: string } } | null;
    check('values path jumps to its origin file', originDef != null && originDef.uri.fsPath.endsWith('values.yaml'), originDef ? originDef.uri.fsPath : 'null');
    if (freshContext) {
        const helperText = fs.readFileSync(helpers, 'utf8');
        const nameOffset = helperText.indexOf('"mychart.name"') + 1;
        const refs = chartTemplateReferences(helpers, helperText, nameOffset, freshContext);
        check('define references include declaration and calls', refs.length >= 2 && refs.some(r => r.uri.fsPath.endsWith('_helpers.tpl')), JSON.stringify(refs.map(r => r.uri.fsPath)));
        const overlayRefs = chartTemplateReferences(template, '{{ include "mychart.fullname" . }}', 12, freshContext);
        check('references on a call include other calls', overlayRefs.length === 2 && overlayRefs.some(r => r.uri.fsPath.endsWith('_helpers.tpl')) && overlayRefs.some(r => r.uri.fsPath.endsWith('deployment.yaml')), JSON.stringify(overlayRefs.map(r => r.uri.fsPath)));
    }

    // ---- Signature help. ----
    const { HelmfileSignatureHelpProvider } = require('../src/signatureHelp') as typeof import('../src/signatureHelp');
    const signature = new HelmfileSignatureHelpProvider();
    const sigDoc = (text: string, index: number) => {
        const doc = mkChartDoc(text);
        const lines = text.split('\n');
        let line = 0, seen = 0;
        for (let i = 0; i < lines.length; i++) { seen += lines[i].length + 1; if (index < seen) { line = i; break; } }
        const character = index - lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0);
        return signature.provideSignatureHelp(doc, new vscode.Position(line, character)) as { signatures: { label: string; parameters: unknown[] }[]; activeParameter: number } | null;
    };
    const includeText = '{{ include "mychart.name" ';
    const includeSig = sigDoc(includeText, includeText.length);
    check('signature help for include', includeSig != null && includeSig.signatures.length > 0 && String(includeSig.signatures[0].label).startsWith('include('), includeSig ? String(includeSig.signatures[0]?.label) : 'null');
    const printfText = '{{ printf "%s-%s" "a" ';
    const printfSig = sigDoc(printfText, printfText.length);
    check('signature help counts parameters', printfSig != null && printfSig.activeParameter === 2, printfSig ? String(printfSig.activeParameter) : 'null');
    const noSig = sigDoc('{{ .Values.image ', 16);
    check('no signature help outside calls', noSig === null, JSON.stringify(noSig));

    // ---- UX round 2: files hover, missing-define, quick fix, hints, outline, lens. ----
    const filesHover = hoverAt('{{ .Files.Get "values.yaml" }}', 15);
    check('.Files.Get hover shows file content', filesHover != null && hoverText(filesHover).includes('file under') && hoverText(filesHover).includes('nginx'), hoverText(filesHover));
    const globHover = hoverAt('{{ .Files.Glob "*.yaml" }}', 15);
    check('.Files.Glob hover lists matches', globHover != null && hoverText(globHover).includes('values.yaml'), hoverText(globHover));
    const missingFileHover = hoverAt('{{ .Files.Get "nope.yaml" }}', 15);
    check('.Files.Get hover flags missing path', missingFileHover != null && hoverText(missingFileHover).includes('not found'), hoverText(missingFileHover));

    captured.length = 0;
    diagnostics.analyze({ uri: vscode.Uri.file(template), getText: () => '{{ include "mychart.nothere" . }}' } as never);
    check('missing define warns', captured.length === 1 && String((captured[0] as { message: string }).message).includes('mychart.nothere'), JSON.stringify(captured.map(d => (d as { message: string }).message)));
    const defineDiagnostic = captured[0] as never;
    captured.length = 0;
    diagnostics.analyze({ uri: vscode.Uri.file(template), getText: () => '{{ include "mychart.name" . }}' } as never);
    check('defined include does not warn', captured.length === 0, JSON.stringify(captured.map(d => (d as { message: string }).message)));
    captured.length = 0;
    diagnostics.analyze({ uri: vscode.Uri.file(template), getText: () => '{{ include "mychart.nothere" . }}\n{{ include "mychart.nothere" . }}' } as never);
    check('missing define warns once per name', captured.length === 1, JSON.stringify(captured.map(d => (d as { message: string }).message)));

    // ---- UX round 3: schema unknown-key diagnostics and quick fix. ----
    captured.length = 0;
    diagnostics.analyze({ uri: vscode.Uri.file(template), getText: () => 'image: {{ .Values.image.tg }}\n' } as never);
    check('schema unknown key warns', captured.length === 1 && String((captured[0] as { message: string }).message).includes('values.schema.json'), JSON.stringify(captured.map(d => (d as { message: string }).message)));
    const schemaDiagnostic = captured[0] as never;
    captured.length = 0;
    diagnostics.analyze({ uri: vscode.Uri.file(template), getText: () => 'image: {{ .Values.image.tag }}\n' } as never);
    check('schema-declared key does not warn', captured.length === 0, JSON.stringify(captured.map(d => (d as { message: string }).message)));
    const schemaProvider = require('../src/codeActions') as typeof import('../src/codeActions');
    const schemaActions = new schemaProvider.HelmfileCodeActionProvider().provideCodeActions(
        mkChartDoc('image: {{ .Values.image.tg }}') as never,
        (schemaDiagnostic as { range: never }).range,
        { diagnostics: [schemaDiagnostic] } as never,
    ) as { title: string; edit?: { size: number } }[];
    check('schema quick fixes offered', schemaActions.length === 3
        && schemaActions.some(a => a.title === 'Declare "image.tg" in values.schema.json')
        && schemaActions.some(a => a.title === 'Add "image.tg" to values.yaml')
        && schemaActions.some(a => a.title === 'Extract to named template'), JSON.stringify(schemaActions.map(a => a.title)));
    const valuesAction = schemaActions.find(a => a.title === 'Add "image.tg" to values.yaml') as unknown as { edit?: { edits: Array<{ type: string; text: string }> } } | undefined;
    check('values addition inserts indented leaf', valuesAction?.edit?.edits?.length === 1 && valuesAction.edit.edits[0].type === 'insert' && valuesAction.edit.edits[0].text === '\n  tg: null', JSON.stringify(valuesAction?.edit?.edits));
    check('values addition walks existing parents', schemaProvider.buildValuesAdditionEdit(['image', 'deep', 'leaf'], path.join(root, 'values.yaml')) != null
        && schemaProvider.buildValuesAdditionEdit(['image', 'repository'], path.join(root, 'values.yaml')) === null
        && schemaProvider.buildValuesAdditionEdit(['image', 'tag', 'extra'], path.join(root, 'values.yaml')) === null,
    'chain walk behavior');
    check('schema addition edit builds for valid JSON', schemaProvider.buildSchemaAdditionEdit(['image', 'extra'], path.join(root, 'values.schema.json'), 'string') != null);
    check('schema addition edit rejects non-JSON file', schemaProvider.buildSchemaAdditionEdit(['a'], path.join(root, 'values.yaml'), 'string') === null);

    const { HelmfileCodeActionProvider } = require('../src/codeActions') as typeof import('../src/codeActions');
    const actions = new HelmfileCodeActionProvider().provideCodeActions(
        mkChartDoc('{{ include "mychart.nothere" . }}') as never,
        (defineDiagnostic as { range: never }).range,
        { diagnostics: [defineDiagnostic] } as never,
    ) as { title: string; isPreferred?: boolean }[];
    check('missing define quick fix offered', actions.some(a => a.title === 'Create define "mychart.nothere"' && a.isPreferred === true)
        && actions.some(a => a.title === 'Extract to named template'), JSON.stringify(actions.map(a => a.title)));

    const { HelmfileInlayHintsProvider } = require('../src/inlayHints') as typeof import('../src/inlayHints');
    const hintsProvider = new HelmfileInlayHintsProvider(env);
    const hintDoc = mkChartDoc('image: {{ .Values.image.tag }}\nreplicas: {{ $.Values.replicas }}\n');
    const hints = hintsProvider.provideInlayHints(hintDoc as never, { start: new vscode.Position(0, 0), end: new vscode.Position(2, 0) } as never) as { label: string; tooltip: unknown }[];
    check('inlay hint for .Values reference', hints.length === 2 && hints[0].label === '= latest', JSON.stringify(hints.map(h => h.label)));
    const hintTooltip = hints[0] && hints[0].tooltip as { value: string };
    check('inlay hint tooltip names source', hintTooltip != null && hintTooltip.value.includes('values.yaml'), hintTooltip ? hintTooltip.value : 'null');
    check('inlay hints respect range', hintsProvider.provideInlayHints(hintDoc as never, { start: new vscode.Position(0, 30), end: new vscode.Position(1, 0) } as never).length === 0);
    (vscode as unknown as { configOverrides: Record<string, unknown> }).configOverrides.chartValueHints = false;
    check('inlay hints setting disables provider', hintsProvider.provideInlayHints(hintDoc as never, { start: new vscode.Position(0, 0), end: new vscode.Position(2, 0) } as never).length === 0);
    (vscode as unknown as { configOverrides: Record<string, unknown> }).configOverrides.chartValueHints = true;
    const emptyDoc = mkChartDoc('deviceIDs: {{ include "demo.idList" .Values.deviceID }}\n');
    fs.writeFileSync(path.join(root, 'values.yaml'), fs.readFileSync(path.join(root, 'values.yaml'), 'utf8') + 'deviceID: ""\n');
    bumpContentVersion();
    const emptyHints = hintsProvider.provideInlayHints(emptyDoc as never, { start: new vscode.Position(0, 0), end: new vscode.Position(1, 0) } as never) as { label: string }[];
    check('empty-string value renders as quoted, not bare =', emptyHints.length === 1 && emptyHints[0].label === '= ""', JSON.stringify(emptyHints.map(h => h.label)));
    const shapesDoc = mkChartDoc('a: {{ .Values.emptyList }}\nb: {{ .Values.emptyMap }}\nc: {{ .Values.nulL }}\n');
    fs.writeFileSync(path.join(root, 'values.yaml'), fs.readFileSync(path.join(root, 'values.yaml'), 'utf8') + 'emptyList: []\nemptyMap: {}\nnulL:\n');
    bumpContentVersion();
    const shapeHints = hintsProvider.provideInlayHints(shapesDoc as never, { start: new vscode.Position(0, 0), end: new vscode.Position(3, 0) } as never) as { label: string }[];
    check('empty list and map previews stay literal', shapeHints.length === 3 && shapeHints[0].label === '= []' && shapeHints[1].label === '= {}' && shapeHints[2].label === '= ""', JSON.stringify(shapeHints.map(h => h.label)));

    const outlineText = [
        '{{- if .Values.enabled }}',
        'apiVersion: apps/v1',
        'kind: Deployment',
        'metadata:',
        '  name: {{ .Release.Name }}',
        'spec:',
        '  replicas: {{ .Values.replicas }}',
        '  template:',
        '    spec:',
        '      containers:',
        '        - ports:',
        '          - 80',
        '{{- end }}',
    ].join('\n');
    const outlineDoc = mkChartDoc(outlineText);
    (outlineDoc as { lineAt?: unknown }).lineAt = (line: number) => {
        const lines = outlineText.split('\n');
        const content = lines[Math.min(line, lines.length - 1)] ?? '';
        return { range: { start: new vscode.Position(line, 0), end: new vscode.Position(line, content.length) }, text: content };
    };
    const { HelmfileDocumentSymbolProvider } = require("../src/documentSymbol") as typeof import("../src/documentSymbol");
    const outlineProvider = new HelmfileDocumentSymbolProvider();
    const outline = outlineProvider.provideDocumentSymbols(outlineDoc as never) as { name: string; detail: string; children?: { name: string; children?: unknown }[] }[];
    const outlineNames: string[] = [];
    const walkSymbols = (symbols: { name: string; children?: unknown[] }[]): void => {
        for (const symbol of symbols) {
            outlineNames.push(symbol.name);
            walkSymbols((symbol.children ?? []) as { name: string; children?: unknown[] }[]);
        }
    };
    walkSymbols(outline);
    check('chart template outline shows YAML keys', outlineNames.includes('metadata') && outlineNames.includes('replicas'), JSON.stringify(outlineNames));
    check('outline hides state symbols in chart files', !outlineNames.includes('app'), JSON.stringify(outlineNames));
    const metadataSymbol = outline.find(s => s.name === 'metadata');
    check('outline nests children', metadataSymbol != null && Array.isArray(metadataSymbol.children) && metadataSymbol.children.some(c => c.name === 'name'), JSON.stringify(metadataSymbol && metadataSymbol.children));
    check('outline keeps defines after YAML keys', outlineProvider.provideDocumentSymbols(mkChartDoc(fs.readFileSync(helpers, 'utf8')) as never).some(s => s.detail === 'define'));

    const { HelmfileCodeLensProvider } = require('../src/codeLens') as typeof import('../src/codeLens');
    const lensDoc = mkChartDoc('apiVersion: apps/v1\n');
    (lensDoc as { lineAt?: unknown }).lineAt = () => ({ range: { start: new vscode.Position(0, 0), end: new vscode.Position(0, 17) } });
    const lenses = new HelmfileCodeLensProvider(env).provideCodeLenses(lensDoc as never) as { command?: { command: string; title: string } }[];
    check('render + lint code lenses on chart template', lenses.length === 2 && lenses[0].command?.command === 'helmfile.lintChart' && lenses[1].command?.command === 'helmfile.renderChartTemplate' && lenses[1].command.title.includes('mychart'), JSON.stringify(lenses.map(l => l.command && l.command.title)));

    // ---- Document symbols: define outline. ----
    const symbolsProvider = new HelmfileDocumentSymbolProvider();
    const helperSymbols = symbolsProvider.provideDocumentSymbols(mkChartDoc(fs.readFileSync(helpers, 'utf8')) as never) as { name: string; detail: string }[];
    check('outline shows defines', helperSymbols.some(s => s.name === 'mychart.name' && s.detail === 'define'), JSON.stringify(helperSymbols));

    // ---- Settings gate: helmfile.chartSupport=false. ----
    (vscode as unknown as { configOverrides: Record<string, unknown> }).configOverrides.chartSupport = false;
    const disabledRootList = chartAt('{{ .', 4);
    const disabledLabels = disabledRootList.items.map(i => String(i.label));
    check('chartSupport=false hides chart roots', !disabledLabels.includes('.Values'), JSON.stringify(disabledLabels));
    check('chartSupport=false hides state paths on chart files', !disabledLabels.includes('.Environment.Name'), JSON.stringify(disabledLabels));
    const disabledValuesList = chartAt('{{ .Values.image.', 18);
    check('chartSupport=false stops value completion', disabledValuesList.items.length === 0, JSON.stringify(disabledValuesList.items.map(i => i.label)));
    check('chartSupport=false keeps chart detection', chartTemplateDetected(template, nextStamp()), template);
    check('chartSupport=false disables chart context', chartTemplateContextFor(template, nextStamp()) === null, 'expected null');
    const disabledHover = hoverAt('{{ .Values.image.tag }}', 16);
    check('chartSupport=false keeps function hover only', disabledHover === null || !hoverText(disabledHover).includes('values.yaml'), hoverText(disabledHover));
    captured.length = 0;
    diagnostics.analyze({ uri: vscode.Uri.file(template), getText: () => stateish } as never);
    check('chartSupport=false still skips state diagnostics', captured.length === 0, JSON.stringify(captured));
    (vscode as unknown as { configOverrides: Record<string, unknown> }).configOverrides.chartSupport = true;
}

// ---------------------------------------------------------------- Chart.yaml dependency diagnostics
{
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chartdeps-'));
    fs.mkdirSync(path.join(root, 'charts'), { recursive: true });
    fs.mkdirSync(path.join(root, 'charts', 'vendored'));
    fs.writeFileSync(path.join(root, 'charts', 'vendored', 'Chart.yaml'), 'apiVersion: v2\nname: vendored\nversion: 1.0.0\n');
    fs.mkdirSync(path.join(root, 'charts', 'stale'));
    fs.writeFileSync(path.join(root, 'charts', 'stale', 'Chart.yaml'), 'apiVersion: v2\nname: stale\nversion: 1.2.3\n');
    fs.writeFileSync(path.join(root, 'charts', 'packed-0.1.0.tgz'), 'fake');
    fs.writeFileSync(path.join(root, 'charts', 'oldpacked-0.2.0.tgz'), 'fake');
    const manifest = [
        'apiVersion: v2',
        'name: host',
        'dependencies:',
        '  - name: missing',
        '  - name: remote',
        '    repository: https://charts.example.com',
        '  - name: vendored',
        '    version: 1.0.0',
        '  - name: stale',
        '    version: 2.0.0',
        '  - name: packed',
        '    version: 0.1.0',
        '  - name: oldpacked',
        '    version: 0.1.0',
    ].join('\n');
    const doc = {
        uri: vscode.Uri.file(path.join(root, 'Chart.yaml')),
        getText: () => manifest,
        positionAt: (offset: number) => {
            const before = manifest.slice(0, offset);
            const line = (before.match(/\n/g) ?? []).length;
            return new vscode.Position(line, offset - (before.lastIndexOf('\n') + 1));
        },
    } as never;
    const found: Array<{ message: string; severity: number }> = [];
    const sink = found as never;
    chartYamlDependencyDiagnostics(doc, sink);
    const messages = found.map(d => d.message);
    check('dep without repository or vendored copy errors', found.some(d => d.message.includes('"missing"') && d.severity === 0), JSON.stringify(messages));
    check('dep with repository but not vendored is a hint', found.some(d => d.message.includes('"remote"') && d.message.includes('helm dependency build') && d.severity === 2), JSON.stringify(messages));
    check('matching vendored version stays clean', !messages.some(m => m.includes('"vendored"')), JSON.stringify(messages));
    check('pinned version mismatch warns', found.some(d => d.message.includes('"stale"') && d.message.includes('2.0.0') && d.message.includes('1.2.3') && d.severity === 1), JSON.stringify(messages));
    check('archive with exact version stays clean', !messages.some(m => m.includes('"packed"')), JSON.stringify(messages));
    check('archive version mismatch warns', found.some(d => d.message.includes('"oldpacked"') && d.severity === 1), JSON.stringify(messages));

    // Dashed names must not loose-match another chart's archive, and `..` or
    // path-like names must not escape charts/.
    fs.writeFileSync(path.join(root, 'charts', 'prometheus-pushgateway-1.0.0.tgz'), 'fake');
    const dashedManifest = manifest + '\n  - name: prometheus\n    version: 2.0.0\n  - name: ..\n';
    const dashedDoc = { uri: doc.uri, getText: () => dashedManifest, positionAt: (offset: number) => {
        const before = dashedManifest.slice(0, offset);
        const line = (before.match(/\n/g) ?? []).length;
        return new vscode.Position(line, offset - (before.lastIndexOf('\n') + 1));
    } } as never;
    const dashed: Array<{ message: string; severity: number }> = [];
    chartYamlDependencyDiagnostics(dashedDoc, dashed as never);
    const dashedMessages = dashed.map(d => d.message);
    check('dashed sibling archive is not a vendored copy', dashed.some(d => d.message.includes('"prometheus"') && d.message.includes('no repository') && d.severity === 0), JSON.stringify(dashedMessages));
    check('dotdot dependency name is refused', dashed.some(d => d.message.includes('".."') && d.severity === 0), JSON.stringify(dashedMessages));
    check('templated dependency name is skipped', (() => { const skip: Array<{ message: string }> = []; chartYamlDependencyDiagnostics({ uri: doc.uri, getText: () => manifest + '\n  - name: {{ .Values.depName }}\n', positionAt: () => new vscode.Position(0, 0) } as never, skip as never); return !skip.some(d => d.message.includes('.Values.depName')); })(), 'templated entries must be skipped');

    const emptyDoc = { uri: vscode.Uri.file(path.join(root, 'Chart.yaml')), getText: () => 'apiVersion: v2\nname: host\n', positionAt: () => new vscode.Position(0, 0) } as never;
    const none: Array<{ message: string }> = [];
    chartYamlDependencyDiagnostics(emptyDoc, none as never);
    check('manifest without dependencies stays clean', none.length === 0, JSON.stringify(none.map(d => d.message)));

    // track() must route Chart.yaml (yaml language) into analysis
    const { HelmfileDiagnostics } = require('../src/inspection') as typeof import('../src/inspection');
    const { EnvironmentService } = require('../src/settings') as typeof import('../src/settings');
    const chartDiagnostics = new HelmfileDiagnostics(new EnvironmentService({ workspaceState: { get: () => 'default', update: async () => undefined } } as never));
    const routed: vscode.Diagnostic[] = [];
    (chartDiagnostics as unknown as { collection: { set: (_uri: unknown, list: vscode.Diagnostic[]) => void } }).collection = { set: (_u, list) => { routed.length = 0; routed.push(...list); } };
    chartDiagnostics.analyze(doc);
    check('analyze runs dependency diagnostics on Chart.yaml', routed.some(d => (d as { message: string }).message.includes('"missing"')), JSON.stringify(routed.map(d => (d as { message: string }).message)));
    eq(isChartManifestName('Chart.yaml'), true, 'Chart.yaml manifest name');
    eq(isChartManifestName('chart.yml'), true, 'Chart.yml manifest name');
    eq(isChartManifestName('values.yaml'), false, 'values file is not a manifest');
}


// ---------------------------------------------------------------- unused define diagnostics + delete quickfix
{
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unused-def-'));
    fs.mkdirSync(path.join(root, 'templates'));
    fs.writeFileSync(path.join(root, 'Chart.yaml'), 'apiVersion: v2\nname: demo\n');
    fs.writeFileSync(path.join(root, 'values.yaml'), 'image:\n  tag: latest\n');
    const tpl = path.join(root, 'templates', '_helpers.tpl');
    fs.writeFileSync(tpl, [
        '{{- define "demo.used" -}}used{{- end -}}',
        '{{- define "demo.orphan" -}}never{{- end -}}',
        '{{- define "demo.island" -}}{{ include "demo.orphan2" . }}{{- end -}}',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'templates', 'deployment.yaml'), 'note: {{ include "demo.used" . }}\n');
    const text = fs.readFileSync(tpl, 'utf8');
    const doc = { uri: vscode.Uri.file(tpl), getText: () => text, positionAt: () => new vscode.Position(0, 0) } as never;
    const capturedUnused: Array<{ message: string; range: unknown; severity: number }> = [];
    const { unusedDefineDiagnostics, unusedChartDefines } = require('../src/inspection') as typeof import('../src/inspection');
    const { chartTemplateContextFor: contextFor } = require('../src/chartContext') as typeof import('../src/chartContext');
    let unusedStamp = Date.now();
    const nextStamp = () => ++unusedStamp;
    unusedDefineDiagnostics(doc, contextFor(tpl, nextStamp()) ?? {} as never, capturedUnused as never);
    const messages = capturedUnused.map(d => d.message);
    check('unused define reported', capturedUnused.some(d => d.message === 'Define "demo.orphan" is never used in this chart tree'), JSON.stringify(messages));
    check('define used from deployment stays clean', !messages.some(m => m.includes('"demo.used"')), JSON.stringify(messages));
    check('dead island (only unused callers) reported', messages.some(m => m.includes('"demo.island"')), JSON.stringify(messages));
    const orphan = capturedUnused.find(d => d.message.includes('"demo.orphan"'));
    const payload = orphan ? unusedChartDefines.get(orphan as never) : null;
    check('unused payload spans the define block', payload != null && text.slice(payload.start).startsWith('{{- define "demo.orphan"') === true && text.slice(0, payload.end).endsWith('{{- end -}}') === true, JSON.stringify(payload));

    // library charts are exempt
    fs.writeFileSync(path.join(root, 'Chart.yaml'), 'apiVersion: v2\nname: demo\ntype: library\n');
    const libCaptured: Array<{ message: string }> = [];
    unusedDefineDiagnostics(doc, contextFor(tpl, nextStamp()) ?? {} as never, libCaptured as never);
    check('library chart defines exempt', libCaptured.length === 0, JSON.stringify(libCaptured.map(d => d.message)));

    // delete quickfix removes block + trailing newline
    fs.writeFileSync(path.join(root, 'Chart.yaml'), 'apiVersion: v2\nname: demo\n');
    const fresh: Array<{ message: string }> = [];
    unusedDefineDiagnostics(doc, contextFor(tpl, nextStamp()) ?? {} as never, fresh as never);
    const target = fresh.find(d => d.message.includes('"demo.orphan"')) as never as import('vscode').Diagnostic;
    const provider = new (require('../src/codeActions') as typeof import('../src/codeActions')).HelmfileCodeActionProvider();
    const targetRange = (target as unknown as { range: import('vscode').Range }).range;
    const removeAction = provider.provideCodeActions(doc, targetRange, { diagnostics: [target] } as never, {} as never);
    check('remove unused define quickfix offered', removeAction.some(a => a.title === 'Remove unused define "demo.orphan"'), JSON.stringify(removeAction.map(a => a.title)));
}


// ---------------------------------------------------------------- named templates across the chart tree
{
    // Helm compiles parent + subchart templates into one shared template
    // set: `include` reaches `define`s across the whole chart tree.
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'chart-tree-'));
    fs.mkdirSync(path.join(parent, 'templates'));
    fs.writeFileSync(path.join(parent, 'Chart.yaml'), 'apiVersion: v2\nname: parentchart\n');
    fs.writeFileSync(path.join(parent, 'values.yaml'), 'a: 1\n');
    const parentHelpers = path.join(parent, 'templates', '_helpers.tpl');
    fs.writeFileSync(parentHelpers, '{{- define "parent.helper" -}}P{{- end -}}\n');
    const parentCm = path.join(parent, 'templates', 'cm.yaml');
    fs.writeFileSync(parentCm, 'note: {{ include "sub.helper" . }}\n');
    const sub = path.join(parent, 'charts', 'sub');
    fs.mkdirSync(path.join(sub, 'templates'), { recursive: true });
    fs.writeFileSync(path.join(sub, 'Chart.yaml'), 'apiVersion: v2\nname: subchart\n');
    fs.writeFileSync(path.join(sub, 'values.yaml'), 'b: 2\n');
    const subHelpers = path.join(sub, 'templates', '_helpers.tpl');
    fs.writeFileSync(subHelpers, '{{- define "sub.helper" -}}S{{- end -}}\n');
    const subCm = path.join(sub, 'templates', 'cm.yaml');
    fs.writeFileSync(subCm, 'note: {{ include "parent.helper" . }}\n');

    const { chartTreeRoots, chartTreeDefinesFor, chartTreeCallsFor } = require('../src/chartDefines') as typeof import('../src/chartDefines');
    const { chartTemplateContextFor: contextFor } = require('../src/chartContext') as typeof import('../src/chartContext');
    let treeStamp = Date.now();
    const nextTreeStamp = () => ++treeStamp;

    const subRoots = chartTreeRoots(sub).map(root => root.dir);
    check('subchart sees itself and the parent chart', subRoots[0] === sub && subRoots.includes(parent), JSON.stringify(subRoots));
    check('parent chart sees its subchart', chartTreeRoots(parent).some(root => root.dir === sub), JSON.stringify(chartTreeRoots(parent).map(root => root.dir)));
    const subCmText = fs.readFileSync(subCm, 'utf8');
    const subContext = contextFor(subCm, nextTreeStamp())!;
    const treeDefineNames = chartTreeDefinesFor(subContext, nextTreeStamp()).map(d => d.name);
    check('subchart tree defines include parent define', treeDefineNames.includes('parent.helper') && treeDefineNames.includes('sub.helper'), JSON.stringify(treeDefineNames));
    check('tree calls span both charts', chartTreeCallsFor(subContext, nextTreeStamp()).some(c => c.name === 'sub.helper'), 'no sub.helper call found');

    // No missing-define warnings for cross-chart includes, either direction.
    const { HelmfileDiagnostics } = require('../src/inspection') as typeof import('../src/inspection');
    const { EnvironmentService } = require('../src/settings') as typeof import('../src/settings');
    const diagnostics = new HelmfileDiagnostics(new EnvironmentService({ workspaceState: { get: () => 'default', update: async () => undefined } } as never));
    const capturedTree: Array<{ message: string }> = [];
    (diagnostics as unknown as { collection: { set: (_u: unknown, list: unknown[]) => void } }).collection = { set: (_u, list) => { capturedTree.length = 0; capturedTree.push(...(list as { message: string }[])); } };
    const docOf = (file: string, text: string) => ({
        uri: vscode.Uri.file(file),
        getText: () => text,
        positionAt: (offset: number) => {
            const lines = text.split('\n');
            let line = 0, seen = 0;
            for (let i = 0; i < lines.length; i++) { seen += lines[i].length + 1; if (offset < seen) { line = i; break; } }
            return new vscode.Position(line, Math.max(0, offset - lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0)));
        },
    }) as never;
    diagnostics.analyze(docOf(subCm, subCmText));
    check('subchart include of parent define stays clean', capturedTree.length === 0, JSON.stringify(capturedTree.map(d => d.message)));
    const parentCmText = fs.readFileSync(parentCm, 'utf8');
    diagnostics.analyze(docOf(parentCm, parentCmText));
    check('parent include of subchart define stays clean', capturedTree.length === 0, JSON.stringify(capturedTree.map(d => d.message)));

    // A parent define used only from the subchart is not unused.
    const parentHelpersText = fs.readFileSync(parentHelpers, 'utf8');
    diagnostics.analyze(docOf(parentHelpers, parentHelpersText));
    check('parent define used only from subchart not unused', !capturedTree.some(d => d.message.includes('never used')), JSON.stringify(capturedTree.map(d => d.message)));

    // Go-to-definition and references cross chart boundaries.
    const { chartTemplateDefinitionAt, chartTemplateReferenceSpans, chartTemplateRenameEdits } = require('../src/referenceEngine') as typeof import('../src/referenceEngine');
    const subOffset = subCmText.indexOf('parent.helper');
    const origin = chartTemplateDefinitionAt(subCm, subCmText, subOffset, subContext, 'default');
    check('definition of parent define jumps into parent helpers', origin != null && origin.file === parentHelpers, JSON.stringify(origin));
    const refs = chartTemplateReferenceSpans(subCm, subCmText, subOffset, subContext, { read: (file: string) => fs.readFileSync(file, 'utf8') });
    check('references of parent define include both charts',
        refs.some(r => r.file === parentHelpers) && refs.some(r => r.file === subCm) && refs.length === 2,
        JSON.stringify(refs));
    const renameEdits = chartTemplateRenameEdits(subCm, subCmText, subOffset, 'parent.renamed', subContext, { read: (file: string) => fs.readFileSync(file, 'utf8') });
    check('rename retargets parent define and subchart call',
        renameEdits != null && renameEdits.some(e => e.file === parentHelpers) && renameEdits.some(e => e.file === subCm && e.newText === 'parent.renamed'),
        JSON.stringify(renameEdits));

    // include "" completion inside the subchart offers parent defines.
    const { HelmfileCompletionProvider } = require('../src/completion') as typeof import('../src/completion');
    const includeText = 'note: {{ include "p';
    const includeDoc = {
        uri: vscode.Uri.file(subCm),
        getText: () => includeText,
        offsetAt: (pos: { line: number; character: number }) => pos.line === 0 ? pos.character : includeText.length,
        positionAt: (offset: number) => new vscode.Position(0, offset),
    } as never;
    const includeItems = new HelmfileCompletionProvider(() => 'default').provideCompletionItems(includeDoc, new vscode.Position(0, includeText.length)) as vscode.CompletionList;
    const includeLabels = includeItems.items.map(i => String(i.label));
    check('subchart include completion offers parent defines', includeLabels.includes('parent.helper'), JSON.stringify(includeLabels));
}


// ---------------------------------------------------------------- rename define (F2)
{
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-def-'));
    fs.mkdirSync(path.join(root, 'templates'));
    fs.writeFileSync(path.join(root, 'Chart.yaml'), 'apiVersion: v2\nname: demo\n');
    fs.writeFileSync(path.join(root, 'values.yaml'), 'name: x\n');
    const helpers = path.join(root, 'templates', '_helpers.tpl');
    const helpersText = '{{- define "demo.name" -}}{{ .Chart.Name }}{{- end -}}\n';
    fs.writeFileSync(helpers, helpersText);
    const deployment = path.join(root, 'templates', 'deployment.yaml');
    const deployText = 'name: {{ include "demo.name" . }}\nlabel: {{ include "demo.name" . }}\n';
    fs.writeFileSync(deployment, deployText);
    const { HelmfileRenameProvider } = require('../src/references') as typeof import('../src/references');
    const { EnvironmentService } = require('../src/settings') as typeof import('../src/settings');
    const provider = new HelmfileRenameProvider();
    const posIn = (text: string, needle: string) => {
        const index = text.indexOf(needle) + Math.floor(needle.length / 2);
        const lines = text.split('\n');
        let line = 0, seen = 0;
        for (let i = 0; i < lines.length; i++) { seen += lines[i].length + 1; if (index < seen) { line = i; break; } }
        return new vscode.Position(line, index - lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0));
    };
    const docOf = (file: string, text: string) => ({
        uri: vscode.Uri.file(file),
        getText: () => text,
        offsetAt: (p: { line: number; character: number }) => {
            const lines = text.split('\n');
            let offset = 0;
            for (let i = 0; i < p.line; i++) offset += (lines[i]?.length ?? 0) + 1;
            return offset + p.character;
        },
    }) as never;

    const usageRange = provider.prepareRename(docOf(deployment, deployText), posIn(deployText, '"demo.name"'));
    check('prepareRename on include literal', usageRange != null, JSON.stringify(usageRange));
    const declRange = provider.prepareRename(docOf(helpers, helpersText), posIn(helpersText, '"demo.name"'));
    check('prepareRename on define declaration', declRange != null, JSON.stringify(declRange));
    const plainRange = provider.prepareRename(docOf(deployment, deployText), posIn(deployText, 'label'));
    check('prepareRename outside template names is null', plainRange === null, JSON.stringify(plainRange));

    const edit = provider.provideRenameEdits(docOf(deployment, deployText), posIn(deployText, '"demo.name"'), 'demo.full');
    const entries = (edit as unknown as { edits: Array<{ type: string; text: string; uri: { fsPath: string } }> } | null)?.edits ?? [];
    check('rename rewrites declaration and both usages', entries.length === 3 && entries.every(e => e.type === 'replace' && e.text === 'demo.full'), JSON.stringify(entries.map(e => `${path.basename(e.uri.fsPath)}:${e.text}`)));
    check('rename edits span helpers + deployment', new Set(entries.map(e => path.basename(e.uri.fsPath))).size === 2, JSON.stringify(entries.map(e => path.basename(e.uri.fsPath))));
    check('rename rejects quote in name', provider.provideRenameEdits(docOf(deployment, deployText), posIn(deployText, '"demo.name"'), 'bad"name') === null, 'quote rejected');
    check('rename rejects empty name', provider.provideRenameEdits(docOf(deployment, deployText), posIn(deployText, '"demo.name"'), '   ') === null, 'empty rejected');
}


// ---------------------------------------------------------------- extract to define
{
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'extract-def-'));
    fs.mkdirSync(path.join(root, 'templates'));
    fs.writeFileSync(path.join(root, 'Chart.yaml'), 'apiVersion: v2\nname: demo\n');
    fs.writeFileSync(path.join(root, 'values.yaml'), 'tag: latest\n');
    const deployment = path.join(root, 'templates', 'deployment.yaml');
    const text = 'image: nginx:{{ .Values.tag }}\n';
    fs.writeFileSync(deployment, text);
    const { HelmfileCodeActionProvider, buildExtractEdit } = require('../src/codeActions') as typeof import('../src/codeActions');
    const doc = {
        uri: vscode.Uri.file(deployment),
        getText: () => text,
        offsetAt: (p: { line: number; character: number }) => p.line === 0 ? p.character : text.length,
        positionAt: (o: number) => new vscode.Position(0, o),
    } as never;
    const provider = new HelmfileCodeActionProvider();
    const selected = provider.provideCodeActions(doc, new vscode.Range(0, 13, 0, 31), { diagnostics: [] } as never) as { title: string; kind?: { value: string } }[];
    check('extract action offered on selection', selected.some(a => a.title === 'Extract to named template'), JSON.stringify(selected.map(a => a.title)));
    const none = provider.provideCodeActions(doc, new vscode.Range(0, 5, 0, 5), { diagnostics: [] } as never) as { title: string }[];
    check('extract action needs non-empty selection', !none.some(a => a.title === 'Extract to named template'), JSON.stringify(none.map(a => a.title)));

    const edit = buildExtractEdit(text, { start: 13, end: 30 }, 'demo.image', vscode.Uri.file(deployment)) as unknown as { edits: Array<{ type: string; text: string }> } | null;
    check('extract edit replaces selection and appends define', edit != null && edit.edits.length === 2
        && edit.edits.some(e => e.type === 'replace' && e.text === '{{ include "demo.image" . }}')
        && edit.edits.some(e => e.type === 'insert' && e.text === '{{- define "demo.image" -}}\n{{ .Values.tag }}\n{{- end -}}\n'),
    JSON.stringify(edit?.edits));
    eq(buildExtractEdit('   ', { start: 0, end: 3 }, 'x', vscode.Uri.file(deployment)), null, 'extract rejects whitespace-only selection');
}

// Route B engine extraction: engines are editor-neutral and callable without vscode.
{
    for (const engine of ['language.ts', 'valuePath.ts', 'hoverEngine.ts', 'completionEngine.ts', 'functionCatalog.ts', 'inspectionEngine.ts', 'referenceEngine.ts', 'codeActionEngine.ts', 'signatureEngine.ts', 'selectionEngine.ts', 'foldingEngine.ts', 'symbolEngine.ts', 'inlayEngine.ts', 'lensEngine.ts', 'contextualCompletion.ts', 'lintEngine.ts', 'chartArchive.ts', 'chartArchivePath.ts']) {
        const source = fs.readFileSync(path.join(__dirname, '..', 'src', engine), 'utf8');
        check(`engine ${engine} stays editor-neutral`, !/from 'vscode'/.test(source), 'imports vscode');
    }

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-smoke-'));
    fs.writeFileSync(path.join(root, 'Chart.yaml'), 'apiVersion: v2\nname: smk\nversion: 0.1.0\n');
    fs.writeFileSync(path.join(root, 'values.yaml'), 'tag: v1\n');
    fs.mkdirSync(path.join(root, 'templates'), { recursive: true });
    const file = path.join(root, 'templates', 'deployment.yaml');
    fs.writeFileSync(file, '');
    fs.writeFileSync(file, '{{ .Chart.Name }}');

    const { computeActionCompletions } = require('../src/completionEngine') as typeof import('../src/completionEngine');
    const fnItems = computeActionCompletions(file, '{{ toY', 7, 'default', { envVars: () => [], stateModel: () => null });
    check('engine completes template functions', fnItems.some(c => c.label === 'toYaml' && c.kind === 'function'), JSON.stringify(fnItems.slice(0, 3)));
    const pathItems = computeActionCompletions(file, '{{ .Values.', 11, 'default', { envVars: () => [], stateModel: () => null });
    check('engine completes chart values', pathItems.some(c => c.label === 'tag'), JSON.stringify(pathItems));

    const { computeHover } = require('../src/hoverEngine') as typeof import('../src/hoverEngine');
    const hover = computeHover(file, '{{ .Chart.Name }}', 9, 'default', { allDefinitions: () => [], evaluate: () => null });
    check('engine hovers chart builtins', hover != null && hover.markdown.includes('Name of the chart'), hover?.markdown.slice(0, 80) ?? 'null');
}

// ---------------------------------------------------------------- lint engine
{
    const { parseLintOutput, chartRootsFor } = require('../src/lintEngine') as typeof import('../src/lintEngine');
    const { chartLenses, computeStateLenses } = require('../src/lensEngine') as typeof import('../src/lensEngine');
    const { buildCommand, commandProblem } = require('../src/execution') as typeof import('../src/execution');
    const roots = new Map([['app', '/ws/charts/app'], ['web', '/ws/charts/web']]);

    // Full helmfile run: one clean chart, one failing chart, then helmfile's
    // failure dump repeating the child output.
    const stdout = ['==> Linting ../charts/web', '==> Linting ../charts/app', '[ERROR] templates/: app/templates/bad.yaml:6:8', '  executing "app/templates/bad.yaml" at <include "nope" .>:', '    error calling include:', 'template: no template "nope" associated with template "gotpl"', '', '[ERROR] templates/: parse error at (app/templates/unclosed.yaml:3): unexpected EOF', '', 'Error: 1 chart(s) linted, 1 chart(s) failed', 'in ./helmfile.yaml: command "helm" exited with non-zero status: 1', 'Failed with 1 errors:', 'Error 1: command exited with non-zero status', '  PATH:', '    /usr/local/bin/helm', '  COMBINED OUTPUT:', '    ==> Linting ../charts/app', '    [ERROR] templates/: app/templates/bad.yaml:6:8', '      executing "app/templates/bad.yaml" at <include "nope" .>:', '        error calling include:', '    template: no template "nope" associated with template "gotpl"'].join('\n');
    const stderr = ['Building dependency release=app, chart=../charts/app', 'Linting release=app, chart=../charts/app', '==> Linting ../charts/web', '[INFO] Chart.yaml: icon is recommended', '[INFO] values.yaml: file does not exist', 'Linting release=web, chart=../charts/web'].join('\n');
    const report = parseLintOutput(stdout, stderr, roots);
    eq(report.findings.length, 4, `dedupes the failure dump and keeps each finding once (${JSON.stringify(report.findings.map(f => f.message))})`);
    eq(report.summary, '1 chart(s) linted, 1 chart(s) failed', 'summary');
    eq(report.errors, 2, 'error count');
    eq(report.warnings, 0, 'warning count');
    const bad = report.findings.find(f => f.file === path.join('/ws/charts/app/templates', 'bad.yaml'));
    check('template finding resolves file, line and column', bad?.line === 6 && bad?.column === 8, JSON.stringify(bad));
    eq(bad?.message, 'template: no template "nope" associated with template "gotpl"', 'headline is the root cause (last backtrace line)');
    eq(bad?.detail.length, 3, 'backtrace kept as detail');
    const parseError = report.findings.find(f => f.message === 'parse error: unexpected EOF');
    check('parse error form resolves file and line', parseError?.file === path.join('/ws/charts/app/templates', 'unclosed.yaml') && parseError?.line === 3, JSON.stringify(parseError));
    const icon = report.findings.find(f => f.message === 'icon is recommended');
    check('chart-level finding maps to the chart being linted', icon?.file === path.join('/ws/charts/web', 'Chart.yaml') && icon?.severity === 'info', JSON.stringify(icon));
    check('unresolvable chart keeps the finding without a file', parseLintOutput('[ERROR] templates/: other/templates/x.yaml:1:1', '', roots).findings[0]?.file === null, 'no root for chart → null file');

    // `helm lint <dir>` directly: no `Linting release=` lines, path as typed.
    const direct = parseLintOutput('==> Linting /ws/charts/app\n[INFO] Chart.yaml: icon is recommended\n[WARNING] values.yaml: unused key\n\n1 chart(s) linted, 0 chart(s) failed', '', new Map([['app', '/ws/charts/app']]));
    eq(direct.findings.length, 2, 'helm direct findings');
    eq(direct.findings[1]?.file, path.join('/ws/charts/app', 'values.yaml'), 'helm direct file');
    eq(direct.findings[1]?.severity, 'warning', 'warning severity');
    eq(direct.summary, '1 chart(s) linted, 0 chart(s) failed', 'helm direct summary has no `Error:` prefix');
    eq(parseLintOutput('', '', roots).findings.length, 0, 'empty output');

    // helmfile v1.7.1 failure dump as captured from a real run: `Error 1:`
    // alone on its line, `EXIT STATUS` without a colon, the chart count only
    // inside the STDERR section, the template backtrace repeated at the end.
    const dump = ['Building dependency release=app, chart=../charts/app', 'Linting release=app, chart=../charts/app', 'Failed with 1 errors:', '', 'Error 1:', '  command "/usr/local/bin/helm" exited with non-zero status:', '  ', '  PATH:', '    /usr/local/bin/helm', '  ARGS:', '    2: ../charts/app (13 bytes)', '  ERROR:', '    exit status 1', '  EXIT STATUS', '    1', '  STDERR:', '    Error: 1 chart(s) linted, 1 chart(s) failed', '  COMBINED OUTPUT:', '    ==> Linting ../charts/app', '    [INFO] Chart.yaml: icon is recommended', '    [ERROR] templates/: app/templates/bad.yaml:6:8', '      executing "app/templates/bad.yaml" at <include "nope" .>:', '        error calling include:', '    template: no template "nope" associated with template "gotpl"', '    Error: 1 chart(s) linted, 1 chart(s) failed', ''].join('\n');
    const dumped = parseLintOutput('==> Linting ../charts/app\n[INFO] Chart.yaml: icon is recommended\n[ERROR] templates/: app/templates/bad.yaml:6:8', dump, roots);
    eq(dumped.findings.length, 2, `dump repeats nothing (${JSON.stringify(dumped.findings.map(f => f.message))})`);
    eq(dumped.summary, '1 chart(s) linted, 1 chart(s) failed', 'summary read from the STDERR section');

    // Chart roots come from literal `chart:` entries of releases.
    const lintRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-roots-'));
    fs.mkdirSync(path.join(lintRoot, 'charts', 'app'), { recursive: true });
    fs.mkdirSync(path.join(lintRoot, 'charts', 'web'), { recursive: true });
    fs.writeFileSync(path.join(lintRoot, 'helmfile.yaml'), ['releases:', '  - name: a', '    chart: ./charts/app', '  - name: w', '    chart: ./charts/web/', '  - name: t', '    chart: ./charts/{{ .Env.NAME }}', '  - name: r', '    chart: ingress-nginx', '  - name: g', '    chart: oci://ghcr.io/x/y', '  - name: missing', '    chart: ./charts/nope', 'templates:', '  - name: not-a-release', '    chart: ./charts/app'].join('\n'));
    const lintTree = parseTree(fs.readFileSync(path.join(lintRoot, 'helmfile.yaml'), 'utf8'));
    const found = chartRootsFor(lintRoot, lintTree, dir => fs.existsSync(dir) && fs.statSync(dir).isDirectory());
    eq([...found.keys()].sort().join(','), 'app,web', `only literal local directories (${[...found.keys()].join(',')})`);
    eq(found.get('web'), path.join(lintRoot, 'charts', 'web'), 'trailing slash normalised');
    fs.rmSync(lintRoot, { recursive: true, force: true });

    // Command construction mirrors template: `--no-color lint` after the
    // global flags, release required unless the whole state is linted.
    const lintCommand = buildCommand({ file: '/ws/helmfile.yaml', release: 'app', namespace: '', environment: 'default', operation: 'lint' });
    eq(lintCommand.args.join(' '), '--file /ws/helmfile.yaml --environment default --selector name=app --interactive=false --no-color lint', 'lint command line');
    eq(commandProblem({ file: '/ws/helmfile.yaml', release: '', namespace: 'ns', environment: 'default', operation: 'lint' }), 'The whole state cannot be scoped to a namespace', 'lint namespace guard');
    eq(commandProblem({ file: '/ws/helmfile.yaml', release: '', namespace: '', environment: 'default', operation: 'lint' }), null, 'whole-state lint is valid');

    // Lenses: one Lint action per release (always shown, non-mutating) and
    // lint before render on chart files.
    const lintLenses = computeStateLenses(readSource(STATE)!, 'default', false);
    check('state lenses include lint per release', lintLenses.filter(l => l.command === 'helmfile.lintRelease').length === lintLenses.filter(l => l.command === 'helmfile.templateRelease').length, JSON.stringify(lintLenses.map(l => l.command)));
    eq(chartLenses('app').map(l => l.command).join(','), 'helmfile.lintChart,helmfile.renderChartTemplate', 'chart lens order');
    check('lint chart lens is editor-neutral', chartLenses('app')[0]?.title.includes('helm lint app') === true, chartLenses('app')[0]?.title);
}

// Packaged subcharts (charts/<name>-<version>.tgz) are read in-memory: their
// templates join the chart tree, their values back .Subcharts.<name>.Values.
{
    const { openChartArchive, archiveChartName } = require('../src/chartArchive') as typeof import('../src/chartArchive');
    const { archiveEntryLabel, isArchiveEntry } = require('../src/chartArchivePath') as typeof import('../src/chartArchivePath');
    const defines = require('../src/chartDefines') as typeof import('../src/chartDefines');
    const { chartModelFor, subchartModel } = require('../src/chartModel') as typeof import('../src/chartModel');
    const contexts = require('../src/chartContext') as typeof import('../src/chartContext');
    const { bumpContentVersion } = require('../src/values');

    eq(archiveChartName('sidecar-0.1.0.tgz'), 'sidecar', 'archive name strips the version');
    eq(archiveChartName('prometheus-pushgateway-1.2.3.tgz'), 'prometheus-pushgateway', 'dashed chart names keep their prefix');
    eq(archiveChartName('plain.tgz'), null, 'archive without a version suffix has no chart name');
    eq(isArchiveEntry('/x/charts/sidecar-0.1.0.tgz::templates/_helpers.tpl'), true, 'archive entry paths are recognized');
    eq(archiveEntryLabel('/x/charts/sidecar-0.1.0.tgz::templates/_helpers.tpl'), 'sidecar-0.1.0.tgz › templates/_helpers.tpl', 'archive entry label');

    // A parent chart whose ONLY copy of `sidecar` is the packaged archive.
    const packedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'packed-chart-'));
    const sidecarSrc = fs.mkdtempSync(path.join(os.tmpdir(), 'packed-src-'));
    fs.writeFileSync(path.join(sidecarSrc, 'Chart.yaml'), 'apiVersion: v2\nname: sidecar\nversion: 0.1.0\n');
    fs.writeFileSync(path.join(sidecarSrc, 'values.yaml'), 'port: 9090\n');
    fs.mkdirSync(path.join(sidecarSrc, 'templates'));
    fs.writeFileSync(path.join(sidecarSrc, 'templates', '_helpers.tpl'), '{{- define "sidecar.packed" -}}packed-helper{{- end -}}\n');
    fs.writeFileSync(path.join(sidecarSrc, 'templates', 'cm.yaml'), 'note: {{ include "sidecar.packed" . }}\n');
    const tarball = path.join(packedRoot, 'sidecar-0.1.0.tgz');
    execFileSync('tar', ['-czf', tarball, '-C', sidecarSrc, '.'], { stdio: 'ignore' });
    fs.mkdirSync(path.join(packedRoot, 'charts'));
    fs.renameSync(tarball, path.join(packedRoot, 'charts', 'sidecar-0.1.0.tgz'));
    fs.writeFileSync(path.join(packedRoot, 'Chart.yaml'), 'apiVersion: v2\nname: packed\nversion: 0.1.0\n');
    fs.writeFileSync(path.join(packedRoot, 'values.yaml'), 'sidecar:\n  port: 9091\n');
    fs.mkdirSync(path.join(packedRoot, 'templates'));
    const parentTemplate = path.join(packedRoot, 'templates', 'deployment.yaml');
    fs.writeFileSync(parentTemplate, 'note: {{ include "sidecar.packed" . }}\n');

    const archive = openChartArchive(path.join(packedRoot, 'charts', 'sidecar-0.1.0.tgz'));
    check('archive lists the packaged entries', archive != null && ['Chart.yaml', 'values.yaml', 'templates/_helpers.tpl', 'templates/cm.yaml'].every(entry => archive.entries.includes(entry)), JSON.stringify(archive?.entries));
    eq(archive?.read('values.yaml') ?? null, 'port: 9090\n', 'archive reads an entry');
    eq(archive != null && archive.read('missing.yaml') === null, true, 'archive missing entry is null');
    eq(openChartArchive(path.join(packedRoot, 'values.yaml')), null, 'non-archive file is rejected');

    const roots = defines.chartTreeRoots(packedRoot);
    check('chart tree includes the packaged subchart', roots.some(root => root.archive !== null && root.dir.endsWith('sidecar-0.1.0.tgz')), JSON.stringify(roots.map(root => root.dir)));
    const context = contexts.chartTemplateContextFor(parentTemplate, 1) as { root: string; subcharts: readonly string[] };
    check('context names the packaged subchart without its version', context != null && context.subcharts.includes('sidecar'), JSON.stringify(context?.subcharts));
    const treeDefines = defines.chartTreeDefinesFor(context, 1, { file: parentTemplate, text: 'note: {{ include "sidecar.packed" . }}\n' });
    check('defines of the packaged subchart join the chart tree', treeDefines.some(define => define.name === 'sidecar.packed' && isArchiveEntry(define.file)), JSON.stringify(treeDefines.map(define => define.name)));
    const refs = require('../src/referenceEngine') as typeof import('../src/referenceEngine');
    const parentText = 'note: {{ include "sidecar.packed" . }}\n';
    const dep: Pick<refs.ReferenceDeps, 'read'> = { read: file => (file === parentTemplate ? parentText : undefined) };
    const packedDefinition = refs.chartTemplateDefinitionAt(parentTemplate, parentText, parentText.indexOf('sidecar.packed'), context as unknown as import('../src/chartContext').ChartTemplateContext, 'default');
    eq(packedDefinition, null, 'a packaged define is not offered as a definition target');
    const spans = refs.chartTemplateReferenceSpans(parentTemplate, parentText, parentText.indexOf('sidecar.packed'), context as unknown as import('../src/chartContext').ChartTemplateContext, dep);
    check('references list the packaged declare and call sites', spans.length === 3 && spans.every(span => !span.file.includes('cm.yaml') || span.file.includes('.tgz::')), JSON.stringify(spans)); // parent template + packaged _helpers.tpl + packaged cm.yaml

    const { computeActionCompletions } = require('../src/completionEngine') as typeof import('../src/completionEngine');
    const includeItems = computeActionCompletions(parentTemplate, '{{ include "sidecar.', 20, 'default', { envVars: () => [], stateModel: () => null });
    check('include completion offers the packaged define', includeItems.some(c => c.label === 'sidecar.packed'), JSON.stringify(includeItems.map(c => c.label)));
    const subItems = computeActionCompletions(parentTemplate, '{{ .Subcharts.sidecar.Values.', 31, 'default', { envVars: () => [], stateModel: () => null });
    check('packaged subchart values complete', subItems.some(c => c.label === 'port'), JSON.stringify(subItems.map(c => c.label)));
    const model = subchartModel(context as unknown as import('../src/chartContext').ChartTemplateContext, 'sidecar', 1, 'default');
    check('parent chart defaults override the packaged subchart values', model?.valueAt(['port'])?.preview === '9091', JSON.stringify(model?.valueAt(['port'])));
    eq(model?.valueAt(['missing']) ?? null, null, 'packaged subchart missing key');

    const { computeHover } = require('../src/hoverEngine') as typeof import('../src/hoverEngine');
    const packedHover = computeHover(parentTemplate, 'note: {{ include "sidecar.packed" . }}\n', 'note: {{ include "'.length + 7, 'default', { allDefinitions: () => [], evaluate: () => null });
    check('hover names the packaged declare file', packedHover != null && packedHover.markdown.includes('sidecar-0.1.0.tgz › templates/_helpers.tpl'), packedHover?.markdown.slice(0, 120) ?? 'null');

    const { HelmfileDiagnostics } = require('../src/inspection') as typeof import('../src/inspection');
    const capturedPacked: unknown[] = [];
    const diagPacked = new HelmfileDiagnostics();
    (diagPacked as unknown as { collection: { set: (uri: unknown, items: unknown[]) => void } }).collection = { set: (_uri: unknown, items: unknown[]) => { capturedPacked.length = 0; capturedPacked.push(...items); }, delete: () => undefined };
    diagPacked.analyze({ uri: vscode.Uri.file(parentTemplate), languageId: 'helmfile', getText: () => fs.readFileSync(parentTemplate, 'utf8'), positionAt: () => new vscode.Position(0, 0) });
    check('include of a packaged define is not reported missing', capturedPacked.length === 0, JSON.stringify(capturedPacked.map(d => (d as { message: string }).message)));
    void bumpContentVersion;
}

console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures === 0 ? 0 : 1);
