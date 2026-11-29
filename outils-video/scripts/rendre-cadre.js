// Transforme un cadre HTML (bandeaux de marque des versions carrées) en PNG transparent.
// Usage : node rendre-cadre.js cadre-carre-vertical.html cadre.png [largeur] [hauteur]
const path = require('path');
const { chromium } = require('playwright');
const [,, html, out, w = 1080, h = 1080] = process.argv;
if (!out) { console.log('Usage : node rendre-cadre.js cadre.html cadre.png [largeur] [hauteur]'); process.exit(1); }
(async () => {
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: +w, height: +h }, deviceScaleFactor: 1 });
  await p.goto('file://' + path.resolve(html), { waitUntil: 'networkidle' });
  await p.evaluate(() => document.fonts.ready);
  await p.screenshot({ path: out, omitBackground: true });
  await b.close();
  console.log('cadre écrit :', out);
})();
