// Nonogram solver for make.fun's "Build the best nonogram solver, 2 December 2026" bounty.
//
// Reads every puzzle.txt under the input dir (MAKEFUN_INPUT_DIR, default /input),
// one per instance id, and writes /output/<id>/solution.txt for each: one line per
// row, '#' filled, '.' empty.
//
// Method: exact line solving by forward/backward dynamic programming, propagated
// to a fixed point; single-cell probing at the root (try each unknown cell both
// ways, keep what both trials agree on or what a contradiction forces); then
// depth-first search branching on the placements of the most constrained line.
// All budgets are counted in work (line solves), never in wall-clock time, so
// two runs on the same input write byte-identical output.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

type Puzzle = { width: number; height: number; rows: number[][]; cols: number[][] };
type Settle = "solved" | "stuck" | "contradiction" | "exhausted";

type Budget = { work: number; limit: number; exhausted: boolean };

function parsePuzzle(text: string): Puzzle {
  const lines = text.trim().split("\n");
  const [width, height] = lines[0].trim().split(/\s+/).map(Number);
  const clue = (l: string): number[] => {
    const t = l.trim();
    return t === "0" || t === "" ? [] : t.split(/\s+/).map(Number);
  };
  return {
    width,
    height,
    rows: lines.slice(1, 1 + height).map(clue),
    cols: lines.slice(1 + height, 1 + height + width).map(clue),
  };
}

function clueOfLine(cells: Int8Array): number[] {
  const out: number[] = [];
  let run = 0;
  for (let i = 0; i < cells.length; i++) {
    if (cells[i] === FILLED) run++;
    else if (run > 0) {
      out.push(run);
      run = 0;
    }
  }
  if (run > 0) out.push(run);
  return out;
}

function sameClue(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function verify(p: Puzzle, grid: Int8Array): boolean {
  const { width: W, height: H } = p;
  const line = new Int8Array(Math.max(W, H));
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) line[x] = grid[y * W + x];
    if (!sameClue(clueOfLine(line.subarray(0, W)), p.rows[y])) return false;
  }
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) line[y] = grid[y * W + x];
    if (!sameClue(clueOfLine(line.subarray(0, H)), p.cols[x])) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Exact line solver.
//
// fwd[j][i]: the first j blocks fit inside line[0..i). bwd[j][i]: blocks
// j..k-1 fit inside line[i..L). A cell can be empty when some split j puts it
// between the two halves; it can be filled when some block placed over it fits
// on both sides. A cell forced one way in every consistent placement is set;
// a cell with no consistent placement at all is a contradiction.
//
// The result for a (clue, line-state) pair is cached: search revisits the same
// lines often. The cache is capped and cleared by count, which is deterministic.
// ---------------------------------------------------------------------------

type CacheEntry = { line: Int8Array; clue: number[]; val: string | false };
const lineCache = new Map<number, CacheEntry>();
const CACHE_CAP = 120_000;

// Scratch buffers reused by solveLine (it never calls itself, so sharing is safe).
const MAXL = 128;
const MAXK = 128;
const scratchEmptyBefore = new Int32Array(MAXL + 1);
const scratchFilledBefore = new Int32Array(MAXL + 1);
const scratchFwd = new Uint8Array((MAXK + 1) * (MAXL + 1));
const scratchBwd = new Uint8Array((MAXK + 1) * (MAXL + 2));
const scratchCanEmpty = new Uint8Array(MAXL);
const scratchCanFill = new Uint8Array(MAXL);

function cachePut(hash: number, line: Int8Array, clue: number[], value: string | false): void {
  if (lineCache.size > CACHE_CAP) lineCache.clear();
  lineCache.set(hash, { line: line.slice(), clue: clue.slice(), val: value });
}

function lineHash(line: Int8Array, clue: number[]): number {
  let h = 2166136261;
  for (let i = 0; i < clue.length; i++) {
    h ^= clue[i] + 1;
    h = Math.imul(h, 16777619);
  }
  h ^= 0x9e3779b9;
  h = Math.imul(h, 16777619);
  for (let i = 0; i < line.length; i++) {
    h ^= line[i] + 1;
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function solveLine(line: Int8Array, clue: number[], out: Int8Array): boolean {
  const L = line.length;
  const k = clue.length;
  // A numeric hash key avoids building a string per call; the stored line
  // and clue are compared on a hit, so a hash collision only costs a
  // recompute, never a wrong answer.
  const hash = lineHash(line, clue);
  const hit = lineCache.get(hash);
  if (hit !== undefined && hit.line.length === L && hit.clue.length === k) {
    let same = true;
    for (let i = 0; i < k; i++) {
      if (hit.clue[i] !== clue[i]) {
        same = false;
        break;
      }
    }
    if (same) {
      for (let i = 0; i < L; i++) {
        if (hit.line[i] !== line[i]) {
          same = false;
          break;
        }
      }
    }
    if (same) {
      if (hit.val === false) return false;
      for (let i = 0; i < L; i++) out[i] = hit.val.charCodeAt(i) - 48;
      return true;
    }
  }

  // Prefix counts of known-empty / known-filled cells for O(1) range tests.
  const emptyBefore = scratchEmptyBefore;
  const filledBefore = scratchFilledBefore;
  for (let i = 0; i < L; i++) {
    emptyBefore[i + 1] = emptyBefore[i] + (line[i] === EMPTY ? 1 : 0);
    filledBefore[i + 1] = filledBefore[i] + (line[i] === FILLED ? 1 : 0);
  }
  // fwd[j * (L + 1) + i]: blocks 0..j-1 fit in [0, i).
  const W1 = L + 1;
  const fwd = scratchFwd;
  for (let i = 0; i <= L; i++) fwd[i] = filledBefore[i] === 0 ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    fwd[j * W1] = 0; // no block fits in an empty prefix
    for (let i = 1; i <= L; i++) {
      let ok = fwd[j * W1 + i - 1] === 1 && line[i - 1] !== FILLED;
      const s = i - len;
      if (!ok && s >= 0 && emptyBefore[i] - emptyBefore[s] === 0) {
        if (j === 1) ok = fwd[s] === 1;
        else ok = s >= 1 && line[s - 1] !== FILLED && fwd[(j - 1) * W1 + s - 1] === 1;
      }
      fwd[j * W1 + i] = ok ? 1 : 0;
    }
  }
  if (fwd[k * W1 + L] !== 1) {
    cachePut(hash, line, clue, false);
    return false;
  }

  // bwd[j * (L + 2) + i]: blocks j..k-1 fit in [i, L).
  const W2 = L + 2;
  const bwd = scratchBwd;
  for (let i = 0; i <= L; i++) bwd[k * W2 + i] = filledBefore[L] - filledBefore[i] === 0 ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    bwd[j * W2 + L] = 0; // a block cannot fit in an empty suffix
    for (let i = L - 1; i >= 0; i--) {
      let ok = line[i] !== FILLED && bwd[j * W2 + i + 1] === 1;
      const e = i + len;
      if (!ok && e <= L && emptyBefore[e] - emptyBefore[i] === 0) {
        if (j === k - 1) ok = bwd[k * W2 + e] === 1;
        else ok = e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
      }
      bwd[j * W2 + i] = ok ? 1 : 0;
    }
  }

  // A cell can be empty when some block split leaves it in the gap.
  const canEmpty = scratchCanEmpty;
  canEmpty.fill(0, 0, L);
  for (let c = 0; c < L; c++) {
    if (line[c] === FILLED) continue;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * W1 + c] === 1 && bwd[j * W2 + c + 1] === 1) {
        canEmpty[c] = 1;
        break;
      }
    }
  }
  // A cell can be filled when some block can be placed over it.
  const canFill = scratchCanFill;
  canFill.fill(0, 0, L);
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    for (let s = 0; s + len <= L; s++) {
      if (emptyBefore[s + len] - emptyBefore[s] !== 0) continue;
      const left = j === 0 ? fwd[s] === 1 : s >= 1 && line[s - 1] !== FILLED && fwd[j * W1 + s - 1] === 1;
      if (!left) continue;
      const e = s + len;
      const right =
        j === k - 1 ? bwd[k * W2 + e] === 1 : e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
      if (!right) continue;
      for (let c = s; c < e; c++) canFill[c] = 1;
    }
  }

  let outStr = "";
  for (let c = 0; c < L; c++) {
    const f = canFill[c] === 1;
    const e = canEmpty[c] === 1;
    if (!f && !e) {
      cachePut(hash, line, clue, false);
      return false;
    }
    const v = f && e ? UNKNOWN : f ? FILLED : EMPTY;
    out[c] = v;
    outStr += v;
  }
  cachePut(hash, line, clue, outStr);
  return true;
}

// ---------------------------------------------------------------------------
// Propagation to a fixed point over dirty rows and columns. When dirty sets
// are given, only those lines are solved first and the cascade follows the
// cells that change; otherwise every line starts dirty.
// ---------------------------------------------------------------------------

// Propagation buffers, shared: propagate calls are strictly sequential
// (never nested), so one set is enough.
const propRowBuf = new Int8Array(MAXL);
const propRowOut = new Int8Array(MAXL);
const propColBuf = new Int8Array(MAXL);
const propColOut = new Int8Array(MAXL);
const propRowDirty = new Uint8Array(MAXL);
const propColDirty = new Uint8Array(MAXL);

// Cells propagate changed, for the caller's benefit (probing intersects only
// these instead of scanning the whole grid). One call's list lives in
// propChanged[0..propChangedCount); a stamp array dedupes within a call.
const propChanged = new Int32Array(MAXL * MAXL);
const propChangedStamp = new Uint32Array(MAXL * MAXL);
let propChangedCount = 0;
let propCallId = 0;

function propagate(
  p: Puzzle,
  grid: Int8Array,
  st: Budget,
  initRowDirty?: Uint8Array,
  initColDirty?: Uint8Array,
): Settle {
  const { width: W, height: H } = p;
  const rowDirty = propRowDirty;
  const colDirty = propColDirty;
  if (initRowDirty) {
    rowDirty.fill(0, 0, H);
    for (let i = 0; i < H; i++) rowDirty[i] = initRowDirty[i];
  } else {
    rowDirty.fill(1, 0, H);
  }
  if (initColDirty) {
    colDirty.fill(0, 0, W);
    for (let i = 0; i < W; i++) colDirty[i] = initColDirty[i];
  } else {
    colDirty.fill(1, 0, W);
  }
  const rowBuf = propRowBuf;
  const rowOut = propRowOut;
  const colBuf = propColBuf;
  const colOut = propColOut;
  propCallId++;
  propChangedCount = 0;
  const markChanged = (cell: number): void => {
    if (propChangedStamp[cell] !== propCallId) {
      propChangedStamp[cell] = propCallId;
      propChanged[propChangedCount++] = cell;
    }
  };

  for (let more = true; more; ) {
    more = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unknown = 0;
      for (let x = 0; x < W; x++) {
        rowBuf[x] = grid[y * W + x];
        if (rowBuf[x] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (++st.work > st.limit) {
        st.exhausted = true;
        return "exhausted";
      }
      // The shared buffers are longer than the line: pass views of the exact
      // length, so the solver sees this line and nothing stale past it.
      if (!solveLine(rowBuf.subarray(0, W), p.rows[y], rowOut.subarray(0, W))) return "contradiction";
      for (let x = 0; x < W; x++) {
        if (rowOut[x] !== rowBuf[x]) {
          grid[y * W + x] = rowOut[x];
          markChanged(y * W + x);
          colDirty[x] = 1;
          more = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unknown = 0;
      for (let y = 0; y < H; y++) {
        colBuf[y] = grid[y * W + x];
        if (colBuf[y] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (++st.work > st.limit) {
        st.exhausted = true;
        return "exhausted";
      }
      if (!solveLine(colBuf.subarray(0, H), p.cols[x], colOut.subarray(0, H))) return "contradiction";
      for (let y = 0; y < H; y++) {
        if (colOut[y] !== colBuf[y]) {
          grid[y * W + x] = colOut[y];
          markChanged(y * W + x);
          rowDirty[y] = 1;
          more = true;
        }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return "stuck";
  return verify(p, grid) ? "solved" : "contradiction";
}

// ---------------------------------------------------------------------------
// Probing: at a propagation fixed point, try every unknown cell both ways.
// A value that contradicts is ruled out; cells both trials agree on are set.
// The grid is left at a fixed point on every return. Bounded by its own share
// of the remaining work budget so it cannot starve the search.
// ---------------------------------------------------------------------------

// Trial grids, reused: copying into them beats allocating a fresh grid per
// trial (probing runs hundreds of thousands of trials).
const trialA = new Int8Array(MAXL * MAXL);
const trialB = new Int8Array(MAXL * MAXL);
const snapA = new Int32Array(MAXL * MAXL);
const snapB = new Int32Array(MAXL * MAXL);

function probe(p: Puzzle, grid: Int8Array, st: Budget, allowance: number): Settle {
  const { width: W, height: H } = p;
  const startWork = st.work;
  const dr = new Uint8Array(H);
  const dc = new Uint8Array(W);

  for (let pass = 0; pass < 2; pass++) {
    let moved = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (grid[cell] !== UNKNOWN) continue;
      if (st.work - startWork > allowance || st.exhausted) return "stuck";
      const y = (cell / W) | 0;
      const x = cell % W;
      dr.fill(0);
      dc.fill(0);
      dr[y] = 1;
      dc[x] = 1;

      const a = trialA;
      a.set(grid);
      a[cell] = FILLED;
      const ra = propagate(p, a, st, dr, dc);
      if (ra === "solved") {
        grid.set(a.subarray(0, grid.length));
        return "solved";
      }
      if (st.exhausted) return "exhausted";
      const nA = propChangedCount;
      snapA.set(propChanged.subarray(0, nA));
      const b = trialB;
      b.set(grid);
      b[cell] = EMPTY;
      const rb = propagate(p, b, st, dr, dc);
      if (rb === "solved") {
        grid.set(b.subarray(0, grid.length));
        return "solved";
      }
      if (st.exhausted) return "exhausted";
      const nB = propChangedCount;
      snapB.set(propChanged.subarray(0, nB));
      if (ra === "contradiction" && rb === "contradiction") return "contradiction";
      if (ra === "contradiction") {
        grid.set(b.subarray(0, grid.length));
        moved = true;
      } else if (rb === "contradiction") {
        grid.set(a.subarray(0, grid.length));
        moved = true;
      } else {
        // Cells both trials agree on, among the cells either trial changed:
        // a cell neither trial touched is unknown in both, so the full scan
        // would skip it too.
        let changed = false;
        const agree = (i: number): void => {
          if (grid[i] === UNKNOWN && a[i] !== UNKNOWN && a[i] === b[i]) {
            grid[i] = a[i];
            changed = true;
          }
        };
        for (let t = 0; t < nA; t++) agree(snapA[t]);
        for (let t = 0; t < nB; t++) agree(snapB[t]);
        if (changed) {
          const r = propagate(p, grid, st);
          if (r === "solved") return "solved";
          if (r !== "stuck") return r;
          moved = true;
        }
      }
    }
    if (!moved) break;
  }
  return "stuck";
}

// ---------------------------------------------------------------------------
// Depth-first search: propagate, probe at the root, then branch on the
// placements of the line with the fewest of them (most constrained first).
// Falls back to branching on a single cell of the emptiest line when every
// line is too loose to enumerate.
// ---------------------------------------------------------------------------

function search(
  p: Puzzle,
  grid: Int8Array,
  st: Budget,
  depth: number,
  initRowDirty?: Uint8Array,
  initColDirty?: Uint8Array,
): boolean {
  const status = propagate(p, grid, st, initRowDirty, initColDirty);
  if (status === "solved") return true;
  if (status !== "stuck") return false;

  // Probe at every node: single-cell trials prune far more than branching
  // alone. The allowance shrinks with depth so deep nodes stay cheap.
  const allowance = depth === 0 ? 200_000 : depth === 1 ? 80_000 : 30_000;
  const pr = probe(p, grid, st, allowance);
  if (pr === "solved") return true;
  if (pr !== "stuck") return false;
  // probe leaves the grid at a fixed point; go on to branch on it.

  const { width: W, height: H } = p;

  // Branch on the first unknown cell of the line with the fewest unknowns.
  let bestCell = -1;
  let bestCount = Infinity;
  for (let y = 0; y < H; y++) {
    let n = 0;
    let first = -1;
    for (let x = 0; x < W; x++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      bestCell = first;
    }
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    let first = -1;
    for (let y = 0; y < H; y++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      bestCell = first;
    }
  }

  const cy = (bestCell / W) | 0;
  const cx = bestCell % W;
  for (const v of [FILLED, EMPTY]) {
    const g = grid.slice();
    g[bestCell] = v;
    const dr = new Uint8Array(H);
    const dc = new Uint8Array(W);
    dr[cy] = 1;
    dc[cx] = 1;
    if (search(p, g, st, depth + 1, dr, dc)) {
      grid.set(g);
      return true;
    }
    if (st.exhausted) return false;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Driver: solve every instance, smallest first so easy points are banked
// before the big puzzles spend the shared work budget. The budget is counted
// in line solves and split by cell count, with leftovers rolling forward.
// ---------------------------------------------------------------------------

const TOTAL_WORK = 2_000_000;
// One puzzle never gets more than this, however large it is: the 60-70-side
// puzzles burn 700k+ of work without solving (the kit reference solver also
// fails them at 5M), so an uncapped share spends most of the wall on zero
// points. 350k is ~2x the per-cell work the hardest solvable practice
// puzzle needed, so a near-solvable big puzzle still gets a real chance.
const PER_PUZZLE_CAP = 350_000;

function solvePuzzle(p: Puzzle, limit: number): { grid: Int8Array; solved: boolean; work: number } {
  const grid = new Int8Array(p.width * p.height);
  const st: Budget = { work: 0, limit, exhausted: false };
  const solved = search(p, grid, st, 0);
  return { grid, solved, work: st.work };
}

function gridText(p: Puzzle, grid: Int8Array): string {
  const rows: string[] = [];
  for (let y = 0; y < p.height; y++) {
    let s = "";
    for (let x = 0; x < p.width; x++) s += grid[y * p.width + x] === FILLED ? "#" : ".";
    rows.push(s);
  }
  return rows.join("\n") + "\n";
}

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? "/input";
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";

const ids = readdirSync(INPUT_DIR).sort();
const puzzles: { id: string; p: Puzzle }[] = ids.map((id) => ({
  id,
  p: parsePuzzle(readFileSync(join(INPUT_DIR, id, "puzzle.txt"), "utf8")),
}));
puzzles.sort((a, b) => a.p.width * a.p.height - b.p.width * b.p.height);

const totalCells = puzzles.reduce((n, e) => n + e.p.width * e.p.height, 0);
let remaining = TOTAL_WORK;
for (const e of puzzles) {
  const cells = e.p.width * e.p.height;
  const share = Math.max(20_000, Math.floor((TOTAL_WORK * cells) / totalCells));
  const limit = Math.min(share, remaining, PER_PUZZLE_CAP);
  const r = solvePuzzle(e.p, limit);
  // Debit only the work actually spent, so leftovers roll to later puzzles.
  remaining -= Math.min(limit, r.work);
  lineCache.clear();
  mkdirSync(join(OUTPUT_DIR, e.id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, e.id, "solution.txt"), gridText(e.p, r.grid));
}
