// The house bot ("Теңіз боты"). It commits a board exactly like a person does, so every one of its
// answers is checked by the same rules. Shooting: finish wounded ships along their line, otherwise
// shoot where the remaining fleet fits in the most ways (a placement-density heat map).
import { randomInt } from 'node:crypto';
import { SIZE, CELLS, FLEET, idx, xy, inBounds, components, halo } from '../public/core.js';

const cryptoRand = () => randomInt(2 ** 32) / 2 ** 32;

/** known[i] ∈ null | 0 | 1 for the enemy board. Returns { x, y }. */
export function chooseShot(known, rand = cryptoRand) {
  const unknown = (i) => known[i] == null;
  const hitComps = components((i) => known[i] === 1);
  const open = hitComps.filter((c) => !halo(c).every((h) => known[h] === 0)); // wounded, not yet sunk
  // Cells diagonal to any hit are always water under the no-touching rule.
  const diagWater = new Set();
  for (const c of hitComps) for (const i of c) {
    const [x, y] = xy(i);
    for (const [dx, dy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) if (inBounds(x + dx, y + dy)) diagWater.add(idx(x + dx, y + dy));
  }
  // Ships fully closed by water also make their neighbours water.
  const closedWater = new Set();
  for (const c of hitComps) if (!open.includes(c)) for (const h of halo(c)) closedWater.add(h);
  const candidate = (i) => unknown(i) && !diagWater.has(i) && !closedWater.has(i);

  const pick = (cells) => cells[Math.floor(rand() * cells.length)];
  if (open.length) {
    const ship = open[0];
    const [x0, y0] = xy(ship[0]);
    const targets = [];
    if (ship.length >= 2) {
      const horiz = xy(ship[1])[1] === y0;
      const [xl, yl] = xy(ship.at(-1));
      const ends = horiz ? [[x0 - 1, y0], [xl + 1, yl]] : [[x0, y0 - 1], [xl, yl + 1]];
      for (const [x, y] of ends) if (inBounds(x, y) && candidate(idx(x, y))) targets.push(idx(x, y));
    } else {
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) if (inBounds(x0 + dx, y0 + dy) && candidate(idx(x0 + dx, y0 + dy))) targets.push(idx(x0 + dx, y0 + dy));
    }
    if (targets.length) { const [x, y] = xy(pick(targets)); return { x, y }; }
  }

  // Remaining fleet: remove sunk ships (closed components) by length.
  const remaining = [...FLEET];
  for (const c of hitComps) if (!open.includes(c)) { const k = remaining.indexOf(c.length); if (k >= 0) remaining.splice(k, 1); }
  const heat = new Array(CELLS).fill(0);
  for (const len of remaining) {
    for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) for (const horiz of [true, false]) {
      if ((horiz && x + len > SIZE) || (!horiz && y + len > SIZE)) continue;
      const cells = Array.from({ length: len }, (_, k) => idx(x + (horiz ? k : 0), y + (horiz ? 0 : k)));
      if (cells.every(candidate)) for (const c of cells) heat[c] += 1;
    }
  }
  let best = -1, bestCells = [];
  for (let i = 0; i < CELLS; i++) {
    if (!candidate(i)) continue;
    if (heat[i] > best) { best = heat[i]; bestCells = [i]; } else if (heat[i] === best) bestCells.push(i);
  }
  if (!bestCells.length) bestCells = [...Array(CELLS).keys()].filter(unknown);
  const [x, y] = xy(pick(bestCells));
  return { x, y };
}
