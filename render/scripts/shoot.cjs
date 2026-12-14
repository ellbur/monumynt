// Screenshots each out/*.svg to out/png/*.png (for eyeballing layouts).
const { chromium } = require('playwright');
const fs = require('fs'); const path = require('path');
(async () => {
  const dir = path.resolve(__dirname, '../out'); fs.mkdirSync(dir + '/png', { recursive: true });
  const b = await chromium.launch(); const p = await b.newPage({ deviceScaleFactor: 2 });
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.svg') && (process.argv.length < 3 || process.argv.slice(2).some(a => f.startsWith(a))))) {
    await p.goto('file://' + dir + '/' + f); const s = await p.$('svg');
    await s.screenshot({ path: dir + '/png/' + f.replace('.svg', '.png') });
  }
  await b.close();
})();
