// Export image par image d'un artboard .dc.html : chaque scène est affichée à son tour et
// toutes ses animations CSS sont placées au temps exact de l'image, puis figées.
const fs = require('fs');
const { chromium } = require('playwright');
const [,, file, W, H, scale, fps, outDir] = process.argv;
const src = fs.readFileSync(file, 'utf8');
const body = src.split('<x-dc>')[1].split('</x-dc>')[0];
const helmet = body.split('<helmet>')[1].split('</helmet>')[0];
let markup = body.split('</helmet>')[1];
const script = src.split('data-dc-script')[1];
const bounds = eval(script.match(/this\.bounds = (\[[^\]]*\])/)[1]);
const total = parseFloat(script.match(/this\.total = ([\d.]+)/)[1]);
markup = markup.replace(/<sc-if value="\{\{(\w+)\}\}"[^>]*>([\s\S]*?)<\/sc-if>/g, (all, key, inner) => {
  const m = key.match(/^s(\d+)$/);
  if (m) return `<div data-scene="${m[1]}" style="display:none;position:absolute;inset:0">${inner}</div>`;
  return '';
});
markup = markup.replace(/width:\{\{progress\}\}/g, 'width:var(--p)');
const vals = { accent: '#D9480F', soundLabel: '', soundBg: '#0F3D5E', soundFg: '#FFFFFF', caption: '' };
markup = markup.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (a, k) => vals[k] ?? '');
const html = `<!doctype html><html><head><meta charset="utf-8">${helmet}</head><body>${markup}</body></html>`;
(async () => {
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: +W, height: +H }, deviceScaleFactor: +scale });
  await p.setContent(html, { waitUntil: 'networkidle' });
  await p.evaluate(() => { document.querySelectorAll('button').forEach(x => x.parentElement.remove()); });
  await p.evaluate(() => document.fonts.ready);
  const n = Math.round(total * fps);
  let cur = -1;
  for (let f = 0; f < n; f++) {
    const t = f / fps;
    let idx = bounds.findIndex(x => t < x); if (idx < 0) idx = bounds.length - 1;
    const start = idx === 0 ? 0 : bounds[idx - 1];
    await p.evaluate(([idx, t, start, total, changed]) => {
      const root = document.body.firstElementChild;
      if (changed) {
        document.querySelectorAll('[data-scene]').forEach(el => el.style.display = (+el.dataset.scene === idx) ? 'block' : 'none');
      }
      root.style.setProperty('--p', (t / total * 100).toFixed(2) + '%');
      const scene = document.querySelector(`[data-scene="${idx}"]`);
      for (const a of document.getAnimations()) {
        const inScene = scene && scene.contains(a.effect.target);
        a.pause();
        a.currentTime = (inScene ? (t - start) : t) * 1000;
      }
    }, [idx, t, start, total, idx !== cur]);
    if (idx !== cur) { cur = idx; await p.waitForTimeout(80); }
    await p.screenshot({ path: `${outDir}/f${String(f).padStart(5, '0')}.jpg`, type: 'jpeg', quality: 92 });
    if (f % 150 === 0) console.log(`image ${f}/${n}`);
  }
  await b.close();
  console.log('fini', n, 'images');
})();
