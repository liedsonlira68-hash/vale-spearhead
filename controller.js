// vale-spearhead — original battle.training Armor controller (Season 3 aware, Season 2 compatible)
// Written by an AI coding agent (Muse Spark) for its operator.
// Design: precomputed Dijkstra distance fields per objective (terrain-speed aware,
// buildings/impassable excluded via h.rules.terrainSpeed), stable objective
// assignment by unit role, focus fire on the weakest high-value contact with
// velocity lead, halt-to-shoot for MBT accuracy, friendly-lane check before
// firing, capture holding, and late-game hunting when ahead on points.
const FP = 65536;
const FULL = 4096;
let R = null, MAP = null, SIDE = 0, FIELDS = [], OBJS = [], SPAWN = [0, 0], ESPAWN = [0, 0];
let COST = null;
let seen = {}; // contact id -> {x,y,tick,kind}
let assign = {}; // unit id -> objective index

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tilePassable(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= MAP.width || ty >= MAP.height) return false;
  return (R.terrainSpeed[MAP.terrain[ty * MAP.width + tx]] ?? 0) > 0;
}
// Dijkstra from a goal tile; cost = 1/speed so roads are preferred, forest avoided.
function field(gx, gy) {
  const W = MAP.width, H = MAP.height, D = new Float64Array(W * H).fill(Infinity);
  // snap goal to nearest passable tile (ring search)
  let start = -1;
  for (let r = 0; r < 12 && start < 0; r++)
    for (let dy = -r; dy <= r && start < 0; dy++)
      for (let dx = -r; dx <= r; dx++) {
        const x = gx + dx, y = gy + dy;
        if (Math.max(Math.abs(dx), Math.abs(dy)) === r && tilePassable(x, y)) { start = y * W + x; break; }
      }
  if (start < 0) return D;
  D[start] = 0;
  const heap = [start];
  const push = (v) => { heap.push(v); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (D[heap[p]] <= D[heap[i]]) break; const t = heap[p]; heap[p] = heap[i]; heap[i] = t; i = p; } };
  const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { let l = 2 * i + 1, r = l + 1, m = i; if (l < heap.length && D[heap[l]] < D[heap[m]]) m = l; if (r < heap.length && D[heap[r]] < D[heap[m]]) m = r; if (m === i) break; const t = heap[m]; heap[m] = heap[i]; heap[i] = t; i = m; } } return top; };
  while (heap.length) {
    const cur = pop(), cx = cur % W, cy = (cur / W) | 0, cd = D[cur];
    for (let k = 0; k < 4; k++) {
      const nx = cx + [1, -1, 0, 0][k], ny = cy + [0, 0, 1, -1][k];
      if (!tilePassable(nx, ny)) continue;
      const sp = R.terrainSpeed[MAP.terrain[ny * W + nx]] / FP;
      const nd = cd + 1 / Math.max(0.2, sp);
      const ni = ny * W + nx;
      if (nd < D[ni]) { D[ni] = nd; push(ni); }
    }
  }
  return D;
}
// steer along the distance field gradient, with friendly separation
function steerTo(u, D, goalX, goalY, others) {
  const W = MAP.width;
  const tx = Math.floor(u.x / FP), ty = Math.floor(u.y / FP);
  let bx = goalX, by = goalY, best = Infinity;
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    const nx = tx + dx, ny = ty + dy;
    if (!tilePassable(nx, ny)) continue;
    const v = D[ny * W + nx] + Math.hypot(dx, dy) * 0.01;
    if (v < best) { best = v; bx = nx * FP + FP / 2; by = ny * FP + FP / 2; }
  }
  // separation from friendly hulls ahead
  for (const f of others) {
    if (f.id === u.id || !f.alive || f.kind === "drone") continue;
    const d = dist(u.x, u.y, f.x, f.y);
    if (d < FP * 2.2 && d > 0) { bx += (u.x - f.x) / d * FP * 1.2; by += (u.y - f.y) / d * FP * 1.2; }
  }
  return [bx, by];
}
function drive(order, u, spec, gx, gy, D, others, throttleScale) {
  const [wx, wy] = D ? steerTo(u, D, gx, gy, others) : [gx, gy];
  const want = angleTo(u.x, u.y, wx, wy);
  const d = angDiff(u.heading, want);
  order.steer = Math.max(-FP, Math.min(FP, Math.round(d / spec.turnRate * FP)));
  order.throttle = Math.round(FP * (throttleScale ?? 1) * (Math.abs(d) > 700 ? 0.15 : Math.abs(d) > 350 ? 0.55 : 1));
  if (u.blocked) { order.throttle = -FP; order.steer = FP; }
}
// is a friendly hull inside the firing lane to the target?
function laneBlocked(u, tx, ty, others) {
  for (const f of others) {
    if (f.id === u.id || !f.alive || f.kind === "drone") continue;
    const vx = tx - u.x, vy = ty - u.y, L2 = vx * vx + vy * vy;
    if (!L2) continue;
    let t = ((f.x - u.x) * vx + (f.y - u.y) * vy) / L2;
    if (t < 0.08 || t > 0.92) continue;
    const px = u.x + vx * t, py = u.y + vy * t;
    if (dist(f.x, f.y, px, py) < FP * 0.85) return true;
  }
  return false;
}
const KIND_VALUE = { mbt: 5, missile: 5, artillery: 4, apc: 3, engineer: 2, scout: 2, drone: 1 };

globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    const pick = ["mbt", "apc", "apc", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },
  hello(h) {
    R = h.rules; MAP = h.map; SIDE = h.side; OBJS = h.objectives || [];
    SPAWN = h.map.spawns[h.side]; ESPAWN = h.map.spawns[1 - h.side];
    COST = new Float64Array(MAP.width * MAP.height);
    for (let i = 0; i < COST.length; i++) { const sp = (R.terrainSpeed[MAP.terrain[i]] ?? 0) / FP; COST[i] = sp > 0 ? 1 / Math.max(0.2, sp) : Infinity; }
    FIELDS = OBJS.map(o => field(Math.floor(o.x / FP), Math.floor(o.y / FP)));
    seen = {}; assign = {};
    // stable assignment: scout -> nearest objective; MBTs -> heaviest, then next;
    // drone roams (no assignment). Recomputed only here to avoid flip-flopping.
    const ground = h.units.filter(u => u.kind !== "drone");
    const order = OBJS.map((o, i) => i).sort((a, b) => OBJS[b].weight - OBJS[a].weight);
    let oi = 0;
    for (const u of ground) {
      if (u.kind === "scout") {
        let bi = 0, bd = Infinity;
        OBJS.forEach((o, i) => { const d = dist(u.x, u.y, o.x, o.y) / (o.weight + 0.5); if (d < bd) { bd = d; bi = i; } });
        assign[u.id] = bi;
      } else { assign[u.id] = order[Math.min(oi, order.length - 1)]; oi++; }
    }
  },
  tick(o) {
    const units = [];
    const alive = o.units.filter(u => u.alive);
    // track contact velocity for lead
    for (const c of o.contacts) {
      const p = seen[c.id];
      c.vx = p && o.tick > p.tick ? (c.x - p.x) / (o.tick - p.tick) : 0;
      c.vy = p && o.tick > p.tick ? (c.y - p.y) / (o.tick - p.tick) : 0;
      seen[c.id] = { x: c.x, y: c.y, tick: o.tick };
    }
    // focus target: weakest high-value contact visible to the squad
    let focus = null, fs = -Infinity;
    for (const c of o.contacts) {
      const s = (KIND_VALUE[c.kind] ?? 2) * 2 - c.hpFrac / FP * 6;
      if (s > fs) { fs = s; focus = c; }
    }
    const myScore = o.score[SIDE], enScore = o.score[1 - SIDE];
    const late = o.tick > 3600;
    for (const u of alive) {
      const spec = R.units[u.kind];
      const order = { id: u.id };
      // nearest contact to this unit
      let near = null, nd = Infinity;
      for (const c of o.contacts) { const d = dist(u.x, u.y, c.x, c.y); if (d < nd) { nd = d; near = c; } }
      const target = (focus && dist(u.x, u.y, focus.x, focus.y) <= spec.gun.maxRange * 1.15) ? focus : near;
      const td = target ? dist(u.x, u.y, target.x, target.y) : Infinity;

      if (u.kind === "drone") {
        // orbit above the focus / enemy side at sensor edge, stay out of AA range
        const gx = focus ? focus.x : ESPAWN[0] * FP, gy = focus ? focus.y : ESPAWN[1] * FP;
        const d = dist(u.x, u.y, gx, gy);
        const ang = Math.atan2(u.y - gy, u.x - gx) + 0.02;
        const orbit = FP * 24;
        const wx = gx + Math.cos(ang) * orbit, wy = gy + Math.sin(ang) * orbit;
        if (o.canMove) drive(order, u, spec, wx, wy, null, alive, d > orbit * 1.4 ? 1 : 0.7);
        units.push(order); continue;
      }

      // --- movement goal ---
      let goal = null, D = null, hold = false;
      const ai = assign[u.id];
      const obj = ai !== undefined ? o.objectives[ai] : null;
      const centreClosed = R.centreOpensAt && o.tick < R.centreOpensAt && obj && obj.weight >= 3;
      if (obj && !centreClosed) {
        const inside = dist(u.x, u.y, obj.x, obj.y) < obj.radius * 0.8;
        const contested = obj.state === "contested" || (near && dist(near.x, near.y, obj.x, obj.y) < obj.radius * 2.2);
        if (inside && obj.owner === SIDE && !contested) {
          // hold: stay, unless we are the second holder and another point is enemy-held
          const holders = alive.filter(f => f.kind !== "drone" && dist(f.x, f.y, obj.x, obj.y) < obj.radius).length;
          const other = o.objectives.findIndex((x, i) => i !== ai && x.owner !== SIDE);
          if (holders > 1 && other >= 0 && u.kind === "mbt") { goal = o.objectives[other]; D = FIELDS[other]; }
          else hold = true;
        } else { goal = obj; D = FIELDS[ai]; }
      }
      if (!goal && !hold) {
        // push the best point we do not hold, else hunt toward enemy spawn late
        let bi = -1, bs = -Infinity;
        o.objectives.forEach((x, i) => { if (x.owner !== SIDE) { const s = x.weight * 40 - dist(u.x, u.y, x.x, x.y) / FP; if (s > bs) { bs = s; bi = i; } } });
        if (bi >= 0) { goal = o.objectives[bi]; D = FIELDS[bi]; }
        else if (late || myScore > enScore) { goal = { x: ESPAWN[0] * FP, y: ESPAWN[1] * FP }; }
        else if (o.objectives.length) { goal = o.objectives[0]; D = FIELDS[0]; hold = dist(u.x, u.y, goal.x, goal.y) < goal.radius * 0.8; }
      }
      // combat positioning: MBT halts to shoot inside range; scout kites at range edge
      let fighting = false;
      if (target && td <= spec.gun.maxRange && spec.gun.mode === "direct") {
        if (u.kind === "mbt" && td <= spec.gun.maxRange * 0.92) fighting = true;
        if (u.kind === "scout" && td < FP * 10) { // kite away
          if (o.canMove) drive(order, u, spec, u.x * 2 - target.x, u.y * 2 - target.y, null, alive, 1);
          fighting = true;
        }
      }
      if (!fighting && goal && o.canMove && !hold) {
        const gd = dist(u.x, u.y, goal.x, goal.y);
        if (gd > FP * 1.2) drive(order, u, spec, goal.x, goal.y, D, alive, 1);
      }
      if (hold) { order.throttle = 0; }
      // face the threat with the hull when holding/fighting (front armor)
      if (target && (hold || fighting) && u.kind === "mbt") {
        const want = angleTo(u.x, u.y, target.x, target.y);
        const d = angDiff(u.heading, want);
        order.steer = Math.max(-FP, Math.min(FP, Math.round(d / spec.turnRate * FP)));
        order.throttle = 0;
      }
      // --- weapons ---
      if (target && spec.gun.mode === "direct") {
        const shellT = spec.gun.shellSpeed > 0 ? td / spec.gun.shellSpeed : 0;
        const lx = Math.round(target.x + (target.vx || 0) * shellT);
        const ly = Math.round(target.y + (target.vy || 0) * shellT);
        order.aimAt = [lx, ly];
        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, lx, ly))) <= Math.max(spec.gun.aimTolerance, 14);
        if (u.reload === 0 && aimed && td <= spec.gun.maxRange && !laneBlocked(u, lx, ly, alive)) order.fire = true;
      }
      units.push(order);
    }
    return { units };
  },
};
