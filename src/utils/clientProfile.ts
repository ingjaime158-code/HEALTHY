/**
 * Utility to parse, serialize, and validate client profile configurations
 * that are encoded as JSON strings in the 'email' column.
 */

export interface ClientPlanItem {
  id: string;
  clientName?: string;
  planType: string;
  package: string;
  siglas: string;
  tiempos: number;
}

export interface ClientProfileConfig {
  planType: string;
  plansCount: number;
  exclusions: string;
  siglas: string;
  driver: string;
  isActive: boolean;
  extraDishes?: number;
  tiempos?: number;
  routeOrder?: number;
  package?: string;
  plans?: ClientPlanItem[];
  accessCode?: string; // Código numérico o PIN de caseta / privada
  accessQr?: string;   // URL de imagen, imagen base64 o texto/enlace QR
  [key: string]: any;
}

export const PLAN_OPTIONS = [
  'NINGUNO',
  'HEALTHY',
  'SLIM',
  'STRONG',
  'SLIM/HEALTHY',
] as const;

export interface SiglasOption {
  siglas: string;
  tiempos: number;
  package: string;
  label: string;
}

export const SIGLAS_OPTIONS: SiglasOption[] = [
  { siglas: 'C', tiempos: 1, package: 'Comida', label: 'C (1T · Comida)' },
  { siglas: 'C+C', tiempos: 2, package: 'Comida + Cena', label: 'C+C (2T · Comida + Cena)' },
  { siglas: 'D+C', tiempos: 2, package: 'Desayuno + Comida', label: 'D+C (2T · Desayuno + Comida)' },
  { siglas: 'D+C+C', tiempos: 3, package: 'Desayuno + Comida + Cena', label: 'D+C+C (3T · Desayuno + Comida + Cena)' },
  { siglas: 'De', tiempos: 1, package: 'Desayuno', label: 'De (1T · Desayuno)' },
  { siglas: 'Ce', tiempos: 1, package: 'Cena', label: 'Ce (1T · Cena)' },
  { siglas: 'D+Ce', tiempos: 2, package: 'Desayuno + Cena', label: 'D+Ce (2T · Desayuno + Cena)' },
];

/**
 * Normalizes any legacy or variant siglas string to the canonical form ('C', 'C+C', 'D+C', 'D+C+C', 'De', 'Ce', 'D+Ce').
 */
export function normalizeSiglas(rawSiglas: string | null | undefined): string {
  if (!rawSiglas) return 'C';
  const clean = rawSiglas.trim().toUpperCase().replace(/\s+/g, '');

  if (clean === 'D+C+C' || clean === 'D+C+CE' || clean === '3T' || clean === 'PC') return 'D+C+C';
  if (clean === 'C+C' || clean === 'C+CE' || clean === 'C-CE' || clean === 'C-C') return 'C+C';
  if (clean === 'D+C' || clean === 'D-C' || clean === 'DE+C') return 'D+C';
  if (clean === 'D+CE' || clean === 'D-CE' || clean === 'DE+CE') return 'D+Ce';
  if (clean === 'DE' || clean === 'D' || clean === 'DESAYUNO') return 'De';
  if (clean === 'CE' || clean === 'CENA') return 'Ce';
  if (clean === 'C' || clean === 'COMIDA') return 'C';

  // Check if matches any SIGLAS_OPTIONS case-insensitively
  const matched = SIGLAS_OPTIONS.find(o => o.siglas.toUpperCase() === clean);
  if (matched) return matched.siglas;

  return rawSiglas.trim() || 'C';
}

/**
 * Returns the full SiglasOption configuration (siglas, tiempos, package, label) for a given siglas or package name.
 */
export function getSiglasConfig(siglasOrPackage: string | null | undefined): SiglasOption {
  if (!siglasOrPackage) return SIGLAS_OPTIONS[0];

  const normalized = normalizeSiglas(siglasOrPackage);
  const bySiglas = SIGLAS_OPTIONS.find(o => o.siglas.toUpperCase() === normalized.toUpperCase());
  if (bySiglas) return bySiglas;

  const upperPkg = siglasOrPackage.trim().toUpperCase();
  if (upperPkg.includes('DESAYUNO') && upperPkg.includes('COMIDA') && upperPkg.includes('CENA')) {
    return SIGLAS_OPTIONS.find(o => o.siglas === 'D+C+C')!;
  }
  if ((upperPkg.includes('COMIDA') && upperPkg.includes('CENA')) || upperPkg === 'C+C') {
    return SIGLAS_OPTIONS.find(o => o.siglas === 'C+C')!;
  }
  if ((upperPkg.includes('DESAYUNO') && upperPkg.includes('COMIDA')) || upperPkg === 'D+C') {
    return SIGLAS_OPTIONS.find(o => o.siglas === 'D+C')!;
  }
  if (upperPkg.includes('DESAYUNO') && upperPkg.includes('CENA')) {
    return SIGLAS_OPTIONS.find(o => o.siglas === 'D+Ce')!;
  }
  if (upperPkg.includes('DESAYUNO')) {
    return SIGLAS_OPTIONS.find(o => o.siglas === 'De')!;
  }
  if (upperPkg.includes('CENA')) {
    return SIGLAS_OPTIONS.find(o => o.siglas === 'Ce')!;
  }

  return SIGLAS_OPTIONS[0];
}

/**
 * Splits a client row name by '&' when multiple clients live at the same address and share a spreadsheet row.
 */
export function splitClientNames(fullName: string | null | undefined): string[] {
  if (!fullName || !fullName.trim()) return [''];
  if (fullName.includes('&')) {
    const parts = fullName
      .split('&')
      .map(part => part.trim())
      .filter(Boolean);
    if (parts.length > 0) return parts;
  }
  return [fullName.trim()];
}

/**
 * Expands a composite or compact planType string (e.g. "2x HEALTHY + SLIM" or "HEALTHY + HEALTHY")
 * into a flat array of individual uppercase plan names.
 */
export function parsePlanTypesList(rawPlanType: string | null | undefined): string[] {
  if (!rawPlanType || !rawPlanType.trim()) return [];
  const tokens = rawPlanType
    .split(/\s+\+\s+/)
    .map(t => t.trim().toUpperCase())
    .filter(Boolean);

  const expanded: string[] = [];
  for (const token of tokens) {
    const multMatch = token.match(/^(\d+)\s*[xX×]\s+(.+)$/);
    if (multMatch) {
      const count = Math.min(Math.max(parseInt(multMatch[1], 10) || 1, 1), 20);
      const name = multMatch[2].trim();
      if (name) {
        for (let i = 0; i < count; i++) {
          expanded.push(name);
        }
      }
    } else {
      expanded.push(token);
    }
  }
  return expanded;
}

/**
 * Ensures a single plan item's planType is a clean atomic plan name (self-healing legacy/corrupted
 * strings like "HEALTHY + HEALTHY + HEALTHY" or "2x HEALTHY").
 */
export function sanitizeSinglePlanType(
  rawPlanType: string | null | undefined,
  index?: number
): string {
  const expanded = parsePlanTypesList(rawPlanType);
  if (expanded.length === 0) return 'NINGUNO';
  if (expanded.length === 1) return expanded[0];
  if (index !== undefined && expanded[index]) return expanded[index];
  return expanded[0];
}

/**
 * Formats an array of individual plan types into a compact, readable summary string.
 * Groups repeated plans using a multiplier prefix (Option A):
 *   ['HEALTHY', 'HEALTHY'] -> '2x HEALTHY'
 *   ['HEALTHY', 'SLIM'] -> 'HEALTHY + SLIM'
 *   ['HEALTHY', 'HEALTHY', 'SLIM'] -> '2x HEALTHY + SLIM'
 */
export function formatCompactPlanTypes(planTypes: Array<string | null | undefined>): string {
  const counts = new Map<string, number>();
  const order: string[] = [];

  for (const raw of planTypes) {
    const clean = sanitizeSinglePlanType(raw);
    if (!clean) continue;
    if (!counts.has(clean)) {
      order.push(clean);
      counts.set(clean, 1);
    } else {
      counts.set(clean, (counts.get(clean) || 0) + 1);
    }
  }

  if (order.length === 0) return 'NINGUNO';

  return order
    .map(plan => {
      const count = counts.get(plan) || 1;
      return count > 1 ? `${count}x ${plan}` : plan;
    })
    .join(' + ');
}

const DEFAULT_PROFILE: ClientProfileConfig = {
  planType: 'HEALTHY',
  plansCount: 1,
  exclusions: 'Ninguna',
  siglas: 'C',
  driver: 'SIN ASIGNAR',
  isActive: true,
  extraDishes: 0,
  tiempos: 1,
  routeOrder: 9999,
  plans: [],
  accessCode: '',
  accessQr: '',
};

/**
 * Safely parses the JSON string inside a client's email field or extracts structured columns from a Business record.
 * Returns a fallback default configuration if parsing fails.
 */
export function parseClientProfile(emailJsonOrBusiness: string | Record<string, any> | null | undefined): ClientProfileConfig {
  if (!emailJsonOrBusiness) {
    return { ...DEFAULT_PROFILE, plans: [] };
  }

  // Support passing a Business object directly (prioritizes normalized database columns)
  if (typeof emailJsonOrBusiness === 'object') {
    const b = emailJsonOrBusiness;
    const baseFromEmail = typeof b.email === 'string' ? parseClientProfile(b.email) : { ...DEFAULT_PROFILE, plans: [] };
    const routeConfigs = b.routeConfigs && typeof b.routeConfigs === 'object' ? b.routeConfigs : {};
    return {
      ...baseFromEmail,
      ...(routeConfigs.Matutina ? { Matutina: routeConfigs.Matutina } : {}),
      ...(routeConfigs.Vespertina ? { Vespertina: routeConfigs.Vespertina } : {}),
      planType: b.planType ?? b.plan_type ?? baseFromEmail.planType,
      plansCount: b.plansCount ?? b.plans_count ?? baseFromEmail.plansCount,
      exclusions: b.exclusions ?? baseFromEmail.exclusions,
      siglas: b.siglas ?? baseFromEmail.siglas,
      driver: b.driver ?? baseFromEmail.driver,
      isActive: b.isActive ?? b.is_active ?? baseFromEmail.isActive,
      extraDishes: b.extraDishes ?? b.extra_dishes ?? baseFromEmail.extraDishes,
      tiempos: b.tiempos ?? baseFromEmail.tiempos,
      routeOrder: b.routeOrder ?? b.route_order ?? baseFromEmail.routeOrder,
      package: b.package ?? baseFromEmail.package,
      plans: Array.isArray(b.plans) && b.plans.length > 0 ? b.plans : baseFromEmail.plans,
      accessCode: b.accessCode ?? b.access_code ?? baseFromEmail.accessCode ?? '',
      accessQr: b.accessQr ?? b.access_qr ?? baseFromEmail.accessQr ?? '',
    };
  }

  const cleanJson = emailJsonOrBusiness.trim();
  if (!cleanJson) {
    return { ...DEFAULT_PROFILE, plans: [] };
  }
  if (cleanJson.startsWith('{') && cleanJson.endsWith('}')) {
    try {
      const parsed = JSON.parse(cleanJson);
      return {
        ...DEFAULT_PROFILE,
        ...parsed,
        plans: Array.isArray(parsed.plans) ? parsed.plans : (parsed.plans ? [parsed.plans] : [])
      };
    } catch (e) {
      console.warn('[clientProfile] Error parsing serialized profile:', e);
    }
  }

  return { ...DEFAULT_PROFILE, plans: [] };
}

/**
 * Returns a normalized array of ClientPlanItem for a client record.
 * When the client name contains '&' (multiple clients at the same address),
 * ensures each person separated by '&' has their own independent plan and siglas entry.
 */
export function getNormalizedClientPlans(
  emailJson: string | null | undefined,
  clientName?: string | null
): ClientPlanItem[] {
  const profile = parseClientProfile(emailJson);
  const subNames = splitClientNames(clientName);

  // Split composite or compact top-level strings (e.g. "2x HEALTHY", "HEALTHY + SLIM", "C + D+C")
  const topPlans = parsePlanTypesList(profile.planType !== undefined ? profile.planType : 'HEALTHY');
  const topSiglas = (profile.siglas || 'C')
    .split(/\s+\+\s+/)
    .map(s => s.trim())
    .filter(Boolean);

  const rawPlans = Array.isArray(profile.plans) ? profile.plans : [];

  if (subNames.length > 1) {
    const result: ClientPlanItem[] = [];
    const totalCount = Math.max(subNames.length, rawPlans.length);

    for (let i = 0; i < totalCount; i++) {
      const existing = rawPlans[i];
      const personName = existing?.clientName || subNames[i] || subNames[subNames.length - 1];

      const fallbackPlanType =
        topPlans[i] ||
        topPlans[0] ||
        'NINGUNO';

      const fallbackSiglas =
        topSiglas[i] ||
        topSiglas[0] ||
        (profile.siglas && !profile.siglas.includes(' + ') ? profile.siglas : 'C') ||
        'C';

      const rawPlanType = existing?.planType !== undefined ? existing.planType : fallbackPlanType;
      const rawSig = existing?.siglas || fallbackSiglas;
      const sigCfg = getSiglasConfig(rawSig);

      result.push({
        id: existing?.id || `plan-${i + 1}`,
        clientName: personName,
        planType: sanitizeSinglePlanType(rawPlanType, i),
        package: sigCfg.package,
        siglas: sigCfg.siglas,
        tiempos: sigCfg.tiempos
      });
    }

    return result;
  }

  // Single client name (no '&')
  if (rawPlans.length > 0) {
    return rawPlans.map((p, idx) => {
      const sigCfg = getSiglasConfig(p.siglas || p.package || profile.siglas || 'C');
      const resolvedPlanType =
        p.planType !== undefined && p.planType !== ''
          ? sanitizeSinglePlanType(p.planType, idx)
          : topPlans[idx] || topPlans[0] || 'NINGUNO';
      return {
        id: p.id || `plan-${idx + 1}`,
        clientName: p.clientName || subNames[0] || '',
        planType: resolvedPlanType,
        package: sigCfg.package,
        siglas: sigCfg.siglas,
        tiempos: sigCfg.tiempos
      };
    });
  }

  const sigCfg = getSiglasConfig(profile.siglas || profile.package || 'C');
  const resolvedPlanType = topPlans[0] || 'NINGUNO';

  return [
    {
      id: 'plan-1',
      clientName: subNames[0] || '',
      planType: resolvedPlanType,
      package: sigCfg.package,
      siglas: sigCfg.siglas,
      tiempos: sigCfg.tiempos
    }
  ];
}

/**
 * Serializes an updated list of plans (and optional extra profile fields) into the email JSON string,
 * keeping top-level summary fields (planType, siglas, package, tiempos, plansCount) in sync.
 */
export function serializeClientPlansProfile(
  currentEmailJson: string | null | undefined,
  plans: ClientPlanItem[],
  extraUpdates: Partial<ClientProfileConfig> = {}
): string {
  const currentConfig = parseClientProfile(currentEmailJson);
  const normalizedPlans = plans.map((p, idx) => {
    const sigCfg = getSiglasConfig(p.siglas || p.package || 'C');
    return {
      id: p.id || `plan-${idx + 1}`,
      clientName: p.clientName,
      planType: sanitizeSinglePlanType(p.planType, idx),
      package: sigCfg.package,
      siglas: sigCfg.siglas,
      tiempos: sigCfg.tiempos
    };
  });

  const finalPlanType = formatCompactPlanTypes(normalizedPlans.map(p => p.planType));
  const finalSiglas = normalizedPlans.map(p => p.siglas || 'C').join(' + ') || 'C';
  const finalPackage = normalizedPlans.map(p => p.package || 'Comida').join(' + ') || 'Comida';
  const totalPlansCount = normalizedPlans.length || 1;
  const sumTiempos = normalizedPlans.reduce((acc, p) => acc + (p.tiempos || 1), 0) || 1;

  const updatedConfig: ClientProfileConfig = {
    ...currentConfig,
    ...extraUpdates,
    planType: finalPlanType,
    plansCount: totalPlansCount,
    siglas: finalSiglas,
    package: finalPackage,
    tiempos: sumTiempos,
    plans: normalizedPlans
  };

  return JSON.stringify(updatedConfig);
}

/**
 * Safely merges a client's current profile with updates and returns the JSON string.
 */
export function serializeClientProfile(
  currentEmailJson: string | null | undefined,
  updates: Partial<ClientProfileConfig>
): string {
  const currentConfig = parseClientProfile(currentEmailJson);
  const updatedConfig = {
    ...currentConfig,
    ...updates
  };
  return JSON.stringify(updatedConfig);
}

/**
 * Applies an updated serialized profile JSON onto a Business object so both
 * `email` and top-level structured properties stay in sync during DB updates.
 */
export function applyProfileToBusiness<T extends Record<string, any>>(
  biz: T,
  updatedEmailJson: string,
  overrides?: Partial<T>
): T {
  const parsed = parseClientProfile(updatedEmailJson);
  const routeConfigs: Record<string, any> = {
    ...(biz.routeConfigs || {}),
    ...(parsed.Matutina ? { Matutina: parsed.Matutina } : {}),
    ...(parsed.Vespertina ? { Vespertina: parsed.Vespertina } : {}),
  };

  return {
    ...biz,
    email: updatedEmailJson,
    planType: parsed.planType,
    plansCount: parsed.plansCount,
    exclusions: parsed.exclusions,
    siglas: parsed.siglas,
    driver: parsed.driver,
    isActive: parsed.isActive,
    extraDishes: parsed.extraDishes,
    tiempos: parsed.tiempos,
    routeOrder: parsed.routeOrder,
    package: parsed.package,
    plans: parsed.plans,
    accessCode: parsed.accessCode,
    accessQr: parsed.accessQr,
    routeConfigs,
    ...overrides,
  };
}

/**
 * Validates a coordinate string (e.g. "25.6866,-100.3161") and returns lat/lng numbers.
 * Returns default zeros if invalid.
 */
export function parseCoordinates(coordsStr: string | null | undefined): { lat: number; lng: number } {
  if (!coordsStr) return { lat: 0, lng: 0 };

  const parts = coordsStr.split(',').map(p => p.trim());
  if (parts.length === 2) {
    const lat = parseFloat(parts[0]);
    const lng = parseFloat(parts[1]);
    if (!isNaN(lat) && !isNaN(lng)) {
      return { lat, lng };
    }
  }
  return { lat: 0, lng: 0 };
}
