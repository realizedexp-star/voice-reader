// Builds realistic test fixtures from the real HTML files fetched during
// development (in /tmp). Run once; fixtures are committed for offline tests.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const outDir = new URL('../packages/reader-core/test/fixtures/', import.meta.url);
mkdirSync(outDir, { recursive: true });

const TMP = process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}/Temp` : '/tmp';
const RR = readFileSync(`${TMP}/rr_ch1.html`, 'utf8');
const NF = readFileSync(`${TMP}/nf_ch1.html`, 'utf8');

function slice(html, from, to) {
  const a = html.indexOf(from);
  if (a < 0) throw new Error(`marker not found: ${from.slice(0, 60)}`);
  const b = to === undefined ? html.length : html.indexOf(to, a);
  if (b < 0) throw new Error(`end marker not found: ${to.slice(0, 60)}`);
  return html.slice(a, b);
}

// ---- Royal Road fixture ----
const rrOg = /<meta property="og:title" content="[^"]*"\/>/.exec(RR)?.[0] ?? '';
const rrH1 = slice(RR, '<h1 style="margin-top: 10px" class="font-white break-word">', '</h1>') + '</h1>';
const rrH2 = slice(RR, '<h2 style="font-size: 24px" class="font-white inline-block">', '</h2>') + '</h2>';
// chapter body paragraphs (includes emphasis + dialogue + nbsp)
const rrContentStart = RR.indexOf('<div class="chapter-inner chapter-content">');
// find the first ad div (flexible whitespace) inside the content
const adTag = '<div class="portlet light dKKumhSnWiFq75vPUVtmTanQ">';
const rrAdIdx = RR.indexOf(adTag, rrContentStart);
let rrContent = RR.slice(rrContentStart, rrAdIdx);
const adEnd = RR.indexOf('</div>', rrAdIdx);
const rrAd = RR.slice(rrAdIdx, adEnd + 6);
// paragraphs between the first and second ad blocks
const rrAd2Idx = RR.indexOf(adTag, adEnd);
let rrTail = RR.slice(adEnd + 6, rrAd2Idx);
// keep up to the last </p> before the second ad
rrTail = rrTail.slice(0, rrTail.lastIndexOf('</p>') + 4);
const rrNext = '<a class="btn btn-primary col-xs-12" href="/fiction/106438/magical-girl-mechanical-heart/chapter/2077194/2-self-sustaining-nightmare">Next Chapter</a>';

const rrFixture = `<!DOCTYPE html>
<html><head><title>1. Beautiful Little Weapon - Magical Girl Mechanical Heart | Royal Road</title>
${rrOg}
</head><body>
<div class="container chapter-page">
${rrH1}
${rrH2}
${rrContent}
${rrAd}
${rrTail}
<div class="row">${rrNext}<a href="/fiction/106438/magical-girl-mechanical-heart">Fiction Index</a></div>
</div>
</body></html>`;

// ---- Novel Phoenix fixture ----
const nfTitle = /<title>[^<]*<\/title>/.exec(NF)?.[0] ?? '';
const nfH1 = slice(NF, '<h1>', '</h1>') + '</h1>';
const nfContent = slice(NF, '<div id="chapter-container" class="d-chapter-content font_default">', '<div class="chapternav skiptranslate py-3 clearfix">') + '</div>';
const nfNext = '<a title="Next Chapter" rel="next" class="button nextchap" href="/novel/absolute-regression/chapter-2">Next Chapter</a>';

const nfFixture = `<!DOCTYPE html>
<html><head>${nfTitle}</head>
<body>
<article id="chapter-article">
${nfH1}
${nfContent}
<div class="clearfix chapternav skiptranslate">${nfNext}</div>
</article>
</body></html>`;

// ---- Story listing fixtures (chapter picker) ----
const RR_STORY = readFileSync(`${TMP}/rr_story.html`, 'utf8');
const rrStoryFixture = RR_STORY.slice(
  RR_STORY.indexOf('<title>'),
  RR_STORY.indexOf('</tbody>') + '</tbody>'.length
);

const NF_STORY = readFileSync(`${TMP}/nf_chapters.html`, 'utf8');
const nfStoryFixture = NF_STORY.slice(
  NF_STORY.indexOf('<title>'),
  NF_STORY.indexOf('</ul>', NF_STORY.indexOf('class="chapter-list"')) + '</ul>'.length
);

writeFileSync(new URL('royalroad-chapter.html', outDir), rrFixture);
writeFileSync(new URL('novelphoenix-chapter.html', outDir), nfFixture);
writeFileSync(new URL('royalroad-story.html', outDir), rrStoryFixture);
writeFileSync(new URL('novelphoenix-story.html', outDir), nfStoryFixture);

console.log('fixtures written:');
console.log('  royalroad-chapter.html      ', rrFixture.length, 'bytes');
console.log('  novelphoenix-chapter.html   ', nfFixture.length, 'bytes');
console.log('  royalroad-story.html        ', rrStoryFixture.length, 'bytes');
console.log('  novelphoenix-story.html     ', nfStoryFixture.length, 'bytes');
