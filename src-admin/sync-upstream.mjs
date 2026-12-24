/**
 * The editor tab is ioBroker.python's, pinned to the tag in upstream.json.
 *
 * `node sync-upstream.mjs` downloads that tag and copies its src-admin files here, except those
 * listed in `skip` (Python-specific, or this adapter's own build setup). The Lua engine's own files
 * are listed in `own`; everything engine-specific is in src/engine.ts.
 *
 * `node sync-upstream.mjs --check` changes nothing and fails when a copy differs from the tag, or a
 * file here is neither upstream's nor in `own`. To change a copied file, change it upstream.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

const here = import.meta.dirname;
const { repo, ref, skip, own } = JSON.parse(readFileSync(join(here, 'upstream.json'), 'utf8'));
const check = process.argv.includes('--check');
const listed = (list, file) => list.some(entry => (entry.endsWith('/') ? file.startsWith(entry) : file === entry));

function walk(dir, base = dir) {
    return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const path = join(dir, entry.name);
        if (entry.name === 'node_modules') {
            return [];
        }
        return entry.isDirectory() ? walk(path, base) : [relative(base, path).split('\\').join('/')];
    });
}

const tmp = mkdtempSync(join(tmpdir(), 'tab-upstream-'));
try {
    const response = await fetch(`https://codeload.github.com/${repo}/tar.gz/${ref}`);
    if (!response.ok) {
        throw new Error(`${repo}@${ref}: HTTP ${response.status}`);
    }
    writeFileSync(join(tmp, 'src.tgz'), Buffer.from(await response.arrayBuffer()));
    execFileSync('tar', ['-xzf', 'src.tgz'], { cwd: tmp });
    const root = readdirSync(tmp).find(name => name !== 'src.tgz');
    const upstream = join(tmp, root, 'src-admin');

    const copied = walk(upstream).filter(file => !listed(skip, file));
    const problems = [];
    for (const file of copied) {
        const target = join(here, file);
        const same = existsSync(target) && readFileSync(target).equals(readFileSync(join(upstream, file)));
        if (same) {
            continue;
        }
        if (check) {
            problems.push(`differs from ${ref}: ${file}`);
        } else {
            cpSync(join(upstream, file), target);
            console.log(`copied ${file}`);
        }
    }
    for (const file of walk(here)) {
        if (!copied.includes(file) && !listed(own, file)) {
            if (check) {
                problems.push(`neither upstream's nor in "own": ${file}`);
            } else {
                rmSync(join(here, file));
                console.log(`removed ${file} (no longer upstream)`);
            }
        }
    }
    if (problems.length) {
        console.error(`${problems.join('\n')}\nRun "node src-admin/sync-upstream.mjs" or change the file upstream.`);
        process.exitCode = 1;
    } else {
        console.log(`src-admin matches ${repo}@${ref} (${copied.length} files)`);
    }
} finally {
    rmSync(tmp, { recursive: true, force: true });
}
