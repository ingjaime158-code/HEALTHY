/**
 * vrpSolver.ts
 * High-performance, deterministic Asymmetric Real-Road Multi-Vehicle Routing Problem (VRP) solver.
 *
 * Designed specifically for urban multi-driver delivery operations (e.g., Monterrey Metro Area)
 * where one-way streets, divided avenues, viaduct crossings, and turn restrictions create strong
 * directional asymmetry (`T[i][j] !== T[j][i]`).
 *
 * Features:
 * - Co-location clustering: locks stops within 50m (same building/tower/privada) into atomic super-stops.
 * - Asymmetric directed road cost: combines OSRM driving duration (speed limits, intersections, traffic lights,
 *   turn penalties, one-way detours) with real driving distance.
 * - Multi-start constructions: Polar Corridor Sweep + K-Farthest Anchors Regret-2 + Directed Clarke-Wright Savings + Historical Warm-Start.
 * - Intra-route asymmetric TSP: Or-opt (1, 2, 3), directed 2-Opt, Swap.
 * - Inter-route VRP Local Search: Relocate (1-0), Swap (1-1), 2-Opt* (Tail Exchange to eliminate crossings), Segment Relocate (2-0).
 * - Deterministic Seeded LNS (Ruin & Recreate): Shaw road-relatedness removal + Worst-detour removal + Regret-2 insertion.
 * - True operational equity: balances BOTH total route time (driving + delivery service + bags) and stop count.
 * - Strict pinned-stop support & optional per-driver capacity caps.
 * - Exact Hungarian Algorithm for optimal driver-to-corridor assignment using historical telemetry affinity.
 */

import { haversineMetersRaw } from '../services/osrmService';

export type OptimizationMode = 'balanced' | 'pure_road' | 'history_priority';

export interface VRPStopInput {
  id: string;
  matrixIdx: number;           // 1..N index in the full OSRM matrix (0 = Base Depot)
  lat: number;
  lng: number;
  bags?: number;
  tiempos?: number;
  pinnedDriver?: string;       // Optional strict manual pin to a specific driver name
  historicalDriverWeights?: Record<string, number>; // driverName -> normalized affinity [0..1]
}

export interface VRPSolveOptions {
  depotLat: number;
  depotLng: number;
  activeDrivers: string[];
  distances: number[][];       // (N+1)x(N+1) directed meters
  durations: number[][];       // (N+1)x(N+1) directed seconds
  stops: VRPStopInput[];
  endAtStart?: boolean;        // Closed loop returning to base vs open route
  mode?: OptimizationMode;
  serviceSecPerStop?: number;  // Default 300s (5 min) per delivery stop
  extraSecPerBag?: number;     // Default 20s per extra bag
  maxStopsByDriver?: Record<string, number>;
  driverZoneCentroids?: Record<string, { lat: number; lng: number; weight: number }>;
  /**
   * Optional per-driver real-road finish destination (e.g. driver's home / habitual end zone for this shift).
   * `matrixIdx` points to a virtual destination node in `distances`/`durations` so the route
   * naturally terminates heading toward that destination using real OSRM street directions.
   */
  driverFinishTargets?: Record<string, { matrixIdx: number; lat: number; lng: number; weight?: number }>;
  lnsIterations?: number;
}

export interface VRPRouteOutput {
  driverName: string;
  stopIds: string[];           // Ordered stop IDs for this driver
  matrixIndices: number[];     // Ordered matrix indices (1..N)
  totalDistanceMeters: number;
  totalDriveSeconds: number;
  totalServiceSeconds: number;
  totalEstimatedSeconds: number;
}

export interface VRPSolveResult {
  routes: VRPRouteOutput[];
  totalDistanceMeters: number;
  totalDriveSeconds: number;
  maxRouteSeconds: number;
  minRouteSeconds: number;
  timeSpreadSeconds: number;
  balanceScore: number;        // 0..100 equity score across drivers
  solveTimeMs: number;
}

interface SuperStop {
  id: string;
  repMatrixIdx: number;
  lat: number;
  lng: number;
  memberStops: VRPStopInput[];
  stopCount: number;
  totalBags: number;
  serviceSec: number;
  pinnedDriver?: string;
  historicalDriverWeights: Record<string, number>;
}

// Deterministic fast PRNG (Mulberry32)
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Groups stops that are physically co-located (same building/privada, <= 50m and <= 25s road)
 * into atomic SuperStops so two clients at the same address are never split across different drivers.
 */
function buildSuperStops(
  stops: VRPStopInput[],
  durations: number[][],
  serviceSecPerStop: number,
  extraSecPerBag: number
): SuperStop[] {
  const visited = new Array(stops.length).fill(false);
  const superStops: SuperStop[] = [];

  for (let i = 0; i < stops.length; i++) {
    if (visited[i]) continue;
    visited[i] = true;
    const group: VRPStopInput[] = [stops[i]];

    for (let j = i + 1; j < stops.length; j++) {
      if (visited[j]) continue;
      // Do not merge stops pinned to two different drivers
      if (
        stops[i].pinnedDriver &&
        stops[j].pinnedDriver &&
        stops[i].pinnedDriver !== stops[j].pinnedDriver
      ) {
        continue;
      }

      const straightM = haversineMetersRaw(stops[i].lat, stops[i].lng, stops[j].lat, stops[j].lng);
      if (straightM <= 50) {
        const dAB = durations[stops[i].matrixIdx]?.[stops[j].matrixIdx] ?? 0;
        const dBA = durations[stops[j].matrixIdx]?.[stops[i].matrixIdx] ?? 0;
        if (Math.max(dAB, dBA) <= 25) {
          visited[j] = true;
          group.push(stops[j]);
        }
      }
    }

    const rep = group[0];
    const totalBags = group.reduce((sum, s) => sum + Math.max(1, s.bags || 1), 0);
    // First stop gets full service time; additional clients at exact same building take 40% service time
    const serviceSec =
      serviceSecPerStop +
      Math.max(0, group.length - 1) * Math.round(serviceSecPerStop * 0.4) +
      Math.max(0, totalBags - group.length) * extraSecPerBag;

    const pinnedDriver = group.find((s) => s.pinnedDriver)?.pinnedDriver;

    // Average historical driver weights across group members
    const mergedWeights: Record<string, number> = {};
    for (const member of group) {
      if (!member.historicalDriverWeights) continue;
      for (const [drv, w] of Object.entries(member.historicalDriverWeights)) {
        mergedWeights[drv] = (mergedWeights[drv] || 0) + w / group.length;
      }
    }

    superStops.push({
      id: `ss-${superStops.length}`,
      repMatrixIdx: rep.matrixIdx,
      lat: group.reduce((s, x) => s + x.lat, 0) / group.length,
      lng: group.reduce((s, x) => s + x.lng, 0) / group.length,
      memberStops: group,
      stopCount: group.length,
      totalBags,
      serviceSec,
      pinnedDriver,
      historicalDriverWeights: mergedWeights,
    });
  }

  return superStops;
}

/**
 * Exact Hungarian Algorithm (Kuhn-Munkres) for Maximum-Weight Bipartite Assignment.
 * Given an n x n weight matrix W[row][col], returns assignment `row -> col` maximizing sum W[row][assignment[row]].
 */
export function solveMaxWeightAssignment(weights: number[][]): number[] {
  const n = weights.length;
  if (n === 0) return [];
  if (n === 1) return [0];

  // Convert max-weight to min-cost with non-negative entries
  let maxVal = -Infinity;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (weights[i][j] > maxVal) maxVal = weights[i][j];
    }
  }
  if (!Number.isFinite(maxVal)) maxVal = 0;

  const cost: number[][] = Array.from({ length: n + 1 }, (_, i) =>
    Array.from({ length: n + 1 }, (_, j) => (i === 0 || j === 0 ? 0 : maxVal - weights[i - 1][j - 1]))
  );

  const u = new Array(n + 1).fill(0);
  const v = new Array(n + 1).fill(0);
  const p = new Array(n + 1).fill(0);
  const way = new Array(n + 1).fill(0);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array(n + 1).fill(Infinity);
    const used = new Array(n + 1).fill(false);

    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;

      for (let j = 1; j <= n; j++) {
        if (!used[j]) {
          const cur = cost[i0][j] - u[i0] - v[j];
          if (cur < minv[j]) {
            minv[j] = cur;
            way[j] = j0;
          }
          if (minv[j] < delta) {
            delta = minv[j];
            j1 = j;
          }
        }
      }

      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);

    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const assignment = new Array(n).fill(0);
  for (let j = 1; j <= n; j++) {
    if (p[j] >= 1 && p[j] <= n) {
      assignment[p[j] - 1] = j - 1;
    }
  }
  return assignment;
}

export interface IntraTSPOptions {
  /** Optional real-road destination node in `costMatrix` that the route should finish heading toward */
  finishTarget?: { matrixIdx: number; weight: number };
  /** Optional index inside `superStopIndices` locked as the first delivery stop */
  fixedFirst?: number;
  /** Optional index inside `superStopIndices` locked as the last delivery stop */
  fixedLast?: number;
}

/**
 * Optimizes a single driver's directed route sequence (Asymmetric TSP) using:
 * - Multi-start (current sequence + Nearest Neighbor + Cheapest Directed Insertion + Reversed)
 * - Or-opt (1, 2, 3) segment relocations (preserving one-way street flow!)
 * - Directed 2-Opt (full asymmetric cost validation!)
 * - Node Swap
 * Supports per-driver finish-direction targets (e.g. driver living in Santa Catarina) and optional fixed first/last stops.
 */
export function solveAsymmetricIntraTSP(
  superStopIndices: number[],
  costMatrix: number[][],
  superStopToMatrixIdx: number[],
  endAtStart: boolean,
  returnWeight: number,
  options?: IntraTSPOptions
): number[] {
  const m = superStopIndices.length;
  if (m <= 1) return [...superStopIndices];

  const finishTarget = !endAtStart ? options?.finishTarget : undefined;
  const fixedFirst =
    options?.fixedFirst !== undefined && superStopIndices.includes(options.fixedFirst)
      ? options.fixedFirst
      : undefined;
  const fixedLast =
    options?.fixedLast !== undefined &&
    options.fixedLast !== fixedFirst &&
    superStopIndices.includes(options.fixedLast)
      ? options.fixedLast
      : undefined;

  const edge = (a: number, b: number): number => {
    const ma = a === -1 ? 0 : superStopToMatrixIdx[a];
    const mb = b === -1 ? 0 : superStopToMatrixIdx[b];
    return costMatrix[ma][mb];
  };

  // Terminal cost after the last stop: return to depot if closed, or drive toward driver's finish target if set
  const endCost = (lastNode: number): number => {
    if (lastNode === -1) return 0;
    if (endAtStart) return edge(lastNode, -1);
    if (finishTarget) {
      const mLast = superStopToMatrixIdx[lastNode];
      return finishTarget.weight * (costMatrix[mLast]?.[finishTarget.matrixIdx] ?? 0);
    }
    return returnWeight > 0 ? returnWeight * edge(lastNode, -1) : 0;
  };

  const seqCost = (seq: number[]): number => {
    if (seq.length === 0) return 0;
    let total = edge(-1, seq[0]);
    for (let i = 0; i < seq.length - 1; i++) {
      total += edge(seq[i], seq[i + 1]);
    }
    total += endCost(seq[seq.length - 1]);
    return total;
  };

  const startMinIdx = fixedFirst !== undefined ? 1 : 0;
  const endMaxLen = fixedLast !== undefined ? m - 1 : m; // movable slice is [startMinIdx, endMaxLen)

  const enforceAnchors = (seq: number[]): number[] => {
    let out = seq.filter((x) => x !== fixedFirst && x !== fixedLast);
    if (fixedFirst !== undefined) out = [fixedFirst, ...out];
    if (fixedLast !== undefined) out = [...out, fixedLast];
    return out;
  };

  // Construction 1: Directed Nearest Neighbor (respecting anchors)
  const buildNN = (): number[] => {
    const unv = new Set(superStopIndices.filter((x) => x !== fixedFirst && x !== fixedLast));
    const out: number[] = [];
    let cur = -1;
    if (fixedFirst !== undefined) {
      out.push(fixedFirst);
      cur = fixedFirst;
    }
    while (unv.size > 0) {
      let best = -1;
      let bestC = Infinity;
      for (const u of unv) {
        const c = edge(cur, u);
        if (c < bestC) {
          bestC = c;
          best = u;
        }
      }
      out.push(best);
      unv.delete(best);
      cur = best;
    }
    if (fixedLast !== undefined) out.push(fixedLast);
    return out;
  };

  // Construction 2: Directed Cheapest Insertion (respecting finish target & anchors)
  const buildCI = (): number[] => {
    const unv = superStopIndices.filter((x) => x !== fixedFirst && x !== fixedLast);
    const out: number[] = [];
    if (fixedFirst !== undefined) out.push(fixedFirst);
    if (fixedLast !== undefined) out.push(fixedLast);

    if (out.length === 0 && unv.length > 0) {
      let firstIdx = 0;
      let firstC = Infinity;
      for (let i = 0; i < unv.length; i++) {
        const c = edge(-1, unv[i]) + endCost(unv[i]);
        if (c < firstC) {
          firstC = c;
          firstIdx = i;
        }
      }
      out.push(unv.splice(firstIdx, 1)[0]);
    }

    while (unv.length > 0) {
      let bestUIdx = 0;
      let bestPos = fixedFirst !== undefined ? 1 : 0;
      let bestDelta = Infinity;

      const minPos = fixedFirst !== undefined ? 1 : 0;
      const maxPos = fixedLast !== undefined ? out.length - 1 : out.length;

      for (let ui = 0; ui < unv.length; ui++) {
        const u = unv[ui];
        for (let pos = minPos; pos <= maxPos; pos++) {
          const prev = pos === 0 ? -1 : out[pos - 1];
          let delta: number;
          if (pos === out.length) {
            delta = edge(prev, u) + endCost(u) - endCost(prev);
          } else {
            const next = out[pos];
            delta = edge(prev, u) + edge(u, next) - edge(prev, next);
          }
          if (delta < bestDelta) {
            bestDelta = delta;
            bestPos = pos;
            bestUIdx = ui;
          }
        }
      }

      const chosen = unv.splice(bestUIdx, 1)[0];
      out.splice(bestPos, 0, chosen);
    }
    return out;
  };

  const polish = (init: number[]): number[] => {
    let best = enforceAnchors(init);
    let bestC = seqCost(best);
    let improved = true;
    let iter = 0;

    while (improved && iter < 150) {
      improved = false;
      iter++;

      // 1. Or-opt (lengths 1, 2, 3) with exact O(1) delta evaluation respecting finishTarget & anchors
      for (const len of [1, 2, 3]) {
        if (endMaxLen - startMinIdx < len + 1) continue;
        for (let i = startMinIdx; i <= endMaxLen - len; i++) {
          const segFirst = best[i];
          const segLast = best[i + len - 1];
          const beforeI = i === 0 ? -1 : best[i - 1];
          const afterSeg = i + len < best.length ? best[i + len] : -2;

          let removeDelta: number;
          if (afterSeg === -2) {
            removeDelta = -edge(beforeI, segFirst) - endCost(segLast) + endCost(beforeI);
          } else {
            removeDelta = -edge(beforeI, segFirst) - edge(segLast, afterSeg) + edge(beforeI, afterSeg);
          }

          const remLen = best.length - len;
          const minIns = startMinIdx;
          const maxIns = fixedLast !== undefined ? remLen - 1 : remLen;

          for (let j = minIns; j <= maxIns; j++) {
            if (j === i) continue;
            const getRem = (idx: number) => (idx < i ? best[idx] : best[idx + len]);
            const prevJ = j === 0 ? -1 : getRem(j - 1);
            const nextJ = j < remLen ? getRem(j) : -2;

            let insertDelta: number;
            if (nextJ === -2) {
              insertDelta = edge(prevJ, segFirst) + endCost(segLast) - endCost(prevJ);
            } else {
              insertDelta = edge(prevJ, segFirst) + edge(segLast, nextJ) - edge(prevJ, nextJ);
            }

            if (removeDelta + insertDelta < -1e-5) {
              const seg = best.slice(i, i + len);
              const rest = [...best.slice(0, i), ...best.slice(i + len)];
              best = [...rest.slice(0, j), ...seg, ...rest.slice(j)];
              bestC = seqCost(best);
              improved = true;
              break;
            }
          }
          if (improved) break;
        }
        if (improved) break;
      }
      if (improved) continue;

      // 2. Directed 2-Opt (full asymmetric verification of reversed segment)
      for (let i = startMinIdx; i < endMaxLen - 1; i++) {
        for (let j = i + 1; j < endMaxLen; j++) {
          const cand = [
            ...best.slice(0, i),
            ...best.slice(i, j + 1).reverse(),
            ...best.slice(j + 1),
          ];
          const c = seqCost(cand);
          if (c < bestC - 1e-5) {
            best = cand;
            bestC = c;
            improved = true;
            break;
          }
        }
        if (improved) break;
      }
      if (improved) continue;

      // 3. Node Swap
      for (let i = startMinIdx; i < endMaxLen - 1; i++) {
        for (let j = i + 1; j < endMaxLen; j++) {
          const cand = [...best];
          const tmp = cand[i];
          cand[i] = cand[j];
          cand[j] = tmp;
          const c = seqCost(cand);
          if (c < bestC - 1e-5) {
            best = cand;
            bestC = c;
            improved = true;
            break;
          }
        }
        if (improved) break;
      }
    }

    return best;
  };

  const candidates = [
    polish(superStopIndices),
    polish([...superStopIndices].reverse()),
    polish(buildNN()),
    polish(buildCI()),
  ];
  let winner = candidates[0];
  let winnerCost = seqCost(winner);
  for (let k = 1; k < candidates.length; k++) {
    const c = seqCost(candidates[k]);
    if (c < winnerCost) {
      winnerCost = c;
      winner = candidates[k];
    }
  }
  return winner;
}

/**
 * Solves the Multi-Vehicle Asymmetric Real-Road VRP for all active stops & drivers.
 */
export function solveAsymmetricVRP(options: VRPSolveOptions): VRPSolveResult {
  const t0 = Date.now();
  const {
    depotLat,
    depotLng,
    activeDrivers,
    distances,
    durations,
    stops,
    endAtStart = false,
    mode = 'balanced',
    serviceSecPerStop = 300,
    extraSecPerBag = 20,
    maxStopsByDriver = {},
    driverZoneCentroids = {},
    driverFinishTargets = {},
    lnsIterations = 45,
  } = options;

  const K = activeDrivers.length;
  if (K === 0 || stops.length === 0) {
    return {
      routes: activeDrivers.map((d) => ({
        driverName: d,
        stopIds: [],
        matrixIndices: [],
        totalDistanceMeters: 0,
        totalDriveSeconds: 0,
        totalServiceSeconds: 0,
        totalEstimatedSeconds: 0,
      })),
      totalDistanceMeters: 0,
      totalDriveSeconds: 0,
      maxRouteSeconds: 0,
      minRouteSeconds: 0,
      timeSpreadSeconds: 0,
      balanceScore: 100,
      solveTimeMs: Date.now() - t0,
    };
  }

  const returnWeight = endAtStart ? 1.0 : 0.15;

  // Composite asymmetric edge cost matrix: real driving duration (s) + 0.03 * real distance (m)
  // Captures one-way streets, crossings, traffic signals, turn penalties AND real fuel distance.
  const matN = distances.length;
  const costMatrix: number[][] = Array.from({ length: matN }, (_, i) =>
    Array.from({ length: matN }, (_, j) => (durations[i]?.[j] ?? 0) + 0.03 * (distances[i]?.[j] ?? 0))
  );

  // 1. Group co-located clients into atomic SuperStops
  const superStops = buildSuperStops(stops, durations, serviceSecPerStop, extraSecPerBag);
  const M = superStops.length;
  const superStopToMatrixIdx = superStops.map((ss) => ss.repMatrixIdx);

  // Map pinned driver names to route slot indices if pins exist
  const driverIndexMap = new Map<string, number>();
  activeDrivers.forEach((d, idx) => driverIndexMap.set(d.trim().toUpperCase(), idx));

  const pinnedSlotBySS: (number | null)[] = superStops.map((ss) => {
    if (!ss.pinnedDriver) return null;
    const idx = driverIndexMap.get(ss.pinnedDriver.trim().toUpperCase());
    return idx !== undefined ? idx : null;
  });
  const hasAnyPinned = pinnedSlotBySS.some((p) => p !== null);

  // If mode is 'history_priority' or there are pinned stops, route slot `r` is bound to `activeDrivers[r]`
  // during optimization. Otherwise we optimize purely by geography first and then run exact Hungarian matching!
  const bindSlotsDuringSolve = hasAnyPinned || mode === 'history_priority';

  // Soft historical bonus per (superStop, driverSlot) ONLY when bound during solve
  const affinityBonusSec = mode === 'history_priority' ? 420 : mode === 'balanced' && hasAnyPinned ? 90 : 0;

  // Capacity bounds in terms of original client count (tight yet flexible for spread-out peripheral zones)
  const totalClients = stops.length;
  const avgClients = totalClients / K;
  const stopTol = Math.max(2, Math.round(avgClients * 0.15));
  const defaultMinClients = totalClients >= K ? Math.max(1, Math.floor(avgClients) - stopTol) : 0;
  const defaultMaxClients = Math.ceil(avgClients) + stopTol;

  const getMaxClientsForSlot = (slotIdx: number): number => {
    if (!bindSlotsDuringSolve) return defaultMaxClients;
    const dName = activeDrivers[slotIdx];
    const customMax = maxStopsByDriver[dName];
    return typeof customMax === 'number' && customMax > 0 ? customMax : defaultMaxClients;
  };

  // Fast route metrics helper
  const routeMetrics = (seq: number[], slotIdx: number) => {
    if (seq.length === 0) {
      return { cost: 0, driveSec: 0, serviceSec: 0, totalSec: 0, clientCount: 0, distMeters: 0 };
    }
    const firstM = superStopToMatrixIdx[seq[0]];
    let cost = costMatrix[0][firstM];
    let driveSec = durations[0][firstM];
    let distMeters = distances[0][firstM];
    let serviceSec = superStops[seq[0]].serviceSec;
    let clientCount = superStops[seq[0]].stopCount;

    for (let i = 0; i < seq.length - 1; i++) {
      const mA = superStopToMatrixIdx[seq[i]];
      const mB = superStopToMatrixIdx[seq[i + 1]];
      cost += costMatrix[mA][mB];
      driveSec += durations[mA][mB];
      distMeters += distances[mA][mB];
      serviceSec += superStops[seq[i + 1]].serviceSec;
      clientCount += superStops[seq[i + 1]].stopCount;
    }

    const lastM = superStopToMatrixIdx[seq[seq.length - 1]];
    if (endAtStart) {
      cost += costMatrix[lastM][0];
      driveSec += durations[lastM][0];
      distMeters += distances[lastM][0];
    } else if (returnWeight > 0) {
      cost += returnWeight * costMatrix[lastM][0];
    }

    // Apply soft affinity bonus if slots are bound to drivers during solve
    if (bindSlotsDuringSolve && affinityBonusSec > 0) {
      const dName = activeDrivers[slotIdx];
      for (const ssIdx of seq) {
        const aff = superStops[ssIdx].historicalDriverWeights[dName] || 0;
        cost -= aff * affinityBonusSec;
      }
    }

    return {
      cost,
      driveSec,
      serviceSec,
      totalSec: driveSec + serviceSec,
      clientCount,
      distMeters,
    };
  };

  const evaluateGlobal = (routes: number[][]): number => {
    let sumCost = 0;
    let sumSec = 0;
    let maxSec = 0;
    let penalty = 0;
    const secs = new Array<number>(K);

    for (let rIdx = 0; rIdx < K; rIdx++) {
      const m = routeMetrics(routes[rIdx], rIdx);
      sumCost += m.cost;
      sumSec += m.totalSec;
      secs[rIdx] = m.totalSec;
      if (m.totalSec > maxSec) maxSec = m.totalSec;

      if (m.clientCount === 0 && M >= K) {
        penalty += 60000;
      }
      const maxCap = getMaxClientsForSlot(rIdx);
      if (m.clientCount > maxCap) {
        penalty += (m.clientCount - maxCap) * 4500;
      }
      if (m.clientCount < defaultMinClients && M >= K) {
        penalty += (defaultMinClients - m.clientCount) * 3500;
      }
    }

    const avgSec = sumSec / K;
    let varSum = 0;
    for (let rIdx = 0; rIdx < K; rIdx++) {
      const diff = secs[rIdx] - avgSec;
      varSum += diff * diff;
    }
    const stdSec = Math.sqrt(varSum / K);

    // Balance total fleet road cost + makespan equity + workload standard deviation
    return sumCost + 0.42 * (maxSec - avgSec) + 0.25 * stdSec + penalty;
  };

  // O(1) incremental delta for inserting SuperStop `u` into `seq` at position `pos`
  const insertionDelta = (seq: number[], pos: number, u: number, slotIdx: number): number => {
    const mu = superStopToMatrixIdx[u];
    const endFactor = endAtStart ? 1 : returnWeight;
    let delta: number;

    if (seq.length === 0) {
      delta = costMatrix[0][mu] + endFactor * costMatrix[mu][0];
    } else if (pos === 0) {
      const mNext = superStopToMatrixIdx[seq[0]];
      delta = costMatrix[0][mu] + costMatrix[mu][mNext] - costMatrix[0][mNext];
    } else if (pos === seq.length) {
      const mPrev = superStopToMatrixIdx[seq[seq.length - 1]];
      delta = costMatrix[mPrev][mu] + endFactor * (costMatrix[mu][0] - costMatrix[mPrev][0]);
    } else {
      const mPrev = superStopToMatrixIdx[seq[pos - 1]];
      const mNext = superStopToMatrixIdx[seq[pos]];
      delta = costMatrix[mPrev][mu] + costMatrix[mu][mNext] - costMatrix[mPrev][mNext];
    }

    if (bindSlotsDuringSolve && affinityBonusSec > 0) {
      const aff = superStops[u].historicalDriverWeights[activeDrivers[slotIdx]] || 0;
      delta -= aff * affinityBonusSec;
    }
    return delta;
  };

  const bestInsertionPos = (seq: number[], u: number, slotIdx: number): { pos: number; delta: number } => {
    let bestPos = 0;
    let bestDelta = Infinity;
    for (let pos = 0; pos <= seq.length; pos++) {
      const d = insertionDelta(seq, pos, u, slotIdx);
      if (d < bestDelta) {
        bestDelta = d;
        bestPos = pos;
      }
    }
    return { pos: bestPos, delta: bestDelta };
  };

  // Regret-2 insertion respecting pinned stops & soft capacity
  const regretInsert = (routes: number[][], uninserted: number[]): number[][] => {
    const pool = [...uninserted];

    // Insert pinned stops first into their required slot
    for (let i = pool.length - 1; i >= 0; i--) {
      const u = pool[i];
      const pinSlot = pinnedSlotBySS[u];
      if (pinSlot !== null) {
        const ins = bestInsertionPos(routes[pinSlot], u, pinSlot);
        routes[pinSlot].splice(ins.pos, 0, u);
        pool.splice(i, 1);
      }
    }

    const clientCounts = routes.map((r) => r.reduce((s, idx) => s + superStops[idx].stopCount, 0));

    while (pool.length > 0) {
      let pickPoolIdx = 0;
      let pickRoute = 0;
      let pickPos = 0;
      let bestRegret = -Infinity;

      for (let i = 0; i < pool.length; i++) {
        const u = pool[i];
        const uCount = superStops[u].stopCount;

        let best1Score = Infinity;
        let best2Score = Infinity;
        let best1Route = 0;
        let best1Pos = 0;

        for (let rIdx = 0; rIdx < K; rIdx++) {
          const ins = bestInsertionPos(routes[rIdx], u, rIdx);
          const maxCap = getMaxClientsForSlot(rIdx);
          const overflow = Math.max(0, clientCounts[rIdx] + uCount - maxCap);
          const capBias = overflow > 0 ? overflow * 4500 : 0;
          const score = ins.delta + capBias;

          if (score < best1Score) {
            best2Score = best1Score;
            best1Score = score;
            best1Route = rIdx;
            best1Pos = ins.pos;
          } else if (score < best2Score) {
            best2Score = score;
          }
        }

        const regret = K >= 2 ? best2Score - best1Score : -best1Score;
        if (regret > bestRegret) {
          bestRegret = regret;
          pickPoolIdx = i;
          pickRoute = best1Route;
          pickPos = best1Pos;
        }
      }

      const chosen = pool.splice(pickPoolIdx, 1)[0];
      routes[pickRoute].splice(pickPos, 0, chosen);
      clientCounts[pickRoute] += superStops[chosen].stopCount;
    }

    return routes;
  };

  // Full Inter-Route + Intra-Route Local Search
  const localSearch = (initRoutes: number[][]): { routes: number[][]; obj: number } => {
    let routes = initRoutes.map((r) =>
      solveAsymmetricIntraTSP(r, costMatrix, superStopToMatrixIdx, endAtStart, returnWeight)
    );
    let bestObj = evaluateGlobal(routes);
    let improved = true;
    let passes = 0;

    while (improved && passes < 70) {
      improved = false;
      passes++;

      // 1. Inter-route Relocate (1-0)
      for (let r1 = 0; r1 < K; r1++) {
        if (routes[r1].length <= 1 && M >= K) continue;
        for (let i = 0; i < routes[r1].length; i++) {
          const u = routes[r1][i];
          if (pinnedSlotBySS[u] !== null) continue;

          let bestMove: { r2: number; pos: number; obj: number } | null = null;
          let bestCandObj = bestObj - 1e-4;

          for (let r2 = 0; r2 < K; r2++) {
            if (r1 === r2) continue;
            const ins = bestInsertionPos(routes[r2], u, r2);
            const oldR1 = routes[r1];
            const oldR2 = routes[r2];
            routes[r1] = [...oldR1.slice(0, i), ...oldR1.slice(i + 1)];
            routes[r2] = [...oldR2.slice(0, ins.pos), u, ...oldR2.slice(ins.pos)];
            const obj = evaluateGlobal(routes);
            routes[r1] = oldR1;
            routes[r2] = oldR2;

            if (obj < bestCandObj) {
              bestCandObj = obj;
              bestMove = { r2, pos: ins.pos, obj };
            }
          }

          if (bestMove) {
            const { r2, pos } = bestMove;
            routes[r1] = solveAsymmetricIntraTSP(
              [...routes[r1].slice(0, i), ...routes[r1].slice(i + 1)],
              costMatrix,
              superStopToMatrixIdx,
              endAtStart,
              returnWeight
            );
            routes[r2] = solveAsymmetricIntraTSP(
              [...routes[r2].slice(0, pos), u, ...routes[r2].slice(pos)],
              costMatrix,
              superStopToMatrixIdx,
              endAtStart,
              returnWeight
            );
            bestObj = evaluateGlobal(routes);
            improved = true;
            break;
          }
        }
        if (improved) break;
      }
      if (improved) continue;

      // 2. Inter-route Swap (1-1)
      for (let r1 = 0; r1 < K; r1++) {
        for (let r2 = r1 + 1; r2 < K; r2++) {
          for (let i = 0; i < routes[r1].length; i++) {
            const u = routes[r1][i];
            if (pinnedSlotBySS[u] !== null) continue;
            for (let j = 0; j < routes[r2].length; j++) {
              const v = routes[r2][j];
              if (pinnedSlotBySS[v] !== null) continue;

              const oldR1 = routes[r1];
              const oldR2 = routes[r2];
              const r1Without = [...oldR1.slice(0, i), ...oldR1.slice(i + 1)];
              const r2Without = [...oldR2.slice(0, j), ...oldR2.slice(j + 1)];
              const insV = bestInsertionPos(r1Without, v, r1);
              const insU = bestInsertionPos(r2Without, u, r2);

              routes[r1] = [...r1Without.slice(0, insV.pos), v, ...r1Without.slice(insV.pos)];
              routes[r2] = [...r2Without.slice(0, insU.pos), u, ...r2Without.slice(insU.pos)];
              const obj = evaluateGlobal(routes);

              if (obj < bestObj - 1e-4) {
                routes[r1] = solveAsymmetricIntraTSP(routes[r1], costMatrix, superStopToMatrixIdx, endAtStart, returnWeight);
                routes[r2] = solveAsymmetricIntraTSP(routes[r2], costMatrix, superStopToMatrixIdx, endAtStart, returnWeight);
                bestObj = evaluateGlobal(routes);
                improved = true;
                break;
              } else {
                routes[r1] = oldR1;
                routes[r2] = oldR2;
              }
            }
            if (improved) break;
          }
          if (improved) break;
        }
        if (improved) break;
      }
      if (improved) continue;

      // 3. Inter-route 2-Opt* (Tail Exchange — eliminates all route crossings!)
      if (!hasAnyPinned) {
        for (let r1 = 0; r1 < K; r1++) {
          for (let r2 = r1 + 1; r2 < K; r2++) {
            for (let i = 0; i <= routes[r1].length; i++) {
              for (let j = 0; j <= routes[r2].length; j++) {
                if ((i === 0 && j === 0) || (i === routes[r1].length && j === routes[r2].length)) continue;
                const newR1 = [...routes[r1].slice(0, i), ...routes[r2].slice(j)];
                const newR2 = [...routes[r2].slice(0, j), ...routes[r1].slice(i)];
                if ((newR1.length === 0 || newR2.length === 0) && M >= K) continue;

                const oldR1 = routes[r1];
                const oldR2 = routes[r2];
                routes[r1] = newR1;
                routes[r2] = newR2;
                const obj = evaluateGlobal(routes);

                if (obj < bestObj - 1e-4) {
                  routes[r1] = solveAsymmetricIntraTSP(newR1, costMatrix, superStopToMatrixIdx, endAtStart, returnWeight);
                  routes[r2] = solveAsymmetricIntraTSP(newR2, costMatrix, superStopToMatrixIdx, endAtStart, returnWeight);
                  bestObj = evaluateGlobal(routes);
                  improved = true;
                  break;
                } else {
                  routes[r1] = oldR1;
                  routes[r2] = oldR2;
                }
              }
              if (improved) break;
            }
            if (improved) break;
          }
          if (improved) break;
        }
        if (improved) continue;
      }

      // 4. Inter-route Segment Relocate (2-0)
      for (let r1 = 0; r1 < K; r1++) {
        if (routes[r1].length <= 3) continue;
        for (let i = 0; i < routes[r1].length - 1; i++) {
          const u1 = routes[r1][i];
          const u2 = routes[r1][i + 1];
          if (pinnedSlotBySS[u1] !== null || pinnedSlotBySS[u2] !== null) continue;

          const rest1 = [...routes[r1].slice(0, i), ...routes[r1].slice(i + 2)];
          for (let r2 = 0; r2 < K; r2++) {
            if (r1 === r2) continue;
            const oldR1 = routes[r1];
            const oldR2 = routes[r2];

            // Find best insertion position for segment [u1, u2] into r2
            let bestPos = 0;
            let bestSegDelta = Infinity;
            const mu1 = superStopToMatrixIdx[u1];
            const mu2 = superStopToMatrixIdx[u2];
            const endFactor = endAtStart ? 1 : returnWeight;

            for (let pos = 0; pos <= oldR2.length; pos++) {
              let delta: number;
              if (oldR2.length === 0) {
                delta = costMatrix[0][mu1] + costMatrix[mu1][mu2] + endFactor * costMatrix[mu2][0];
              } else if (pos === 0) {
                const mNext = superStopToMatrixIdx[oldR2[0]];
                delta = costMatrix[0][mu1] + costMatrix[mu1][mu2] + costMatrix[mu2][mNext] - costMatrix[0][mNext];
              } else if (pos === oldR2.length) {
                const mPrev = superStopToMatrixIdx[oldR2[oldR2.length - 1]];
                delta = costMatrix[mPrev][mu1] + costMatrix[mu1][mu2] + endFactor * (costMatrix[mu2][0] - costMatrix[mPrev][0]);
              } else {
                const mPrev = superStopToMatrixIdx[oldR2[pos - 1]];
                const mNext = superStopToMatrixIdx[oldR2[pos]];
                delta = costMatrix[mPrev][mu1] + costMatrix[mu1][mu2] + costMatrix[mu2][mNext] - costMatrix[mPrev][mNext];
              }
              if (delta < bestSegDelta) {
                bestSegDelta = delta;
                bestPos = pos;
              }
            }

            routes[r1] = rest1;
            routes[r2] = [...oldR2.slice(0, bestPos), u1, u2, ...oldR2.slice(bestPos)];
            const obj = evaluateGlobal(routes);

            if (obj < bestObj - 1e-4) {
              routes[r1] = solveAsymmetricIntraTSP(routes[r1], costMatrix, superStopToMatrixIdx, endAtStart, returnWeight);
              routes[r2] = solveAsymmetricIntraTSP(routes[r2], costMatrix, superStopToMatrixIdx, endAtStart, returnWeight);
              bestObj = evaluateGlobal(routes);
              improved = true;
              break;
            } else {
              routes[r1] = oldR1;
              routes[r2] = oldR2;
            }
          }
          if (improved) break;
        }
        if (improved) break;
      }
    }

    return { routes, obj: bestObj };
  };

  // --- MULTI-START CONSTRUCTIONS ---
  let globalBest: { routes: number[][]; obj: number } | null = null;
  const considerSeed = (seedRoutes: number[][]) => {
    const sol = localSearch(seedRoutes);
    if (!globalBest || sol.obj < globalBest.obj - 1e-5) {
      globalBest = sol;
    }
  };

  // Handle trivial case K === 1 directly
  if (K === 1) {
    const allIdx = Array.from({ length: M }, (_, i) => i);
    const opt = solveAsymmetricIntraTSP(allIdx, costMatrix, superStopToMatrixIdx, endAtStart, returnWeight);
    globalBest = { routes: [opt], obj: evaluateGlobal([opt]) };
  } else {
    // Seed 1: Polar Corridor Sweep from Depot (6 evenly spaced angular cuts)
    const unpinnedBearings = superStops
      .map((ss, idx) => ({
        ssIdx: idx,
        angle: Math.atan2(ss.lng - depotLng, ss.lat - depotLat),
      }))
      .filter((x) => pinnedSlotBySS[x.ssIdx] === null)
      .sort((a, b) => a.angle - b.angle);

    const numOffsets = Math.min(6, Math.max(1, unpinnedBearings.length));
    for (let o = 0; o < numOffsets; o++) {
      const shift = Math.floor((o * unpinnedBearings.length) / numOffsets);
      const ordered = [...unpinnedBearings.slice(shift), ...unpinnedBearings.slice(0, shift)];
      const init: number[][] = Array.from({ length: K }, () => []);

      // Place pinned stops first
      for (let i = 0; i < M; i++) {
        if (pinnedSlotBySS[i] !== null) init[pinnedSlotBySS[i]!].push(i);
      }

      for (let i = 0; i < ordered.length; i++) {
        const rIdx = Math.min(K - 1, Math.floor((i * K) / Math.max(1, ordered.length)));
        init[rIdx].push(ordered[i].ssIdx);
      }
      considerSeed(init);
    }

    // Seed 2: K-Farthest Road Anchors + Directed Regret-2 Insertion
    {
      const init: number[][] = Array.from({ length: K }, () => []);
      const used = new Set<number>();
      for (let i = 0; i < M; i++) {
        if (pinnedSlotBySS[i] !== null) {
          init[pinnedSlotBySS[i]!].push(i);
          used.add(i);
        }
      }

      // Seed empty slots with well-separated farthest road anchors
      const anchorList: number[] = [];
      for (let rIdx = 0; rIdx < K; rIdx++) {
        if (init[rIdx].length > 0) {
          anchorList.push(init[rIdx][0]);
        }
      }

      for (let rIdx = 0; rIdx < K; rIdx++) {
        if (init[rIdx].length > 0) continue;
        let pick = -1;
        let bestScore = -1;
        for (let i = 0; i < M; i++) {
          if (used.has(i)) continue;
          const mI = superStopToMatrixIdx[i];
          let score: number;
          if (anchorList.length === 0) {
            score = costMatrix[0][mI];
          } else {
            let minD = Infinity;
            for (const a of anchorList) {
              const mA = superStopToMatrixIdx[a];
              const sym = Math.min(costMatrix[mI][mA], costMatrix[mA][mI]);
              if (sym < minD) minD = sym;
            }
            score = minD;
          }
          if (score > bestScore) {
            bestScore = score;
            pick = i;
          }
        }
        if (pick !== -1) {
          init[rIdx].push(pick);
          used.add(pick);
          anchorList.push(pick);
        }
      }

      const remaining: number[] = [];
      for (let i = 0; i < M; i++) {
        if (!used.has(i)) remaining.push(i);
      }
      regretInsert(init, remaining);
      considerSeed(init);
    }

    // Seed 3: Historical Telemetry Warm-Start (if telemetry weights exist for active drivers)
    {
      let hasHistory = false;
      const init: number[][] = Array.from({ length: K }, () => []);
      const unassigned: number[] = [];

      for (let i = 0; i < M; i++) {
        if (pinnedSlotBySS[i] !== null) {
          init[pinnedSlotBySS[i]!].push(i);
          continue;
        }
        let bestSlot = -1;
        let bestW = 0;
        for (let rIdx = 0; rIdx < K; rIdx++) {
          const w = superStops[i].historicalDriverWeights[activeDrivers[rIdx]] || 0;
          if (w > bestW) {
            bestW = w;
            bestSlot = rIdx;
          }
        }
        if (bestSlot !== -1 && bestW >= 0.35) {
          init[bestSlot].push(i);
          hasHistory = true;
        } else {
          unassigned.push(i);
        }
      }

      if (hasHistory) {
        regretInsert(init, unassigned);
        considerSeed(init);
      }
    }

    // --- PHASE D: DETERMINISTIC LNS (Ruin & Recreate) ---
    if (globalBest && M > K + 2 && lnsIterations > 0) {
      const rng = mulberry32(20261210 ^ (M * 2654435761) ^ (K * 40503));
      const ruinCount = Math.max(3, Math.min(14, Math.floor(M * 0.22)));

      for (let it = 0; it < lnsIterations; it++) {
        const cand = globalBest.routes.map((r) => [...r]);
        const removed: number[] = [];
        const toRemove = new Set<number>();

        if (it % 3 === 0) {
          // Worst-detour removal: remove stops with highest current marginal road cost
          const contributions: Array<{ ssIdx: number; score: number }> = [];
          for (let rIdx = 0; rIdx < K; rIdx++) {
            const seq = cand[rIdx];
            for (let pos = 0; pos < seq.length; pos++) {
              const u = seq[pos];
              if (pinnedSlotBySS[u] !== null) continue;
              const prevM = pos === 0 ? 0 : superStopToMatrixIdx[seq[pos - 1]];
              const uM = superStopToMatrixIdx[u];
              const nextM = pos + 1 < seq.length ? superStopToMatrixIdx[seq[pos + 1]] : 0;
              const marginal =
                pos + 1 < seq.length
                  ? costMatrix[prevM][uM] + costMatrix[uM][nextM] - costMatrix[prevM][nextM]
                  : costMatrix[prevM][uM];
              contributions.push({ ssIdx: u, score: marginal * (0.75 + 0.5 * rng()) });
            }
          }
          contributions.sort((a, b) => b.score - a.score);
          for (const item of contributions.slice(0, ruinCount)) {
            toRemove.add(item.ssIdx);
          }
        } else {
          // Shaw road-relatedness removal around a seed stop (targets inter-route boundary zones!)
          const seedSS = Math.floor(rng() * M);
          const mSeed = superStopToMatrixIdx[seedSS];
          const relatedness: Array<{ ssIdx: number; score: number }> = [];
          for (let i = 0; i < M; i++) {
            if (pinnedSlotBySS[i] !== null) continue;
            const mI = superStopToMatrixIdx[i];
            const sym = 0.5 * (costMatrix[mSeed][mI] + costMatrix[mI][mSeed]);
            relatedness.push({ ssIdx: i, score: sym * (0.7 + 0.6 * rng()) });
          }
          relatedness.sort((a, b) => a.score - b.score);
          for (const item of relatedness.slice(0, ruinCount)) {
            toRemove.add(item.ssIdx);
          }
        }

        for (let rIdx = 0; rIdx < K; rIdx++) {
          cand[rIdx] = cand[rIdx].filter((u) => {
            if (toRemove.has(u)) {
              removed.push(u);
              return false;
            }
            return true;
          });
        }

        if (removed.length > 0) {
          regretInsert(cand, removed);
          const sol = localSearch(cand);
          if (sol.obj < globalBest.obj - 1e-5) {
            globalBest = sol;
          }
        }
      }
    }
  }

  const finalSlotRoutes = globalBest ? globalBest.routes : Array.from({ length: K }, () => []);

  // --- PHASE E: OPTIMAL DRIVER-TO-CORRIDOR BIPARTITE MATCHING (Hungarian Algorithm) ---
  // If slots weren't rigidly bound during solve, match the K optimal corridors to the K active drivers
  // maximizing historical client overlap + geographic territory proximity!
  let driverForSlot: string[] = [...activeDrivers];

  if (!bindSlotsDuringSolve && K > 1) {
    const scoreMatrix: number[][] = Array.from({ length: K }, () => new Array(K).fill(0));

    for (let rIdx = 0; rIdx < K; rIdx++) {
      const seq = finalSlotRoutes[rIdx];
      let cLat = depotLat;
      let cLng = depotLng;
      if (seq.length > 0) {
        cLat = seq.reduce((s, ssIdx) => s + superStops[ssIdx].lat, 0) / seq.length;
        cLng = seq.reduce((s, ssIdx) => s + superStops[ssIdx].lng, 0) / seq.length;
      }

      for (let dIdx = 0; dIdx < K; dIdx++) {
        const dName = activeDrivers[dIdx];
        // 1. Exact client affinity sum across stops in corridor rIdx
        let clientAffinitySum = 0;
        for (const ssIdx of seq) {
          clientAffinitySum += (superStops[ssIdx].historicalDriverWeights[dName] || 0) * superStops[ssIdx].stopCount;
        }

        // 2. Spatial zone centroid proximity bonus (helps when clients are new!)
        let zoneBonus = 0;
        const zone = driverZoneCentroids[dName];
        if (zone && zone.weight > 0 && seq.length > 0) {
          const distKm = haversineMetersRaw(cLat, cLng, zone.lat, zone.lng) / 1000;
          // Smooth proximity score in [0, 4]
          zoneBonus = 4.0 / (1 + distKm / 5.0);
        }

        // 3. Finish-target corridor alignment bonus (e.g. driver living in Santa Catarina prefers corridor touching San Pedro/Santa Catarina!)
        let finishBonus = 0;
        const finishTarget = driverFinishTargets[dName];
        if (finishTarget && seq.length > 0) {
          let closestKm = Infinity;
          for (const ssIdx of seq) {
            const dKm = haversineMetersRaw(
              superStops[ssIdx].lat,
              superStops[ssIdx].lng,
              finishTarget.lat,
              finishTarget.lng
            ) / 1000;
            if (dKm < closestKm) closestKm = dKm;
          }
          finishBonus = 3.5 / (1 + closestKm / 6.0);
        }

        // Tiny deterministic tie-breaker by corridor polar angle so unassigned drivers get stable geographic order
        const bearingTieBreaker = (Math.atan2(cLng - depotLng, cLat - depotLat) + Math.PI) * 1e-4 * (dIdx + 1);
        scoreMatrix[rIdx][dIdx] = clientAffinitySum * 10 + zoneBonus + finishBonus + bearingTieBreaker;
      }
    }

    const assignment = solveMaxWeightAssignment(scoreMatrix);
    driverForSlot = assignment.map((dIdx) => activeDrivers[dIdx]);
  }

  // --- PHASE F: ORIENT EACH DRIVER'S ROUTE TOWARD THEIR LEARNED / CONFIGURED FINISH DESTINATION ---
  // For example, if Brayan lives in Santa Catarina (or historically finishes West in Matutina),
  // his real-street sequence is oriented smoothly to end closest to Santa Catarina!
  const orientedSlotRoutes: number[][] = finalSlotRoutes.map((seq, rIdx) => {
    const dName = driverForSlot[rIdx];
    const finishTarget = !endAtStart ? driverFinishTargets[dName] : undefined;
    if (!finishTarget || seq.length <= 1) return seq;
    return solveAsymmetricIntraTSP(
      seq,
      costMatrix,
      superStopToMatrixIdx,
      false,
      returnWeight,
      {
        finishTarget: {
          matrixIdx: finishTarget.matrixIdx,
          weight: finishTarget.weight ?? 0.85,
        },
      }
    );
  });

  // --- BUILD STRUCTURED OUTPUT ---
  const routeOutputs: VRPRouteOutput[] = orientedSlotRoutes.map((seq, rIdx) => {
    const driverName = driverForSlot[rIdx];
    const expandedStopIds: string[] = [];
    const expandedMatrixIndices: number[] = [];
    for (const ssIdx of seq) {
      for (const member of superStops[ssIdx].memberStops) {
        expandedStopIds.push(member.id);
        expandedMatrixIndices.push(member.matrixIdx);
      }
    }

    let distMeters = 0;
    let driveSec = 0;
    if (expandedMatrixIndices.length > 0) {
      distMeters += distances[0]?.[expandedMatrixIndices[0]] ?? 0;
      driveSec += durations[0]?.[expandedMatrixIndices[0]] ?? 0;
      for (let i = 0; i < expandedMatrixIndices.length - 1; i++) {
        distMeters += distances[expandedMatrixIndices[i]]?.[expandedMatrixIndices[i + 1]] ?? 0;
        driveSec += durations[expandedMatrixIndices[i]]?.[expandedMatrixIndices[i + 1]] ?? 0;
      }
      if (endAtStart) {
        distMeters += distances[expandedMatrixIndices[expandedMatrixIndices.length - 1]]?.[0] ?? 0;
        driveSec += durations[expandedMatrixIndices[expandedMatrixIndices.length - 1]]?.[0] ?? 0;
      }
    }

    const serviceSec = seq.reduce((s, ssIdx) => s + superStops[ssIdx].serviceSec, 0);

    return {
      driverName,
      stopIds: expandedStopIds,
      matrixIndices: expandedMatrixIndices,
      totalDistanceMeters: Math.round(distMeters),
      totalDriveSeconds: Math.round(driveSec),
      totalServiceSeconds: Math.round(serviceSec),
      totalEstimatedSeconds: Math.round(driveSec + serviceSec),
    };
  });

  // Sort final output in the order of activeDrivers for clean UI consistency
  const driverOrder = new Map(activeDrivers.map((d, idx) => [d, idx]));
  routeOutputs.sort((a, b) => (driverOrder.get(a.driverName) ?? 999) - (driverOrder.get(b.driverName) ?? 999));

  const nonEmptyTimes = routeOutputs.filter((r) => r.stopIds.length > 0).map((r) => r.totalEstimatedSeconds);
  const maxRouteSeconds = nonEmptyTimes.length > 0 ? Math.max(...nonEmptyTimes) : 0;
  const minRouteSeconds = nonEmptyTimes.length > 0 ? Math.min(...nonEmptyTimes) : 0;
  const timeSpreadSeconds = maxRouteSeconds - minRouteSeconds;
  const avgRouteSeconds =
    nonEmptyTimes.length > 0 ? nonEmptyTimes.reduce((s, x) => s + x, 0) / nonEmptyTimes.length : 0;

  // Honest equity score: 100 when spread = 0, decreases smoothly with relative time spread
  const balanceScore =
    avgRouteSeconds > 0
      ? Math.max(0, Math.min(100, Math.round(100 * (1 - timeSpreadSeconds / (avgRouteSeconds * 1.5)))))
      : 100;

  return {
    routes: routeOutputs,
    totalDistanceMeters: routeOutputs.reduce((s, r) => s + r.totalDistanceMeters, 0),
    totalDriveSeconds: routeOutputs.reduce((s, r) => s + r.totalDriveSeconds, 0),
    maxRouteSeconds,
    minRouteSeconds,
    timeSpreadSeconds,
    balanceScore,
    solveTimeMs: Date.now() - t0,
  };
}
