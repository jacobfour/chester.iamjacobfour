import { Chess } from './engine/chess.js';

const $ = id => document.getElementById(id);
const FILES = 'abcdefgh';
const COLORS = { g: '#2ecc71', y: '#f1c40f', r: '#e74c3c' };
const N = 24;                 // cell feature resolution
const EMPTY_FRAC = 0.08;      // below this foreground fraction a cell is empty
const START_FEN_PLACEMENT = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';

/* -------------------------------------------- King's Gambit opening book */
// Whenever it's White's move in one of these positions, the book move is shown as "best".
const KG_LINES = [
  'e4 e5 f4 exf4 Nf3 g5 h4 g4 Ne5 Nf6 Bc4 d5 exd5 Bd6 O-O',
  'e4 e5 f4 exf4 Nf3 g5 Bc4 g4 O-O gxf3 Qxf3',
  'e4 e5 f4 exf4 Nf3 d5 exd5 Nf6 Bb5+ c6 dxc6 Nxc6 O-O',
  'e4 e5 f4 exf4 Nf3 Nf6 e5 Nh5 Be2 d6 d4',
  'e4 e5 f4 exf4 Nf3 Be7 Bc4 Bh4+ g3 fxg3 O-O gxh2+ Kh1',
  'e4 e5 f4 exf4 Nf3 Nc6 Bc4',
  'e4 e5 f4 exf4 Nf3 h6 d4 g5 h4',
  'e4 e5 f4 Bc5 Nf3 d6 c3 Nf6 d4',
  'e4 e5 f4 Bc5 Nf3 Nf6 Nc3',
  'e4 e5 f4 d5 exd5 exf4 Nf3 Nf6 Bc4',
  'e4 e5 f4 d5 exd5 Qxd5 Nc3',
  'e4 e5 f4 Qh4+ g3',
  'e4 e5 f4 Nc6 Nf3',
  'e4 e5 f4 Nf6 Nc3',
];
const BOOK = new Map();          // "placement w" -> Set of uci moves
(function buildBook() {
  for (const line of KG_LINES) {
    const g = new Chess();
    for (const san of line.split(' ')) {
      const key = g.fen().split(' ').slice(0, 2).join(' ');
      const mv = g.move(san);
      if (!mv) { console.warn('bad book move', san, 'in', line); break; }
      if (mv.color === 'w') {
        if (!BOOK.has(key)) BOOK.set(key, new Set());
        BOOK.get(key).add(mv.from + mv.to + (mv.promotion || ''));
      }
    }
  }
})();

/* ------------------------------------------------------------------ state */
const video = document.createElement('video'); video.muted = true; video.playsInline = true;
const frame = $('frame'), fctx = frame.getContext('2d', { willReadFrequently: true });
const ov = $('overlay'), octx = ov.getContext('2d');
const cell = document.createElement('canvas'); cell.width = cell.height = N;
const cctx = cell.getContext('2d', { willReadFrequently: true });

const load = k => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));

let sel = load('csc.sel');                  // {x,y,size} in video pixels
let templates = load('csc.tpl3') || [];      // [{t:'wP', f:[...]}]
let selecting = false, dragStart = null, streaming = false;
$('orient').value = load('csc.orient2') || 'auto';

let grid = null;                // live recognised board (64, index rank*8+file)
let liveKey = '', pendingKey = '', pendingCount = 0, analyzedKey = '';
let lastStableGrid = null, movedColor = null, unsure = 0;
let cur = null;                 // current analysis
let marks = [];                 // what to draw
let pickedSq = null;            // piece picked on the side board
let result = null;              // ranked moves

// Orientation: 'auto' works it out from the position itself (white pawns sit below black pawns).
let autoWB = true;
const orientMode = () => $('orient').value;
const whiteBottom = () => orientMode() === 'auto' ? autoWB : orientMode() === 'white';
function showOrient() {
  $('orient').options[0].textContent = 'Orientation: auto (' + (autoWB ? 'White' : 'Black') + ' at bottom)';
}
const setStatus = (t, cls = '') => { const s = $('status'); s.textContent = t; s.className = 'status ' + cls; };
const sqName = (f, r) => FILES[f] + (r + 1);
const parseSq = s => ({ file: FILES.indexOf(s[0]), rank: +s[1] - 1 });
const toXY = (f, r) => whiteBottom() ? { x: f, y: 7 - r } : { x: 7 - f, y: r };
const fromXY = (c, r) => whiteBottom() ? { file: c, rank: 7 - r } : { file: 7 - c, rank: r };

/* ----------------------------------------------------------------- engine */
const engine = new Worker('./engine/stockfish-19-lite-single.js');
const send = c => engine.postMessage(c);
let skip = 0, running = false;
engine.onmessage = e => {
  const line = typeof e.data === 'string' ? e.data : '';
  if (line === 'uciok') send('isready');
  else if (line === 'readyok') $('eng').textContent = 'Stockfish 19 · WASM';
  else if (line.startsWith('info') && line.includes(' pv ') && !skip && cur) {
    if (line.includes('lowerbound') || line.includes('upperbound')) return;
    const m = line.match(/depth (\d+).*?multipv (\d+) score (cp|mate) (-?\d+).*? pv (\S+)/);
    if (!m) return;
    const d = +m[1], mp = +m[2], v = +m[4];
    const cp = m[3] === 'cp' ? v : Math.sign(v) * (10000 - Math.abs(v) * 10);
    const label = m[3] === 'cp' ? (v >= 0 ? '+' : '') + (v / 100).toFixed(2) : (v > 0 ? '+M' : '-M') + Math.abs(v);
    void mp;       // keyed by move, not slot: the engine can re-report a move under another slot within one depth
    (cur.depths[d] ||= {})[m[5]] = { uci: m[5], cp, label };
    if (Object.keys(cur.depths[d]).length === cur.n) { cur.doneDepth = Math.max(cur.doneDepth, d); rank(false); }
  } else if (line.startsWith('bestmove')) {
    if (skip) { skip--; return; }
    running = false;
    if (cur) rank(true);
  }
};
send('uci');

/* ---- coach strength (Elo) ---- */
// Lower Elo = shallower search (sees fewer tactics) and more forgiving colours.
const DEPTHS = [[100, 1], [400, 1], [800, 2], [1200, 4], [1600, 8], [2000, 12], [2500, 16], [3000, 20]];
const elo = () => +$('elo').value;
function depthFor(e) {
  for (let i = 1; i < DEPTHS.length; i++) if (e <= DEPTHS[i][0]) {
    const [x0, y0] = DEPTHS[i - 1], [x1, y1] = DEPTHS[i];
    return Math.max(1, Math.round(y0 + (y1 - y0) * (e - x0) / (x1 - x0)));
  }
  return 20;
}
function tolerances(e) {                // win-chance loss still counted as green / yellow
  const t = Math.max(0, Math.min(1, (2500 - e) / 2100));   // 0 at 2500+, 1 at 400
  return { green: 0.04 + 0.06 * t, yellow: 0.15 + 0.15 * t };
}
function eloHint(v) {
  return v < 800 ? '(beginner)' : v < 1400 ? '(casual)' : v < 2000 ? '(club player)' : v < 2600 ? '(master)' : '(grandmaster)';
}

const winP = cp => 1 / (1 + Math.exp(-Math.max(-1000, Math.min(1000, cp)) / 400));

function startAnalysis(fen) {
  if (running) { send('stop'); skip++; running = false; }
  const g = new Chess(fen), moves = g.moves({ verbose: true });
  cur = { fen, moves, n: Math.min(moves.length, 80), depths: {}, doneDepth: 0 };
  result = null; pickedSq = null; marks = [];
  if (!moves.length) { setStatus(g.in_checkmate() ? 'Checkmate — game over.' : 'Stalemate / no legal moves.', 'warn'); renderAll(); return; }
  setStatus('Analysing… (' + moves.length + ' legal moves)', 'ok');
  running = true;
  send('setoption name MultiPV value ' + cur.n);
  send('position fen ' + fen);
  send('go depth ' + depthFor(elo()) + ' movetime 4000');
  renderAll();
}

function rank(final) {
  if (!cur) return;
  let d = cur.doneDepth, lines = cur.depths[d];
  if (!lines) {                // no fully finished depth yet (only at the very end)
    const ds = Object.keys(cur.depths).map(Number).sort((a, b) => b - a);
    if (!ds.length) return;
    d = ds[0]; lines = cur.depths[d];
  }
  const byUci = {};
  Object.values(lines).forEach(l => byUci[l.uci] = l);
  const rows = cur.moves.map(m => {
    const uci = m.from + m.to + (m.promotion || '');
    const l = byUci[uci];
    return l ? { m, uci, san: m.san, cp: l.cp, label: l.label, wp: winP(l.cp) } : null;
  }).filter(Boolean).sort((a, b) => b.wp - a.wp || b.cp - a.cp);
  if (!rows.length) return;
  const best = rows[0].wp;
  const tol = tolerances(elo());
  rows.forEach(r => { const loss = best - r.wp; r.cls = loss <= tol.green ? 'g' : loss <= tol.yellow ? 'y' : 'r'; });
  rows[0].cls = 'g';
  // King's Gambit book: on White's move, a book move always counts as the best move.
  const bookSet = BOOK.get(cur.fen.split(' ').slice(0, 2).join(' '));
  const bookRow = bookSet && rows.find(r => bookSet.has(r.uci));
  if (bookRow) {
    rows.splice(rows.indexOf(bookRow), 1); rows.unshift(bookRow);
    bookRow.cls = 'g'; bookRow.book = true;
  }
  result = { rows, depth: d, final };
  const first = rows[0], last = rows[rows.length - 1];
  const okRow = rows.find(r => r.cls === 'y') || null;     // only a genuinely "ok" move counts
  const pick = { best: first, ok: okRow, worst: last };
  result.pick = pick;
  setStatus((final ? 'Done' : 'Analysing') + ' · depth ' + d + ' · ' + (cur.fen.split(' ')[1] === 'w' ? 'White' : 'Black') + ' to move', 'ok');
  buildMarks();
  renderAll();
}

function buildMarks() {
  marks = [];
  if (!result) return;
  if (pickedSq) {
    result.rows.filter(r => r.m.from === pickedSq).forEach(r => marks.push({ from: r.m.from, to: r.m.to, color: COLORS[r.cls], kind: 'dot' }));
    return;
  }
  const { best, ok, worst } = result.pick;
  [worst, ok, best].forEach(r => {                      // best drawn last = on top
    if (r) marks.push({ from: r.m.from, to: r.m.to, color: COLORS[r.cls], kind: 'arrow' });
  });
}

/* ------------------------------------------------------ board recognition */
function cellFeature(col, row) {
  const cw = sel.size / 8, inset = cw * 0.06;   // skip the edges, where neighbouring squares bleed in
 
  cctx.drawImage(frame, sel.x + col * cw + inset, sel.y + row * cw + inset, cw - 2 * inset, cw - 2 * inset, 0, 0, N, N);
  const d = cctx.getImageData(0, 0, N, N).data;
  // background = median colour of the four cell corners (works with highlights)
  const ch = [[], [], []];
  for (const [x0, y0] of [[0, 0], [N - 3, 0], [0, N - 3], [N - 3, N - 3]])
    for (let y = y0; y < y0 + 3; y++) for (let x = x0; x < x0 + 3; x++) {
      const i = (y * N + x) * 4; ch[0].push(d[i]); ch[1].push(d[i + 1]); ch[2].push(d[i + 2]);
    }
  const bg = ch.map(a => a.sort((p, q) => p - q)[a.length >> 1]);
  const mask = new Uint8Array(N * N);
  for (let p = 0; p < N * N; p++) {
    const i = p * 4;
    mask[p] = Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]) > 30 ? 1 : 0;
  }
  // flood fill the outside; anything non-outside is part of the piece (fills white-on-light interiors)
  const outside = new Uint8Array(N * N), stack = [];
  const push = p => { if (!mask[p] && !outside[p]) { outside[p] = 1; stack.push(p); } };
  for (let i = 0; i < N; i++) { push(i); push((N - 1) * N + i); push(i * N); push(i * N + N - 1); }
  while (stack.length) {
    const p = stack.pop(), x = p % N, y = (p / N) | 0;
    if (x > 0) push(p - 1); if (x < N - 1) push(p + 1); if (y > 0) push(p - N); if (y < N - 1) push(p + N);
  }
  const f = new Float32Array(N * N); let fg = 0;
  for (let p = 0; p < N * N; p++) {
    if (outside[p]) { f[p] = -1; continue; }
    fg++; const i = p * 4;
    f[p] = (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) / 255;
  }
  return { f, frac: fg / (N * N) };
}

// Difference between two piece images, with image b shifted by (dx, dy) pixels.
function dist(a, b, dx = 0, dy = 0) {
  let s = 0, u = 0;
  for (let py = 0; py < N; py++) for (let px = 0; px < N; px++) {
    const bx = px - dx, by = py - dy;
    const x = a[py * N + px], y = bx >= 0 && bx < N && by >= 0 && by < N ? b[by * N + bx] : -1;
    if (x < 0 && y < 0) continue;
    u++;
    s += (x < 0 || y < 0) ? 1 : Math.abs(x - y) * 0.7;
  }
  return u ? s / u : 1;
}

// Best match over small offsets, so a slightly crooked board selection doesn't turn a king into a knight.
function alignedDist(a, b) {
  let best = 9;
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    const d = dist(a, b, dx, dy); if (d < best) best = d;
  }
  return best;
}

// Brightness of a piece = the share of its pixels that are bright.
function brightness(f) {
  let n = 0, hi = 0;
  for (let i = 0; i < f.length; i++) if (f[i] >= 0) { n++; if (f[i] > 0.6) hi++; }
  return n ? hi / n : 0;
}

function classify(f) {
  // Find the closest shape of each colour, then weigh shape and brightness together. Comparing like
  // with like copes with art such as a white knight with lots of dark linework, and keeps a second queen the right colour.
  const near = { w: { t: 'wP', d: 9, s: 1 }, b: { t: 'bP', d: 9, s: 0 } };
  for (const t of templates) {
    if (t.s === undefined) t.s = brightness(t.f);
    const d = alignedDist(f, t.f), c = near[t.t[0]];
    if (d < c.d) { c.t = t.t; c.d = d; c.s = t.s; }
  }
  const v = brightness(f);
  const score = c => c.d + Math.abs(v - c.s);          // shape mismatch + brightness mismatch
  return score(near.w) <= score(near.b) ? near.w : near.b;
}

function readBoard() {
  const g = new Array(64).fill(null), bright = new Array(64).fill(0); let un = 0;
  for (let row = 0; row < 8; row++) for (let col = 0; col < 8; col++) {
    const { f, frac } = cellFeature(col, row);
    if (frac < EMPTY_FRAC) continue;
    const { t, d } = classify(f);
    if (d > 0.6) un++;
    const { file, rank } = fromXY(col, row);
    g[rank * 8 + file] = t;
    bright[rank * 8 + file] = brightness(f);
  }
  fixKings(g, bright);
  unsure = un;
  return orientMode() === 'auto' ? autoOrient(g) : g;
}

// Each side has exactly one king, so two "white" kings and no black one means the darker one is black (or vice versa).
function fixKings(g, bright) {
  for (const [two, none] of [['wK', 'bK'], ['bK', 'wK']]) {
    const at = g.flatMap((p, i) => p === two ? [i] : []);
    if (at.length !== 2 || g.includes(none)) continue;
    at.sort((a, b) => bright[a] - bright[b]);
    g[none === 'bK' ? at[0] : at[1]] = none;
  }
}

// Is this reading plausible? White pawns should be below (lower rank than) black pawns; failing that, the kings.
// Flip the whole reading only when it is clearly upside-down, so a lopsided pawn race can't make it flicker.
function autoOrient(g) {
  const avg = p => { let s = 0, n = 0; g.forEach((q, i) => { if (q === p) { s += i >> 3; n++; } }); return n ? s / n : null; };
  const wp = avg('wP'), bp = avg('bP'), wk = avg('wK'), bk = avg('bK');
  let score = 0;
  if (wp !== null && bp !== null) score = bp - wp;
  else if (wk !== null && bk !== null) score = (bk - wk) * 0.5;
  if (score < -1.5) {                         // upside-down: rotate the reading 180°
    autoWB = !autoWB; showOrient(); renderAll();
    return g.slice().reverse();
  }
  return g;
}

function calibrate() {
  if (!streaming || !sel) { setStatus('Share your screen and select the board first.', 'warn'); return; }
  drawFrame();
  if (orientMode() === 'auto') {            // at the start position the side with the brighter pieces is White
    let top = 0, nt = 0, bot = 0, nb = 0;
    for (let row = 0; row < 8; row++) for (let col = 0; col < 8; col++) {
      if (row > 1 && row < 6) continue;
      const { f, frac } = cellFeature(col, row);
      if (frac < EMPTY_FRAC) continue;
      if (row < 2) { top += brightness(f); nt++; } else { bot += brightness(f); nb++; }
    }
    if (nt && nb) { autoWB = bot / nb > top / nt; showOrient(); }
  }
  const startRows = { 0: 'RNBQKBNR', 1: 'PPPPPPPP', 6: 'pppppppp', 7: 'rnbqkbnr' };
  const tpl = []; let bad = 0;
  for (let row = 0; row < 8; row++) for (let col = 0; col < 8; col++) {
    const { file, rank } = fromXY(col, row);
    const ch = startRows[rank] && startRows[rank][file];
    const { f, frac } = cellFeature(col, row);
    if (ch) {
      if (frac < EMPTY_FRAC) bad++;
      else tpl.push({ t: (ch === ch.toUpperCase() ? 'w' : 'b') + ch.toUpperCase(), f: Array.from(f, v => Math.round(v * 100) / 100) });
    } else if (frac >= EMPTY_FRAC) bad++;
  }
  if (bad) { setStatus(`That doesn't look like the starting position with ${whiteBottom() ? 'White' : 'Black'} at the bottom (${bad} squares off). Check the board selection, then calibrate on a fresh game.`, 'err'); return; }
  templates = tpl; save('csc.tpl3', templates);
  analyzedKey = ''; pendingKey = ''; lastStableGrid = null; movedColor = null;
  setStatus('Calibrated! I learned this site\'s pieces. Play on — I\'ll color the moves.', 'ok');
  $('hint').textContent = 'Tip: calibrate once per site / piece set. You can change board orientation any time.';
}

/* ----------------------------------------------------------- FEN & turns */
const placementOf = g => {
  const rows = [];
  for (let r = 7; r >= 0; r--) {
    let s = '', e = 0;
    for (let f = 0; f < 8; f++) {
      const p = g[r * 8 + f];
      if (!p) { e++; continue; }
      if (e) { s += e; e = 0; }
      s += p[0] === 'w' ? p[1] : p[1].toLowerCase();
    }
    rows.push(s + (e || ''));
  }
  return rows.join('/');
};
const keyOf = g => g.map(p => p || '--').join('');

function castling(g) {
  let c = '';
  if (g[4] === 'wK') { if (g[7] === 'wR') c += 'K'; if (g[0] === 'wR') c += 'Q'; }
  if (g[60] === 'bK') { if (g[63] === 'bR') c += 'k'; if (g[56] === 'bR') c += 'q'; }
  return c || '-';
}

function updateMover(g) {
  if (lastStableGrid) {
    let changed = 0; const vac = [];
    for (let i = 0; i < 64; i++) if (lastStableGrid[i] !== g[i]) { changed++; if (lastStableGrid[i] && !g[i]) vac.push(lastStableGrid[i][0]); }
    if (changed && changed <= 4 && vac.length && vac.every(c => c === vac[0])) movedColor = vac[0];
    else if (changed) movedColor = null;
  }
  lastStableGrid = g;
}

function illegalForTurn(fen) {         // is the side NOT to move in check?
  const p = fen.split(' '); p[1] = p[1] === 'w' ? 'b' : 'w';
  const t = new Chess();
  return !t.load(p.join(' ')) ? false : t.in_check();
}

function chooseFen(g) {
  const place = placementOf(g);
  const kings = g.filter(p => p === 'wK').length === 1 && g.filter(p => p === 'bK').length === 1;
  if (!kings) return { err: "I can't see exactly one king per side — adjust the board selection." };
  const mode = $('turn').value;
  let order;
  if (mode !== 'auto') order = [mode];
  else {
    let first;
    if (movedColor) first = movedColor === 'w' ? 'b' : 'w';
    else if (place === START_FEN_PLACEMENT) first = 'w';
    else first = whiteBottom() ? 'w' : 'b';
    order = [first, first === 'w' ? 'b' : 'w'];
  }
  for (const t of order) {
    const fen = `${place} ${t} ${castling(g)} - 0 1`;
    const test = new Chess();
    if (test.load(fen) && !illegalForTurn(fen)) return { fen };
  }
  return { err: 'That position isn\'t legal — maybe a piece was misread. Try recalibrating.' };
}

/* ------------------------------------------------------------ drawing */
function drawFrame() {
  if (!streaming) return;
  const w = video.videoWidth, h = video.videoHeight;
  if (!w) return;
  if (frame.width !== w || frame.height !== h) { frame.width = ov.width = w; frame.height = ov.height = h; $('viewbox').style.aspectRatio = w + '/' + h; }
  fctx.drawImage(video, 0, 0, w, h);
}

function arrowD(x1, y1, x2, y2, w) {
  const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy) || 1, ux = dx / len, uy = dy / len, nx = -uy, ny = ux;
  const hl = Math.min(w * 2.4, len * 0.6), hw = w * 1.15;
  const bx = x2 - ux * hl, by = y2 - uy * hl, sw = w / 2;
  const P = [[x1 + nx * sw, y1 + ny * sw], [bx + nx * sw, by + ny * sw], [bx + nx * hw, by + ny * hw], [x2, y2],
             [bx - nx * hw, by - ny * hw], [bx - nx * sw, by - ny * sw], [x1 - nx * sw, y1 - ny * sw]];
  return 'M' + P.map(p => p[0].toFixed(2) + ' ' + p[1].toFixed(2)).join('L') + 'Z';
}

/* geometry helper: square -> pixel in a board box */
const sqBox = (sq, ox, oy, size) => {
  const { file, rank } = parseSq(sq), { x, y } = toXY(file, rank), u = size / 8;
  return { x: ox + x * u, y: oy + y * u, u, cx: ox + (x + .5) * u, cy: oy + (y + .5) * u };
};

function drawMarks(ctx, ox, oy, size) {
  const u = size / 8;
  marks.forEach(m => {
    const a = sqBox(m.from, ox, oy, size), b = sqBox(m.to, ox, oy, size);
    ctx.save();
    ctx.globalAlpha = 0.28; ctx.fillStyle = m.color; ctx.fillRect(a.x, a.y, u, u);
    if (m.kind === 'arrow') {
      ctx.fillRect(b.x, b.y, u, u);
      ctx.globalAlpha = 0.85;
      const p = new Path2D(arrowD(a.cx, a.cy, b.cx, b.cy, u * 0.2));
      ctx.fill(p); ctx.lineWidth = Math.max(1, u * 0.03); ctx.strokeStyle = 'rgba(0,0,0,.55)'; ctx.stroke(p);
    } else {
      ctx.globalAlpha = 0.9; ctx.beginPath(); ctx.arc(b.cx, b.cy, u * 0.24, 0, 7); ctx.fill();
      ctx.lineWidth = Math.max(1, u * 0.04); ctx.strokeStyle = 'rgba(0,0,0,.6)'; ctx.stroke();
    }
    ctx.restore();
  });
}

function drawOverlay() {
  octx.clearRect(0, 0, ov.width, ov.height);
  if (!streaming) return;
  const lw = Math.max(2, ov.width / 500);
  if (sel) {
    octx.save();
    octx.strokeStyle = selecting ? '#5aa0ff' : 'rgba(90,160,255,.7)'; octx.lineWidth = lw;
    octx.strokeRect(sel.x, sel.y, sel.size, sel.size);
    if (selecting || !templates.length) {
      octx.lineWidth = 1; octx.strokeStyle = 'rgba(90,160,255,.45)'; octx.beginPath();
      for (let i = 1; i < 8; i++) {
        const o = sel.size / 8 * i;
        octx.moveTo(sel.x + o, sel.y); octx.lineTo(sel.x + o, sel.y + sel.size);
        octx.moveTo(sel.x, sel.y + o); octx.lineTo(sel.x + sel.size, sel.y + o);
      }
      octx.stroke();
    }
    octx.restore();
  }
  if (sel && grid && !selecting && liveKey === analyzedKey) drawMarks(octx, sel.x, sel.y, sel.size);
}

/* --------------------------------------------------------- side board UI */
function renderBoard() {
  const L = '#dfe3ea', D = '#8a9bb0';
  let s = '';
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++)
    s += `<rect x="${x * 10}" y="${y * 10}" width="10" height="10" fill="${(x + y) % 2 ? D : L}"/>`;
  // coordinates
  for (let i = 0; i < 8; i++) {
    const f = whiteBottom() ? FILES[i] : FILES[7 - i], r = whiteBottom() ? 8 - i : i + 1;
    s += `<text x="${i * 10 + 9.2}" y="79" font-size="2.2" text-anchor="end" fill="${(i + 7) % 2 ? D : L}" opacity=".9">${f}</text>`;
    s += `<text x="0.8" y="${i * 10 + 2.8}" font-size="2.2" fill="${i % 2 ? L : D}" opacity=".9">${r}</text>`;
  }
  const showMarks = grid && liveKey === analyzedKey || !grid;
  if (showMarks) marks.forEach(m => {
    const a = sqBox(m.from, 0, 0, 80), b = sqBox(m.to, 0, 0, 80);
    s += `<rect x="${a.x}" y="${a.y}" width="10" height="10" fill="${m.color}" opacity=".35"/>`;
    if (m.kind === 'arrow') s += `<rect x="${b.x}" y="${b.y}" width="10" height="10" fill="${m.color}" opacity=".35"/>`;
  });
  if (grid) for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
    const p = grid[r * 8 + f]; if (!p) continue;
    const { x, y } = toXY(f, r);
    s += `<image href="pieces/${p}.svg" x="${x * 10}" y="${y * 10}" width="10" height="10"/>`;
  }
  if (showMarks) marks.forEach(m => {
    const a = sqBox(m.from, 0, 0, 80), b = sqBox(m.to, 0, 0, 80);
    if (m.kind === 'arrow') s += `<path d="${arrowD(a.cx, a.cy, b.cx, b.cy, 2)}" fill="${m.color}" fill-opacity=".85" stroke="rgba(0,0,0,.55)" stroke-width=".3"/>`;
    else s += `<circle cx="${b.cx}" cy="${b.cy}" r="2.4" fill="${m.color}" fill-opacity=".9" stroke="rgba(0,0,0,.6)" stroke-width=".4"/>`;
  });
  if (pickedSq) { const a = sqBox(pickedSq, 0, 0, 80); s += `<rect x="${a.x}" y="${a.y}" width="10" height="10" fill="none" stroke="#5aa0ff" stroke-width=".7"/>`; }
  $('board').innerHTML = s;
}

function renderCards() {
  const el = $('cards');
  if (!result) {
    el.innerHTML = ['g|Best', 'y|OK', 'r|Worst'].map(x => { const [c, n] = x.split('|'); return `<div class="card empty ${c}"><b>${n}</b><span>—</span></div>`; }).join('');
    $('counts').textContent = '';
    return;
  }
  const { best, ok, worst } = result.pick;
  const row = (r, c, name) => r
    ? `<div class="card ${r.cls}"><b>${name}</b><span>${r.san}<small>${r.label}</small></span></div>`
    : `<div class="card empty ${c}"><b>${name}</b><span><small>none — every other move is a big mistake</small></span></div>`;
  el.innerHTML = row(best, 'g', best && best.book ? "Best · King's Gambit" : 'Best') + row(ok, 'y', 'OK') + row(worst, 'r', 'Worst');
  const n = { g: 0, y: 0, r: 0 }; result.rows.forEach(r => n[r.cls]++);
  $('counts').innerHTML = `<b class="g">${n.g}</b> green · <b class="y">${n.y}</b> yellow · <b class="r">${n.r}</b> red of ${result.rows.length} legal moves`;
}

function renderAll() { renderBoard(); renderCards(); }

$('board').addEventListener('click', e => {
  if (!result || !grid) return;
  const r = $('board').getBoundingClientRect();
  const col = Math.floor((e.clientX - r.left) / r.width * 8), row = Math.floor((e.clientY - r.top) / r.height * 8);
  const { file, rank } = fromXY(col, row), sq = sqName(file, rank);
  pickedSq = pickedSq === sq || !result.rows.some(x => x.m.from === sq) ? null : sq;
  buildMarks(); renderAll();
});

/* --------------------------------------------------------- main loop */
// A new game on screen (both sides still on their two home rows) that we read wrongly means the saved
// calibration is for other pieces, e.g. the site's theme changed. Learn the new ones without being asked.
const looksUnplayed = g => g.every((p, i) => !!p === ((i >> 3) < 2 || (i >> 3) > 5));
const needsRelearn = g => orientMode() === 'auto' && looksUnplayed(g) && placementOf(g) !== START_FEN_PLACEMENT;

let tickN = 0;
function tick() {
  drawFrame();
  tickN++;
  if (streaming && sel && templates.length && !selecting && tickN % 3 === 0) {
    grid = readBoard();
    liveKey = keyOf(grid);
    if (liveKey === pendingKey) pendingCount++; else { pendingKey = liveKey; pendingCount = 1; }
    if (needsRelearn(grid)) { if (pendingCount >= 3) calibrate(); }   // wait for the screen to settle
    else if (pendingCount >= 2 && liveKey !== analyzedKey) onStable(grid);
    $('fen').value = placementOf(grid) + (unsure ? `   (${unsure} unsure squares)` : '');
  }
  drawOverlay();
  drawPip();
}

function onStable(g) {
  const key = keyOf(g);
  const first = !lastStableGrid;
  updateMover(g);
  void first;
  analyzedKey = key; marks = []; result = null; pickedSq = null;
  const { fen, err } = chooseFen(g);
  if (err) { cur = null; if (running) { send('stop'); skip++; running = false; } setStatus(err, 'warn'); renderAll(); return; }
  startAnalysis(fen);
}
$('elo').value = load('csc.elo') || 1800;
$('elo').oninput = () => {
  const v = elo(); $('ev').textContent = v; $('elohint').textContent = eloHint(v); save('csc.elo', v);
  document.querySelectorAll('#presets button').forEach(b => b.classList.toggle('on', +b.dataset.elo === v));
};
$('elo').onchange = () => { analyzedKey = ''; pendingCount = 0; };      // re-analyse at the new strength
document.querySelectorAll('#presets button').forEach(b => b.onclick = () => { $('elo').value = b.dataset.elo; $('elo').oninput(); $('elo').onchange(); });
$('elo').oninput();
$('turn').onchange = () => { analyzedKey = ''; pendingCount = 0; };
$('orient').onchange = () => { save('csc.orient2', $('orient').value); showOrient(); analyzedKey = ''; pendingKey = ''; if (templates.length) setStatus('Orientation changed.', 'ok'); renderAll(); };

// Drive the loop from a Web Worker timer: browsers throttle setInterval in background tabs
// (to ~1/sec), but worker timers keep running, so the coach still works while you're on the game's tab.
const timer = new Worker(URL.createObjectURL(new Blob(['setInterval(()=>postMessage(0),150)'], { type: 'text/javascript' })));
timer.onmessage = tick;

/* ------------------------------------------------- screen share + select */
$('share').onclick = async () => {
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 15 }, audio: false });
    video.srcObject = stream; await video.play();
    streaming = true; $('placeholder').style.display = 'none';
    stream.getVideoTracks()[0].onended = () => { streaming = false; $('placeholder').style.display = ''; $('placeholder').textContent = 'Screen sharing stopped.'; setStatus('Screen sharing stopped.', 'warn'); };
    setTimeout(() => {
      if (!sel) { startSelect(); }
      else setStatus(templates.length ? 'Watching the board you selected earlier. Re-select if it moved.' : 'Board selected. Put the game at the starting position, then Calibrate.', 'ok');
    }, 300);
  } catch (e) { setStatus('Screen share was cancelled or blocked: ' + e.message, 'err'); }
};

function startSelect() {
  if (!streaming) { setStatus('Share your screen first.', 'warn'); return; }
  selecting = true; $('viewbox').classList.add('selecting'); $('select').classList.add('on');
  $('hint').textContent = 'Drag a square around the chessboard (corner to corner). Arrow keys nudge, [ and ] resize, Enter to finish.';
  setStatus('Drag a box over the chessboard.', 'ok');
}
function endSelect() {
  selecting = false; $('viewbox').classList.remove('selecting'); $('select').classList.remove('on');
  if (sel) { save('csc.sel', sel); setStatus(templates.length ? 'Board selected.' : 'Board selected. Put the game at the starting position, pick which side is at the bottom, then Calibrate.', 'ok'); $('hint').textContent = 'Not lined up? Re-select the board. Calibration must be redone if you move it.'; }
}
$('select').onclick = () => selecting ? endSelect() : startSelect();

const toVid = e => { const r = ov.getBoundingClientRect(); return { x: (e.clientX - r.left) * ov.width / r.width, y: (e.clientY - r.top) * ov.height / r.height }; };
ov.addEventListener('pointerdown', e => { if (!selecting) return; dragStart = toVid(e); ov.setPointerCapture(e.pointerId); });
ov.addEventListener('pointermove', e => {
  if (!selecting || !dragStart) return;
  const p = toVid(e), dx = p.x - dragStart.x, dy = p.y - dragStart.y, size = Math.min(Math.abs(dx), Math.abs(dy));
  sel = { x: dx < 0 ? dragStart.x - size : dragStart.x, y: dy < 0 ? dragStart.y - size : dragStart.y, size };
});
ov.addEventListener('pointerup', () => { if (dragStart) { dragStart = null; if (sel && sel.size > 40) endSelect(); } });
addEventListener('keydown', e => {
  if (!sel || !selecting) return;
  const k = e.key, s = e.shiftKey ? 5 : 1;
  if (k === 'ArrowLeft') sel.x -= s; else if (k === 'ArrowRight') sel.x += s;
  else if (k === 'ArrowUp') sel.y -= s; else if (k === 'ArrowDown') sel.y += s;
  else if (k === '[') sel.size -= s * 2; else if (k === ']') sel.size += s * 2;
  else if (k === 'Enter') endSelect(); else return;
  e.preventDefault();
});
$('calibrate').onclick = calibrate;

/* ------------------------------------------- picture-in-picture pop-out */
const pipCanvas = document.createElement('canvas'); pipCanvas.width = pipCanvas.height = 480;
const pctx = pipCanvas.getContext('2d');
const pipVideo = document.createElement('video'); pipVideo.muted = true;
let pipOn = false;
function drawPip() {
  if (!pipOn || !sel) return;
  pctx.drawImage(frame, sel.x, sel.y, sel.size, sel.size, 0, 0, 480, 480);
  if (grid && liveKey === analyzedKey) drawMarks(pctx, 0, 0, 480);
}
$('pip').onclick = async () => {
  try {
    if (document.pictureInPictureElement) { await document.exitPictureInPicture(); return; }
    if (!sel || !streaming) { setStatus('Share your screen and select the board first.', 'warn'); return; }
    pipOn = true; drawPip();
    pipVideo.srcObject = pipCanvas.captureStream(10); await pipVideo.play();
    await pipVideo.requestPictureInPicture();
    pipVideo.addEventListener('leavepictureinpicture', () => { pipOn = false; }, { once: true });
  } catch (e) { pipOn = false; setStatus('Pop-out not available: ' + e.message, 'err'); }
};

// Test hook: run calibration or recognition on a still picture of a board (see test/harness.js).
function testStill(canvas, box, doCalibrate) {
  const keep = [streaming, sel];
  streaming = true; sel = box; frame.width = canvas.width; frame.height = canvas.height; fctx.drawImage(canvas, 0, 0);
  if (doCalibrate === 'watch') for (let i = 0; i < 18; i++) tick();   // run the live loop on the picture
  const out = doCalibrate === true ? (calibrate(), $('status').textContent) : placementOf(readBoard());
  [streaming, sel] = keep;
  return out;
}
showOrient();
window.csc = { get cur() { return cur; }, get result() { return result; }, testStill };   // for debugging in the console
renderAll();
if (sel && templates.length) $('hint').textContent = 'Saved board + calibration found. Click Share screen to resume.';
