// Rendu approximatif d'un artboard .dc.html : une scène à la fois, animations à leur état final.
const fs = require('fs');
const { chromium } = require('playwright');
const [,, file, w, h, nScenes, outPrefix] = process.argv;
const src = fs.readFileSync(file, 'utf8');
const body = src.split('<x-dc>')[1].split('</x-dc>')[0];
const helmet = body.split('<helmet>')[1].split('</helmet>')[0];
const markup = body.split('</helmet>')[1];
const vals = { accent: '#D9480F', progress: '40%', soundLabel: 'Activer voix et musique', soundBg: '#0F3D5E', soundFg: '#FFFFFF', caption: '', showSubs: false };
function build(scene) {
  // keep scene sc-if content, drop others
  let m = markup.replace(/<sc-if value="\{\{(\w+)\}\}"[^>]*>([\s\S]*?)<\/sc-if>/g, (all, key, inner) => {
    if (key === 's' + scene) return inner;
    if (/^s\d$/.test(key)) return '';
    return vals[key] ? inner : '';
  });
  m = m.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (a, k) => vals[k] ?? '');
  return `<!doctype html><html><head><meta charset="utf-8">${helmet}<style>*{animation-delay:-60s!important;animation-iteration-count:1!important}</style></head><body>${m}</body></html>`;
}
(async () => {
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: +w, height: +h }, deviceScaleFactor: 1 });
  for (let i = 0; i < +nScenes; i++) {
    await p.setContent(build(i), { waitUntil: 'networkidle' });
    await p.waitForTimeout(300);
    await p.screenshot({ path: `${outPrefix}${i}.png` });
    // report elements overflowing the frame or their parent
    const issues = await p.evaluate(([W, H]) => {
      const out = [];
      for (const el of document.querySelectorAll('body *')) {
        const r = el.getBoundingClientRect();
        if (!el.childNodes.length || r.width === 0) continue;
        const txt = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent.trim()).join(' ').trim();
        if (!txt) continue;
        if (r.right > W + 1 || r.left < -1 || r.bottom > H + 1) out.push(`HORS CADRE: "${txt.slice(0,40)}" l=${r.left|0} r=${r.right|0} b=${r.bottom|0}`);
        if (el.scrollWidth > el.clientWidth + 2 && getComputedStyle(el).overflow === 'visible') out.push(`DEBORDE: "${txt.slice(0,40)}" sw=${el.scrollWidth} cw=${el.clientWidth}`);
      }
      return out;
    }, [+w, +h]);
    console.log(`--- scène ${i}`); issues.forEach(x => console.log(x));
  }
  await b.close();
})();
