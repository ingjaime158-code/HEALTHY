import { supabase } from '../supabaseClient';
import {
  fetchFullOSRMMatrix,
  fetchOSRMRouteGeometry,
  haversineMetersRaw,
  isValidCoordinate,
  OSRMLegDetail,
  OSRMSource,
} from '../osrmService';
import {
  OptimizationMode,
  solveAsymmetricIntraTSP,
  solveAsymmetricVRP,
  VRPStopInput,
} from '../../utils/vrpSolver';

export type { OptimizationMode, OSRMSource, OSRMLegDetail };

export interface DriverFinishProfile {
  driverName: string;
  lat: number;
  lng: number;
  zoneLabel: string;
  sampleDays: number;
  source: 'custom' | 'history';
  weight: number;
}

export interface MonterreyZonePreset {
  id: string;
  label: string;
  lat: number;
  lng: number;
}

export const MONTERREY_FINISH_ZONES: MonterreyZonePreset[] = [
  { id: 'santa-catarina', label: 'Santa Catarina', lat: 25.6733, lng: -100.4581 },
  { id: 'san-pedro', label: 'San Pedro Garza García', lat: 25.6573, lng: -100.3712 },
  { id: 'cumbres', label: 'Cumbres / Mty Poniente', lat: 25.7350, lng: -100.4050 },
  { id: 'garcia', label: 'García', lat: 25.8050, lng: -100.5850 },
  { id: 'escobedo', label: 'General Escobedo', lat: 25.7980, lng: -100.3200 },
  { id: 'san-nicolas', label: 'San Nicolás', lat: 25.7417, lng: -100.2830 },
  { id: 'apodaca', label: 'Apodaca / Base', lat: 25.7819, lng: -100.1913 },
  { id: 'guadalupe', label: 'Guadalupe', lat: 25.6768, lng: -100.2300 },
  { id: 'juarez', label: 'Benito Juárez', lat: 25.6470, lng: -100.0950 },
  { id: 'mty-sur', label: 'Monterrey Sur / Contry', lat: 25.6250, lng: -100.2800 },
  { id: 'carretera-nacional', label: 'Carretera Nacional', lat: 25.5650, lng: -100.2350 },
  { id: 'mty-centro', label: 'Monterrey Centro', lat: 25.6866, lng: -100.3161 },
];

/**
 * Infers a human-readable Monterrey Metro Area zone label from any lat/lng coordinate.
 */
export function inferMonterreyZoneLabel(lat: number, lng: number): string {
  if (!isValidCoordinate(lat, lng)) return 'Zona personalizada';
  let best = MONTERREY_FINISH_ZONES[0];
  let bestDist = Infinity;
  for (const z of MONTERREY_FINISH_ZONES) {
    const d = haversineMetersRaw(lat, lng, z.lat, z.lng);
    if (d < bestDist) {
      bestDist = d;
      best = z;
    }
  }
  return best.label;
}

const getFinishStorageKey = (routeType: 'Matutina' | 'Vespertina') =>
  `hd_driver_finish_targets_${routeType}`;

/**
 * Loads saved custom/pinned driver finish destinations for a specific shift (Matutina vs Vespertina).
 */
export function getSavedDriverFinishTargets(
  routeType: 'Matutina' | 'Vespertina'
): Record<string, DriverFinishProfile> {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {};
    const raw = window.localStorage.getItem(getFinishStorageKey(routeType));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const clean: Record<string, DriverFinishProfile> = {};
    for (const [k, v] of Object.entries<any>(parsed)) {
      const drv = normalizeDriverName(k);
      if (drv && v && isValidCoordinate(v.lat, v.lng)) {
        clean[drv] = {
          driverName: drv,
          lat: Number(v.lat),
          lng: Number(v.lng),
          zoneLabel: String(v.zoneLabel || inferMonterreyZoneLabel(Number(v.lat), Number(v.lng))),
          sampleDays: Number(v.sampleDays) || 1,
          source: 'custom',
          weight: Number(v.weight) || 1.0,
        };
      }
    }
    return clean;
  } catch {
    return {};
  }
}

/**
 * Persists a driver's preferred finish destination / home direction for a specific shift.
 */
export function saveDriverFinishTarget(
  routeType: 'Matutina' | 'Vespertina',
  driverName: string,
  target: { lat: number; lng: number; zoneLabel?: string; weight?: number }
): Record<string, DriverFinishProfile> {
  const current = getSavedDriverFinishTargets(routeType);
  const drv = normalizeDriverName(driverName);
  if (!drv || !isValidCoordinate(target.lat, target.lng)) return current;

  current[drv] = {
    driverName: drv,
    lat: Number(target.lat),
    lng: Number(target.lng),
    zoneLabel: target.zoneLabel || inferMonterreyZoneLabel(Number(target.lat), Number(target.lng)),
    sampleDays: 1,
    source: 'custom',
    weight: target.weight ?? 1.0,
  };
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(getFinishStorageKey(routeType), JSON.stringify(current));
    }
  } catch {
    // ignore storage errors
  }
  return current;
}

/**
 * Clears a custom finish target so the driver falls back to historical telemetry learning.
 */
export function clearDriverFinishTarget(
  routeType: 'Matutina' | 'Vespertina',
  driverName: string
): Record<string, DriverFinishProfile> {
  const current = getSavedDriverFinishTargets(routeType);
  const drv = normalizeDriverName(driverName);
  delete current[drv];
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(getFinishStorageKey(routeType), JSON.stringify(current));
    }
  } catch {
    // ignore storage errors
  }
  return current;
}

export interface DriverRouteSuggestion {
  driverName: string;
  color: string;
  clients: any[];
  totalDistanceKm: number;
  driveTimeMin: number;
  serviceTimeMin: number;
  estimatedTimeMin: number;
  totalBags: number;
  totalTiempos: number;
  confidenceScore: number; // 0-100% honest historical match ratio
  historicalMatches: number;
  osrmSource: OSRMSource;
  routeGeometry: [number, number][]; // Exact real-street [lat, lng][] polyline
  legs: OSRMLegDetail[];
  maneuverCount: number;
  finishProfile?: DriverFinishProfile;
}

export interface RouteComparisonMetrics {
  hasBaseline: boolean;
  currentTotalKm: number;
  optimizedTotalKm: number;
  savedKm: number;
  savedKmPct: number;
  currentDriveMin: number;
  optimizedDriveMin: number;
  savedDriveMin: number;
  currentTimeSpreadMin: number;
  optimizedTimeSpreadMin: number;
}

export interface AISuggestionResult {
  driverRoutes: DriverRouteSuggestion[];
  invalidCoordClients: any[];
  overallConfidence: number; // Honest historical affinity %
  balanceScore: number;      // 0-100 workload time-equity score
  totalClients: number;
  totalDistanceKm: number;
  totalDriveMin: number;
  timeSpreadMin: number;
  insights: string[];
  analyzedSnapshotsCount: number;
  analyzedDaysCount: number;
  osrmSource: OSRMSource;
  realRoadCoveragePct: number;
  unreachablePairs: number;
  solveTimeMs: number;
  mode: OptimizationMode;
  endAtStart: boolean;
  comparison: RouteComparisonMetrics;
  baseCoords: { lat: number; lng: number };
}

export interface TelemetryIntelligence {
  clientAffinity: Record<string, Record<string, number>>; // clientKey -> DRIVER -> normalized [0..1]
  driverZoneCentroids: Record<string, { lat: number; lng: number; weight: number }>;
  /** Per-driver learned finish endpoint/direction for this specific shift (Matutina vs Vespertina) */
  driverFinishHistory: Record<string, DriverFinishProfile>;
  recentDrivers: string[];
  analyzedDaysCount: number;
  analyzedSnapshotsCount: number;
}

export interface ParsedFeedbackConstraints {
  pinnedDriverByClientId: Record<string, string>;
  maxStopsByDriver: Record<string, number>;
  matchedRulesCount: number;
}

const DEFAULT_BASE_LAT = 25.781917;
const DEFAULT_BASE_LNG = -100.191302;
const DEFAULT_SERVICE_SEC_PER_STOP = 300; // 5 min per delivery stop (consistent with routeMonitorService)
const DEFAULT_EXTRA_SEC_PER_BAG = 20;

const DRIVER_PALETTE = [
  '#3B82F6', // Azul
  '#10B981', // Esmeralda
  '#F59E0B', // Ámbar
  '#EF4444', // Rojo
  '#8B5CF6', // Violeta
  '#EC4899', // Rosa
  '#06B6D4', // Cyan
  '#14B8A6', // Teal
  '#6366F1', // Índigo
  '#84CC16', // Lima
];

/**
 * Returns today's operational YYYY-MM-DD date in Monterrey/Mexico City local time
 * so evening routes after 18:00 never get logged under tomorrow's UTC date.
 */
export function getOperationalDateMexico(now: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Mexico_City',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  } catch {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  }
}

function normalizeClientKey(nameOrId: unknown): string {
  if (!nameOrId) return '';
  return String(nameOrId)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeDriverName(driver: unknown): string {
  if (!driver) return '';
  return String(driver).trim().toUpperCase();
}

/**
 * Fetches recent route distribution telemetry snapshots from Supabase,
 * strictly filtered by `routeType` so Matutina and Vespertina never cross-contaminate.
 */
export async function fetchTelemetryHistory(
  routeType?: 'Matutina' | 'Vespertina',
  limit = 250
): Promise<any[]> {
  try {
    let query = supabase
      .from('route_distribution_telemetry')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(limit);

    if (routeType) {
      query = query.eq('route_type', routeType);
    }

    const { data, error } = await query;
    if (error) {
      console.error('[AIRouteService] Error fetching telemetry history:', error);
      return [];
    }
    return data || [];
  } catch (err) {
    console.error('[AIRouteService] Exception fetching telemetry:', err);
    return [];
  }
}

/**
 * Builds clean, deduplicated, recency-weighted telemetry intelligence from raw snapshots.
 * - Deduplicates multiple saves within the same operational day so partial single-driver updates
 *   never over-weight one driver relative to others.
 * - Applies exponential time decay (`exp(-0.08 * daysAgo)`), prioritizing recent routes.
 * - Computes both client-level driver affinities and driver geographic territory centroids.
 */
export function buildTelemetryIntelligence(
  snapshots: any[],
  routeType?: 'Matutina' | 'Vespertina',
  referenceDate: Date = new Date()
): TelemetryIntelligence {
  const filtered = (snapshots || []).filter((s) => {
    if (!s || !Array.isArray(s.clients_data) || s.clients_data.length === 0) return false;
    if (routeType && s.route_type && s.route_type !== routeType) return false;
    return true;
  });

  // Group by route_date; within each day merge client -> latest driver assignment & routeOrder
  const byDate = new Map<
    string,
    {
      dateMs: number;
      clients: Map<string, { driver: string; lat: number; lng: number; routeOrder: number }>;
      drivers: Set<string>;
    }
  >();

  // Sort oldest -> newest so latest update within a day wins
  const chronological = [...filtered].sort((a, b) => {
    const tA = new Date(a.created_at || a.route_date || 0).getTime();
    const tB = new Date(b.created_at || b.route_date || 0).getTime();
    return tA - tB;
  });

  for (const snap of chronological) {
    const dateKey = String(snap.route_date || (snap.created_at || '').slice(0, 10) || 'unknown');
    const dateMs = new Date(snap.route_date || snap.created_at || referenceDate).getTime();

    if (!byDate.has(dateKey)) {
      byDate.set(dateKey, {
        dateMs: Number.isFinite(dateMs) ? dateMs : referenceDate.getTime(),
        clients: new Map(),
        drivers: new Set(),
      });
    }
    const dayBucket = byDate.get(dateKey)!;

    for (const c of snap.clients_data) {
      const cKey = normalizeClientKey(c.name || c.id);
      const drv = normalizeDriverName(c.driver || c.driver_name);
      if (!cKey || !drv || drv === 'SIN ASIGNAR') continue;
      const rawOrder = Number(c.routeOrder ?? c.orden);
      dayBucket.clients.set(cKey, {
        driver: drv,
        lat: Number(c.lat) || 0,
        lng: Number(c.lng) || 0,
        routeOrder: Number.isFinite(rawOrder) && rawOrder > 0 && rawOrder < 9000 ? rawOrder : 9999,
      });
      dayBucket.drivers.add(drv);
    }
  }

  // Raw weighted tallies with exponential recency decay
  const rawAffinity: Record<string, Record<string, number>> = {};
  const zoneAccum: Record<string, { latSum: number; lngSum: number; wSum: number }> = {};
  const finishAccum: Record<
    string,
    { latSum: number; lngSum: number; wSum: number; sampleDays: number }
  > = {};

  const nowMs = referenceDate.getTime();
  const sortedDays = Array.from(byDate.entries()).sort((a, b) => b[1].dateMs - a[1].dateMs);

  for (const [, day] of sortedDays) {
    const daysAgo = Math.max(0, (nowMs - day.dateMs) / (1000 * 60 * 60 * 24));
    // Half-life ~8.6 days, minimum floor 0.15 so older consistent history still contributes gently
    const decayWeight = Math.max(0.15, Math.exp(-0.08 * daysAgo));

    const stopsByDriverToday = new Map<
      string,
      Array<{ lat: number; lng: number; routeOrder: number }>
    >();

    for (const [cKey, info] of day.clients.entries()) {
      if (!rawAffinity[cKey]) rawAffinity[cKey] = {};
      rawAffinity[cKey][info.driver] = (rawAffinity[cKey][info.driver] || 0) + decayWeight;

      if (isValidCoordinate(info.lat, info.lng)) {
        if (!zoneAccum[info.driver]) {
          zoneAccum[info.driver] = { latSum: 0, lngSum: 0, wSum: 0 };
        }
        zoneAccum[info.driver].latSum += info.lat * decayWeight;
        zoneAccum[info.driver].lngSum += info.lng * decayWeight;
        zoneAccum[info.driver].wSum += decayWeight;

        if (!stopsByDriverToday.has(info.driver)) {
          stopsByDriverToday.set(info.driver, []);
        }
        stopsByDriverToday.get(info.driver)!.push({
          lat: info.lat,
          lng: info.lng,
          routeOrder: info.routeOrder,
        });
      }
    }

    // Extract where each driver FINISHED their shift on this day (highest valid routeOrder)
    for (const [drv, list] of stopsByDriverToday.entries()) {
      const orderedStops = list
        .filter((s) => s.routeOrder < 9000)
        .sort((a, b) => a.routeOrder - b.routeOrder);
      if (orderedStops.length < 2) continue;

      const lastStop = orderedStops[orderedStops.length - 1];
      if (!finishAccum[drv]) {
        finishAccum[drv] = { latSum: 0, lngSum: 0, wSum: 0, sampleDays: 0 };
      }
      // Weight the final stop strongly (1.0) and second-to-last gently (0.35) for smooth direction stability
      finishAccum[drv].latSum += lastStop.lat * decayWeight;
      finishAccum[drv].lngSum += lastStop.lng * decayWeight;
      finishAccum[drv].wSum += decayWeight;
      if (orderedStops.length >= 3) {
        const prevStop = orderedStops[orderedStops.length - 2];
        const prevW = decayWeight * 0.35;
        finishAccum[drv].latSum += prevStop.lat * prevW;
        finishAccum[drv].lngSum += prevStop.lng * prevW;
        finishAccum[drv].wSum += prevW;
      }
      finishAccum[drv].sampleDays += 1;
    }
  }

  // Normalize client affinities to [0..1] probability distribution per client
  const clientAffinity: Record<string, Record<string, number>> = {};
  for (const [cKey, drvWeights] of Object.entries(rawAffinity)) {
    const total = Object.values(drvWeights).reduce((s, v) => s + v, 0);
    if (total <= 0) continue;
    clientAffinity[cKey] = {};
    for (const [drv, w] of Object.entries(drvWeights)) {
      clientAffinity[cKey][drv] = w / total;
    }
  }

  const driverZoneCentroids: Record<string, { lat: number; lng: number; weight: number }> = {};
  for (const [drv, acc] of Object.entries(zoneAccum)) {
    if (acc.wSum > 0) {
      driverZoneCentroids[drv] = {
        lat: acc.latSum / acc.wSum,
        lng: acc.lngSum / acc.wSum,
        weight: acc.wSum,
      };
    }
  }

  const driverFinishHistory: Record<string, DriverFinishProfile> = {};
  for (const [drv, acc] of Object.entries(finishAccum)) {
    if (acc.wSum > 0 && acc.sampleDays > 0) {
      const fLat = acc.latSum / acc.wSum;
      const fLng = acc.lngSum / acc.wSum;
      driverFinishHistory[drv] = {
        driverName: drv,
        lat: fLat,
        lng: fLng,
        zoneLabel: inferMonterreyZoneLabel(fLat, fLng),
        sampleDays: acc.sampleDays,
        source: 'history',
        weight: 0.85,
      };
    }
  }

  // Most recent day's active drivers (prefer a day with >=2 drivers if available)
  const recentFullDay = sortedDays.find(([, d]) => d.drivers.size >= 2) || sortedDays[0];
  const recentDrivers = recentFullDay ? Array.from(recentFullDay[1].drivers).sort() : [];

  return {
    clientAffinity,
    driverZoneCentroids,
    driverFinishHistory,
    recentDrivers,
    analyzedDaysCount: sortedDays.length,
    analyzedSnapshotsCount: filtered.length,
  };
}

/**
 * Loads combined driver finish profiles for a given shift (custom pinned zone > historical telemetry).
 */
export async function loadDriverFinishProfiles(
  routeType: 'Matutina' | 'Vespertina',
  preloadedTelemetry?: any[]
): Promise<Record<string, DriverFinishProfile>> {
  const snapshots =
    preloadedTelemetry !== undefined
      ? preloadedTelemetry
      : await fetchTelemetryHistory(routeType, 250);
  const intel = buildTelemetryIntelligence(snapshots, routeType);
  const customTargets = getSavedDriverFinishTargets(routeType);
  return {
    ...intel.driverFinishHistory,
    ...customTargets,
  };
}

/**
 * Automatically detects the recommended active drivers for 1-click route distribution.
 * Priority:
 * 1. Drivers currently assigned to active clients on this route (preserving operational roster).
 * 2. Drivers in `systemDrivers` that have a configured Google Sheet for this routeType.
 * 3. Drivers from recent telemetry or fallback pool.
 */
export function detectRecommendedDrivers(params: {
  clients: any[];
  systemDrivers: Array<{
    name: string;
    morningSheetUrl?: string;
    eveningSheetUrl?: string;
    colorHex?: string;
  }>;
  routeType: 'Matutina' | 'Vespertina';
  telemetryRecentDrivers?: string[];
}): string[] {
  const { clients, systemDrivers, routeType, telemetryRecentDrivers = [] } = params;

  // 1. Drivers already assigned to active clients in this route
  const assignedCounts = new Map<string, number>();
  for (const c of clients || []) {
    const d = normalizeDriverName(c.driver);
    if (d && d !== 'SIN ASIGNAR') {
      assignedCounts.set(d, (assignedCounts.get(d) || 0) + 1);
    }
  }
  const currentlyAssigned = Array.from(assignedCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([d]) => d);

  if (currentlyAssigned.length > 0) {
    return currentlyAssigned;
  }

  // 2. Drivers with a Google Sheet configured specifically for this routeType
  const sheetConfigured = (systemDrivers || [])
    .filter((d) => {
      const sheetUrl = routeType === 'Matutina' ? d.morningSheetUrl : d.eveningSheetUrl;
      return Boolean(sheetUrl && sheetUrl.trim());
    })
    .map((d) => normalizeDriverName(d.name))
    .filter(Boolean);

  if (telemetryRecentDrivers.length > 0 && sheetConfigured.length > 0) {
    const intersection = telemetryRecentDrivers.filter((d) => sheetConfigured.includes(d));
    if (intersection.length > 0) return intersection;
  }

  if (telemetryRecentDrivers.length > 0) {
    return telemetryRecentDrivers;
  }

  if (sheetConfigured.length > 0) {
    return Array.from(new Set(sheetConfigured));
  }

  // 3. Fallback to all system drivers (capped sensibly to client count)
  const allSys = Array.from(
    new Set((systemDrivers || []).map((d) => normalizeDriverName(d.name)).filter(Boolean))
  );
  if (allSys.length > 0) {
    const idealCount = Math.max(1, Math.min(allSys.length, Math.ceil((clients?.length || 1) / 14)));
    return allSys.slice(0, idealCount);
  }

  return [];
}

/**
 * Parses natural-language Spanish feedback into pinned client assignments and driver stop caps.
 * Examples:
 * - "Mueve a Juan Perez con Brayan"
 * - "Farmacia San Pablo -> Nidia; Alvaro max 10"
 */
export function parseCustomFeedback(
  customFeedback: string | undefined,
  clients: any[],
  activeDrivers: string[]
): ParsedFeedbackConstraints {
  const pinnedDriverByClientId: Record<string, string> = {};
  const maxStopsByDriver: Record<string, number> = {};
  let matchedRulesCount = 0;

  if (!customFeedback || !customFeedback.trim()) {
    return { pinnedDriverByClientId, maxStopsByDriver, matchedRulesCount };
  }

  const clauses = customFeedback
    .split(/[\n;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const rawClause of clauses) {
    const clauseNorm = normalizeClientKey(rawClause);

    // Check max stops constraint: e.g. "alvaro max 10", "maximo 12 para nidia", "luis maximo 8"
    for (const drv of activeDrivers) {
      const drvNorm = normalizeClientKey(drv);
      if (!drvNorm || !clauseNorm.includes(drvNorm)) continue;

      const capMatch =
        clauseNorm.match(new RegExp(`${drvNorm}[^\\d]{0,18}(?:max|maximo|limite|tope)\\s*[:=]?\\s*(\\d+)`)) ||
        clauseNorm.match(new RegExp(`(?:max|maximo|limite|tope)\\s*[:=]?\\s*(\\d+)[^\\d]{0,18}${drvNorm}`));

      if (capMatch) {
        const capVal = parseInt(capMatch[1], 10);
        if (capVal >= 1 && capVal <= 100) {
          maxStopsByDriver[drv] = capVal;
          matchedRulesCount++;
        }
      }
    }

    // Check client -> driver pin assignment
    // Find the driver mentioned LAST in the clause (so "mueve a Juan de Alvaro a Brayan" picks BRAYAN!)
    let targetDriver: string | null = null;
    let lastDriverPos = -1;
    for (const drv of activeDrivers) {
      const drvNorm = normalizeClientKey(drv);
      if (!drvNorm) continue;
      const pos = clauseNorm.lastIndexOf(drvNorm);
      if (pos > lastDriverPos) {
        lastDriverPos = pos;
        targetDriver = drv;
      }
    }

    if (targetDriver) {
      // Match longest client name mentioned in this clause
      let bestClient: any = null;
      let bestLen = 0;
      for (const client of clients) {
        const cNorm = normalizeClientKey(client.name);
        if (cNorm.length >= 3 && clauseNorm.includes(cNorm) && cNorm.length > bestLen) {
          bestLen = cNorm.length;
          bestClient = client;
        }
      }
      if (bestClient) {
        pinnedDriverByClientId[bestClient.id] = targetDriver;
        matchedRulesCount++;
      }
    }
  }

  return { pinnedDriverByClientId, maxStopsByDriver, matchedRulesCount };
}

/**
 * Evaluates the current assignments (baseline before VRP optimization) using the SAME real OSRM matrix,
 * optimizing each current driver's intra-route sequence for a fair apples-to-apples comparison.
 */
function evaluateCurrentBaseline(
  validClients: any[],
  distances: number[][],
  durations: number[][],
  endAtStart: boolean,
  serviceSecPerStop: number,
  extraSecPerBag: number
): {
  hasBaseline: boolean;
  totalKm: number;
  totalDriveMin: number;
  timeSpreadMin: number;
} {
  const byDriver = new Map<string, number[]>();
  validClients.forEach((c, idx) => {
    const d = normalizeDriverName(c.driver);
    if (d && d !== 'SIN ASIGNAR') {
      if (!byDriver.has(d)) byDriver.set(d, []);
      byDriver.get(d)!.push(idx + 1); // 1-based matrix index
    }
  });

  // Only consider a valid baseline if at least 70% of valid clients currently have a driver assigned
  let assignedCount = 0;
  for (const arr of byDriver.values()) assignedCount += arr.length;
  if (byDriver.size === 0 || assignedCount < validClients.length * 0.7) {
    return { hasBaseline: false, totalKm: 0, totalDriveMin: 0, timeSpreadMin: 0 };
  }

  let totalMeters = 0;
  let totalDriveSec = 0;
  const routeTotalSecs: number[] = [];

  for (const indices of byDriver.values()) {
    // Respect current routeOrder if present, otherwise current array order
    const ordered = [...indices].sort((a, b) => {
      const oA = validClients[a - 1]?.routeOrder ?? 9999;
      const oB = validClients[b - 1]?.routeOrder ?? 9999;
      return oA - oB;
    });

    let d = 0;
    let t = 0;
    if (ordered.length > 0) {
      d += distances[0]?.[ordered[0]] ?? 0;
      t += durations[0]?.[ordered[0]] ?? 0;
      for (let i = 0; i < ordered.length - 1; i++) {
        d += distances[ordered[i]]?.[ordered[i + 1]] ?? 0;
        t += durations[ordered[i]]?.[ordered[i + 1]] ?? 0;
      }
      if (endAtStart) {
        d += distances[ordered[ordered.length - 1]]?.[0] ?? 0;
        t += durations[ordered[ordered.length - 1]]?.[0] ?? 0;
      }
    }

    const serviceSec = ordered.reduce((sum, mIdx) => {
      const bags = Math.max(1, Number(validClients[mIdx - 1]?.bags) || 1);
      return sum + serviceSecPerStop + Math.max(0, bags - 1) * extraSecPerBag;
    }, 0);

    totalMeters += d;
    totalDriveSec += t;
    routeTotalSecs.push(t + serviceSec);
  }

  const maxSec = routeTotalSecs.length > 0 ? Math.max(...routeTotalSecs) : 0;
  const minSec = routeTotalSecs.length > 0 ? Math.min(...routeTotalSecs) : 0;

  return {
    hasBaseline: true,
    totalKm: Math.round((totalMeters / 1000) * 10) / 10,
    totalDriveMin: Math.round(totalDriveSec / 60),
    timeSpreadMin: Math.round((maxSec - minSec) / 60),
  };
}

/**
 * Legacy-compatible OSRM table matrix wrapper backed by the new unlimited tiled `osrmService`.
 */
export async function fetchOSRMTableMatrix(points: Array<{ lat: number; lng: number }>): Promise<{
  distances: number[][];
  durations: number[][];
  source: OSRMSource;
}> {
  const res = await fetchFullOSRMMatrix(points);
  return {
    distances: res.distances,
    durations: res.durations,
    source: res.source,
  };
}

/**
 * Main entry point: generates a fully optimized, real-street multi-driver route distribution.
 * Uses the FULL N×N directed OSRM matrix (real roads, intersections, turn restrictions, one-way streets),
 * solves the asymmetric balanced VRP across ALL active drivers simultaneously, matches optimal corridors
 * to drivers via historical telemetry, and fetches exact real-street GeoJSON polylines for visualization.
 */
export async function generateAISmartDistribution(params: {
  clients: any[];
  activeDrivers: string[];
  routeType: 'Matutina' | 'Vespertina';
  startLat?: number;
  startLng?: number;
  customFeedback?: string;
  pinnedOverrides?: Record<string, string>; // clientId -> DRIVER_NAME
  mode?: OptimizationMode;
  endAtStart?: boolean;
  driverColors?: Record<string, string>;    // DRIVER_NAME -> hex color
  /** Optional explicit per-driver finish targets (overrides saved/historical finish direction) */
  driverFinishTargets?: Record<string, DriverFinishProfile>;
  preloadedTelemetry?: any[];               // Optional pre-fetched telemetry (great for tests/fast recalcs)
  skipGeometry?: boolean;                   // Optional skip GeoJSON polyline fetch for ultra-fast headless runs
  onProgress?: (stage: string, pct: number) => void;
}): Promise<AISuggestionResult> {
  const {
    clients,
    routeType,
    customFeedback,
    pinnedOverrides = {},
    mode = 'balanced',
    endAtStart = false,
    driverColors = {},
    driverFinishTargets: explicitFinishTargets,
    preloadedTelemetry,
    skipGeometry = false,
    onProgress,
  } = params;

  const baseLat = isValidCoordinate(params.startLat, params.startLng)
    ? Number(params.startLat)
    : DEFAULT_BASE_LAT;
  const baseLng = isValidCoordinate(params.startLat, params.startLng)
    ? Number(params.startLng)
    : DEFAULT_BASE_LNG;

  const activeDrivers = Array.from(
    new Set((params.activeDrivers || []).map(normalizeDriverName).filter(Boolean))
  );

  const emptyComparison: RouteComparisonMetrics = {
    hasBaseline: false,
    currentTotalKm: 0,
    optimizedTotalKm: 0,
    savedKm: 0,
    savedKmPct: 0,
    currentDriveMin: 0,
    optimizedDriveMin: 0,
    savedDriveMin: 0,
    currentTimeSpreadMin: 0,
    optimizedTimeSpreadMin: 0,
  };

  if (!clients || clients.length === 0 || activeDrivers.length === 0) {
    return {
      driverRoutes: [],
      invalidCoordClients: [],
      overallConfidence: 0,
      balanceScore: 100,
      totalClients: 0,
      totalDistanceKm: 0,
      totalDriveMin: 0,
      timeSpreadMin: 0,
      insights: ['No hay clientes o repartidores activos seleccionados.'],
      analyzedSnapshotsCount: 0,
      analyzedDaysCount: 0,
      osrmSource: 'haversine',
      realRoadCoveragePct: 0,
      unreachablePairs: 0,
      solveTimeMs: 0,
      mode,
      endAtStart,
      comparison: emptyComparison,
      baseCoords: { lat: baseLat, lng: baseLng },
    };
  }

  const tStart = Date.now();

  // Separate valid-coordinate clients from missing-coordinate clients cleanly
  const validClients: any[] = [];
  const invalidCoordClients: any[] = [];
  for (const c of clients) {
    if (isValidCoordinate(c.lat, c.lng)) {
      validClients.push(c);
    } else {
      invalidCoordClients.push(c);
    }
  }

  onProgress?.('Analizando historial de rutas y direcciones habituales...', 15);

  // 1. Fetch route-specific telemetry first so we can embed each driver's real finish destination
  //    (e.g. Brayan -> Santa Catarina) directly into the single OSRM directed matrix call!
  const telemetrySnapshots =
    preloadedTelemetry !== undefined
      ? preloadedTelemetry
      : await fetchTelemetryHistory(routeType, 250);

  // 2. Build clean recency-weighted telemetry intelligence (includes historical finish directions per shift!)
  const intel = buildTelemetryIntelligence(telemetrySnapshots, routeType);

  // Merge finish profiles: explicit override > saved custom target for this shift > learned telemetry history
  const savedFinishTargets = getSavedDriverFinishTargets(routeType);
  const mergedFinishProfiles: Record<string, DriverFinishProfile> = {
    ...intel.driverFinishHistory,
    ...savedFinishTargets,
    ...(explicitFinishTargets || {}),
  };

  // Build OSRM matrix points: [Base, ...validClients, ...activeDriverFinishNodes]
  const matrixPoints: Array<{ lat: number; lng: number }> = [
    { lat: baseLat, lng: baseLng },
    ...validClients.map((c) => ({ lat: Number(c.lat), lng: Number(c.lng) })),
  ];

  const vrpFinishTargets: Record<
    string,
    { matrixIdx: number; lat: number; lng: number; weight?: number }
  > = {};
  if (!endAtStart) {
    for (const drv of activeDrivers) {
      const profile = mergedFinishProfiles[drv];
      if (profile && isValidCoordinate(profile.lat, profile.lng)) {
        const mIdx = matrixPoints.length;
        matrixPoints.push({ lat: profile.lat, lng: profile.lng });
        vrpFinishTargets[drv] = {
          matrixIdx: mIdx,
          lat: profile.lat,
          lng: profile.lng,
          weight: profile.weight ?? (profile.source === 'custom' ? 1.0 : 0.85),
        };
      }
    }
  }

  onProgress?.('Consultando matriz vial real (calles, cruces y sentidos)...', 30);
  const osrmMatrix = await fetchFullOSRMMatrix(matrixPoints);

  onProgress?.('Optimizando zonas, cruces y sentidos de calles con motor VRP...', 50);

  // 3. Parse manual feedback + merge explicit UI pins
  const feedbackConstraints = parseCustomFeedback(customFeedback, validClients, activeDrivers);
  const mergedPins: Record<string, string> = { ...feedbackConstraints.pinnedDriverByClientId };
  for (const [cId, drv] of Object.entries(pinnedOverrides)) {
    const cleanDrv = normalizeDriverName(drv);
    if (cleanDrv && activeDrivers.includes(cleanDrv)) {
      mergedPins[cId] = cleanDrv;
    }
  }

  // 4. Evaluate current baseline on the exact same real road matrix
  const baseline = evaluateCurrentBaseline(
    validClients,
    osrmMatrix.distances,
    osrmMatrix.durations,
    endAtStart,
    DEFAULT_SERVICE_SEC_PER_STOP,
    DEFAULT_EXTRA_SEC_PER_BAG
  );

  // 5. Build VRP stop inputs
  const vrpStops: VRPStopInput[] = validClients.map((c, idx) => {
    const cKey = normalizeClientKey(c.name || c.id);
    return {
      id: String(c.id),
      matrixIdx: idx + 1,
      lat: Number(c.lat),
      lng: Number(c.lng),
      bags: Math.max(1, Number(c.bags) || 1),
      tiempos: Math.max(1, Number(c.tiempos) || 1),
      pinnedDriver: mergedPins[c.id],
      historicalDriverWeights: intel.clientAffinity[cKey] || {},
    };
  });

  // 6. Solve the full Asymmetric Real-Road Multi-Vehicle VRP!
  const vrpResult = solveAsymmetricVRP({
    depotLat: baseLat,
    depotLng: baseLng,
    activeDrivers,
    distances: osrmMatrix.distances,
    durations: osrmMatrix.durations,
    stops: vrpStops,
    endAtStart,
    mode,
    serviceSecPerStop: DEFAULT_SERVICE_SEC_PER_STOP,
    extraSecPerBag: DEFAULT_EXTRA_SEC_PER_BAG,
    maxStopsByDriver: feedbackConstraints.maxStopsByDriver,
    driverZoneCentroids: intel.driverZoneCentroids,
    driverFinishTargets: vrpFinishTargets,
  });

  onProgress?.('Trazando geometría exacta de calles reales para cada chofer...', 75);

  const clientById = new Map<string, any>(validClients.map((c) => [String(c.id), c]));

  // 7. Fetch real street-following GeoJSON geometry + exact per-leg driving metrics for every driver
  const driverRoutes: DriverRouteSuggestion[] = await Promise.all(
    vrpResult.routes.map(async (route, idx) => {
      const dName = route.driverName;
      const color =
        (driverColors[dName] && driverColors[dName].startsWith('#') ? driverColors[dName] : null) ||
        DRIVER_PALETTE[idx % DRIVER_PALETTE.length];

      const orderedClientsRaw = route.stopIds
        .map((id) => clientById.get(id))
        .filter(Boolean);

      if (orderedClientsRaw.length === 0) {
        return {
          driverName: dName,
          color,
          clients: [],
          totalDistanceKm: 0,
          driveTimeMin: 0,
          serviceTimeMin: 0,
          estimatedTimeMin: 0,
          totalBags: 0,
          totalTiempos: 0,
          confidenceScore: 0,
          historicalMatches: 0,
          osrmSource: osrmMatrix.source,
          routeGeometry: [],
          legs: [],
          maneuverCount: 0,
          finishProfile: mergedFinishProfiles[dName],
        };
      }

      const routeWaypoints = [
        { lat: baseLat, lng: baseLng },
        ...orderedClientsRaw.map((c) => ({ lat: Number(c.lat), lng: Number(c.lng) })),
        ...(endAtStart ? [{ lat: baseLat, lng: baseLng }] : []),
      ];

      let routeGeometry: [number, number][] = routeWaypoints.map((p) => [p.lat, p.lng]);
      let legs: OSRMLegDetail[] = [];
      let realDistMeters = route.totalDistanceMeters;
      let realDriveSec = route.totalDriveSeconds;
      let routeSource: OSRMSource = osrmMatrix.source;

      if (!skipGeometry && osrmMatrix.source !== 'haversine') {
        const geoRes = await fetchOSRMRouteGeometry(routeWaypoints);
        if (geoRes.coordinates.length >= 2) {
          routeGeometry = geoRes.coordinates;
          legs = geoRes.legs;
          if (geoRes.totalDistanceMeters > 0) realDistMeters = geoRes.totalDistanceMeters;
          if (geoRes.totalDurationSeconds > 0) realDriveSec = geoRes.totalDurationSeconds;
          routeSource = geoRes.source;
        }
      }

      // If legs weren't populated by geometry call, compute from matrix
      if (legs.length === 0) {
        let prevMatIdx = 0;
        for (const mIdx of route.matrixIndices) {
          legs.push({
            distanceMeters: osrmMatrix.distances[prevMatIdx]?.[mIdx] ?? 0,
            durationSeconds: osrmMatrix.durations[prevMatIdx]?.[mIdx] ?? 0,
            summary: '',
            maneuverCount: 0,
          });
          prevMatIdx = mIdx;
        }
      }

      // Annotate every stop with real per-leg distance, ETA, and sequence order
      let cumulativeSec = 0;
      const annotatedClients = orderedClientsRaw.map((c, stopIdx) => {
        const leg = legs[stopIdx];
        const legDriveSec = leg ? leg.durationSeconds : 0;
        const legDistM = leg ? leg.distanceMeters : 0;
        cumulativeSec += legDriveSec + (stopIdx > 0 ? DEFAULT_SERVICE_SEC_PER_STOP : 0);

        return {
          ...c,
          driver: dName,
          routeOrder: stopIdx + 1,
          hasValidCoords: true,
          distFromPrevKm: Math.round((legDistM / 1000) * 10) / 10,
          etaFromPrevMin: Math.max(1, Math.round(legDriveSec / 60)),
          cumulativeEtaMin: Math.round(cumulativeSec / 60),
          legStreetSummary: leg?.summary || '',
        };
      });

      // Honest historical affinity score for this driver
      let historicalMatches = 0;
      for (const c of orderedClientsRaw) {
        const cKey = normalizeClientKey(c.name || c.id);
        const aff = intel.clientAffinity[cKey]?.[dName] || 0;
        if (aff >= 0.4) historicalMatches++;
      }
      const confidenceScore =
        orderedClientsRaw.length > 0
          ? Math.round((historicalMatches / orderedClientsRaw.length) * 100)
          : 0;

      const totalBags = orderedClientsRaw.reduce((s, c) => s + Math.max(1, Number(c.bags) || 1), 0);
      const totalTiempos = orderedClientsRaw.reduce(
        (s, c) => s + Math.max(1, Number(c.tiempos) || 1),
        0
      );
      const driveTimeMin = Math.round(realDriveSec / 60);
      const serviceTimeMin = Math.round(route.totalServiceSeconds / 60);
      const maneuverCount = legs.reduce((s, l) => s + (l.maneuverCount || 0), 0);

      return {
        driverName: dName,
        color,
        clients: annotatedClients,
        totalDistanceKm: Math.round((realDistMeters / 1000) * 10) / 10,
        driveTimeMin,
        serviceTimeMin,
        estimatedTimeMin: driveTimeMin + serviceTimeMin,
        totalBags,
        totalTiempos,
        confidenceScore,
        historicalMatches,
        osrmSource: routeSource,
        routeGeometry,
        legs,
        maneuverCount,
        finishProfile: mergedFinishProfiles[dName],
      };
    })
  );

  // Append clients without coordinates evenly to the lightest drivers at the end of their lists (flagged!)
  if (invalidCoordClients.length > 0 && driverRoutes.length > 0) {
    for (const inv of invalidCoordClients) {
      // Pick driver with fewest clients right now
      let lightest = driverRoutes[0];
      for (const dr of driverRoutes) {
        if (dr.clients.length < lightest.clients.length) lightest = dr;
      }
      lightest.clients.push({
        ...inv,
        driver: lightest.driverName,
        routeOrder: lightest.clients.length + 1,
        hasValidCoords: false,
        distFromPrevKm: 0,
        etaFromPrevMin: 0,
        cumulativeEtaMin: lightest.estimatedTimeMin,
      });
    }
  }

  // Aggregate final honest metrics
  const totalDistanceKm =
    Math.round(driverRoutes.reduce((s, r) => s + r.totalDistanceKm, 0) * 10) / 10;
  const totalDriveMin = driverRoutes.reduce((s, r) => s + r.driveTimeMin, 0);
  const nonEmptyEstTimes = driverRoutes
    .filter((r) => r.clients.length > 0)
    .map((r) => r.estimatedTimeMin);
  const timeSpreadMin =
    nonEmptyEstTimes.length > 1
      ? Math.max(...nonEmptyEstTimes) - Math.min(...nonEmptyEstTimes)
      : 0;

  const totalHistoricalMatches = driverRoutes.reduce((s, r) => s + r.historicalMatches, 0);
  const overallConfidence =
    validClients.length > 0
      ? Math.round((totalHistoricalMatches / validClients.length) * 100)
      : 0;

  const savedKm = baseline.hasBaseline
    ? Math.round((baseline.totalKm - totalDistanceKm) * 10) / 10
    : 0;
  const savedKmPct =
    baseline.hasBaseline && baseline.totalKm > 0
      ? Math.round((savedKm / baseline.totalKm) * 1000) / 10
      : 0;
  const savedDriveMin = baseline.hasBaseline ? baseline.totalDriveMin - totalDriveMin : 0;

  const comparison: RouteComparisonMetrics = {
    hasBaseline: baseline.hasBaseline,
    currentTotalKm: baseline.totalKm,
    optimizedTotalKm: totalDistanceKm,
    savedKm,
    savedKmPct,
    currentDriveMin: baseline.totalDriveMin,
    optimizedDriveMin: totalDriveMin,
    savedDriveMin,
    currentTimeSpreadMin: baseline.timeSpreadMin,
    optimizedTimeSpreadMin: timeSpreadMin,
  };

  // Generate transparent, actionable operational insights
  const insights: string[] = [];
  if (osrmMatrix.source === 'osrm-local' || osrmMatrix.source === 'osrm-custom') {
    insights.push(
      `Calles reales activas (${osrmMatrix.realRoadCoveragePct}% cobertura vial): optimización completa respetando sentidos de calle, cruces, retornos y giros permitidos.`
    );
  } else if (osrmMatrix.source === 'osrm-remote') {
    insights.push(
      `OSRM en línea activo (${osrmMatrix.realRoadCoveragePct}% cobertura vial): rutas calculadas sobre red vial real con sentidos de circulación.`
    );
  } else {
    insights.push(
      `Modo de respaldo geográfico: OSRM no estuvo accesible. Inicia el contenedor Docker local para máxima precisión en sentidos de calles.`
    );
  }

  if (baseline.hasBaseline && (savedKm > 0 || savedDriveMin > 0)) {
    insights.push(
      `Ahorro frente a la asignación actual: ${savedKm > 0 ? `-${savedKm} km (${savedKmPct}%)` : 'distancia similar'} y ${savedDriveMin > 0 ? `-${savedDriveMin} min de manejo` : 'tiempo optimizado'}.`
    );
  }

  const stopCounts = driverRoutes.map((r) => r.clients.length);
  insights.push(
    `Carga equilibrada: ${Math.min(...stopCounts)}–${Math.max(...stopCounts)} clientes por chofer con diferencia máxima de ${timeSpreadMin} min entre rutas (equidad ${vrpResult.balanceScore}%).`
  );

  if (intel.analyzedDaysCount > 0) {
    insights.push(
      `Territorios alineados con ${intel.analyzedDaysCount} días históricos (${intel.analyzedSnapshotsCount} capturas de ${routeType}) mediante emparejamiento óptimo de zonas.`
    );
  }

  if (invalidCoordClients.length > 0) {
    insights.push(
      `Atención: ${invalidCoordClients.length} cliente(s) sin coordenadas GPS fueron colocados al final para revisión manual.`
    );
  }

  if (osrmMatrix.unreachablePairs > 0) {
    insights.push(
      `Se detectaron ${osrmMatrix.unreachablePairs} tramos sin conexión vial directa en el mapa y se manejaron con penalización segura.`
    );
  }

  const orientedDrivers = Object.keys(vrpFinishTargets);
  if (orientedDrivers.length > 0 && !endAtStart) {
    const labels = orientedDrivers
      .map((d) => `${d} → ${mergedFinishProfiles[d]?.zoneLabel || 'destino habitual'}`)
      .join(', ');
    insights.push(`Orientación de cierre aplicada (${routeType}): ${labels}.`);
  }

  if (Object.keys(mergedPins).length > 0) {
    insights.push(`Se respetaron ${Object.keys(mergedPins).length} asignaciones fijas manuales.`);
  }

  onProgress?.('¡Distribución optimizada lista!', 100);

  return {
    driverRoutes,
    invalidCoordClients,
    overallConfidence,
    balanceScore: vrpResult.balanceScore,
    totalClients: clients.length,
    totalDistanceKm,
    totalDriveMin,
    timeSpreadMin,
    insights,
    analyzedSnapshotsCount: intel.analyzedSnapshotsCount,
    analyzedDaysCount: intel.analyzedDaysCount,
    osrmSource: osrmMatrix.source,
    realRoadCoveragePct: osrmMatrix.realRoadCoveragePct,
    unreachablePairs: osrmMatrix.unreachablePairs,
    solveTimeMs: Date.now() - tStart,
    mode,
    endAtStart,
    comparison,
    baseCoords: { lat: baseLat, lng: baseLng },
  };
}

/**
 * Interactive single-client reassignment: moves one client from `fromDriver` to `toDriver`
 * and instantaneously re-optimizes ONLY the two affected routes using real OSRM street directions & geometry.
 */
export async function reassignClientAndReoptimize(
  currentResult: AISuggestionResult,
  clientId: string,
  fromDriver: string,
  toDriver: string
): Promise<AISuggestionResult> {
  if (fromDriver === toDriver) return currentResult;

  const sourceRoute = currentResult.driverRoutes.find((r) => r.driverName === fromDriver);
  const targetRoute = currentResult.driverRoutes.find((r) => r.driverName === toDriver);
  if (!sourceRoute || !targetRoute) return currentResult;

  const movingClient = sourceRoute.clients.find((c) => String(c.id) === String(clientId));
  if (!movingClient) return currentResult;

  const { lat: baseLat, lng: baseLng } = currentResult.baseCoords;
  const endAtStart = currentResult.endAtStart;
  const returnWeight = endAtStart ? 1.0 : 0.15;

  const reoptimizeSingleDriver = async (
    baseRoute: DriverRouteSuggestion,
    newClientsList: any[]
  ): Promise<DriverRouteSuggestion> => {
    const valid = newClientsList.filter((c) => isValidCoordinate(c.lat, c.lng));
    const invalid = newClientsList.filter((c) => !isValidCoordinate(c.lat, c.lng));

    if (valid.length === 0) {
      return {
        ...baseRoute,
        clients: invalid.map((c, idx) => ({
          ...c,
          driver: baseRoute.driverName,
          routeOrder: idx + 1,
          hasValidCoords: false,
        })),
        totalDistanceKm: 0,
        driveTimeMin: 0,
        serviceTimeMin: 0,
        estimatedTimeMin: 0,
        totalBags: invalid.reduce((s, c) => s + Math.max(1, Number(c.bags) || 1), 0),
        totalTiempos: invalid.reduce((s, c) => s + Math.max(1, Number(c.tiempos) || 1), 0),
        routeGeometry: [],
        legs: [],
        maneuverCount: 0,
      };
    }

    const pts = [{ lat: baseLat, lng: baseLng }, ...valid.map((c) => ({ lat: Number(c.lat), lng: Number(c.lng) }))];
    const mat = await fetchFullOSRMMatrix(pts);
    const costM = mat.durations.map((row, i) =>
      row.map((dur, j) => dur + 0.03 * (mat.distances[i]?.[j] ?? 0))
    );
    const ssIdx = valid.map((_, i) => i);
    const ssToMat = valid.map((_, i) => i + 1);
    const optOrder = solveAsymmetricIntraTSP(ssIdx, costM, ssToMat, endAtStart, returnWeight);
    const orderedValid = optOrder.map((i) => valid[i]);

    const waypoints = [
      { lat: baseLat, lng: baseLng },
      ...orderedValid.map((c) => ({ lat: Number(c.lat), lng: Number(c.lng) })),
      ...(endAtStart ? [{ lat: baseLat, lng: baseLng }] : []),
    ];

    const geo =
      mat.source !== 'haversine'
        ? await fetchOSRMRouteGeometry(waypoints)
        : null;

    const legs: OSRMLegDetail[] =
      geo && geo.legs.length > 0
        ? geo.legs
        : optOrder.map((idx, pos) => {
            const fromM = pos === 0 ? 0 : optOrder[pos - 1] + 1;
            const toM = idx + 1;
            return {
              distanceMeters: mat.distances[fromM]?.[toM] ?? 0,
              durationSeconds: mat.durations[fromM]?.[toM] ?? 0,
              summary: '',
              maneuverCount: 0,
            };
          });

    const totalDistMeters =
      geo && geo.totalDistanceMeters > 0
        ? geo.totalDistanceMeters
        : legs.reduce((s, l) => s + l.distanceMeters, 0);
    const totalDriveSec =
      geo && geo.totalDurationSeconds > 0
        ? geo.totalDurationSeconds
        : legs.reduce((s, l) => s + l.durationSeconds, 0);

    let cumulativeSec = 0;
    const annotatedValid = orderedValid.map((c, idx) => {
      const leg = legs[idx];
      cumulativeSec += (leg?.durationSeconds || 0) + (idx > 0 ? DEFAULT_SERVICE_SEC_PER_STOP : 0);
      return {
        ...c,
        driver: baseRoute.driverName,
        routeOrder: idx + 1,
        hasValidCoords: true,
        distFromPrevKm: Math.round(((leg?.distanceMeters || 0) / 1000) * 10) / 10,
        etaFromPrevMin: Math.max(1, Math.round((leg?.durationSeconds || 0) / 60)),
        cumulativeEtaMin: Math.round(cumulativeSec / 60),
        legStreetSummary: leg?.summary || '',
      };
    });

    const annotatedInvalid = invalid.map((c, idx) => ({
      ...c,
      driver: baseRoute.driverName,
      routeOrder: annotatedValid.length + idx + 1,
      hasValidCoords: false,
    }));

    const finalClients = [...annotatedValid, ...annotatedInvalid];
    const totalBags = finalClients.reduce((s, c) => s + Math.max(1, Number(c.bags) || 1), 0);
    const totalTiempos = finalClients.reduce((s, c) => s + Math.max(1, Number(c.tiempos) || 1), 0);
    const serviceSec = orderedValid.reduce(
      (s, c) => s + DEFAULT_SERVICE_SEC_PER_STOP + Math.max(0, (Number(c.bags) || 1) - 1) * DEFAULT_EXTRA_SEC_PER_BAG,
      0
    );
    const driveTimeMin = Math.round(totalDriveSec / 60);
    const serviceTimeMin = Math.round(serviceSec / 60);

    return {
      ...baseRoute,
      clients: finalClients,
      totalDistanceKm: Math.round((totalDistMeters / 1000) * 10) / 10,
      driveTimeMin,
      serviceTimeMin,
      estimatedTimeMin: driveTimeMin + serviceTimeMin,
      totalBags,
      totalTiempos,
      osrmSource: geo?.source || mat.source,
      routeGeometry: geo?.coordinates || waypoints.map((p) => [p.lat, p.lng]),
      legs,
      maneuverCount: legs.reduce((s, l) => s + (l.maneuverCount || 0), 0),
    };
  };

  const nextSourceClients = sourceRoute.clients.filter((c) => String(c.id) !== String(clientId));
  const nextTargetClients = [...targetRoute.clients, movingClient];

  const [updatedSource, updatedTarget] = await Promise.all([
    reoptimizeSingleDriver(sourceRoute, nextSourceClients),
    reoptimizeSingleDriver(targetRoute, nextTargetClients),
  ]);

  const updatedRoutes = currentResult.driverRoutes.map((r) => {
    if (r.driverName === fromDriver) return updatedSource;
    if (r.driverName === toDriver) return updatedTarget;
    return r;
  });

  const totalDistanceKm =
    Math.round(updatedRoutes.reduce((s, r) => s + r.totalDistanceKm, 0) * 10) / 10;
  const totalDriveMin = updatedRoutes.reduce((s, r) => s + r.driveTimeMin, 0);
  const nonEmptyTimes = updatedRoutes
    .filter((r) => r.clients.length > 0)
    .map((r) => r.estimatedTimeMin);
  const timeSpreadMin =
    nonEmptyTimes.length > 1 ? Math.max(...nonEmptyTimes) - Math.min(...nonEmptyTimes) : 0;
  const avgTime =
    nonEmptyTimes.length > 0 ? nonEmptyTimes.reduce((s, x) => s + x, 0) / nonEmptyTimes.length : 0;
  const balanceScore =
    avgTime > 0 ? Math.max(0, Math.min(100, Math.round(100 * (1 - timeSpreadMin / (avgTime * 1.5))))) : 100;

  return {
    ...currentResult,
    driverRoutes: updatedRoutes,
    totalDistanceKm,
    totalDriveMin,
    timeSpreadMin,
    balanceScore,
    comparison: {
      ...currentResult.comparison,
      optimizedTotalKm: totalDistanceKm,
      savedKm: currentResult.comparison.hasBaseline
        ? Math.round((currentResult.comparison.currentTotalKm - totalDistanceKm) * 10) / 10
        : 0,
      savedKmPct:
        currentResult.comparison.hasBaseline && currentResult.comparison.currentTotalKm > 0
          ? Math.round(
              ((currentResult.comparison.currentTotalKm - totalDistanceKm) /
                currentResult.comparison.currentTotalKm) *
                1000
            ) / 10
          : 0,
      optimizedDriveMin: totalDriveMin,
      savedDriveMin: currentResult.comparison.hasBaseline
        ? currentResult.comparison.currentDriveMin - totalDriveMin
        : 0,
      optimizedTimeSpreadMin: timeSpreadMin,
    },
  };
}

/**
 * Shared helper that recalculates aggregate KPIs & before/after savings across all drivers.
 */
function recomputeAggregateMetrics(
  baseResult: AISuggestionResult,
  updatedRoutes: DriverRouteSuggestion[]
): AISuggestionResult {
  const totalDistanceKm =
    Math.round(updatedRoutes.reduce((s, r) => s + r.totalDistanceKm, 0) * 10) / 10;
  const totalDriveMin = updatedRoutes.reduce((s, r) => s + r.driveTimeMin, 0);
  const nonEmptyTimes = updatedRoutes
    .filter((r) => r.clients.length > 0)
    .map((r) => r.estimatedTimeMin);
  const timeSpreadMin =
    nonEmptyTimes.length > 1 ? Math.max(...nonEmptyTimes) - Math.min(...nonEmptyTimes) : 0;
  const avgTime =
    nonEmptyTimes.length > 0 ? nonEmptyTimes.reduce((s, x) => s + x, 0) / nonEmptyTimes.length : 0;
  const balanceScore =
    avgTime > 0 ? Math.max(0, Math.min(100, Math.round(100 * (1 - timeSpreadMin / (avgTime * 1.5))))) : 100;

  return {
    ...baseResult,
    driverRoutes: updatedRoutes,
    totalDistanceKm,
    totalDriveMin,
    timeSpreadMin,
    balanceScore,
    comparison: {
      ...baseResult.comparison,
      optimizedTotalKm: totalDistanceKm,
      savedKm: baseResult.comparison.hasBaseline
        ? Math.round((baseResult.comparison.currentTotalKm - totalDistanceKm) * 10) / 10
        : 0,
      savedKmPct:
        baseResult.comparison.hasBaseline && baseResult.comparison.currentTotalKm > 0
          ? Math.round(
              ((baseResult.comparison.currentTotalKm - totalDistanceKm) /
                baseResult.comparison.currentTotalKm) *
                1000
            ) / 10
          : 0,
      optimizedDriveMin: totalDriveMin,
      savedDriveMin: baseResult.comparison.hasBaseline
        ? baseResult.comparison.currentDriveMin - totalDriveMin
        : 0,
      optimizedTimeSpreadMin: timeSpreadMin,
    },
  };
}

/**
 * Applies an explicit manual stop order for one driver (from map tap-to-sequence, reverse,
 * move up/down, or drag-and-drop), recalculating the exact real OSRM street geometry & leg ETAs.
 */
export async function applyManualDriverOrder(
  currentResult: AISuggestionResult,
  driverName: string,
  orderedClientIds: string[]
): Promise<AISuggestionResult> {
  const targetRoute = currentResult.driverRoutes.find((r) => r.driverName === driverName);
  if (!targetRoute) return currentResult;

  const clientMap = new Map<string, any>(targetRoute.clients.map((c) => [String(c.id), c]));
  const reorderedRaw: any[] = [];
  const seen = new Set<string>();
  for (const id of orderedClientIds) {
    const c = clientMap.get(String(id));
    if (c && !seen.has(String(id))) {
      reorderedRaw.push(c);
      seen.add(String(id));
    }
  }
  // Append any remaining clients that weren't in orderedClientIds
  for (const c of targetRoute.clients) {
    if (!seen.has(String(c.id))) {
      reorderedRaw.push(c);
    }
  }

  const valid = reorderedRaw.filter((c) => isValidCoordinate(c.lat, c.lng));
  const invalid = reorderedRaw.filter((c) => !isValidCoordinate(c.lat, c.lng));

  const { lat: baseLat, lng: baseLng } = currentResult.baseCoords;
  const endAtStart = currentResult.endAtStart;

  if (valid.length === 0) {
    return currentResult;
  }

  const waypoints = [
    { lat: baseLat, lng: baseLng },
    ...valid.map((c) => ({ lat: Number(c.lat), lng: Number(c.lng) })),
    ...(endAtStart ? [{ lat: baseLat, lng: baseLng }] : []),
  ];

  const geo = await fetchOSRMRouteGeometry(waypoints);
  const legs = geo.legs;

  let cumulativeSec = 0;
  const annotatedValid = valid.map((c, idx) => {
    const leg = legs[idx];
    const legDriveSec = leg?.durationSeconds || 0;
    const legDistM = leg?.distanceMeters || 0;
    cumulativeSec += legDriveSec + (idx > 0 ? DEFAULT_SERVICE_SEC_PER_STOP : 0);
    return {
      ...c,
      driver: driverName,
      routeOrder: idx + 1,
      hasValidCoords: true,
      distFromPrevKm: Math.round((legDistM / 1000) * 10) / 10,
      etaFromPrevMin: Math.max(1, Math.round(legDriveSec / 60)),
      cumulativeEtaMin: Math.round(cumulativeSec / 60),
      legStreetSummary: leg?.summary || '',
    };
  });

  const annotatedInvalid = invalid.map((c, idx) => ({
    ...c,
    driver: driverName,
    routeOrder: annotatedValid.length + idx + 1,
    hasValidCoords: false,
  }));

  const finalClients = [...annotatedValid, ...annotatedInvalid];
  const serviceSec = valid.reduce(
    (s, c) =>
      s + DEFAULT_SERVICE_SEC_PER_STOP + Math.max(0, (Number(c.bags) || 1) - 1) * DEFAULT_EXTRA_SEC_PER_BAG,
    0
  );
  const driveTimeMin = Math.round(geo.totalDurationSeconds / 60);
  const serviceTimeMin = Math.round(serviceSec / 60);

  const updatedRoute: DriverRouteSuggestion = {
    ...targetRoute,
    clients: finalClients,
    totalDistanceKm: Math.round((geo.totalDistanceMeters / 1000) * 10) / 10,
    driveTimeMin,
    serviceTimeMin,
    estimatedTimeMin: driveTimeMin + serviceTimeMin,
    osrmSource: geo.source,
    routeGeometry: geo.coordinates,
    legs,
    maneuverCount: legs.reduce((s, l) => s + (l.maneuverCount || 0), 0),
  };

  const updatedRoutes = currentResult.driverRoutes.map((r) =>
    r.driverName === driverName ? updatedRoute : r
  );
  return recomputeAggregateMetrics(currentResult, updatedRoutes);
}

/**
 * Re-optimizes a single driver's route with optional fixed First stop, fixed Last stop,
 * partial locked prefix (for map tap-to-order "auto-completar resto"), or custom finish zone!
 */
export async function reoptimizeDriverWithAnchor(
  currentResult: AISuggestionResult,
  driverName: string,
  anchor: {
    fixedFirstId?: string;
    fixedLastId?: string;
    lockedPrefixIds?: string[];
    finishTarget?: { lat: number; lng: number; zoneLabel?: string; weight?: number };
  }
): Promise<AISuggestionResult> {
  const targetRoute = currentResult.driverRoutes.find((r) => r.driverName === driverName);
  if (!targetRoute) return currentResult;

  const valid = targetRoute.clients.filter((c) => isValidCoordinate(c.lat, c.lng));
  const invalid = targetRoute.clients.filter((c) => !isValidCoordinate(c.lat, c.lng));
  if (valid.length <= 1) return currentResult;

  const { lat: baseLat, lng: baseLng } = currentResult.baseCoords;
  const endAtStart = currentResult.endAtStart;
  const returnWeight = endAtStart ? 1.0 : 0.15;

  // Handle partial locked prefix (e.g. user tapped stops #1, #2, #3 on map and clicked "Auto-completar resto")
  if (anchor.lockedPrefixIds && anchor.lockedPrefixIds.length > 0) {
    const prefixSet = new Set(anchor.lockedPrefixIds.map(String));
    const prefixClients = anchor.lockedPrefixIds
      .map((id) => valid.find((c) => String(c.id) === String(id)))
      .filter(Boolean);
    const remaining = valid.filter((c) => !prefixSet.has(String(c.id)));

    if (remaining.length === 0) {
      return applyManualDriverOrder(
        currentResult,
        driverName,
        [...prefixClients, ...invalid].map((c) => String(c.id))
      );
    }

    const lastPrefix = prefixClients[prefixClients.length - 1];
    const startPt = lastPrefix ? { lat: Number(lastPrefix.lat), lng: Number(lastPrefix.lng) } : { lat: baseLat, lng: baseLng };
    const pts = [startPt, ...remaining.map((c) => ({ lat: Number(c.lat), lng: Number(c.lng) }))];
    let finishMatIdx: number | undefined;
    const finishToUse = anchor.finishTarget || targetRoute.finishProfile;
    if (!endAtStart && finishToUse && isValidCoordinate(finishToUse.lat, finishToUse.lng)) {
      finishMatIdx = pts.length;
      pts.push({ lat: finishToUse.lat, lng: finishToUse.lng });
    }

    const mat = await fetchFullOSRMMatrix(pts);
    const costM = mat.durations.map((row, i) =>
      row.map((dur, j) => dur + 0.03 * (mat.distances[i]?.[j] ?? 0))
    );
    const optRem = solveAsymmetricIntraTSP(
      remaining.map((_, i) => i),
      costM,
      remaining.map((_, i) => i + 1),
      false,
      returnWeight,
      finishMatIdx !== undefined
        ? { finishTarget: { matrixIdx: finishMatIdx, weight: finishToUse?.weight ?? 0.9 } }
        : undefined
    );
    const finalOrderIds = [
      ...prefixClients.map((c) => String(c.id)),
      ...optRem.map((i) => String(remaining[i].id)),
      ...invalid.map((c) => String(c.id)),
    ];
    return applyManualDriverOrder(currentResult, driverName, finalOrderIds);
  }

  // Standard single-driver optimization with optional fixedFirst, fixedLast, or finishTarget
  const pts = [
    { lat: baseLat, lng: baseLng },
    ...valid.map((c) => ({ lat: Number(c.lat), lng: Number(c.lng) })),
  ];
  let finishMatIdx: number | undefined;
  const finishToUse = anchor.finishTarget;
  if (!endAtStart && finishToUse && isValidCoordinate(finishToUse.lat, finishToUse.lng)) {
    finishMatIdx = pts.length;
    pts.push({ lat: finishToUse.lat, lng: finishToUse.lng });
  }

  const mat = await fetchFullOSRMMatrix(pts);
  const costM = mat.durations.map((row, i) =>
    row.map((dur, j) => dur + 0.03 * (mat.distances[i]?.[j] ?? 0))
  );

  const fixedFirstIdx = anchor.fixedFirstId
    ? valid.findIndex((c) => String(c.id) === String(anchor.fixedFirstId))
    : -1;
  const fixedLastIdx = anchor.fixedLastId
    ? valid.findIndex((c) => String(c.id) === String(anchor.fixedLastId))
    : -1;

  const optIdx = solveAsymmetricIntraTSP(
    valid.map((_, i) => i),
    costM,
    valid.map((_, i) => i + 1),
    endAtStart,
    returnWeight,
    {
      fixedFirst: fixedFirstIdx >= 0 ? fixedFirstIdx : undefined,
      fixedLast: fixedLastIdx >= 0 ? fixedLastIdx : undefined,
      finishTarget:
        finishMatIdx !== undefined
          ? { matrixIdx: finishMatIdx, weight: finishToUse?.weight ?? 1.0 }
          : undefined,
    }
  );

  const orderedIds = [
    ...optIdx.map((i) => String(valid[i].id)),
    ...invalid.map((c) => String(c.id)),
  ];

  const updated = await applyManualDriverOrder(currentResult, driverName, orderedIds);

  if (anchor.finishTarget) {
    const newProfile: DriverFinishProfile = {
      driverName,
      lat: anchor.finishTarget.lat,
      lng: anchor.finishTarget.lng,
      zoneLabel:
        anchor.finishTarget.zoneLabel ||
        inferMonterreyZoneLabel(anchor.finishTarget.lat, anchor.finishTarget.lng),
      sampleDays: 1,
      source: 'custom',
      weight: anchor.finishTarget.weight ?? 1.0,
    };
    return {
      ...updated,
      driverRoutes: updated.driverRoutes.map((r) =>
        r.driverName === driverName ? { ...r, finishProfile: newProfile } : r
      ),
    };
  }

  return updated;
}
