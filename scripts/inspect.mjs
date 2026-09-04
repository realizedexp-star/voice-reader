// Dev utility: dump structure of a chapter content block from saved HTML files.
// Usage: node scripts/inspect.mjs <file>
import { readFileSync } from 'node:fs';

const file = process.argv[2];
const html = readFileSync(file, 'utf8');

function extract(html, openTag) {
  const start = html.indexOf(openTag);
  if (start < 0) return null;
  const re = /<\/?div\b[^>]*>/g;
  re.lastIndex = start;
  let depth = (html.slice(start, start + openTag.length).match(/<div\b/g) || []).length;
  let end = start + openTag.length;
  let m;
  while ((m = re.exec(html))) {
    if (m[0].startsWith('</div>')) depth--;
    else depth++;
    if (depth === 0) { end = m.index + m[0].length; break; }
  }
  return html.slice(start, end);
}

const markers = [
  'class="chapter-inner chapter-content"',
  'class="chapter-content"',
  'class="entry-content"',
  'id="chapter-content"',
  'class="chapter-body"',
  'class="content"',
  'class="d-chapter-content font_default"',
  'class="chapter-title"',
];

let block = null;
for (const marker of markers) {
  const idx = html.indexOf(marker);
  if (idx >= 0) {
    const openIdx = html.lastIndexOf('<', idx);
    const open = html.slice(openIdx, html.indexOf('>', openIdx) + 1);
    block = extract(html, open);
    if (block) { console.log(`FOUND marker: ${marker}`); break; }
  }
}
if (!block) {
  console.log('NO content marker found; dumping first 3000 chars of body');
  const b = html.indexOf('<body');
  console.log(html.slice(b, b + 3000));
  process.exit(0);
}

const walk = (node, depth) => {
  const re = /<(p|h1|h2|h3|h4|div|blockquote|center)\b([^>]*)>([\s\S]*?)<\/\1>|<(hr|br)\s*\/?>/g;
  let m; let count = 0;
  while ((m = re.exec(node)) && count < 80) {
    count++;
    const tag = m[1] || m[4];
    const attrs = m[2] || '';
    const inner = m[3] || '';
    const cls = (attrs.match(/class="([^"]*)"/) || [])[1] || '';
    const text = inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const hasEm = /<(em|i|strong|b)\b/i.test(inner);
    const directKids = (inner.match(/<p\b/g) || []).length;
    console.log(
      `${'  '.repeat(Math.min(depth, 4))}<${tag} class="${cls.slice(0, 40)}" em=${hasEm ? 'Y' : 'n'} p=${directKids}> ${text.slice(0, 100)}`
    );
    if (tag === 'div' && directKids > 0 && depth < 3) walk(inner, depth + 1);
  }
};
walk(block, 0);
console.log('\n--- raw first 1800 chars of block ---');
console.log(block.slice(0, 1800));
