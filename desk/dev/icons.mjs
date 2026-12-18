#!/usr/bin/env node
// The LTSG mark (a seated Buddha in meditation, after the poster) as the
// favicon and the PWA icons. Writes public/favicon.svg, public/icon.svg and
// public/icon-maskable.svg, and renders public/icon-192.png, icon-512.png and
// icon-maskable-512.png when @resvg/resvg-js can be found (pure WASM-free
// prebuilt; install it anywhere outside the repo, e.g.
//   npm i --prefix /tmp/icons @resvg/resvg-js && RESVG=/tmp/icons node dev/icons.mjs
// The PNGs are committed, so this only runs when the mark changes.
// Keep MARK in step with src/components/Logo.tsx.
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLIC = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'public');

// 64×64, figure only, filled with one colour (`fill` on the group).
export const MARK = {
  halo: '<circle cx="32" cy="18.5" r="11.5" opacity=".22"/>',
  figure: [
    // ushnisha and head, with long earlobes
    '<circle cx="32" cy="9.4" r="1.5"/>',
    '<ellipse cx="32" cy="12.6" rx="3.6" ry="3"/>',
    '<ellipse cx="32" cy="19" rx="5.6" ry="6.4"/>',
    '<path d="M26.9 17.2c-.9.1-1.3 1-1.1 2.4l.5 3.4c.2.8.8 1.1 1.3.7zM37.1 17.2c.9.1 1.3 1 1.1 2.4l-.5 3.4c-.2.8-.8 1.1-1.3.7z"/>',
    // neck, shoulders, arms, the folded legs: one calm triangle
    '<path d="M29.6 24.4h4.8l.4 2.4c4.4.4 7.6 2.2 9 5.6 1.3 3.2 1.6 6.6 2.5 9.8 2.6.6 6.4 2 7.4 4.6.8 2.2-.4 3.8-3.3 4.6-4.4 1.2-11 1.6-18.4 1.6s-14-.4-18.4-1.6c-2.9-.8-4.1-2.4-3.3-4.6 1-2.6 4.8-4 7.4-4.6.9-3.2 1.2-6.6 2.5-9.8 1.4-3.4 4.6-5.2 9-5.6z"/>',
    // lotus seat
    '<path d="M10.5 55.2c6.4 2.6 14 3.6 21.5 3.6s15.1-1 21.5-3.6c-1.4 3.4-9.6 5.6-21.5 5.6s-20.1-2.2-21.5-5.6z" opacity=".75"/>',
  ].join(''),
  // negative space: hands resting in the lap, the inner line of each arm
  cut: '<path d="M22.4 33.2c-1.2 3.2-1.7 6.4-1 8.6.7 2.2 3.4 3.5 7 4M41.6 33.2c1.2 3.2 1.7 6.4 1 8.6-.7 2.2-3.4 3.5-7 4" fill="none" stroke-width="1.4" stroke-linecap="round"/><ellipse cx="32" cy="45.4" rx="3.3" ry="1.5" fill="none" stroke-width="1.3"/>',
};

const SAFFRON = '#e4a75b';
const INK = '#16140f';

function icon({ size = 64, pad = 0, bg = INK, fg = SAFFRON, radius = 14 } = {}) {
  const s = (64 - pad * 2) / 64;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="${size}" height="${size}">
  <rect width="64" height="64" rx="${radius}" fill="${bg}"/>
  <g transform="translate(${pad} ${pad}) scale(${s})">
    <g fill="${fg}">${MARK.halo}${MARK.figure}</g>
    <g stroke="${bg}">${MARK.cut}</g>
  </g>
</svg>
`;
}

const files = {
  'favicon.svg': icon({ pad: 3, radius: 14 }),
  'icon.svg': icon({ pad: 6, radius: 14 }),
  // Maskable: full bleed, the figure inside the central safe circle (80%).
  'icon-maskable.svg': icon({ pad: 11, radius: 0 }),
};
for (const [name, svg] of Object.entries(files)) writeFileSync(join(PUBLIC, name), svg);

let Resvg;
try {
  const req = createRequire(join(process.env.RESVG ?? process.cwd(), 'noop.js'));
  ({ Resvg } = req('@resvg/resvg-js'));
} catch {
  console.log('Wrote the SVGs. For the PNGs, set RESVG to a folder with @resvg/resvg-js installed.');
  process.exit(0);
}
const png = (svg, size) => new Resvg(svg, { fitTo: { mode: 'width', value: size } }).render().asPng();
writeFileSync(join(PUBLIC, 'icon-192.png'), png(files['icon.svg'], 192));
writeFileSync(join(PUBLIC, 'icon-512.png'), png(files['icon.svg'], 512));
writeFileSync(join(PUBLIC, 'icon-maskable-512.png'), png(files['icon-maskable.svg'], 512));
writeFileSync(join(PUBLIC, 'apple-touch-icon.png'), png(icon({ pad: 7, radius: 0 }), 180));
console.log('Wrote the SVGs and PNGs in desk/public.');
