/**
 * osrmService.ts
 * Unified real-street routing engine using OSRM (Open Source Routing Machine).
 *
 * Capabilities:
 * - Multi-tier endpoint resolution: Custom ENV/localStorage -> Local Docker OSRM (localhost:5000) -> Public OSRM HTTPS -> Haversine urban fallback.
 * - Unlimited-size asymmetric directed distance & duration matrices via automatic block tiling (no 60-point truncation!).
 * - Respects real streets, intersections, turn restrictions, divided highways, and one-way street directions (`T[i][j] !== T[j][i]`).
 * - Explicit unreachable/null leg handling (never treats unreachable legs as 0 meters).
 * - Real road-following GeoJSON polyline geometry & per-leg ETA/distance fetching for map rendering.
 * - In-memory TTL cache so interactive tweaks and recalculations are instantaneous.
 */

export type OSRMSource = 'osrm-custom' | 'osrm-local' | 'osrm-remote' | 'haversine';

export interface LatLngPoint {
  lat: number;
  lng: number;
}

export interface OSRMMatrixResult {
  distances: number[][];        // meters (asymmetric directed)
  durations: number[][];        // seconds (asymmetric directed)
  source: OSRMSource;
  endpointUrl: string | null;
  unreachablePairs: number;
  realRoadCoveragePct: number;  // 0..100 (% of off-diagonal pairs computed by real OSRM)
  usedTiling: boolean;
  durationMs: number;
}

export interface OSRMLegDetail {
  distanceMeters: number;
  durationSeconds: number;
  summary: string;
  maneuverCount: number;
}

export interface OSRMRouteGeometryResult {
  coordinates: [number, number][]; // [lat, lng] polyline following real streets
  totalDistanceMeters: number;
  totalDurationSeconds: number;
  legs: OSRMLegDetail[];
  source: OSRMSource;
}

export interface OSRMHealthStatus {
  available: boolean;
  source: OSRMSource;
  endpointUrl: string | null;
  latencyMs: number;
  label: string;
}

const DEFAULT_BASE_LAT = 25.781917;
const DEFAULT_BASE_LNG = -100.191302;

const LOCAL_OSRM_URL = 'http://localhost:5000';
const REMOTE_OSRM_URL = 'https://router.project-osrm.org';

// Block size when tiling large matrices (each tile query sends at most 2 * TILE_SIZE points)
const LOCAL_SINGLE_CALL_LIMIT = 85;
const REMOTE_SINGLE_CALL_LIMIT = 55;
const LOCAL_TILE_SIZE = 45;
const REMOTE_TILE_SIZE = 30;

// In-memory TTL caches (10 minutes)
const CACHE_TTL_MS = 10 * 60 * 1000;
const matrixCache = new Map<string, { expiresAt: number; result: OSRMMatrixResult }>();
const geometryCache = new Map<string, { expiresAt: number; result: OSRMRouteGeometryResult }>();

let cachedHealth: { checkedAt: number; status: OSRMHealthStatus } | null = null;
const HEALTH_TTL_MS = 30 * 1000;

export function isValidCoordinate(lat: unknown, lng: unknown): boolean {
  const nLat = Number(lat);
  const nLng = Number(lng);
  return (
    Number.isFinite(nLat) &&
    Number.isFinite(nLng) &&
    nLat !== 0 &&
    nLng !== 0 &&
    Math.abs(nLat) <= 90 &&
    Math.abs(nLng) <= 180
  );
}

/**
 * Pure great-circle Haversine distance in meters (no artificial multiplier).
 */
export function haversineMetersRaw(lat1: number, lng1: number, lat2: number, lng2: number): number {
  if (lat1 === lat2 && lng1 === lng2) return 0;
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/**
 * Resolves configured custom OSRM URL from Vite env or localStorage.
 */
function getCustomOSRMUrl(): string | null {
  try {
    const envUrl = (import.meta as any)?.env?.VITE_OSRM_URL;
    if (envUrl && typeof envUrl === 'string' && envUrl.trim()) {
      return envUrl.trim().replace(/\/+$/, '');
    }
  } catch {
    // ignore outside Vite
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const stored = window.localStorage.getItem('hd_osrm_url');
      if (stored && stored.trim()) {
        return stored.trim().replace(/\/+$/, '');
      }
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

interface CandidateEndpoint {
  url: string;
  source: Exclude<OSRMSource, 'haversine'>;
  singleLimit: number;
  tileSize: number;
  timeoutMs: number;
}

function getCandidateEndpoints(): CandidateEndpoint[] {
  const candidates: CandidateEndpoint[] = [];
  const custom = getCustomOSRMUrl();
  if (custom) {
    candidates.push({
      url: custom,
      source: 'osrm-custom',
      singleLimit: LOCAL_SINGLE_CALL_LIMIT,
      tileSize: LOCAL_TILE_SIZE,
      timeoutMs: 6000,
    });
  }

  // Always try local Docker OSRM first (modern Chromium treats localhost as trustworthy even from HTTPS;
  // if blocked by PNA/CORS or offline it fails fast within timeout and falls through cleanly).
  if (custom !== LOCAL_OSRM_URL) {
    candidates.push({
      url: LOCAL_OSRM_URL,
      source: 'osrm-local',
      singleLimit: LOCAL_SINGLE_CALL_LIMIT,
      tileSize: LOCAL_TILE_SIZE,
      timeoutMs: 4500,
    });
  }

  if (custom !== REMOTE_OSRM_URL) {
    candidates.push({
      url: REMOTE_OSRM_URL,
      source: 'osrm-remote',
      singleLimit: REMOTE_SINGLE_CALL_LIMIT,
      tileSize: REMOTE_TILE_SIZE,
      timeoutMs: 8000,
    });
  }

  return candidates;
}

async function fetchJsonWithTimeout(url: string, timeoutMs: number): Promise<any> {
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(tid);
  }
}

/**
 * Checks which real-street OSRM backend is currently live.
 */
export async function checkOSRMStatus(forceRefresh = false): Promise<OSRMHealthStatus> {
  if (!forceRefresh && cachedHealth && Date.now() - cachedHealth.checkedAt < HEALTH_TTL_MS) {
    return cachedHealth.status;
  }

  // Quick 2-point Monterrey ping (Base Apodaca -> Centro Monterrey)
  const testPath = `/route/v1/driving/${DEFAULT_BASE_LNG},${DEFAULT_BASE_LAT};-100.3161,25.6866?overview=false`;

  for (const ep of getCandidateEndpoints()) {
    const t0 = Date.now();
    try {
      const data = await fetchJsonWithTimeout(`${ep.url}${testPath}`, Math.min(ep.timeoutMs, 2500));
      if (data?.code === 'Ok' && Array.isArray(data.routes) && data.routes.length > 0) {
        const status: OSRMHealthStatus = {
          available: true,
          source: ep.source,
          endpointUrl: ep.url,
          latencyMs: Date.now() - t0,
          label:
            ep.source === 'osrm-local'
              ? 'OSRM Docker Local Activo (Calles reales, cruces y sentidos)'
              : ep.source === 'osrm-custom'
                ? 'OSRM Dedicado Activo (Calles reales y sentidos)'
                : 'OSRM En Línea Activo (Calles reales y sentidos)',
        };
        cachedHealth = { checkedAt: Date.now(), status };
        return status;
      }
    } catch {
      // try next candidate
    }
  }

  const offlineStatus: OSRMHealthStatus = {
    available: false,
    source: 'haversine',
    endpointUrl: null,
    latencyMs: 0,
    label: 'OSRM sin conexión — usando estimación geográfica urbana',
  };
  cachedHealth = { checkedAt: Date.now(), status: offlineStatus };
  return offlineStatus;
}

export function clearOSRMCaches(): void {
  matrixCache.clear();
  geometryCache.clear();
  cachedHealth = null;
}

/**
 * Builds a deterministic cache key for a list of coordinates.
 */
function buildPointsCacheKey(points: LatLngPoint[]): string {
  return points.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join('|');
}

/**
 * Queries OSRM `/table/v1/driving/` for an entire N×N directed matrix on one endpoint.
 * Automatically uses block tiling when N exceeds the endpoint's single-call limit.
 */
async function fetchMatrixFromEndpoint(
  points: LatLngPoint[],
  ep: CandidateEndpoint
): Promise<{
  rawDistances: (number | null)[][];
  rawDurations: (number | null)[][];
  usedTiling: boolean;
}> {
  const n = points.length;

  // Fast path: single OSRM table call (handles up to 85 points on local Docker in ~180ms!)
  if (n <= ep.singleLimit) {
    const coordsStr = points.map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(';');
    const url = `${ep.url}/table/v1/driving/${coordsStr}?annotations=duration,distance`;
    const data = await fetchJsonWithTimeout(url, ep.timeoutMs);
    if (data?.code !== 'Ok' || !Array.isArray(data.distances) || !Array.isArray(data.durations)) {
      throw new Error(`Invalid OSRM table response: ${data?.code || 'unknown'}`);
    }
    return {
      rawDistances: data.distances,
      rawDurations: data.durations,
      usedTiling: false,
    };
  }

  // Block-tiled path: handles arbitrarily large routes (e.g. 90, 150, 300+ stops) with zero truncation!
  const rawDistances: (number | null)[][] = Array.from({ length: n }, () => new Array(n).fill(null));
  const rawDurations: (number | null)[][] = Array.from({ length: n }, () => new Array(n).fill(null));

  const tileSize = ep.tileSize;
  const blocks: number[][] = [];
  for (let start = 0; start < n; start += tileSize) {
    const block: number[] = [];
    for (let idx = start; idx < Math.min(n, start + tileSize); idx++) {
      block.push(idx);
    }
    blocks.push(block);
  }

  // Build tile jobs
  const jobs: Array<{ srcBlock: number[]; dstBlock: number[]; sameBlock: boolean }> = [];
  for (let bi = 0; bi < blocks.length; bi++) {
    for (let bj = 0; bj < blocks.length; bj++) {
      jobs.push({ srcBlock: blocks[bi], dstBlock: blocks[bj], sameBlock: bi === bj });
    }
  }

  // Concurrency: 4 parallel tiles on local/custom OSRM, 2 on public remote OSRM
  const concurrency = ep.source === 'osrm-remote' ? 2 : 4;
  let jobIdx = 0;

  const worker = async () => {
    while (jobIdx < jobs.length) {
      const current = jobs[jobIdx++];
      const { srcBlock, dstBlock, sameBlock } = current;

      let coordsList: LatLngPoint[];
      let queryParams: string;

      if (sameBlock) {
        coordsList = srcBlock.map((i) => points[i]);
        queryParams = 'annotations=duration,distance';
      } else {
        coordsList = [...srcBlock.map((i) => points[i]), ...dstBlock.map((j) => points[j])];
        const srcIndices = srcBlock.map((_, k) => k).join(';');
        const dstIndices = dstBlock.map((_, k) => srcBlock.length + k).join(';');
        queryParams = `sources=${srcIndices}&destinations=${dstIndices}&annotations=duration,distance`;
      }

      const coordsStr = coordsList.map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(';');
      const url = `${ep.url}/table/v1/driving/${coordsStr}?${queryParams}`;
      const data = await fetchJsonWithTimeout(url, ep.timeoutMs);

      if (data?.code !== 'Ok' || !Array.isArray(data.distances) || !Array.isArray(data.durations)) {
        throw new Error(`Invalid OSRM tile response: ${data?.code || 'unknown'}`);
      }

      for (let si = 0; si < srcBlock.length; si++) {
        const globalRow = srcBlock[si];
        for (let dj = 0; dj < dstBlock.length; dj++) {
          const globalCol = dstBlock[dj];
          rawDistances[globalRow][globalCol] = data.distances[si]?.[dj] ?? null;
          rawDurations[globalRow][globalCol] = data.durations[si]?.[dj] ?? null;
        }
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));

  return { rawDistances, rawDurations, usedTiling: true };
}

/**
 * Normalizes a raw OSRM matrix into clean finite numbers, explicitly counting unreachable pairs
 * and filling any null/unreachable cells with a penalized urban Haversine estimate (never 0!).
 */
function normalizeMatrix(
  points: LatLngPoint[],
  rawDistances: (number | null)[][] | null,
  rawDurations: (number | null)[][] | null,
  isFallbackOnly: boolean
): {
  distances: number[][];
  durations: number[][];
  unreachablePairs: number;
  realRoadCoveragePct: number;
} {
  const n = points.length;
  const distances: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
  const durations: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));

  let totalOffDiag = 0;
  let realRoadPairs = 0;
  let unreachablePairs = 0;

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i === j) {
        distances[i][j] = 0;
        durations[i][j] = 0;
        continue;
      }
      totalOffDiag++;

      const dRaw = rawDistances?.[i]?.[j];
      const tRaw = rawDurations?.[i]?.[j];

      const hasRealDist = typeof dRaw === 'number' && Number.isFinite(dRaw) && dRaw >= 0;
      const hasRealDur = typeof tRaw === 'number' && Number.isFinite(tRaw) && tRaw >= 0;

      if (!isFallbackOnly && (hasRealDist || hasRealDur)) {
        realRoadPairs++;
        const distVal = hasRealDist
          ? dRaw!
          : Math.max(0, (tRaw! / 3600) * 32000);
        const durVal = hasRealDur
          ? tRaw!
          : Math.max(0, (distVal / 1000 / 32) * 3600);
        distances[i][j] = distVal;
        durations[i][j] = durVal;
      } else {
        if (!isFallbackOnly) unreachablePairs++;
        const straight = haversineMetersRaw(points[i].lat, points[i].lng, points[j].lat, points[j].lng);
        // Penalize unreachable OSRM pairs slightly more so solver avoids broken road jumps;
        // for pure Haversine fallback use Monterrey urban detour factor 1.42x at ~28 km/h.
        const detourFactor = isFallbackOnly ? 1.42 : 2.1;
        const speedKmh = isFallbackOnly ? 28 : 20;
        const estDist = straight * detourFactor;
        distances[i][j] = estDist;
        durations[i][j] = (estDist / 1000 / speedKmh) * 3600;
      }
    }
  }

  const realRoadCoveragePct =
    totalOffDiag > 0 ? Math.round((realRoadPairs / totalOffDiag) * 100) : 100;

  return { distances, durations, unreachablePairs, realRoadCoveragePct };
}

/**
 * Fetches the full N×N directed road distance & duration matrix for any number of points.
 */
export async function fetchFullOSRMMatrix(
  points: LatLngPoint[],
  options?: { bypassCache?: boolean }
): Promise<OSRMMatrixResult> {
  const t0 = Date.now();
  if (!points || points.length === 0) {
    return {
      distances: [],
      durations: [],
      source: 'haversine',
      endpointUrl: null,
      unreachablePairs: 0,
      realRoadCoveragePct: 0,
      usedTiling: false,
      durationMs: 0,
    };
  }

  const sanitized: LatLngPoint[] = points.map((p) => ({
    lat: isValidCoordinate(p.lat, p.lng) ? Number(p.lat) : DEFAULT_BASE_LAT,
    lng: isValidCoordinate(p.lat, p.lng) ? Number(p.lng) : DEFAULT_BASE_LNG,
  }));

  const cacheKey = buildPointsCacheKey(sanitized);
  if (!options?.bypassCache) {
    const hit = matrixCache.get(cacheKey);
    if (hit && hit.expiresAt > Date.now()) {
      return hit.result;
    }
  }

  for (const ep of getCandidateEndpoints()) {
    try {
      const { rawDistances, rawDurations, usedTiling } = await fetchMatrixFromEndpoint(sanitized, ep);
      const normalized = normalizeMatrix(sanitized, rawDistances, rawDurations, false);
      const result: OSRMMatrixResult = {
        distances: normalized.distances,
        durations: normalized.durations,
        source: ep.source,
        endpointUrl: ep.url,
        unreachablePairs: normalized.unreachablePairs,
        realRoadCoveragePct: normalized.realRoadCoveragePct,
        usedTiling,
        durationMs: Date.now() - t0,
      };
      matrixCache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, result });
      return result;
    } catch (err) {
      console.warn(`[osrmService] Matrix failed on ${ep.source} (${ep.url}):`, err);
    }
  }

  // Safe fallback if all OSRM endpoints are offline
  const fallback = normalizeMatrix(sanitized, null, null, true);
  return {
    distances: fallback.distances,
    durations: fallback.durations,
    source: 'haversine',
    endpointUrl: null,
    unreachablePairs: 0,
    realRoadCoveragePct: 0,
    usedTiling: false,
    durationMs: Date.now() - t0,
  };
}

/**
 * Fetches exact road-following GeoJSON polyline geometry and per-leg real distance/duration
 * for an ordered sequence of stops [Base, Stop1, Stop2, ...].
 * Automatically chunks routes with >45 stops and stitches segments seamlessly.
 */
export async function fetchOSRMRouteGeometry(
  orderedPoints: LatLngPoint[]
): Promise<OSRMRouteGeometryResult> {
  if (!orderedPoints || orderedPoints.length < 2) {
    return {
      coordinates: orderedPoints.map((p) => [p.lat, p.lng]),
      totalDistanceMeters: 0,
      totalDurationSeconds: 0,
      legs: [],
      source: 'haversine',
    };
  }

  const sanitized = orderedPoints.map((p) => ({
    lat: isValidCoordinate(p.lat, p.lng) ? Number(p.lat) : DEFAULT_BASE_LAT,
    lng: isValidCoordinate(p.lat, p.lng) ? Number(p.lng) : DEFAULT_BASE_LNG,
  }));

  const cacheKey = buildPointsCacheKey(sanitized);
  const hit = geometryCache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) {
    return hit.result;
  }

  const CHUNK_SIZE = 45;

  for (const ep of getCandidateEndpoints()) {
    try {
      const allCoords: [number, number][] = [];
      const allLegs: OSRMLegDetail[] = [];
      let totalDistance = 0;
      let totalDuration = 0;

      for (let start = 0; start < sanitized.length - 1; start += CHUNK_SIZE - 1) {
        const segment = sanitized.slice(start, start + CHUNK_SIZE);
        if (segment.length < 2) break;

        const coordsStr = segment.map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(';');
        const url = `${ep.url}/route/v1/driving/${coordsStr}?overview=full&geometries=geojson&steps=true`;
        const data = await fetchJsonWithTimeout(url, ep.timeoutMs);

        if (data?.code !== 'Ok' || !data.routes?.[0]) {
          throw new Error(`OSRM route failed: ${data?.code || 'unknown'}`);
        }

        const route = data.routes[0];
        totalDistance += Number(route.distance) || 0;
        totalDuration += Number(route.duration) || 0;

        const geoCoords: [number, number][] = Array.isArray(route.geometry?.coordinates)
          ? route.geometry.coordinates.map((pair: [number, number]) => [pair[1], pair[0]])
          : segment.map((p) => [p.lat, p.lng]);

        if (allCoords.length > 0 && geoCoords.length > 0) {
          allCoords.push(...geoCoords.slice(1));
        } else {
          allCoords.push(...geoCoords);
        }

        if (Array.isArray(route.legs)) {
          for (const leg of route.legs) {
            allLegs.push({
              distanceMeters: Number(leg.distance) || 0,
              durationSeconds: Number(leg.duration) || 0,
              summary: typeof leg.summary === 'string' ? leg.summary : '',
              maneuverCount: Array.isArray(leg.steps) ? Math.max(0, leg.steps.length - 1) : 0,
            });
          }
        }
      }

      const result: OSRMRouteGeometryResult = {
        coordinates: allCoords,
        totalDistanceMeters: totalDistance,
        totalDurationSeconds: totalDuration,
        legs: allLegs,
        source: ep.source,
      };
      geometryCache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, result });
      return result;
    } catch (err) {
      console.warn(`[osrmService] Route geometry failed on ${ep.source}:`, err);
    }
  }

  // Fallback straight-line segments with urban Haversine metrics
  const fallbackLegs: OSRMLegDetail[] = [];
  let totalDist = 0;
  let totalDur = 0;
  for (let i = 0; i < sanitized.length - 1; i++) {
    const d = haversineMetersRaw(sanitized[i].lat, sanitized[i].lng, sanitized[i + 1].lat, sanitized[i + 1].lng) * 1.42;
    const t = (d / 1000 / 28) * 3600;
    totalDist += d;
    totalDur += t;
    fallbackLegs.push({
      distanceMeters: d,
      durationSeconds: t,
      summary: 'Estimación geográfica',
      maneuverCount: 0,
    });
  }

  return {
    coordinates: sanitized.map((p) => [p.lat, p.lng]),
    totalDistanceMeters: totalDist,
    totalDurationSeconds: totalDur,
    legs: fallbackLegs,
    source: 'haversine',
  };
}
