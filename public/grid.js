// Accessible 10×10 board: role=grid with row/column headers, one roving tab stop, arrow keys,
// Home/End, Enter/Space to act. Cell state is a class + a spoken label; nothing is colour-only.
import { el, COLS, lang } from './common.js';

export function makeGrid(host, { label, onActivate = () => {}, onHover = () => {}, onKey = () => {} } = {}) {
  host.replaceChildren();
  const grid = el('div', { class: 'grid', role: 'grid', 'aria-label': label ?? '' });
  const head = el('div', { class: 'grid-row grid-head', role: 'row' }, el('span', { class: 'corner', role: 'presentation' }));
  const colHeads = [];
  for (let x = 0; x < 10; x++) { const h = el('span', { class: 'col-head', role: 'columnheader' }); colHeads.push(h); head.append(h); }
  grid.append(head);
  const cells = [];
  let focusIdx = 0;
  for (let y = 0; y < 10; y++) {
    const row = el('div', { class: 'grid-row', role: 'row' }, el('span', { class: 'row-head', role: 'rowheader', text: String(y + 1) }));
    for (let x = 0; x < 10; x++) {
      const i = y * 10 + x;
      const c = el('div', { class: 'cell', role: 'gridcell', tabindex: i === 0 ? '0' : '-1', 'data-i': String(i) });
      c.addEventListener('click', () => { setFocus(i, false); onActivate(i); });
      c.addEventListener('mouseenter', () => onHover(i));
      c.addEventListener('focus', () => onHover(i));
      cells.push(c);
      row.append(c);
    }
    grid.append(row);
  }
  grid.addEventListener('mouseleave', () => onHover(null));
  grid.addEventListener('keydown', (e) => {
    const i = Number(e.target?.dataset?.i);
    if (!Number.isInteger(i)) return;
    const x = i % 10, y = Math.floor(i / 10);
    let n = null;
    if (e.key === 'ArrowRight') n = y * 10 + Math.min(9, x + 1);
    else if (e.key === 'ArrowLeft') n = y * 10 + Math.max(0, x - 1);
    else if (e.key === 'ArrowDown') n = Math.min(9, y + 1) * 10 + x;
    else if (e.key === 'ArrowUp') n = Math.max(0, y - 1) * 10 + x;
    else if (e.key === 'Home') n = y * 10;
    else if (e.key === 'End') n = y * 10 + 9;
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onActivate(i); return; }
    else { onKey(e, i); return; }
    e.preventDefault();
    setFocus(n, true);
  });
  host.append(grid);

  function setFocus(i, move) {
    cells[focusIdx].tabIndex = -1;
    focusIdx = i;
    cells[i].tabIndex = 0;
    if (move) cells[i].focus();
  }
  function relabel(newLabel) {
    if (newLabel) grid.setAttribute('aria-label', newLabel);
    COLS[lang].split('').forEach((ch, x) => { colHeads[x].textContent = ch; });
  }
  relabel();

  return {
    root: grid,
    cells,
    relabel,
    focus: (i) => setFocus(i, true),
    /** state: { cls: string[], label: string, disabled?: boolean } */
    set(i, { cls = [], label: l = '', disabled = false }) {
      const c = cells[i];
      const next = ['cell', ...cls].join(' ');
      if (c.className !== next) c.className = next;
      if (c.getAttribute('aria-label') !== l) c.setAttribute('aria-label', l);
      if (disabled) c.setAttribute('aria-disabled', 'true'); else c.removeAttribute('aria-disabled');
    },
  };
}
