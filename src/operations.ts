/**
 * Interactive release operations: port of HelmfileReleaseDialog,
 * HelmfileReleaseAction, HelmfileTemplateRun, HelmfileDiffRun and
 * HelmfileApplyReview (diff-first apply with a one-shot approval).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import { EnvironmentService, mutatingCommandsEnabled, settings } from './settings';
import { chartFileOf, chartTemplateContextFor } from './chartContext';
import { contentStamp, environmentNames, isHelmfileName, readSource } from './values';
import { detectProject, projectFor } from './project';
import {
    buildCommand,
    channel,
    commandProblem,
    confirmProtected,
    disposeChannel,
    isProtectedEnvironment,
    protectionProblem,
    reportRunFailure,
    runHelmfile,
    type BuiltCommand,
    type HelmfileCommandSpec,
    type HelmfileOperationKind,
    type RunResult,
} from './execution';
import { OutputViewer, disposeOutputProvider, parseDiffOutput, parseTemplateOutput, diffPartial } from './outputs';
import { declarationAt, literal } from './releaseTarget';
import { chartRootsFor, parseLintOutput, type LintFinding, type LintReport } from './lintEngine';

const OPERATION_LABELS: Record<HelmfileOperationKind, string> = {
    template: 'Template',
    diff: 'Diff',
    apply: 'Apply',
    destroy: 'Destroy',
    lint: 'Lint',
};

const execFileAsync = promisify(execFile);
const templateViewer = new OutputViewer('template');
const diffViewer = new OutputViewer('diff');
let lintDiagnostics: vscode.DiagnosticCollection | undefined;

/** Diagnostics from the last lint run (source `helmfile-lint`, replaced on every run). */
function lintCollection(): vscode.DiagnosticCollection {
    if (!lintDiagnostics) lintDiagnostics = vscode.languages.createDiagnosticCollection('helmfile-lint');
    return lintDiagnostics;
}

const LINT_SEVERITY: Record<LintFinding['severity'], vscode.DiagnosticSeverity> = {
    error: vscode.DiagnosticSeverity.Error,
    warning: vscode.DiagnosticSeverity.Warning,
    info: vscode.DiagnosticSeverity.Information,
};

/**
 * Publish lint findings to Problems. Findings that name a file become
 * diagnostics; the rest are only logged. Returns a one-line summary.
 */
export function publishLintReport(report: LintReport, scope: string): string {
    const collection = lintCollection();
    collection.clear();
    const byFile = new Map<string, vscode.Diagnostic[]>();
    let unplaced = 0;
    for (const finding of report.findings) {
        const lines = [finding.message, ...finding.detail];
        if (!finding.file) {
            unplaced++;
            channel().appendLine(`[helm lint] ${lines.join(' ')}`);
            continue;
        }
        const range = new vscode.Range(Math.max(0, (finding.line ?? 1) - 1), Math.max(0, (finding.column ?? 1) - 1), Math.max(0, (finding.line ?? 1) - 1), Number.MAX_SAFE_INTEGER);
        const diagnostic = new vscode.Diagnostic(range, `helm lint: ${lines.join('\n')}`, LINT_SEVERITY[finding.severity]);
        diagnostic.source = 'helmfile-lint';
        diagnostic.code = 'helm lint';
        const uri = vscode.Uri.file(finding.file);
        byFile.set(uri.toString(), [...(byFile.get(uri.toString()) ?? []), diagnostic]);
    }
    for (const [key, diagnostics] of byFile) collection.set(vscode.Uri.parse(key), diagnostics);
    const counts = `${report.errors} error${report.errors === 1 ? '' : 's'}, ${report.warnings} warning${report.warnings === 1 ? '' : 's'}`;
    return `${scope}: ${report.summary ?? counts}${unplaced ? ` (${unplaced} not placed in a file; see Helmfile output)` : ''}`;
}

/** True (after warning the user) when a mutating operation is blocked by settings. */
async function mutatingBlocked(operation: HelmfileOperationKind): Promise<boolean> {
    if (operation !== 'apply' && operation !== 'destroy') return false;
    if (mutatingCommandsEnabled()) return false;
    const choice = await vscode.window.showWarningMessage(
        `Helmfile: ${OPERATION_LABELS[operation]} changes the cluster and is disabled by default. Enable "helmfile.enableMutatingCommands" in settings to use it.`,
        'Open Settings',
    );
    if (choice === 'Open Settings') void vscode.commands.executeCommand('workbench.action.openSettings', 'helmfile.enableMutatingCommands');
    return true;
}

/** Render the chart owning `uri`'s document with `helm template` and show the manifests. */
export async function renderChartTemplate(uri: vscode.Uri): Promise<void> {
    const chart = chartTemplateContextFor(chartFileOf(uri), contentStamp());
    if (!chart) return;
    await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Helmfile: rendering chart '${chart.name}'…` },
        async () => {
            try {
                const { stdout } = await execFileAsync(settings().helmExecutable, ['template', chart.name, chart.root], {
                    timeout: 30_000,
                    maxBuffer: 20 * 1024 * 1024,
                });
                const doc = await vscode.workspace.openTextDocument({ content: stdout, language: 'yaml' });
                await vscode.window.showTextDocument(doc, { preview: true, viewColumn: vscode.ViewColumn.Beside });
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                channel().appendLine(`helm template ${chart.name} failed: ${message}`);
                void vscode.window.showErrorMessage(`Helmfile: helm template failed: ${message.slice(0, 300)}`);
            }
        },
    );
}

/** Run `helm lint` on the chart owning `uri`'s document and publish the findings. */
export async function lintChart(uri: vscode.Uri): Promise<void> {
    const chart = chartTemplateContextFor(chartFileOf(uri), contentStamp());
    if (!chart) return;
    await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Helmfile: linting chart '${chart.name}'…` },
        async () => {
            let stdout = '';
            let stderr = '';
            try {
                // No `--no-color`: `helm lint` has no such flag (helmfile does), and
                // execFile has no TTY, so helm never emits colour codes here.
                ({ stdout, stderr } = await execFileAsync(settings().helmExecutable, ['lint', chart.root], { timeout: 60_000, maxBuffer: 20 * 1024 * 1024 }));
            } catch (error) {
                const failed = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; killed?: boolean };
                // helm exits 1 when a chart fails to lint: the output is the
                // report, not a crash. Spawn failures (ENOENT) have no stdout.
                if (typeof failed.stdout !== 'string' || failed.stdout.trim().length === 0) {
                    const message = failed.killed ? 'timed out' : failed.message;
                    channel().appendLine(`helm lint ${chart.root} failed: ${message}`);
                    void vscode.window.showErrorMessage(`Helmfile: helm lint failed: ${message.slice(0, 300)}`);
                    return;
                }
                stdout = failed.stdout;
                stderr = failed.stderr ?? '';
            }
            channel().appendLine(`$ helm lint ${chart.root}`);
            const report = parseLintOutput(stdout, stderr, new Map([[chart.name, chart.root]]));
            report.findings.forEach(finding => channel().appendLine(`[helm lint] [${finding.severity}] ${finding.file ?? chart.root}: ${[finding.message, ...finding.detail].join(' ')}`));
            const summary = publishLintReport(report, `Lint chart '${chart.name}'`);
            if (report.errors > 0) void vscode.window.showWarningMessage(`Helmfile: ${summary}`);
            else void vscode.window.showInformationMessage(`Helmfile: ${summary}`);
        },
    );
}

/** Tools → Helmfile: Select Environment. */
export async function selectEnvironment(env: EnvironmentService, uri?: vscode.Uri): Promise<void> {
    const target = uri ?? activeStateFile();
    const names = target ? environmentNames(target, env.get(target)) : [env.get()];
    const picked = await vscode.window.showQuickPick(names, { placeHolder: 'Select the Helmfile environment' });
    if (picked === undefined || picked === env.get(target)) return;
    env.set(picked, target);
    void vscode.window.showInformationMessage(`Helmfile: environment set to '${picked}'.`);
}

/** Run an operation against a release (targeted from the editor when available). */
export async function runReleaseOperation(env: EnvironmentService, operation: HelmfileOperationKind, wholeState: boolean, uri?: vscode.Uri, offset?: number): Promise<void> {
    if (await mutatingBlocked(operation)) return;
    const target = wholeState ? null : releaseTargetAt(uri ?? activeStateFile(), offset);
    const stateFile = (uri ?? activeStateFile())?.fsPath;
    if (!stateFile) {
        void vscode.window.showWarningMessage('Helmfile: open a helmfile state file first.');
        return;
    }
    const inputs = await collectInputs(env, vscode.Uri.file(stateFile), operation, target?.name ?? '');
    if (!inputs) return;

    const command: HelmfileCommandSpec = {
        file: stateFile,
        release: wholeState ? '' : inputs.release,
        namespace: wholeState ? '' : inputs.namespace,
        environment: inputs.environment,
        operation,
    };
    await execute(command);
}

interface DialogInputs {
    readonly environment: string;
    readonly release: string;
    readonly namespace: string;
}

/** Empty release means "whole state"; only diff may run without a release (HelmfileReleaseDialog only clears the name for diff). */
export function releaseInputProblem(operation: HelmfileOperationKind, value: string): string | null {
    if (operation !== 'diff' && value.trim() === '') return 'Release name is required for this action';
    return null;
}
/** Port of HelmfileReleaseDialog: environment → release → namespace → preview. */
async function collectInputs(env: EnvironmentService, uri: vscode.Uri, operation: HelmfileOperationKind, suggestedRelease: string): Promise<DialogInputs | null> {
    const names = environmentNames(uri, env.get(uri));
    const environment =
        (await vscode.window.showQuickPick(names, { placeHolder: `Helmfile environment (${OPERATION_LABELS[operation]})`, ignoreFocusOut: true })) ?? null;
    if (environment === null) return null;

    const release = await vscode.window.showInputBox({
        prompt: `Release name (${OPERATION_LABELS[operation]})`,
        value: suggestedRelease,
        placeHolder: 'release name',
        ignoreFocusOut: true,
        title: 'For templated release names enter the rendered name',
        validateInput: value => releaseInputProblem(operation, value),
    });
    if (release === undefined) return null;

    const namespace = await vscode.window.showInputBox({
        prompt: 'Namespace (optional, distinguishes same-name releases)',
        placeHolder: 'namespace',
        ignoreFocusOut: true,
    });
    if (namespace === undefined) return null;

    return { environment, release: release.trim(), namespace: namespace.trim() };
}

/** Port of HelmfileExecution.start() including diff-first apply review. */
async function execute(command: HelmfileCommandSpec): Promise<void> {
    if (await mutatingBlocked(command.operation)) return;
    const problem = commandProblem(command) ?? protectionProblem(settings().protectedEnvironments);
    if (problem) {
        void vscode.window.showErrorMessage(`Helmfile: ${problem}`);
        return;
    }
    if (isProtectedEnvironment(command.environment, settings().protectedEnvironments)) {
        if (!(await confirmProtected(command, settings().protectedEnvironments))) return;
    }

    if (command.operation === 'apply') {
        await runApplyReview(command);
        return;
    }
    await runDirect(command);
}

async function runDirect(command: HelmfileCommandSpec): Promise<void> {
    const built = buildCommand(command);
    channel().appendLine(`$ ${built.display}`);
    const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `helmfile ${command.operation}`, cancellable: true }, (_progress, token) => runHelmfile(built, token));
    if (result.cancelled) {
        void vscode.window.showInformationMessage(`Helmfile: ${OPERATION_LABELS[command.operation]} was stopped.`);
        return;
    }
    const exit = command.operation === 'diff' && result.exitCode === 2 ? 0 : result.exitCode;
    if (command.operation === 'lint') {
        await showLintResult(built, result, command);
        return;
    }
    if (exit !== 0) {
        reportRunFailure(built, result);
        return;
    }
    if (command.operation === 'template') {
        const parsed = parseTemplateOutput(result.stdout);
        await templateViewer.showTemplate(parsed, command.environment);
        return;
    }
    if (command.operation === 'diff') {
        await showDiffResult(diffViewer, result.stdout, command, undefined);
        return;
    }
    // destroy: report completion.
    void vscode.window.showInformationMessage(`Helmfile: destroy completed for ${command.release || 'all releases'} (${command.environment}).`);
}

/** `helmfile lint` exits non-zero when any chart fails: the output is the report either way. */
async function showLintResult(built: BuiltCommand, result: RunResult, command: HelmfileCommandSpec): Promise<void> {
    const source = readSource(vscode.Uri.file(command.file));
    const roots = source ? chartRootsFor(path.dirname(command.file), source.tree, dir => fs.existsSync(dir) && fs.statSync(dir).isDirectory()) : new Map<string, string>();
    const report = parseLintOutput(result.stdout, result.stderr, roots);
    if (report.findings.length === 0 && result.exitCode !== 0) {
        // Nothing parseable: helmfile itself failed (bad flag, missing binary…).
        reportRunFailure(built, result);
        return;
    }
    const scope = `Lint ${command.release || 'all releases'} (${command.environment})`;
    const summary = publishLintReport(report, scope);
    channel().appendLine(`${summary}`);
    if (result.exitCode === 0) {
        void vscode.window.showInformationMessage(`Helmfile: ${summary}`);
        return;
    }
    void vscode.window.showWarningMessage(`Helmfile: ${summary}`, 'Show Output');
}

/** Apply = review the diff, then continue with the real apply once. */
async function runApplyReview(command: HelmfileCommandSpec): Promise<void> {
    // Port of HelmfileApplyReview: diff first; the apply continues only through
    // the "Apply reviewed changes" action, once, on an unchanged state file.
    const diffBuilt = buildCommand({ ...command, operation: 'diff' });
    channel().appendLine(`$ ${diffBuilt.display}`);
    const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'helmfile diff (apply review)', cancellable: true }, (_progress, token) => runHelmfile(diffBuilt, token));
    if (result.cancelled) {
        void vscode.window.showInformationMessage('Helmfile: apply was stopped.');
        return;
    }
    const exit = result.exitCode === 2 ? 0 : result.exitCode;
    if (exit !== 0) {
        reportRunFailure(diffBuilt, result);
        return;
    }
    const mtime = fs.existsSync(command.file) ? fs.statSync(command.file).mtimeMs : 0;
    await showDiffResult(diffViewer, result.stdout, command, () => continueApply(command, mtime));
}

async function continueApply(command: HelmfileCommandSpec, reviewedMtime: number): Promise<void> {
    if (fs.existsSync(command.file) && fs.statSync(command.file).mtimeMs !== reviewedMtime) {
        void vscode.window.showWarningMessage('Helmfile: the state file changed since the review. Run the operation again to review the latest diff.');
        return;
    }
    const built = buildCommand({ ...command, operation: 'apply' });
    channel().appendLine(`$ ${built.display}`);
    const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'helmfile apply', cancellable: true }, (_progress, token) => runHelmfile(built, token));
    if (result.exitCode !== 0 && !result.cancelled) {
        reportRunFailure(built, result);
        return;
    }
    void vscode.window.showInformationMessage(`Helmfile: apply completed for ${command.release || 'all releases'} (${command.environment}).`);
}

async function showDiffResult(viewer: OutputViewer, stdout: string, command: HelmfileCommandSpec, review?: () => Promise<void>): Promise<void> {
    const parsed = parseDiffOutput(stdout);
    if (parsed.resources.length === 0) {
        if (stdout.trim().length > 0) {
            void vscode.window.showWarningMessage('Helmfile: the diff output could not be parsed; showing the raw output in the Helmfile output channel.');
            channel().appendLine(stdout);
        }
        void vscode.window.showInformationMessage(`Helmfile: no changes for ${command.release || 'all releases'} (${command.environment}).`);
        return;
    }
    if (diffPartial(parsed)) {
        void vscode.window.showWarningMessage('Helmfile: the comparison is partial; some output could not be parsed.');
    }
    const scope = command.release ? `release ${command.release}${command.namespace ? `, namespace ${command.namespace}` : ''}` : 'all releases';
    await viewer.showDiff(parsed, scope, command.environment, review ? { command: 'Apply reviewed changes', run: review } : undefined);
}

function activeStateFile(): vscode.Uri | undefined {
    const active = vscode.window.activeTextEditor?.document;
    if (active && (active.languageId === 'helmfile' || isHelmfileName(path.basename(active.uri.fsPath)))) return active.uri;
    const open = vscode.workspace.textDocuments.find(document => isHelmfileName(path.basename(document.uri.fsPath)))?.uri;
    if (open) return open;
    // Entry fallback: any file inside a helmfile project addresses the
    // project's entry state (helmfile's own default resolution).
    const base = active?.uri;
    const project = base ? projectFor(base.fsPath) : null;
    if (project?.entries.length) return vscode.Uri.file(project.entries[0]);
    const folder = vscode.workspace.workspaceFolders?.[0];
    const rootProject = folder ? detectProject(folder.uri.fsPath) : null;
    if (rootProject?.entries.length) return vscode.Uri.file(rootProject.entries[0]);
    return undefined;
}

function releaseTargetAt(uri: vscode.Uri | undefined, offset: number | undefined): { name: string } | null {
    if (!uri || offset === undefined) return null;
    const source = readSource(uri);
    if (!source) return null;
    const namePair = declarationAt(source, offset);
    if (!namePair) return null;
    const name = literal(namePair);
    return name ? { name } : null;
}

export function disposeOperations(): void {
    templateViewer.dispose();
    diffViewer.dispose();
    lintDiagnostics?.dispose();
    lintDiagnostics = undefined;
    disposeOutputProvider();
    disposeChannel();
}
