// Renders src/assets/img/logo.svg to the PNG icon sizes with headless Chrome (puppeteer).
// node tools/render_logo.cjs <path-to-puppeteer>
const fs = require('fs');
const path = require('path');
const puppeteer = require(process.argv[2]);
const root = path.join(__dirname, '..', 'src');
const svg = fs.readFileSync(path.join(root, 'assets/img/logo.svg'), 'utf8');
(async () => {
  const b = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const p = await b.newPage();
  const render = async (size, file, { pad = 0, bg = 'transparent' } = {}) => {
    await p.setViewport({ width: size, height: size, deviceScaleFactor: 1 });
    await p.setContent(`<html><body style="margin:0;background:${bg}"><div style="width:${size}px;height:${size}px;display:grid;place-items:center">${svg.replace('<svg ', `<svg width="${size - pad * 2}" height="${size - pad * 2}" `)}</div></body></html>`);
    await p.screenshot({ path: file, omitBackground: bg === 'transparent' });
  };
  for (const s of [96, 192, 512]) await render(s, path.join(root, `assets/img/logo-${s}.png`));
  await render(180, path.join(root, 'static/apple-touch-icon.png'), { pad: 18, bg: '#ffffff' });
  await render(32, path.join(root, 'static/favicon-32.png'));
  await render(48, '/tmp/favicon-48.png');
  await b.close();
  console.log('rendered');
})();
