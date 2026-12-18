// The repository is fschmutz/CLAUDE-USAGE-PANEL. GitHub itself matches repo
// names ignoring case, but GitHub Pages paths do not: the lowercase
// /claude-usage-panel/install the docs once printed is a 404, and so was the
// og:image. Crawlers, curl and OpenGraph scrapers run no redirect script, so
// every self-reference spells the real name. This walks every tracked text
// file (and the base64 config of the Cursor deeplink, which a plain grep
// cannot read) and fails on any other spelling.
//
// Not self-references, never matched by the pattern: the GNOME extension
// UUID dir, the io.github.fschmutz.* bundle ids, the cask and marketplace
// names. Released CHANGELOG sections are history and are skipped; only
// [Unreleased] is checked.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Buffer} from 'node:buffer';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NAME = 'CLAUDE-USAGE-PANEL';
// `fschmutz/<repo>`, `fschmutz.github.io/<repo>` and the regex-escaped
// `fschmutz\/<repo>`, any case; the trailing guard keeps a longer name out.
const SELF = /(?<![\w.-])fschmutz(?:\\?\.github\\?\.io)?\\?\/(claude-usage-panel)(?![\w-])/gi;

/** Every misspelt self-reference in `text`, as `line:match`. */
export function wrongSelfUrls(text) {
    const out = [];
    text.split('\n').forEach((line, i) => {
        for (const m of line.matchAll(SELF))
            if (m[1] !== NAME)
                out.push(`${i + 1}:${m[0]}`);
    });
    return out;
}

/** The decoded `config=` payloads of every Cursor deeplink in an HTML page. */
export function deeplinkConfigs(html) {
    return [...html.matchAll(/cursor:\/\/[^"'\s]*[?&](?:amp;)?config=([^"&'\s]+)/g)]
        .map(m => Buffer.from(decodeURIComponent(m[1]), 'base64').toString('utf8'));
}

/** The `## [Unreleased]` section of a changelog; throws when it is missing, so the check never reads nothing. */
function unreleased(changelog) {
    const m = changelog.match(/^## \[Unreleased\][^\n]*\n([\s\S]*?)(?=^## \[|(?![\s\S]))/m);
    if (!m)
        throw new Error('CHANGELOG.md has no ## [Unreleased] section to check');
    return m[1];
}

test('wrongSelfUrls flags every lowercase or mixed-case spelling, and only those', () => {
    const lower = 'claude-usage-panel';
    assert.deepEqual(wrongSelfUrls(`curl -fsSL https://fschmutz.github.io/${lower}/install | bash`),
        [`1:fschmutz.github.io/${lower}`]);
    assert.deepEqual(wrongSelfUrls(`npx -y github:fschmutz/${lower}#v1.0.0`), [`1:fschmutz/${lower}`]);
    assert.deepEqual(wrongSelfUrls(`/github:fschmutz\\/${lower}/`), [`1:fschmutz\\/${lower}`]);
    const mixed = ['Claude', 'Usage', 'Panel'].join('-');
    assert.deepEqual(wrongSelfUrls(`x\nhttps://github.com/fschmutz/${mixed}`), [`2:fschmutz/${mixed}`]);
    assert.deepEqual(wrongSelfUrls(`https://fschmutz.github.io/${NAME}/install`), []);
    assert.deepEqual(wrongSelfUrls(`${lower}@fschmutz.github.io/lib/pure`), [], 'the extension UUID');
    assert.deepEqual(wrongSelfUrls(`io.github.fschmutz.${lower}.update`), [], 'a bundle id');
    assert.deepEqual(wrongSelfUrls(`fschmutz/${lower}-extra`), [], 'another repo');
    assert.deepEqual(wrongSelfUrls(`xfschmutz/${lower}`), [], 'another owner');
    assert.deepEqual(wrongSelfUrls(`/fschmutz\\.github\\.io\\/${lower}/`), [`1:fschmutz\\.github\\.io\\/${lower}`], 'an escaped Pages host');
});

test('deeplinkConfigs decodes the Cursor config, so a lowercase spec inside base64 is caught', () => {
    const cfg = `{"args":["-y","github:fschmutz/${'claude-usage-panel'}"]}`;
    const html = `<a href="cursor://anysphere.cursor-deeplink/mcp/install?name=x&amp;config=${Buffer.from(cfg).toString('base64')}">`;
    assert.deepEqual(deeplinkConfigs(html), [cfg]);
    assert.equal(wrongSelfUrls(deeplinkConfigs(html)[0]).length, 1);
    const encoded = encodeURIComponent(Buffer.from(cfg).toString('base64'));
    assert.deepEqual(deeplinkConfigs(`<a href="cursor://x/install?config=${encoded}">`), [cfg], 'percent-encoded');
});

test('unreleased() refuses a changelog without the section instead of checking nothing', () => {
    assert.throws(() => unreleased('# Changelog\n\n## [1.0.0]\n'), /no ## \[Unreleased\]/);
});

test(`every tracked file spells the repository ${NAME}`, () => {
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {cwd: ROOT, encoding: 'utf8'})
        .split('\0').filter(Boolean);
    assert.ok(files.length > 100, 'git ls-files listed the tree');
    const found = [];
    for (const rel of files) {
        const abs = path.join(ROOT, rel);
        if (!fs.statSync(abs, {throwIfNoEntry: false})?.isFile())
            continue;
        const buf = fs.readFileSync(abs);
        if (buf.includes(0))
            continue; // binary
        let text = buf.toString('utf8');
        if (rel === 'CHANGELOG.md')
            text = unreleased(text);
        const hits = [...wrongSelfUrls(text),
            ...deeplinkConfigs(text).flatMap(c => wrongSelfUrls(c).map(h => `deeplink ${h}`))];
        found.push(...hits.map(h => `${rel}:${h}`));
    }
    assert.deepEqual(found, []);
});

test('the Cursor deeplink on the landing page is present and decodes to the npx spec', () => {
    const configs = deeplinkConfigs(fs.readFileSync(path.join(ROOT, 'docs/index.html'), 'utf8'));
    assert.equal(configs.length, 1);
    assert.deepEqual(JSON.parse(configs[0]), {command: 'npx', args: ['-y', `github:fschmutz/${NAME}`]});
});
