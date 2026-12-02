// The noctcore/uploads identity: the mark, the logos, the icons and the docs hero.
// The README headers and the social preview are rendered by the shared
// generator in noctcore/.github (brand/specs/uploads.json); see README.md.
// All visible lettering is converted to paths.
import console from 'node:console';
import { writeFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';

import * as fontkit from 'fontkit';

const directory = new URL('./', import.meta.url);
const font = fontkit.openSync(fileURLToPath(new URL('fonts/Manrope.ttf', directory)));
const sans = font.getVariation({ wght: 550 });
const display = font.getVariation({ wght: 600 });
const mono = fontkit.openSync(fileURLToPath(new URL('fonts/DMMono-Regular.ttf', directory)));

// The noctcore night and paper palettes (noctcore/.github brand/tokens.json).
const palettes = {
  dark: {
    background: '#17212D',
    foreground: '#F0F3F6',
    accent: '#AAC8E2',
    secondary: '#B3BEC9',
    line: '#405367',
    grid: '#253344',
    raised: '#202F40',
    side: '#2C4055',
    stop: '#D9A08E',
    shadow: '#101924',
  },
  light: {
    background: '#F6F5F1',
    foreground: '#202B39',
    accent: '#355E87',
    secondary: '#596773',
    line: '#B9C6D0',
    grid: '#E3E6E6',
    raised: '#EDF0F1',
    side: '#CCD8E1',
    stop: '#92513E',
    shadow: '#DDE2E4',
  },
};
const round = (value) => Number(value.toFixed(3));
const escape = (value) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');

function lettering(value, x, y, size, color, face = sans, spacing = 0) {
  const run = face.layout(value);
  const scale = size / face.unitsPerEm;
  const preciseScale = Number(scale.toFixed(6));
  let cursor = x;
  const paths = run.glyphs
    .map((glyph, index) => {
      const position = run.positions[index];
      const d = glyph.path.toSVG();
      const out = d
        ? `<path d="${d}" transform="translate(${round(cursor + position.xOffset * scale)} ${round(y - position.yOffset * scale)}) scale(${preciseScale} ${-preciseScale})"/>`
        : '';
      cursor += position.xAdvance * scale + spacing;
      return out;
    })
    .join('');
  return `<g fill="${color}" aria-label="${escape(value)}">${paths}</g>`;
}

function measure(value, size, face = sans, spacing = 0) {
  const run = face.layout(value);
  const scale = size / face.unitsPerEm;
  return run.positions.reduce((sum, position) => sum + position.xAdvance * scale + spacing, 0);
}

/** Text centred on x. */
const centred = (value, x, y, size, color, face = sans, spacing = 0) =>
  lettering(value, x - measure(value, size, face, spacing) / 2, y, size, color, face, spacing);

function document(width, height, title, description, content) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title desc"><title id="title">${escape(title)}</title><desc id="desc">${escape(description)}</desc>${content}</svg>\n`;
}

function rectangle(x, y, width, height, fill, radius = 0, stroke = 'none') {
  return `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${radius}" fill="${fill}" stroke="${stroke}"/>`;
}

function line(path, color, width = 1, extra = '') {
  return `<path d="${path}" fill="none" stroke="${color}" stroke-width="${width}" ${extra}/>`;
}

/*
 * The mark: a drop slot. A box closed on every side but the one slot a grant
 * opens, with the file (the core) resting inside below the slot, where only
 * the checks reach it. Same parts as every noctcore mark: a 64 unit canvas,
 * occupied area 12..52, a four unit grid, eight unit strokes and an eight unit
 * core. Kept in step with `marks.uploads` in noctcore/.github
 * brand/generator/brand.mjs.
 */
const RECTS = [
  [12, 12, 16, 8],
  [36, 12, 16, 8],
  [12, 20, 8, 24],
  [44, 20, 8, 24],
  [12, 44, 40, 8],
  [28, 32, 8, 8],
];
const NAME = 'noctcore/uploads';
const rectPath = (rects, dy = 0) =>
  rects.map(([x, y, w, h]) => `M${x} ${y + dy}h${w}v${h}h${-w}z`).join('');
const geometry = `<path d="${rectPath(RECTS)}"/>`;

function mark(x, y, size, color) {
  return `<g transform="translate(${x} ${y}) scale(${round(size / 64)})" fill="${color}">${geometry}</g>`;
}

function lockup(x, y, scale, palette) {
  return `<g transform="translate(${x} ${y}) scale(${scale})">${mark(0, 0, 64, palette.accent)}${lettering(NAME, 72, 47, 43, palette.foreground, display, -0.4)}</g>`;
}

function grid(palette, width, height) {
  return `<defs><pattern id="grid" width="40" height="40" patternUnits="userSpaceOnUse"><path d="M40 0H0V40" fill="none" stroke="${palette.grid}" stroke-width="1"/></pattern></defs>${rectangle(0, 0, width, height, palette.background)}<g opacity=".48">${rectangle(0, 0, width, height, 'url(#grid)')}</g>`;
}

/** The mark as a solid block: side faces below, the face on top, a hairline on its upper edges. */
function block(cx, cy, size, palette) {
  return (
    `<g transform="translate(${round(cx - size / 2)} ${round(cy - size / 2)}) scale(${round(size / 64)})">` +
    `<path d="${rectPath(RECTS, 6)}" fill="${palette.side}"/>` +
    `<path d="${rectPath(RECTS)}" fill="${palette.accent}"/>` +
    line('M12 12h16M36 12h16M28 32h8M20 44h24', palette.foreground, 0.55) +
    '</g>'
  );
}

/*
 * In the hero a block is lifted so the route runs through the middle of the
 * core: the file sits on the line, inside the box.
 */
const lift = (size) => (4 * size) / 64;

/** Where the top of the box sits for a step of `size` on a route at cy. */
const blockTop = (cy, size) => cy - lift(size) - size / 2 + (12 * size) / 64;

function tick(x, y, palette, back = false) {
  const d = back ? -1 : 1;
  return line(`M${x - 4 * d} ${y - 5}L${x + 3 * d} ${y}L${x - 4 * d} ${y + 5}`, palette.accent, 2);
}

/** A stopped branch: a copper label, a dashed leader, a perpendicular cap with a dot. */
function stopped(label, lx, ly, capX, capY, palette, bendX = capX) {
  const w = measure(label, 16, mono);
  const sx = lx + w / 2;
  const bendY = Math.max(ly + 22, capY - 40);
  return (
    lettering(label, lx, ly, 16, palette.stop, mono) +
    line(
      `M${round(sx)} ${ly + 12}V${round(bendY)}L${round(bendX)} ${round(bendY + 18)}V${round(capY)}`,
      palette.stop,
      2,
      'stroke-dasharray="5 7"',
    ) +
    line(`M${round(capX - 9)} ${round(capY)}h18`, palette.stop, 3) +
    `<circle cx="${round(capX)}" cy="${round(capY)}" r="3" fill="${palette.stop}"/>`
  );
}

/** A step: block, leader, name and the detail line that says what it does. */
function step(x, y, size, name, detail, palette) {
  return (
    block(x, y - lift(size), size, palette) +
    line(`M${x} ${y + size / 2 + 10}v16`, palette.line, 1) +
    centred(name, x, y + size / 2 + 50, 22, palette.foreground, display) +
    centred(detail, x, y + size / 2 + 74, 14, palette.secondary, mono)
  );
}

/*
 * The hero: the two paths the package owns, drawn in the banner's language.
 * Top, one upload from intent to committed: the single-use grant, the seal
 * (the staged bytes copied to a key the client cannot write), the sniff and
 * the scan, both reading the sealed copy. Bottom, one proxied body through
 * your API into stage/: auth's csrfGate, the length checks in receive() and
 * the guard that counts every byte.
 */
function hero(palette) {
  const S = 72;
  // Branches land on the slot, the one way into the box.
  const cap = (x) => x;
  let c = grid(palette, 1040, 680);

  // ONE UPLOAD
  c += lettering('ONE UPLOAD / INTENT TO COMMITTED', 52, 46, 14, palette.secondary, mono, 1.2);
  const y = 226;
  const xs = [230, 410, 590, 800];
  c += `<path d="M64 ${y + 14}H986v12H64z" fill="${palette.raised}" stroke="${palette.line}"/>`;
  c += line(`M70 ${y}H980`, palette.accent, 3);
  for (const x of [118, 320, 500, 695, 900]) c += tick(x, y, palette);
  c += stopped('replayed grant', 104, 104, cap(xs[0]), blockTop(y, S), palette);
  c += stopped('renamed HTML', 466, 104, cap(xs[2]), blockTop(y, S), palette);
  c += stopped('malware', 690, 134, cap(xs[3]), blockTop(y, S), palette);
  c += step(xs[0], y, S, 'grant', 'one atomic take', palette);
  c += step(xs[1], y, S, 'seal', 'copy, ETag pinned', palette);
  c += step(xs[2], y, S, 'sniff', 'first 64 bytes', palette);
  c += step(xs[3], y, S, 'scan', 'fail closed', palette);
  c += `<circle cx="70" cy="${y}" r="7" fill="${palette.background}" stroke="${palette.accent}" stroke-width="3"/>`;
  c += `<circle cx="980" cy="${y}" r="9" fill="${palette.accent}"/>`;
  c += `<circle cx="980" cy="${y}" r="16" fill="none" stroke="${palette.line}"/>`;
  c += lettering('intent', 52, y + 44, 15, palette.foreground, mono);
  c += lettering(
    'committed',
    988 - measure('committed', 15, mono),
    y - 30,
    15,
    palette.foreground,
    mono,
  );

  // ONE PROXIED BODY
  const top = 384;
  c += line(`M52 ${top}H988`, palette.line, 1, 'opacity=".7"');
  c += lettering(
    'ONE PROXIED BODY / YOUR API TO STAGE',
    52,
    top + 42,
    14,
    palette.secondary,
    mono,
    1.2,
  );
  const by = 556;
  const bx = [300, 530, 760];
  c += `<path d="M64 ${by + 14}H986v12H64z" fill="${palette.raised}" stroke="${palette.line}"/>`;
  c += line(`M70 ${by}H980`, palette.accent, 3);
  for (const x of [118, 415, 645, 880]) c += tick(x, by, palette);
  c += stopped('cross-site POST', 150, top + 72, cap(bx[0]), blockTop(by, S), palette);
  c += stopped('chunked body', 396, top + 102, cap(bx[1]), blockTop(by, S), palette);
  c += stopped('oversize body', 618, top + 72, cap(bx[2]), blockTop(by, S), palette);
  c += step(bx[0], by, S, 'csrfGate', 'headers only', palette);
  c += step(bx[1], by, S, 'receive', 'exact length', palette);
  c += step(bx[2], by, S, 'guard', 'counts every byte', palette);
  c += `<circle cx="70" cy="${by}" r="7" fill="${palette.background}" stroke="${palette.accent}" stroke-width="3"/>`;
  c += `<circle cx="980" cy="${by}" r="9" fill="${palette.accent}"/>`;
  c += `<circle cx="980" cy="${by}" r="16" fill="none" stroke="${palette.line}"/>`;
  c += lettering('POST', 52, by + 44, 15, palette.foreground, mono);
  c += lettering(
    'stage/',
    988 - measure('stage/', 15, mono),
    by - 30,
    15,
    palette.foreground,
    mono,
  );
  return c;
}

const outputs = new Map();
const save = (name, source) => outputs.set(name, source);
const description =
  'A box closed on every side but one slot, with the file, the visible core, resting inside below it.';
const tile =
  rectangle(0, 0, 64, 64, palettes.dark.background, 12) + mark(0, 0, 64, palettes.dark.accent);
save('icon.svg', document(64, 64, NAME, description, tile));
save('favicon.svg', document(64, 64, NAME, description, tile));
save('icon-mono.svg', document(64, 64, NAME, description, mark(0, 0, 64, 'currentColor')));

const heroDescription =
  "Top: one upload from intent to committed. The grant is 32 random bytes stored as its hash and spent with one atomic take, so a replayed grant is refused; the seal copies the staged bytes to a server-minted key with the ETag pinned, so the client can no longer change what is checked; the sniff reads the first 64 bytes of that sealed copy, so HTML renamed to .png is refused; the full scan fails closed, so malware is refused. Bottom: one proxied body through your API into stage/. Auth's csrfGate reads headers only and refuses a cross-site POST before any parser runs; receive() takes only application/octet-stream with an exact Content-Length, so a chunked body is refused, and spends the grant before the first byte; the guard counts every byte and refuses a body past the declared size.";
const logoWidth = Math.ceil(72 + measure(NAME, 43, display, -0.4));
for (const theme of ['dark', 'light']) {
  const palette = palettes[theme];
  const logo = document(logoWidth, 64, NAME, description, lockup(0, 0, 1, palette));
  save(`logo-${theme}.svg`, logo);
  if (theme === 'light') save('logo.svg', logo);
  save(
    `hero-${theme}.svg`,
    document(1040, 680, 'One upload, one proxied body', heroDescription, hero(palette)),
  );
}

for (const [name, source] of outputs) writeFileSync(new URL(name, directory), source);
console.log(`Wrote ${outputs.size} outlined SVG sources.`);
