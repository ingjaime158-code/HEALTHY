import { test, expect } from '@playwright/test';
import {
  solveAsymmetricIntraTSP,
  solveAsymmetricVRP,
  solveMaxWeightAssignment,
} from '../src/utils/vrpSolver';
import {
  buildTelemetryIntelligence,
  detectRecommendedDrivers,
  getOperationalDateMexico,
  inferMonterreyZoneLabel,
  MONTERREY_FINISH_ZONES,
  parseCustomFeedback,
} from '../src/services/api/aiRouteService';
import { calculateMatrixRouteDistance, solveTSPWithMatrix } from '../src/utils/routeOptimizer';

const BASE = { lat: 25.781917, lng: -100.191302 };

test.describe('Automated Route Distribution Engine (VRP + Telemetry)', () => {
  test('VRP strictly obeys asymmetric one-way street directions', () => {
    const durations = [
      [0, 100, 100],
      [100, 0, 60],
      [100, 1200, 0],
    ];
    const distances = [
      [0, 1000, 1000],
      [1000, 0, 500],
      [1000, 8000, 0],
    ];
    const res = solveAsymmetricVRP({
      depotLat: BASE.lat,
      depotLng: BASE.lng,
      activeDrivers: ['BRAYAN'],
      distances,
      durations,
      stops: [
        { id: 'A', matrixIdx: 1, lat: 25.75, lng: -100.25 },
        { id: 'B', matrixIdx: 2, lat: 25.74, lng: -100.25 },
      ],
      endAtStart: false,
    });
    expect(res.routes[0].stopIds).toEqual(['A', 'B']);
  });

  test('VRP keeps co-located clients (same building <=50m) on the same driver', () => {
    const stops = [
      { id: 'tower-1', matrixIdx: 1, lat: 25.68, lng: -100.31 },
      { id: 'tower-2', matrixIdx: 2, lat: 25.6801, lng: -100.31005 },
      { id: 'east', matrixIdx: 3, lat: 25.72, lng: -100.18 },
      { id: 'west', matrixIdx: 4, lat: 25.66, lng: -100.4 },
    ];
    const pts = [BASE, ...stops];
    const dist = pts.map((a, i) =>
      pts.map((b, j) =>
        i === j ? 0 : Math.hypot((a.lat - b.lat) * 111000, (a.lng - b.lng) * 100000)
      )
    );
    const dur = dist.map((r) => r.map((m) => m / 10));

    const res = solveAsymmetricVRP({
      depotLat: BASE.lat,
      depotLng: BASE.lng,
      activeDrivers: ['ALVARO', 'BRAYAN'],
      distances: dist,
      durations: dur,
      stops,
    });

    const d1 = res.routes.find((r) => r.stopIds.includes('tower-1'))?.driverName;
    const d2 = res.routes.find((r) => r.stopIds.includes('tower-2'))?.driverName;
    expect(d1).toBeTruthy();
    expect(d1).toBe(d2);
  });

  test('Hungarian matcher finds exact global maximum assignment', () => {
    expect(
      solveMaxWeightAssignment([
        [10, 9],
        [8, 1],
      ])
    ).toEqual([1, 0]);
  });

  test('Telemetry isolates route types, deduplicates days, and weights recency', () => {
    const refDate = new Date('2026-12-10T18:00:00Z');
    const intel = buildTelemetryIntelligence(
      [
        {
          created_at: '2026-12-09T12:00:00Z',
          route_date: '2026-12-09',
          route_type: 'Matutina',
          clients_data: [{ name: 'Cliente X', driver: 'ALVARO', lat: 25.7, lng: -100.3 }],
        },
        {
          created_at: '2026-10-10T10:00:00Z',
          route_date: '2026-10-10',
          route_type: 'Vespertina',
          clients_data: [{ name: 'Cliente X', driver: 'LUIS', lat: 25.7, lng: -100.3 }],
        },
        {
          created_at: '2026-10-10T11:00:00Z',
          route_date: '2026-10-10',
          route_type: 'Vespertina',
          clients_data: [{ name: 'Cliente X', driver: 'LUIS', lat: 25.7, lng: -100.3 }],
        },
        {
          created_at: '2026-12-09T20:00:00Z',
          route_date: '2026-12-09',
          route_type: 'Vespertina',
          clients_data: [{ name: 'Cliente X', driver: 'BRAYAN', lat: 25.7, lng: -100.3 }],
        },
      ],
      'Vespertina',
      refDate
    );

    expect(intel.analyzedDaysCount).toBe(2);
    expect(intel.clientAffinity['cliente x']?.ALVARO).toBeUndefined();
    expect(intel.clientAffinity['cliente x']?.BRAYAN).toBeGreaterThan(
      intel.clientAffinity['cliente x']?.LUIS || 0
    );
  });

  test('Auto-detects drivers by sheet config, parses Spanish feedback, and respects Mexico date', () => {
    const rec = detectRecommendedDrivers({
      clients: [{ name: 'C1', driver: 'SIN ASIGNAR' }],
      systemDrivers: [
        { name: 'BRAYAN', morningSheetUrl: 'https://docs.google.com/spreadsheets/d/abc', eveningSheetUrl: '' },
        { name: 'MIRIAM', morningSheetUrl: '', eveningSheetUrl: 'https://docs.google.com/spreadsheets/d/def' },
      ],
      routeType: 'Matutina',
    });
    expect(rec).toEqual(['BRAYAN']);

    const parsed = parseCustomFeedback(
      'Mueve a Juan Perez de Alvaro a Brayan; Alvaro max 10',
      [{ id: 'c1', name: 'Juan Pérez' }],
      ['ALVARO', 'BRAYAN']
    );
    expect(parsed.pinnedDriverByClientId.c1).toBe('BRAYAN');
    expect(parsed.maxStopsByDriver.ALVARO).toBe(10);

    expect(getOperationalDateMexico(new Date('2026-12-11T02:00:00Z'))).toBe('2026-12-10');
  });

  test('routeOptimizer penalizes missing/unreachable edges instead of treating them as 0', () => {
    const broken = [
      [0, 1000, Number.NaN],
      [1000, 0, 500],
      [500, 500, 0],
    ];
    expect(calculateMatrixRouteDistance([2, 1], broken, false)).toBeGreaterThanOrEqual(1e9);
    const res = solveTSPWithMatrix(
      [
        { id: '1', name: 'A', lat: 25.7, lng: -100.3 },
        { id: '2', name: 'B', lat: 25.71, lng: -100.31 },
      ],
      broken,
      false
    );
    expect(res.route[0].id).toBe('1');
  });

  test('Learns per-shift historical finish direction separately for Matutina vs Vespertina', () => {
    const refDate = new Date('2026-12-10T18:00:00Z');
    const snapshots = [
      {
        created_at: '2026-12-09T13:00:00Z',
        route_date: '2026-12-09',
        route_type: 'Matutina',
        clients_data: [
          { name: 'Stop Guadalupe', driver: 'BRAYAN', routeOrder: 1, lat: 25.6768, lng: -100.23 },
          { name: 'Stop Centro', driver: 'BRAYAN', routeOrder: 2, lat: 25.6866, lng: -100.3161 },
          { name: 'Stop Santa Catarina', driver: 'BRAYAN', routeOrder: 3, lat: 25.6733, lng: -100.4581 },
        ],
      },
      {
        created_at: '2026-12-09T20:00:00Z',
        route_date: '2026-12-09',
        route_type: 'Vespertina',
        clients_data: [
          { name: 'Stop Centro', driver: 'BRAYAN', routeOrder: 1, lat: 25.6866, lng: -100.3161 },
          { name: 'Stop Guadalupe', driver: 'BRAYAN', routeOrder: 2, lat: 25.6768, lng: -100.21 },
        ],
      },
    ];

    const matIntel = buildTelemetryIntelligence(snapshots, 'Matutina', refDate);
    const vespIntel = buildTelemetryIntelligence(snapshots, 'Vespertina', refDate);

    expect(matIntel.driverFinishHistory.BRAYAN).toBeTruthy();
    expect(matIntel.driverFinishHistory.BRAYAN.lng).toBeLessThan(-100.39);
    expect(vespIntel.driverFinishHistory.BRAYAN).toBeTruthy();
    expect(vespIntel.driverFinishHistory.BRAYAN.zoneLabel).toBe('Guadalupe');
    expect(inferMonterreyZoneLabel(25.6733, -100.4581)).toBe('Santa Catarina');
  });

  test('VRP orients driver route toward their finish target (e.g. Brayan -> Santa Catarina) and respects fixed anchors', () => {
    const santaCatarina = MONTERREY_FINISH_ZONES.find((z) => z.id === 'santa-catarina')!;
    // Nodes: 0=Base, 1=Guadalupe (East), 2=Centro (Mid), 3=San Pedro (West near Santa Catarina), 4=Santa Catarina Finish
    const pts = [
      BASE,
      { lat: 25.6768, lng: -100.21 },
      { lat: 25.6866, lng: -100.3161 },
      { lat: 25.6573, lng: -100.38 },
      { lat: santaCatarina.lat, lng: santaCatarina.lng },
    ];
    const dist = pts.map((a, i) =>
      pts.map((b, j) =>
        i === j ? 0 : Math.hypot((a.lat - b.lat) * 111000, (a.lng - b.lng) * 100000)
      )
    );
    const dur = dist.map((r) => r.map((m) => m / 10));

    const res = solveAsymmetricVRP({
      depotLat: BASE.lat,
      depotLng: BASE.lng,
      activeDrivers: ['BRAYAN'],
      distances: dist,
      durations: dur,
      stops: [
        { id: 'guadalupe', matrixIdx: 1, lat: pts[1].lat, lng: pts[1].lng },
        { id: 'centro', matrixIdx: 2, lat: pts[2].lat, lng: pts[2].lng },
        { id: 'san-pedro', matrixIdx: 3, lat: pts[3].lat, lng: pts[3].lng },
      ],
      driverFinishTargets: {
        BRAYAN: { matrixIdx: 4, lat: santaCatarina.lat, lng: santaCatarina.lng, weight: 1.0 },
      },
      endAtStart: false,
    });

    // Must finish at San Pedro (closest to Brayan's home in Santa Catarina)!
    expect(res.routes[0].stopIds[res.routes[0].stopIds.length - 1]).toBe('san-pedro');

    // Fixed anchor test: force Guadalupe as last stop
    const costM = dur.map((r, i) => r.map((t, j) => t + 0.03 * dist[i][j]));
    const anchored = solveAsymmetricIntraTSP([0, 1, 2], costM, [1, 2, 3], false, 0.15, {
      fixedLast: 0,
    });
    expect(anchored[anchored.length - 1]).toBe(0);
  });
});
