/**
 * Minimal read-only access to packaged Helm dependencies (`charts/<name>-<version>.tgz`):
 * a tar reader on top of node:zlib, no dependency. Only regular files are
 * exposed and only what the chart engine asks for by relative path, so large
 * archives are not fully materialised.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';

/** Upper bounds keeping a hostile archive from exhausting memory. */
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES = 2000;

interface ArchiveEntry {
    readonly offset: number;
    readonly size: number;
}

export interface ChartArchive {
    /** Absolute path of the `.tgz` file. */
    readonly file: string;
    /** Relative paths (`/`-joined, no leading `./`) of every regular file. */
    readonly entries: readonly string[];
    read(relative: string): string | null;
}

const cache = new Map<string, { mtimeMs: number; archive: ChartArchive | null }>();

/** Parse a tar header block; returns the size and type flag, or null when the block is not a header. */
function tarHeader(block: Buffer): { size: number; type: string } | null {
    if (block.length < 512 || block[0] === 0) return null;
    // ustar magic; older GNU/pax headers start with `ustar  \0` — both carry the size in octal at 124.
    const magic = block.toString('ascii', 257, 262);
    if (magic !== 'ustar') return null;
    const sizeField = block.toString('ascii', 124, 136).replace(/\0.*$/s, '').trim();
    const size = parseInt(sizeField, 8);
    if (!Number.isFinite(size)) return null;
    return { size, type: String.fromCharCode(block[156]) };
}

/** Decode a tar name, honouring the pax/GNU long-name conventions minimally (name prefix field). */
function tarName(block: Buffer): string {
    const name = block.toString('utf8', 0, 100).replace(/\0.*$/s, '');
    const prefix = block.toString('utf8', 345, 500).replace(/\0.*$/s, '');
    return normalize((prefix ? prefix + '/' : '') + name);
}

function normalize(name: string): string {
    return name.replace(/^\.\//, '').replace(/^\//, '');
}

/** Index a `.tgz` file; null when it is unreadable, not gzip/tar, or over the bounds. */
export function openChartArchive(file: string): ChartArchive | null {
    let stat: fs.Stats;
    try {
        stat = fs.statSync(file);
    } catch {
        return null;
    }
    if (!stat.isFile() || stat.size > MAX_ARCHIVE_BYTES) return null;
    const cached = cache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs) return cached.archive;
    const archive = indexArchive(file, stat.size);
    if (cache.size >= 16) cache.delete(cache.keys().next().value as string); // evict oldest
    cache.set(file, { mtimeMs: stat.mtimeMs, archive });
    return archive;
}
function indexArchive(file: string, size: number): ChartArchive | null {
    let tar: Buffer;
    try {
        tar = zlib.gunzipSync(fs.readFileSync(file), { maxOutputLength: MAX_ARCHIVE_BYTES * 4 });
    } catch {
        return null;
    }
    const entries = new Map<string, ArchiveEntry>();
    const names: string[] = [];
    let offset = 0;
    while (offset + 512 <= tar.length && entries.size < MAX_ENTRIES) {
        const block = tar.subarray(offset, offset + 512);
        const header = tarHeader(block);
        if (!header) break;
        const dataStart = offset + 512;
        const type = header.type === '\0' || header.type === '0' ? 'file' : header.type === 'L' ? 'longname' : header.type === 'x' || header.type === 'g' ? 'pax' : 'other';
        if (type === 'longname') {
            // GNU long name: the data block holds the name, the header right
            // after it describes the file itself.
            const nameBlocks = Math.ceil(header.size / 512) * 512;
            const longName = normalize(tar.toString('utf8', dataStart, dataStart + header.size).replace(/\0.*$/s, ''));
            const nextHeader = tarHeader(tar.subarray(dataStart + nameBlocks, dataStart + nameBlocks + 512));
            if (nextHeader && (nextHeader.type === '0' || nextHeader.type === '\0') && nextHeader.size <= MAX_ENTRY_BYTES) {
                entries.set(longName, { offset: dataStart + nameBlocks + 512, size: nextHeader.size });
                names.push(longName);
                offset = dataStart + nameBlocks + 512 + Math.ceil(nextHeader.size / 512) * 512;
            } else {
                offset = dataStart + nameBlocks;
            }
            continue;
        }
        const padded = Math.ceil(header.size / 512) * 512;
        if (type === 'file') {
            const name = tarName(block);
            if (name && header.size <= MAX_ENTRY_BYTES && !entries.has(name)) {
                entries.set(name, { offset: dataStart, size: header.size });
                names.push(name);
            }
        }
        offset = dataStart + padded;
    }
    if (names.length === 0) return null;
    // Drop AppleDouble `._*` sidecars (macOS tar) and other dotfiles, which
    // Helm's .Files also excludes.
    const real = names.filter(name => !path.basename(name).startsWith('.'));
    // `helm package` nests the chart in a top-level `<name>/` directory: strip
    // it so entry paths read like they would from an unpacked chart root.
    const top = real[0]?.split('/')[0] ?? '';
    const nested = top.length > 0 && real.every(name => name.startsWith(top + '/'));
    const prefix = nested ? top + '/' : '';
    const readable = real.map(name => name.slice(prefix.length)).filter(name => name.length > 0);
    if (readable.length === 0) return null;
    return {
        file,
        entries: readable,
        read(relative: string): string | null {
            const entry = entries.get(prefix + normalize(relative));
            if (!entry) return null;
            return tar.toString('utf8', entry.offset, entry.offset + entry.size);
        },
    };
}

/** `charts/<name>-<version>.tgz` → `<name>` (version validated so `foo-bar-1.0.0.tgz` is not mistaken for chart `foo`). */
export function archiveChartName(archiveFile: string): string | null {
    const base = path.basename(archiveFile).replace(/\.tgz$/i, '');
    const match = /^(.+?)-v?\d+(?:[.\-+][\w.-]+)*$/.exec(base);
    return match ? match[1] : null;
}
