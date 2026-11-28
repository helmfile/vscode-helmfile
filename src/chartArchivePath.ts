/**
 * Virtual file paths for entries inside packaged charts. A `define` that
 * lives in `charts/foo-1.0.0.tgz` has no real file on disk, so features
 * that need one (navigation, rename, references) test `isArchiveEntry`
 * and skip; text-only consumers (completion, hover, diagnostics) work
 * on the content via `archiveEntryText`.
 *
 * Form: `<absolute archive path>::<entry path>` e.g.
 * `/repo/charts/foo-1.0.0.tgz::templates/_helpers.tpl`.
 */
import * as path from 'node:path';
import { openChartArchive } from './chartArchive';

const SEPARATOR = '::';

/** Virtual path of `entry` inside `archive`. */
export function archiveEntryPath(archive: string, entry: string): string {
    return archive + SEPARATOR + entry;
}

export function isArchiveEntry(file: string): boolean {
    return file.includes('.tgz' + SEPARATOR);
}

/** `[archive, entry]` of a virtual path, or null. */
export function splitArchiveEntry(file: string): { archive: string; entry: string } | null {
    const index = file.indexOf('.tgz' + SEPARATOR);
    if (index < 0) return null;
    return { archive: file.slice(0, index + '.tgz'.length), entry: file.slice(index + '.tgz'.length + SEPARATOR.length) };
}

/** Text of a virtual path, or null when the archive/entry is gone. */
export function archiveEntryText(file: string): string | null {
    const parts = splitArchiveEntry(file);
    if (!parts) return null;
    return openChartArchive(parts.archive)?.read(parts.entry) ?? null;
}

/** Display name for hovers/quick picks: `foo-1.0.0.tgz › templates/_helpers.tpl`. */
export function archiveEntryLabel(file: string): string | null {
    const parts = splitArchiveEntry(file);
    if (!parts) return null;
    return `${path.basename(parts.archive)} › ${parts.entry}`;
}
