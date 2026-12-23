// The page reader turns crawled HTML into Markdown with node-html-markdown. Its own pin is node-html-parser 6,
// which brings in domutils and css-what versions with published advisories; pnpm-workspace.yaml replaces it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extractPage } from '../vendor/page-analysis/src/reader.js';

const file = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const wanted = JSON.parse(file('package.json')).dependencies['node-html-parser'];

test('the lockfile holds no domutils below 4.1.0, css-what below 8.1.0 or second node-html-parser', () => {
  const lock = file('pnpm-lock.yaml');
  const versions = name => [...new Set([...lock.matchAll(new RegExp(`^  ${name}@(\\d+\\.\\d+\\.\\d+)`, 'gm'))].map(m => m[1]))];
  const atLeast = (v, min) => v.localeCompare(min, 'en', { numeric: true }) >= 0;
  for (const [name, min] of [['domutils', '4.1.0'], ['css-what', '8.1.0']]) {
    const found = versions(name);
    assert.ok(found.length, `${name} is not in the lockfile; update this test`);
    for (const v of found) assert.ok(atLeast(v, min), `${name} ${v} is below ${min}`);
  }
  assert.deepEqual(versions('node-html-parser'), [wanted]);
});

test('the override names the node-html-parser version in package.json', () => {
  const override = /^overrides:\n(?:  .*\n)*?  'node-html-markdown>node-html-parser': (\S+)$/m.exec(file('pnpm-workspace.yaml'))?.[1];
  assert.equal(override, wanted);
});

test('the installed node-html-markdown loads the gateway\'s own node-html-parser', () => {
  const require = createRequire(import.meta.url);
  const fromMarkdown = createRequire(require.resolve('node-html-markdown')).resolve('node-html-parser');
  assert.equal(fromMarkdown, require.resolve('node-html-parser'));
});

test('the image build copies the file that holds the override before it installs', () => {
  const docker = file('Dockerfile');
  const copy = docker.search(/^COPY .*\bpnpm-workspace\.yaml\b/m);
  assert.ok(copy >= 0 && copy < docker.indexOf('pnpm install'), 'Dockerfile must copy pnpm-workspace.yaml before pnpm install');
});

test('a link with a bare & keeps its address', () => {
  // node-html-parser 6 read "&region" as the entity "&reg" and broke the link.
  const { text } = extractPage({ status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from('<p>Shop</p><a href="/list?cat=5&region=us">Next</a>') }, 'https://example.test/');
  assert.ok(text.includes('[Next](/list?cat=5&region=us)'), text);
});

test('page conversion keeps links, lists, tables, code and entities', () => {
  const html = `<html><body><main><h2>T &amp; U</h2><p>One <b>bold</b> <a href="/x?a=1&amp;b=2">link</a></p>
<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>
<pre><code class="language-js">a &lt; b</code></pre></main></body></html>`;
  const { text } = extractPage({ status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(html) }, 'https://example.test/');
  for (const part of ['## T & U', 'One **bold** [link](/x?a=1&b=2)', '* a\n  * b\n* c', '| A | B |', '| 1 | 2 |', '```js\na < b\n```'])
    assert.ok(text.includes(part), `missing ${JSON.stringify(part)} in:\n${text}`);
});
