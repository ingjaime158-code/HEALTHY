import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  Bot,
  Users,
  MapPin,
  CheckCircle2,
  XCircle,
  Edit3,
  RefreshCw,
  Sparkles,
  Navigation,
  Clock,
  Route,
  Sliders,
  ChevronRight,
  BrainCircuit,
  Info,
  AlertTriangle,
  Zap,
  RotateCcw,
  Package,
  TrendingDown,
  ArrowRightLeft,
  ArrowUp,
  ArrowDown,
  Flag,
  Home,
  MousePointerClick,
  GripVertical,
  Undo2,
  Compass,
} from 'lucide-react';
import {
  generateAISmartDistribution,
  reassignClientAndReoptimize,
  applyManualDriverOrder,
  reoptimizeDriverWithAnchor,
  detectRecommendedDrivers,
  loadDriverFinishProfiles,
  saveDriverFinishTarget,
  clearDriverFinishTarget,
  MONTERREY_FINISH_ZONES,
  inferMonterreyZoneLabel,
  AISuggestionResult,
  DriverRouteSuggestion,
  DriverFinishProfile,
  OptimizationMode,
} from '../services/api/aiRouteService';
import { checkOSRMStatus, OSRMHealthStatus } from '../services/osrmService';

interface DriverMeta {
  name: string;
  morningSheetUrl?: string;
  eveningSheetUrl?: string;
  colorHex?: string;
}

interface AIRouteSuggestionModalProps {
  isOpen: boolean;
  onClose: () => void;
  onImplement: (
    suggestion: AISuggestionResult,
    options: { distributeSheets: boolean; keepOpenAsSummary?: boolean }
  ) => Promise<void> | void;
  clients: any[];
  routeType: 'Matutina' | 'Vespertina';
  allAvailableDrivers: string[];
  systemDrivers?: DriverMeta[];
  startLat?: number;
  startLng?: number;
  initialResult?: AISuggestionResult | null;
  alreadyApplied?: boolean;
  onUndoApplied?: () => Promise<void> | void;
}

const getDriversStorageKey = (routeType: 'Matutina' | 'Vespertina') =>
  `hd_auto_route_drivers_${routeType}`;

function loadSavedDriversForRoute(
  routeType: 'Matutina' | 'Vespertina',
  registeredPool: string[]
): string[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return [];
    const raw = window.localStorage.getItem(getDriversStorageKey(routeType));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const poolSet = new Set(registeredPool);
    return parsed
      .map((d) => String(d).trim().toUpperCase())
      .filter((d) => d && poolSet.has(d));
  } catch {
    return [];
  }
}

function saveDriversForRoute(routeType: 'Matutina' | 'Vespertina', drivers: string[]): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(getDriversStorageKey(routeType), JSON.stringify(drivers));
  } catch {
    // ignore storage errors
  }
}

export const AIRouteSuggestionModal: React.FC<AIRouteSuggestionModalProps> = ({
  isOpen,
  onClose,
  onImplement,
  clients,
  routeType,
  allAvailableDrivers,
  systemDrivers = [],
  startLat = 25.781917,
  startLng = -100.191302,
  initialResult = null,
  alreadyApplied = false,
  onUndoApplied,
}) => {
  const [step, setStep] = useState<1 | 2>(1);
  const [selectedDrivers, setSelectedDrivers] = useState<string[]>([]);
  const [optimizationMode, setOptimizationMode] = useState<OptimizationMode>('balanced');
  const [endAtStart, setEndAtStart] = useState<boolean>(false);
  const [distributeSheetsOnApply, setDistributeSheetsOnApply] = useState<boolean>(true);

  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [loadingAction, setLoadingAction] = useState<'preview' | 'distribute' | null>(null);
  const [progressStage, setProgressStage] = useState<string>('');
  const [progressPct, setProgressPct] = useState<number>(0);
  const [isApplying, setIsApplying] = useState<boolean>(false);
  const [isReassigning, setIsReassigning] = useState<boolean>(false);
  const [isUndoing, setIsUndoing] = useState<boolean>(false);
  const [aiResult, setAiResult] = useState<AISuggestionResult | null>(null);
  const [hasUnsavedEdits, setHasUnsavedEdits] = useState<boolean>(false);
  const [localApplied, setLocalApplied] = useState<boolean>(false);

  // Per-shift historical & custom finish direction profiles (Matutina vs Vespertina)
  const [finishProfiles, setFinishProfiles] = useState<Record<string, DriverFinishProfile>>({});

  // Interactive map tap-to-order state
  const [mapOrderMode, setMapOrderMode] = useState<boolean>(false);
  const [mapOrderSequence, setMapOrderSequence] = useState<string[]>([]);

  // Drag-and-drop state for stop lists
  const [draggedStop, setDraggedStop] = useState<{ driverName: string; index: number } | null>(null);

  const [osrmHealth, setOsrmHealth] = useState<OSRMHealthStatus | null>(null);
  const [showFeedbackInput, setShowFeedbackInput] = useState<boolean>(false);
  const [userFeedbackText, setUserFeedbackText] = useState<string>('');
  const [activeDriverTab, setActiveDriverTab] = useState<string>('all');
  const [hoveredClientId, setHoveredClientId] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string>('');

  const driverColorsMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const d of systemDrivers) {
      if (d.name && d.colorHex) {
        map[d.name.trim().toUpperCase()] = d.colorHex;
      }
    }
    return map;
  }, [systemDrivers]);

  // STRICTLY ONLY drivers registered in the system (no hardcoded fallback names)
  const driverPool = useMemo(() => {
    const fromSystem = (systemDrivers || [])
      .map((d) => d.name.trim().toUpperCase())
      .filter(Boolean);
    const fromProp = (allAvailableDrivers || [])
      .map((d) => d.trim().toUpperCase())
      .filter(Boolean);
    const registered: string[] = Array.from(
      new Set<string>(fromSystem.length > 0 ? fromSystem : fromProp)
    );
    return registered.sort((a, b) => {
      const metaA = systemDrivers.find((d) => d.name.trim().toUpperCase() === a);
      const metaB = systemDrivers.find((d) => d.name.trim().toUpperCase() === b);
      const hasA =
        routeType === 'Matutina' ? Boolean(metaA?.morningSheetUrl) : Boolean(metaA?.eveningSheetUrl);
      const hasB =
        routeType === 'Matutina' ? Boolean(metaB?.morningSheetUrl) : Boolean(metaB?.eveningSheetUrl);
      if (hasA !== hasB) return hasA ? -1 : 1;
      return a.localeCompare(b);
    });
  }, [systemDrivers, allAvailableDrivers, routeType]);

  const flashNotice = (msg: string) => {
    setSavedNotice(msg);
    setTimeout(() => setSavedNotice((cur) => (cur === msg ? '' : cur)), 3200);
  };

  // Initialize state whenever modal opens
  useEffect(() => {
    if (!isOpen) return;

    setShowFeedbackInput(false);
    setUserFeedbackText('');
    setActiveDriverTab('all');
    setHasUnsavedEdits(false);
    setDistributeSheetsOnApply(true);
    setLocalApplied(Boolean(alreadyApplied));
    setMapOrderMode(false);
    setMapOrderSequence([]);
    setSavedNotice('');

    checkOSRMStatus().then(setOsrmHealth).catch(() => {});
    loadDriverFinishProfiles(routeType).then(setFinishProfiles).catch(() => {});

    if (initialResult) {
      setAiResult(initialResult);
      const resDrivers = initialResult.driverRoutes.map((r) => r.driverName);
      setSelectedDrivers(resDrivers);
      setOptimizationMode(initialResult.mode || 'balanced');
      setEndAtStart(Boolean(initialResult.endAtStart));
      setStep(2);
    } else {
      setAiResult(null);
      setStep(1);
      const saved = loadSavedDriversForRoute(routeType, driverPool);
      if (saved.length > 0) {
        setSelectedDrivers(saved);
      } else {
        const poolSet = new Set(driverPool);
        const currentlyAssigned = detectRecommendedDrivers({
          clients,
          systemDrivers: [],
          routeType,
        }).filter((d) => poolSet.has(d));
        setSelectedDrivers(currentlyAssigned);
      }
    }
  }, [isOpen, initialResult, routeType]);

  if (!isOpen) return null;

  const isCurrentlyApplied = Boolean(alreadyApplied || localApplied);

  const handleToggleDriver = (driverName: string) => {
    setSelectedDrivers((prev) =>
      prev.includes(driverName) ? prev.filter((d) => d !== driverName) : [...prev, driverName]
    );
  };

  // Update a driver's finish zone for the current shift (Matutina / Vespertina)
  const handleSelectFinishZone = async (driverName: string, presetId: string, liveReoptimize = false) => {
    if (presetId === 'AUTO') {
      clearDriverFinishTarget(routeType, driverName);
      const refreshed = await loadDriverFinishProfiles(routeType);
      setFinishProfiles(refreshed);
      flashNotice(`Dirección final de ${driverName} (${routeType}) restaurada a modo automático/histórico.`);
      if (liveReoptimize && aiResult) {
        setIsReassigning(true);
        try {
          const histTarget = refreshed[driverName];
          const updated = await reoptimizeDriverWithAnchor(aiResult, driverName, {
            finishTarget: histTarget
              ? { lat: histTarget.lat, lng: histTarget.lng, zoneLabel: histTarget.zoneLabel, weight: 0.85 }
              : undefined,
          });
          setAiResult(updated);
          setHasUnsavedEdits(true);
        } finally {
          setIsReassigning(false);
        }
      }
      return;
    }

    const preset = MONTERREY_FINISH_ZONES.find((z) => z.id === presetId);
    if (!preset) return;

    saveDriverFinishTarget(routeType, driverName, {
      lat: preset.lat,
      lng: preset.lng,
      zoneLabel: preset.label,
      weight: 1.0,
    });
    const refreshed = await loadDriverFinishProfiles(routeType);
    setFinishProfiles(refreshed);
    flashNotice(`Orientación de ${driverName} en ${routeType} guardada hacia ${preset.label}.`);

    if (liveReoptimize && aiResult) {
      setIsReassigning(true);
      try {
        const updated = await reoptimizeDriverWithAnchor(aiResult, driverName, {
          finishTarget: {
            lat: preset.lat,
            lng: preset.lng,
            zoneLabel: preset.label,
            weight: 1.0,
          },
        });
        setAiResult(updated);
        setHasUnsavedEdits(true);
      } finally {
        setIsReassigning(false);
      }
    }
  };

  // Save a specific stop's coordinates as this driver's remembered finish zone for the current shift
  const handleRememberCurrentEndAsFinish = async (dr: DriverRouteSuggestion, stopClient?: any) => {
    const targetStop = stopClient || dr.clients[dr.clients.length - 1];
    if (!targetStop || !Number(targetStop.lat) || !Number(targetStop.lng)) return;
    const lat = Number(targetStop.lat);
    const lng = Number(targetStop.lng);
    const zoneLabel = inferMonterreyZoneLabel(lat, lng);

    saveDriverFinishTarget(routeType, dr.driverName, {
      lat,
      lng,
      zoneLabel,
      weight: 1.0,
    });
    const refreshed = await loadDriverFinishProfiles(routeType);
    setFinishProfiles(refreshed);
    flashNotice(`Guardado: ${dr.driverName} cerrará hacia ${zoneLabel} en rutas ${routeType}.`);
  };

  const handleGenerateAISuggestion = async (options?: {
    feedbackOverride?: string;
    autoApplyAndDistribute?: boolean;
  }) => {
    if (selectedDrivers.length === 0) {
      alert('Por favor selecciona al menos un repartidor dado de alta para esta ruta.');
      return;
    }

    const autoDistribute = Boolean(options?.autoApplyAndDistribute);
    saveDriversForRoute(routeType, selectedDrivers);

    setIsLoading(true);
    setLoadingAction(autoDistribute ? 'distribute' : 'preview');
    setProgressStage('Analizando historial por turno y red vial real (OSRM)...');
    setProgressPct(10);
    setMapOrderMode(false);
    setMapOrderSequence([]);

    try {
      const result = await generateAISmartDistribution({
        clients,
        activeDrivers: selectedDrivers,
        routeType,
        startLat,
        startLng,
        customFeedback:
          options?.feedbackOverride !== undefined ? options.feedbackOverride : userFeedbackText,
        mode: optimizationMode,
        endAtStart,
        driverColors: driverColorsMap,
        driverFinishTargets: finishProfiles,
        onProgress: (stage, pct) => {
          setProgressStage(stage);
          setProgressPct(autoDistribute ? Math.min(80, Math.round(pct * 0.8)) : pct);
        },
      });
      setAiResult(result);

      if (autoDistribute) {
        setProgressStage('Guardando asignaciones y distribuyendo hojas de reparto...');
        setProgressPct(90);
        await onImplement(result, { distributeSheets: true, keepOpenAsSummary: true });
        setLocalApplied(true);
        setHasUnsavedEdits(false);
        setProgressPct(100);
      } else {
        setLocalApplied(false);
        setHasUnsavedEdits(true);
      }

      setActiveDriverTab('all');
      setStep(2);
    } catch (err: any) {
      console.error('[AIRouteSuggestionModal] Error calculating optimized route:', err);
      alert(err?.message || 'Ocurrió un error al calcular o repartir las rutas.');
    } finally {
      setIsLoading(false);
      setLoadingAction(null);
    }
  };

  // --- INTERACTIVE REORDERING HANDLERS ---

  const handleMoveClientToDriver = async (
    clientId: string,
    fromDriver: string,
    toDriver: string
  ) => {
    if (!aiResult || !toDriver || fromDriver === toDriver) return;
    setIsReassigning(true);
    try {
      const updated = await reassignClientAndReoptimize(aiResult, clientId, fromDriver, toDriver);
      setAiResult(updated);
      setHasUnsavedEdits(true);
    } catch (err) {
      console.error('[AIRouteSuggestionModal] Error reassigning stop:', err);
    } finally {
      setIsReassigning(false);
    }
  };

  const handleReverseDriverRoute = async (driverName: string) => {
    if (!aiResult) return;
    const dr = aiResult.driverRoutes.find((r) => r.driverName === driverName);
    if (!dr || dr.clients.length < 2) return;
    setIsReassigning(true);
    try {
      const reversedIds = [...dr.clients].reverse().map((c) => String(c.id));
      const updated = await applyManualDriverOrder(aiResult, driverName, reversedIds);
      setAiResult(updated);
      setHasUnsavedEdits(true);
      flashNotice(`Sentido de ${driverName} invertido sobre calles reales.`);
    } finally {
      setIsReassigning(false);
    }
  };

  const handleShiftStopPosition = async (
    driverName: string,
    clientId: string,
    delta: -1 | 1
  ) => {
    if (!aiResult) return;
    const dr = aiResult.driverRoutes.find((r) => r.driverName === driverName);
    if (!dr) return;
    const idx = dr.clients.findIndex((c) => String(c.id) === String(clientId));
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= dr.clients.length) return;

    const ids = dr.clients.map((c) => String(c.id));
    const [moved] = ids.splice(idx, 1);
    ids.splice(targetIdx, 0, moved);

    setIsReassigning(true);
    try {
      const updated = await applyManualDriverOrder(aiResult, driverName, ids);
      setAiResult(updated);
      setHasUnsavedEdits(true);
    } finally {
      setIsReassigning(false);
    }
  };

  const handleDragDropStop = async (driverName: string, fromIdx: number, toIdx: number) => {
    if (!aiResult || fromIdx === toIdx) return;
    const dr = aiResult.driverRoutes.find((r) => r.driverName === driverName);
    if (!dr) return;
    const ids = dr.clients.map((c) => String(c.id));
    const [moved] = ids.splice(fromIdx, 1);
    ids.splice(toIdx, 0, moved);

    setIsReassigning(true);
    try {
      const updated = await applyManualDriverOrder(aiResult, driverName, ids);
      setAiResult(updated);
      setHasUnsavedEdits(true);
    } finally {
      setIsReassigning(false);
    }
  };

  const handleSetStopAnchor = async (
    driverName: string,
    clientId: string,
    role: 'first' | 'last' | 'last_and_remember'
  ) => {
    if (!aiResult) return;
    const dr = aiResult.driverRoutes.find((r) => r.driverName === driverName);
    const stopObj = dr?.clients.find((c) => String(c.id) === String(clientId));
    if (!dr || !stopObj) return;

    setIsReassigning(true);
    try {
      const updated = await reoptimizeDriverWithAnchor(
        aiResult,
        driverName,
        role === 'first' ? { fixedFirstId: clientId } : { fixedLastId: clientId }
      );
      setAiResult(updated);
      setHasUnsavedEdits(true);

      if (role === 'last_and_remember') {
        await handleRememberCurrentEndAsFinish(dr, stopObj);
      } else {
        flashNotice(
          role === 'first'
            ? `${stopObj.name} fijado como 1ª parada de ${driverName} (resto optimizado en calles reales).`
            : `${stopObj.name} fijado como última parada de ${driverName} (ruta orientada hacia ahí).`
        );
      }
    } finally {
      setIsReassigning(false);
    }
  };

  // --- MAP TAP-TO-ORDER MODE ---
  const handleStartMapOrderMode = (driverToEdit?: string) => {
    if (!aiResult || aiResult.driverRoutes.length === 0) return;
    const chosen =
      driverToEdit && driverToEdit !== 'all'
        ? driverToEdit
        : activeDriverTab !== 'all'
          ? activeDriverTab
          : aiResult.driverRoutes[0].driverName;
    setActiveDriverTab(chosen);
    setMapOrderMode(true);
    setMapOrderSequence([]);
  };

  const handleTapPinInOrderMode = (clientId: string) => {
    setMapOrderSequence((prev) => {
      const strId = String(clientId);
      if (prev.includes(strId)) {
        // Clicking an already-picked pin removes it and any later clicks (easy correction)
        const idx = prev.indexOf(strId);
        return prev.slice(0, idx);
      }
      return [...prev, strId];
    });
  };

  const handleApplyMapOrderSequence = async (autoCompleteRest: boolean) => {
    if (!aiResult || activeDriverTab === 'all' || mapOrderSequence.length === 0) return;
    setIsReassigning(true);
    try {
      let updated: AISuggestionResult;
      if (autoCompleteRest) {
        updated = await reoptimizeDriverWithAnchor(aiResult, activeDriverTab, {
          lockedPrefixIds: mapOrderSequence,
        });
      } else {
        updated = await applyManualDriverOrder(aiResult, activeDriverTab, mapOrderSequence);
      }
      setAiResult(updated);
      setHasUnsavedEdits(true);
      setMapOrderMode(false);
      setMapOrderSequence([]);
      flashNotice(`Orden de ${activeDriverTab} actualizado sobre calles reales.`);
    } finally {
      setIsReassigning(false);
    }
  };

  const handleApplyClick = async () => {
    if (!aiResult) return;
    setIsApplying(true);
    try {
      await onImplement(aiResult, { distributeSheets: distributeSheetsOnApply });
      setHasUnsavedEdits(false);
      setLocalApplied(true);
    } finally {
      setIsApplying(false);
    }
  };

  const handleUndoClick = async () => {
    if (!onUndoApplied) return;
    setIsUndoing(true);
    try {
      await onUndoApplied();
      onClose();
    } finally {
      setIsUndoing(false);
    }
  };

  const isRealRoad =
    aiResult?.osrmSource === 'osrm-local' ||
    aiResult?.osrmSource === 'osrm-custom' ||
    aiResult?.osrmSource === 'osrm-remote';

  const focusedDriverRoute =
    aiResult && activeDriverTab !== 'all'
      ? aiResult.driverRoutes.find((r) => r.driverName === activeDriverTab) || null
      : null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-slate-950/85 backdrop-blur-md overflow-y-auto animate-fade-in">
      <div className="relative w-full max-w-6xl bg-slate-900 border border-slate-700/60 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[94vh]">
        {/* Header */}
        <div className="flex items-center justify-between px-5 sm:px-6 py-4 bg-gradient-to-r from-indigo-950 via-slate-900 to-slate-900 border-b border-slate-700/80 shrink-0">
          <div className="flex items-center space-x-3">
            <div className="p-2.5 rounded-xl bg-indigo-500/20 text-indigo-400 border border-indigo-500/30">
              <Bot className="w-6 h-6" />
            </div>
            <div>
              <h2 className="text-lg sm:text-xl font-bold text-white flex flex-wrap items-center gap-2">
                Motor Automático de Distribución Vial (VRP + OSRM)
                <span className="text-xs px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 font-semibold">
                  {routeType}
                </span>
                {isCurrentlyApplied && !hasUnsavedEdits && (
                  <span className="text-xs px-2.5 py-0.5 rounded-full bg-cyan-500/20 text-cyan-300 border border-cyan-500/40 font-bold flex items-center gap-1">
                    <CheckCircle2 className="w-3.5 h-3.5" /> Aplicada y Distribuida
                  </span>
                )}
              </h2>
              <p className="text-xs text-slate-400">
                Caminos reales, sentidos de calle, orientación histórica por turno y edición directa sobre el mapa
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-2 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <XCircle className="w-6 h-6" />
          </button>
        </div>

        {/* Body */}
        <div className="p-4 sm:p-6 overflow-y-auto flex-1 space-y-5">
          {savedNotice && (
            <div className="p-2.5 px-4 rounded-xl bg-emerald-950/70 border border-emerald-600/50 text-emerald-200 text-xs font-semibold flex items-center gap-2 animate-fade-in">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              <span>{savedNotice}</span>
            </div>
          )}

          {/* STEP 1: Registered Driver Picker + Per-Shift Finish Direction */}
          {step === 1 && (
            <div className="space-y-5 animate-fade-in">
              {osrmHealth && (
                <div
                  className={`p-3 rounded-xl border text-xs font-semibold flex flex-wrap items-center justify-between gap-2 ${
                    osrmHealth.available
                      ? 'bg-emerald-950/40 border-emerald-700/50 text-emerald-300'
                      : 'bg-amber-950/40 border-amber-700/50 text-amber-300'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <span
                      className={`w-2.5 h-2.5 rounded-full ${
                        osrmHealth.available ? 'bg-emerald-400 animate-pulse' : 'bg-amber-400'
                      }`}
                    />
                    {osrmHealth.label}
                  </span>
                  {osrmHealth.available && (
                    <span className="text-[10px] bg-emerald-900/60 px-2 py-0.5 rounded font-mono text-emerald-200">
                      {osrmHealth.endpointUrl} • {osrmHealth.latencyMs}ms
                    </span>
                  )}
                </div>
              )}

              {/* Registered System Drivers Selection */}
              <div className="bg-slate-800/50 p-4 sm:p-5 rounded-xl border border-slate-700/60 space-y-3.5">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div>
                    <label className="text-sm font-bold text-white flex items-center gap-2">
                      <Users className="w-4 h-4 text-indigo-400" />
                      Paso 1: Selecciona los repartidores para {routeType} ({clients.length} clientes)
                    </label>
                    <span className="text-xs text-slate-400 block mt-0.5">
                      {selectedDrivers.length > 0
                        ? `${selectedDrivers.length} seleccionado(s) • Promedio ~${Math.round(clients.length / selectedDrivers.length)} clientes por chofer`
                        : 'Marca únicamente los repartidores dados de alta que cubrirán este turno'}
                    </span>
                  </div>

                  {driverPool.length > 0 && (
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => setSelectedDrivers([...driverPool])}
                        className="text-[11px] font-semibold px-2.5 py-1 rounded-lg bg-slate-700/80 hover:bg-slate-600 text-slate-200 transition-colors cursor-pointer"
                      >
                        Todos ({driverPool.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedDrivers([])}
                        className="text-[11px] font-semibold px-2.5 py-1 rounded-lg bg-slate-900/80 hover:bg-slate-700 text-slate-400 hover:text-white transition-colors cursor-pointer"
                      >
                        Limpiar
                      </button>
                    </div>
                  )}
                </div>

                {driverPool.length === 0 ? (
                  <div className="p-4 rounded-xl bg-amber-950/40 border border-amber-700/50 text-amber-200 text-xs flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    No se encontraron repartidores dados de alta en el sistema.
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                    {driverPool.map((driver) => {
                      const isSelected = selectedDrivers.includes(driver);
                      const meta = systemDrivers.find(
                        (d) => d.name.trim().toUpperCase() === driver
                      );
                      const hasSheet =
                        routeType === 'Matutina'
                          ? Boolean(meta?.morningSheetUrl)
                          : Boolean(meta?.eveningSheetUrl);
                      const dotColor = meta?.colorHex || '#6366f1';
                      const finishProf = finishProfiles[driver];
                      const matchedPreset = finishProf
                        ? MONTERREY_FINISH_ZONES.find((z) => z.label === finishProf.zoneLabel)
                        : undefined;

                      return (
                        <div
                          key={driver}
                          className={`p-3 rounded-xl border transition-all space-y-2 ${
                            isSelected
                              ? 'bg-indigo-600/20 border-indigo-400 text-white shadow-lg shadow-indigo-500/10'
                              : 'bg-slate-900/50 border-slate-700/60 text-slate-400 hover:border-slate-500'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => handleToggleDriver(driver)}
                            className="w-full flex items-center justify-between gap-2 cursor-pointer"
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <span
                                className="w-2.5 h-2.5 rounded-full shrink-0"
                                style={{ backgroundColor: dotColor }}
                              />
                              <div className="flex flex-col text-left min-w-0">
                                <span className="font-bold text-sm truncate">{driver}</span>
                                <span
                                  className={`text-[10px] truncate ${
                                    hasSheet ? 'text-emerald-400/90' : 'text-amber-400/80'
                                  }`}
                                >
                                  {hasSheet ? `Hoja ${routeType} lista` : `Sin hoja ${routeType}`}
                                </span>
                              </div>
                            </div>
                            {isSelected ? (
                              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                            ) : (
                              <div className="w-4 h-4 rounded-full border border-slate-600 shrink-0" />
                            )}
                          </button>

                          {/* Per-shift Finish Direction (Home / Habitual End Zone) */}
                          {isSelected && !endAtStart && (
                            <div className="pt-2 border-t border-slate-700/60 space-y-1">
                              <div className="flex items-center justify-between text-[10px] text-slate-300">
                                <span className="flex items-center gap-1 font-semibold">
                                  <Home className="w-3 h-3 text-cyan-400" />
                                  Orientar cierre ({routeType}):
                                </span>
                                {finishProf && (
                                  <span
                                    className={`px-1.5 py-0.2 rounded text-[9px] font-bold ${
                                      finishProf.source === 'custom'
                                        ? 'bg-cyan-500/20 text-cyan-300'
                                        : 'bg-amber-500/20 text-amber-300'
                                    }`}
                                  >
                                    {finishProf.source === 'custom'
                                      ? 'Fijado'
                                      : `Histórico (${finishProf.sampleDays}d)`}
                                  </span>
                                )}
                              </div>
                              <select
                                value={
                                  finishProf?.source === 'custom' && matchedPreset
                                    ? matchedPreset.id
                                    : 'AUTO'
                                }
                                onChange={(e) =>
                                  handleSelectFinishZone(driver, e.target.value, false)
                                }
                                className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-[11px] font-semibold text-slate-200 focus:outline-none focus:border-cyan-400 cursor-pointer"
                              >
                                <option value="AUTO">
                                  {finishProf?.source === 'history'
                                    ? `🧭 Automático · Histórico: ${finishProf.zoneLabel}`
                                    : finishProf?.source === 'custom' && !matchedPreset
                                      ? `📍 Punto fijado: ${finishProf.zoneLabel} (restaurar auto)`
                                      : '✨ Automático (menor distancia)'}
                                </option>
                                {MONTERREY_FINISH_ZONES.map((z) => (
                                  <option key={z.id} value={z.id}>
                                    🏠 Hacia {z.label}
                                  </option>
                                ))}
                              </select>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Optimization Strategy & Action Buttons */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="bg-slate-800/40 p-4 rounded-xl border border-slate-700/60 space-y-2">
                  <label className="text-xs font-bold uppercase tracking-wider text-slate-300 block">
                    Estrategia de Optimización
                  </label>
                  <div className="grid grid-cols-1 gap-1.5">
                    {[
                      {
                        id: 'balanced' as OptimizationMode,
                        title: 'Óptimo Vial + Territorio Habitual (Recomendado)',
                        desc: 'Minimiza km/tiempo con calles reales y respeta orientación histórica por turno.',
                      },
                      {
                        id: 'pure_road' as OptimizationMode,
                        title: 'Máxima Eficiencia Vial 100%',
                        desc: 'Partición pura por calles, cruces y sentidos sin sesgo histórico.',
                      },
                      {
                        id: 'history_priority' as OptimizationMode,
                        title: 'Priorizar Repartidor Habitual',
                        desc: 'Conserva clientes con su chofer previo salvo desvíos grandes.',
                      },
                    ].map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setOptimizationMode(opt.id)}
                        className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                          optimizationMode === opt.id
                            ? 'bg-indigo-600/25 border-indigo-500 text-white'
                            : 'bg-slate-900/50 border-slate-700/60 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        <div className="text-xs font-bold">{opt.title}</div>
                        <div className="text-[10px] text-slate-400 mt-0.5">{opt.desc}</div>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="bg-slate-800/40 p-4 rounded-xl border border-slate-700/60 flex flex-col justify-between space-y-3">
                  <div className="space-y-2">
                    <label className="text-xs font-bold uppercase tracking-wider text-slate-300 block">
                      Cierre de Ruta
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setEndAtStart(false)}
                        className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                          !endAtStart
                            ? 'bg-emerald-600/20 border-emerald-500 text-white'
                            : 'bg-slate-900/50 border-slate-700/60 text-slate-400'
                        }`}
                      >
                        <div className="text-xs font-bold">Ruta Abierta</div>
                        <div className="text-[10px] text-slate-400">Termina hacia zona/casa del chofer</div>
                      </button>
                      <button
                        type="button"
                        onClick={() => setEndAtStart(true)}
                        className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                          endAtStart
                            ? 'bg-emerald-600/20 border-emerald-500 text-white'
                            : 'bg-slate-900/50 border-slate-700/60 text-slate-400'
                        }`}
                      >
                        <div className="text-xs font-bold">Regreso a Base</div>
                        <div className="text-[10px] text-slate-400">Optimiza vuelta a cocina</div>
                      </button>
                    </div>
                  </div>

                  {isLoading && (
                    <div className="space-y-1.5 pt-1">
                      <div className="flex justify-between text-[11px] text-indigo-300 font-semibold">
                        <span>{progressStage}</span>
                        <span>{progressPct}%</span>
                      </div>
                      <div className="w-full h-2 bg-slate-950 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-gradient-to-r from-indigo-500 to-emerald-400 transition-all duration-300"
                          style={{ width: `${progressPct}%` }}
                        />
                      </div>
                    </div>
                  )}

                  <div className="space-y-2 pt-1">
                    <button
                      onClick={() => handleGenerateAISuggestion({ autoApplyAndDistribute: true })}
                      disabled={isLoading || selectedDrivers.length === 0 || clients.length === 0}
                      className="w-full px-6 py-3.5 rounded-xl bg-gradient-to-r from-emerald-500 via-teal-500 to-indigo-600 hover:from-emerald-600 hover:to-indigo-700 text-white font-bold text-sm sm:text-base shadow-xl shadow-emerald-500/25 flex items-center justify-center gap-2.5 transition-all disabled:opacity-50 cursor-pointer"
                    >
                      {isLoading && loadingAction === 'distribute' ? (
                        <>
                          <RefreshCw className="w-5 h-5 animate-spin" />
                          Calculando calles y repartiendo...
                        </>
                      ) : (
                        <>
                          <Zap className="w-5 h-5" />
                          Calcular y Repartir Ahora ({selectedDrivers.length})
                          <ChevronRight className="w-5 h-5" />
                        </>
                      )}
                    </button>

                    <button
                      onClick={() => handleGenerateAISuggestion({ autoApplyAndDistribute: false })}
                      disabled={isLoading || selectedDrivers.length === 0 || clients.length === 0}
                      className="w-full px-5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-600/80 text-slate-200 hover:text-white font-semibold text-xs sm:text-sm flex items-center justify-center gap-2 transition-all disabled:opacity-50 cursor-pointer"
                    >
                      {isLoading && loadingAction === 'preview' ? (
                        <>
                          <RefreshCw className="w-4 h-4 animate-spin" />
                          Generando vista previa...
                        </>
                      ) : (
                        <>
                          <Sparkles className="w-4 h-4 text-indigo-400" />
                          Solo Previsualizar y Ajustar en Mapa
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* STEP 2: Real-Street Interactive Map & Direct Map Reordering */}
          {step === 2 && aiResult && (
            <div className="space-y-4 animate-fade-in">
              {/* Road Source & Savings Strip */}
              <div className="flex flex-col lg:flex-row gap-2.5">
                <div
                  className={`flex-1 p-3 rounded-xl border text-xs font-semibold flex items-center justify-between gap-2 ${
                    isRealRoad
                      ? 'bg-emerald-950/40 border-emerald-700/50 text-emerald-300'
                      : 'bg-amber-950/40 border-amber-700/50 text-amber-300'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    {isRealRoad ? (
                      <span className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse shrink-0" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                    )}
                    {aiResult.osrmSource === 'osrm-local' || aiResult.osrmSource === 'osrm-custom'
                      ? `OSRM Calles Reales Activo (${aiResult.realRoadCoveragePct}% cobertura) — Sentidos, cruces y giros oficiales`
                      : aiResult.osrmSource === 'osrm-remote'
                        ? `OSRM En Línea (${aiResult.realRoadCoveragePct}% cobertura) — Calles y sentidos reales`
                        : 'Modo aproximado (OSRM offline)'}
                  </span>
                  <span className="text-[10px] bg-black/30 px-2 py-0.5 rounded font-mono shrink-0">
                    {(aiResult.solveTimeMs / 1000).toFixed(2)}s
                  </span>
                </div>

                {aiResult.comparison.hasBaseline && (
                  <div className="p-3 rounded-xl bg-indigo-950/50 border border-indigo-600/40 text-indigo-200 text-xs flex items-center gap-2.5 shrink-0">
                    <TrendingDown className="w-4 h-4 text-emerald-400 shrink-0" />
                    <div>
                      <span className="font-bold text-white">Vs. previa: </span>
                      <span
                        className={
                          aiResult.comparison.savedKm >= 0
                            ? 'text-emerald-300 font-bold'
                            : 'text-amber-300 font-bold'
                        }
                      >
                        {aiResult.comparison.savedKm >= 0
                          ? `-${aiResult.comparison.savedKm} km (${aiResult.comparison.savedKmPct}%)`
                          : `+${Math.abs(aiResult.comparison.savedKm)} km`}
                      </span>
                      {' • '}
                      <span className="text-cyan-300 font-semibold">
                        Brecha: {aiResult.comparison.currentTimeSpreadMin}m →{' '}
                        {aiResult.comparison.optimizedTimeSpreadMin}m
                      </span>
                    </div>
                  </div>
                )}
              </div>

              {/* Overview KPI Cards */}
              <div className="grid grid-cols-2 md:grid-cols-5 gap-2.5">
                <div className="p-3 rounded-xl bg-slate-800/60 border border-slate-700/60 flex items-center gap-2.5">
                  <div className="p-2 rounded-lg bg-indigo-500/20 text-indigo-400">
                    <Users className="w-4 h-4" />
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-400">Clientes / Choferes</div>
                    <div className="text-base font-bold text-white">
                      {aiResult.totalClients}{' '}
                      <span className="text-xs text-slate-400 font-normal">
                        en {aiResult.driverRoutes.length}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="p-3 rounded-xl bg-slate-800/60 border border-slate-700/60 flex items-center gap-2.5">
                  <div className="p-2 rounded-lg bg-emerald-500/20 text-emerald-400">
                    <Navigation className="w-4 h-4" />
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-400">Distancia Vial Total</div>
                    <div className="text-base font-bold text-white">{aiResult.totalDistanceKm} km</div>
                  </div>
                </div>

                <div className="p-3 rounded-xl bg-slate-800/60 border border-slate-700/60 flex items-center gap-2.5">
                  <div className="p-2 rounded-lg bg-sky-500/20 text-sky-400">
                    <Clock className="w-4 h-4" />
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-400">Manejo Total</div>
                    <div className="text-base font-bold text-white">
                      {Math.floor(aiResult.totalDriveMin / 60)}h {aiResult.totalDriveMin % 60}m
                    </div>
                  </div>
                </div>

                <div className="p-3 rounded-xl bg-slate-800/60 border border-slate-700/60 flex items-center gap-2.5">
                  <div className="p-2 rounded-lg bg-cyan-500/20 text-cyan-400">
                    <Sliders className="w-4 h-4" />
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-400">Equidad de Tiempos</div>
                    <div className="text-base font-bold text-emerald-400">
                      {aiResult.balanceScore}%{' '}
                      <span className="text-[11px] text-slate-400 font-normal">
                        (Δ{aiResult.timeSpreadMin}m)
                      </span>
                    </div>
                  </div>
                </div>

                <div className="p-3 rounded-xl bg-slate-800/60 border border-slate-700/60 flex items-center gap-2.5">
                  <div className="p-2 rounded-lg bg-amber-500/20 text-amber-400">
                    <BrainCircuit className="w-4 h-4" />
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-400">Afinidad Histórica</div>
                    <div className="text-base font-bold text-amber-300">
                      {aiResult.analyzedDaysCount > 0 ? `${aiResult.overallConfidence}%` : 'Nuevo'}
                    </div>
                  </div>
                </div>
              </div>

              {/* REAL STREET INTERACTIVE MAP + MAP REORDERING TOOLBAR */}
              <div className="bg-slate-950 p-3.5 rounded-xl border border-slate-800 space-y-2.5">
                <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs sm:text-sm font-semibold text-slate-200 flex items-center gap-1.5">
                      <MapPin className="w-4 h-4 text-indigo-400" />
                      Mapa Interactivo de Calles Reales
                    </span>

                    {/* Direct Map Reordering Controls */}
                    {!mapOrderMode ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleStartMapOrderMode()}
                          disabled={isReassigning}
                          className="text-[11px] px-2.5 py-1 rounded-lg bg-cyan-600/25 hover:bg-cyan-600/40 text-cyan-200 border border-cyan-500/50 font-bold flex items-center gap-1 transition-all cursor-pointer"
                          title="Toca los pines en el mapa en el orden exacto que prefieras"
                        >
                          <MousePointerClick className="w-3.5 h-3.5" />
                          Ordenar en Mapa
                        </button>

                        {focusedDriverRoute && (
                          <button
                            type="button"
                            onClick={() => handleReverseDriverRoute(focusedDriverRoute.driverName)}
                            disabled={isReassigning}
                            className="text-[11px] px-2.5 py-1 rounded-lg bg-amber-600/25 hover:bg-amber-600/40 text-amber-200 border border-amber-500/50 font-bold flex items-center gap-1 transition-all cursor-pointer"
                            title="Invertir completamente el sentido de la ruta de este chofer"
                          >
                            <ArrowRightLeft className="w-3.5 h-3.5" />
                            Invertir {focusedDriverRoute.driverName}
                          </button>
                        )}
                      </div>
                    ) : null}
                  </div>

                  {/* Driver Filter Pills */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {!mapOrderMode && (
                      <button
                        onClick={() => setActiveDriverTab('all')}
                        className={`text-[11px] px-2.5 py-0.5 rounded font-bold transition-all cursor-pointer ${
                          activeDriverTab === 'all'
                            ? 'bg-indigo-600 text-white'
                            : 'bg-slate-800 text-slate-400 hover:text-white'
                        }`}
                      >
                        Todos
                      </button>
                    )}
                    {aiResult.driverRoutes.map((dr) => (
                      <button
                        key={dr.driverName}
                        onClick={() => {
                          if (mapOrderMode) {
                            setActiveDriverTab(dr.driverName);
                            setMapOrderSequence([]);
                          } else {
                            setActiveDriverTab(
                              activeDriverTab === dr.driverName ? 'all' : dr.driverName
                            );
                          }
                        }}
                        className={`text-[11px] px-2.5 py-0.5 rounded font-bold text-white flex items-center gap-1 transition-all cursor-pointer ${
                          activeDriverTab !== 'all' && activeDriverTab !== dr.driverName
                            ? 'opacity-35 hover:opacity-80'
                            : 'opacity-100 shadow-sm'
                        }`}
                        style={{
                          backgroundColor: `${dr.color}33`,
                          borderColor: dr.color,
                          borderWidth: '1px',
                        }}
                      >
                        <span className="w-2 h-2 rounded-full" style={{ backgroundColor: dr.color }} />
                        {dr.driverName} ({dr.clients.length})
                      </button>
                    ))}
                  </div>
                </div>

                {/* Active Map Tap-to-Order Banner */}
                {mapOrderMode && focusedDriverRoute && (
                  <div className="p-2.5 px-3.5 rounded-xl bg-cyan-950/60 border border-cyan-500/50 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2 text-cyan-100">
                      <MousePointerClick className="w-4 h-4 text-cyan-400 shrink-0" />
                      <span>
                        <strong>Modo Ordenar ({focusedDriverRoute.driverName}):</strong> haz clic en los
                        pines del mapa en el orden que deseas ({mapOrderSequence.length}/
                        {focusedDriverRoute.clients.length} marcados). Clic en un pin ya marcado para
                        deshacer desde ahí.
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setMapOrderSequence((prev) => prev.slice(0, -1))}
                        disabled={mapOrderSequence.length === 0 || isReassigning}
                        className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold flex items-center gap-1 disabled:opacity-40 cursor-pointer"
                      >
                        <Undo2 className="w-3.5 h-3.5" /> Deshacer
                      </button>
                      <button
                        type="button"
                        onClick={() => handleApplyMapOrderSequence(true)}
                        disabled={mapOrderSequence.length === 0 || isReassigning}
                        className="px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-bold flex items-center gap-1 disabled:opacity-40 cursor-pointer"
                        title="Respeta los pines que ya marcaste y deja que OSRM optimice los restantes"
                      >
                        <Sparkles className="w-3.5 h-3.5" /> Auto-completar resto
                      </button>
                      <button
                        type="button"
                        onClick={() => handleApplyMapOrderSequence(false)}
                        disabled={
                          mapOrderSequence.length < focusedDriverRoute.clients.length || isReassigning
                        }
                        className="px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold flex items-center gap-1 disabled:opacity-40 cursor-pointer"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" /> Aplicar Orden
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setMapOrderMode(false);
                          setMapOrderSequence([]);
                        }}
                        className="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-400 hover:text-white font-semibold cursor-pointer"
                      >
                        Salir
                      </button>
                    </div>
                  </div>
                )}

                {!mapOrderMode && (
                  <p className="text-[11px] text-slate-400">
                    Tip: haz clic en cualquier pin numerado del mapa para <strong>subir/bajar</strong>,{' '}
                    <strong>fijar como 1ª o última parada</strong>, o presiona{' '}
                    <strong>Ordenar en Mapa</strong> para trazar la secuencia clic por clic.
                  </p>
                )}

                <RealStreetMapVisualizer
                  driverRoutes={aiResult.driverRoutes}
                  baseCoords={aiResult.baseCoords}
                  focusedDriver={activeDriverTab}
                  hoveredClientId={hoveredClientId}
                  setHoveredClientId={setHoveredClientId}
                  isRealRoad={isRealRoad}
                  mapOrderMode={mapOrderMode}
                  mapOrderSequence={mapOrderSequence}
                  onTapPinInOrderMode={handleTapPinInOrderMode}
                  onPinAction={(driverName, clientId, action) => {
                    if (action === 'up') handleShiftStopPosition(driverName, clientId, -1);
                    else if (action === 'down') handleShiftStopPosition(driverName, clientId, 1);
                    else if (action === 'first') handleSetStopAnchor(driverName, clientId, 'first');
                    else if (action === 'last') handleSetStopAnchor(driverName, clientId, 'last');
                    else if (action === 'last_and_remember')
                      handleSetStopAnchor(driverName, clientId, 'last_and_remember');
                  }}
                />
              </div>

              {/* Insights strip */}
              {aiResult.insights.length > 0 && (
                <div className="p-3 rounded-xl bg-slate-800/40 border border-slate-700/50 space-y-1">
                  {aiResult.insights.map((ins, i) => (
                    <div key={i} className="text-[11px] text-slate-300 flex items-start gap-2">
                      <Info className="w-3.5 h-3.5 text-indigo-400 shrink-0 mt-0.5" />
                      <span>{ins}</span>
                    </div>
                  ))}
                </div>
              )}

              {/* Driver Breakdown Cards with Finish Direction + Drag/Drop + Reverse */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-bold text-slate-200 flex items-center gap-2">
                    <Route className="w-4 h-4 text-indigo-400" />
                    Rutas Optimizadas por Repartidor
                    {isReassigning && (
                      <span className="text-[11px] text-indigo-300 flex items-center gap-1 font-normal">
                        <RefreshCw className="w-3 h-3 animate-spin" /> Recalculando calles reales...
                      </span>
                    )}
                  </h3>
                  <span className="text-[11px] text-slate-400">
                    Arrastra filas, usa ↑/↓, invierte el sentido o elige la zona de cierre de cada chofer
                  </span>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                  {aiResult.driverRoutes
                    .filter((dr) => activeDriverTab === 'all' || activeDriverTab === dr.driverName)
                    .map((dr) => {
                      const finishProf = finishProfiles[dr.driverName] || dr.finishProfile;
                      const matchedPreset = finishProf
                        ? MONTERREY_FINISH_ZONES.find((z) => z.label === finishProf.zoneLabel)
                        : undefined;

                      return (
                        <div
                          key={dr.driverName}
                          className="p-4 rounded-xl bg-slate-800/50 border border-slate-700/60 space-y-3 shadow-md"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span
                                className="w-3.5 h-3.5 rounded-full shrink-0"
                                style={{ backgroundColor: dr.color }}
                              />
                              <span className="font-bold text-white text-base">{dr.driverName}</span>
                              <span className="text-xs px-2 py-0.5 rounded-full bg-indigo-950/70 border border-indigo-700/50 text-indigo-300 font-bold">
                                {dr.clients.length} paradas
                              </span>
                              <span className="text-[11px] px-2 py-0.5 rounded-full bg-pink-950/60 border border-pink-700/40 text-pink-300 font-semibold flex items-center gap-1">
                                <Package className="w-3 h-3" /> {dr.totalBags}
                              </span>
                            </div>

                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => handleReverseDriverRoute(dr.driverName)}
                                disabled={isReassigning || dr.clients.length < 2}
                                title="Invertir sentido de esta ruta (1..N → N..1)"
                                className="text-[11px] px-2 py-1 rounded-lg bg-amber-600/20 hover:bg-amber-600/35 text-amber-300 border border-amber-500/40 font-semibold flex items-center gap-1 disabled:opacity-40 cursor-pointer"
                              >
                                <ArrowRightLeft className="w-3 h-3" />
                                Invertir
                              </button>
                              <button
                                type="button"
                                onClick={() => handleStartMapOrderMode(dr.driverName)}
                                disabled={isReassigning || dr.clients.length < 2}
                                title="Ordenar paradas haciendo clic directamente sobre el mapa"
                                className="text-[11px] px-2 py-1 rounded-lg bg-cyan-600/20 hover:bg-cyan-600/35 text-cyan-300 border border-cyan-500/40 font-semibold flex items-center gap-1 disabled:opacity-40 cursor-pointer"
                              >
                                <MousePointerClick className="w-3 h-3" />
                                Mapa
                              </button>
                            </div>
                          </div>

                          {/* Per-driver Finish Orientation Controls */}
                          {!endAtStart && (
                            <div className="flex flex-wrap items-center gap-2 bg-slate-900/70 p-2 rounded-lg border border-slate-700/60">
                              <span className="text-[10px] font-bold text-cyan-300 flex items-center gap-1 shrink-0">
                                <Compass className="w-3.5 h-3.5" />
                                Cierre ({routeType}):
                              </span>
                              <select
                                value={
                                  finishProf?.source === 'custom' && matchedPreset
                                    ? matchedPreset.id
                                    : 'AUTO'
                                }
                                disabled={isReassigning}
                                onChange={(e) =>
                                  handleSelectFinishZone(dr.driverName, e.target.value, true)
                                }
                                className="flex-1 min-w-[140px] bg-slate-800 border border-slate-700 rounded px-2 py-0.5 text-[11px] font-semibold text-slate-200 focus:outline-none focus:border-cyan-400 cursor-pointer"
                              >
                                <option value="AUTO">
                                  {finishProf?.source === 'history'
                                    ? `🧭 Histórico: ${finishProf.zoneLabel} (${finishProf.sampleDays}d)`
                                    : finishProf?.source === 'custom' && !matchedPreset
                                      ? `📍 Fijado: ${finishProf.zoneLabel}`
                                      : '✨ Automático'}
                                </option>
                                {MONTERREY_FINISH_ZONES.map((z) => (
                                  <option key={z.id} value={z.id}>
                                    🏠 Hacia {z.label}
                                  </option>
                                ))}
                              </select>
                              <button
                                type="button"
                                onClick={() => handleRememberCurrentEndAsFinish(dr)}
                                disabled={isReassigning || dr.clients.length === 0}
                                title="Recordar la ubicación de la última parada actual como cierre habitual de este chofer en este turno"
                                className="text-[10px] px-2 py-1 rounded bg-emerald-600/20 hover:bg-emerald-600/35 text-emerald-300 border border-emerald-500/40 font-bold flex items-center gap-1 shrink-0 cursor-pointer"
                              >
                                <Home className="w-3 h-3" />
                                Recordar fin
                              </button>
                            </div>
                          )}

                          <div className="grid grid-cols-3 gap-2 text-xs text-slate-300 bg-slate-900/80 p-2.5 rounded-lg border border-slate-800">
                            <span className="flex items-center gap-1">
                              <Navigation className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                              <strong>{dr.totalDistanceKm} km</strong>
                            </span>
                            <span
                              className="flex items-center gap-1"
                              title={`Manejo: ${dr.driveTimeMin}m + Entregas: ${dr.serviceTimeMin}m`}
                            >
                              <Clock className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                              <strong>
                                {Math.floor(dr.estimatedTimeMin / 60)}h {dr.estimatedTimeMin % 60}m
                              </strong>
                            </span>
                            <span className="text-[11px] text-slate-400 text-right">
                              Manejo: {dr.driveTimeMin}m
                            </span>
                          </div>

                          {/* Draggable Ordered Stops List */}
                          <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
                            {dr.clients.map((c, idx) => (
                              <div
                                key={c.id}
                                draggable={!isReassigning && !isApplying}
                                onDragStart={() =>
                                  setDraggedStop({ driverName: dr.driverName, index: idx })
                                }
                                onDragOver={(e) => e.preventDefault()}
                                onDrop={() => {
                                  if (
                                    draggedStop &&
                                    draggedStop.driverName === dr.driverName &&
                                    draggedStop.index !== idx
                                  ) {
                                    handleDragDropStop(dr.driverName, draggedStop.index, idx);
                                  }
                                  setDraggedStop(null);
                                }}
                                onDragEnd={() => setDraggedStop(null)}
                                onMouseEnter={() => setHoveredClientId(c.id)}
                                onMouseLeave={() => setHoveredClientId(null)}
                                className={`text-xs py-1.5 px-2 rounded transition-all flex items-center justify-between gap-1.5 border ${
                                  hoveredClientId === c.id
                                    ? 'bg-indigo-900/40 border-indigo-500 text-white'
                                    : 'bg-slate-900/50 border-slate-800/80 text-slate-300'
                                }`}
                              >
                                <GripVertical className="w-3.5 h-3.5 text-slate-600 cursor-grab shrink-0" />

                                <div className="min-w-0 flex-1">
                                  <div className="truncate font-medium">
                                    <strong className="mr-1" style={{ color: dr.color }}>
                                      {idx + 1}.
                                    </strong>
                                    {c.name}
                                    {c.hasValidCoords === false && (
                                      <span className="ml-1.5 text-[10px] text-amber-400 font-bold">
                                        (Sin GPS)
                                      </span>
                                    )}
                                  </div>
                                  <div className="text-[10px] text-slate-400 flex items-center gap-2 truncate">
                                    {c.distFromPrevKm > 0 && <span>+{c.distFromPrevKm} km</span>}
                                    {c.etaFromPrevMin > 0 && <span>~{c.etaFromPrevMin} min</span>}
                                    {c.legStreetSummary && (
                                      <span className="truncate text-slate-500">
                                        vía {c.legStreetSummary}
                                      </span>
                                    )}
                                  </div>
                                </div>

                                {/* Compact inline controls: Up, Down, Finish-Here, Move Driver */}
                                <div className="flex items-center gap-0.5 shrink-0">
                                  <button
                                    type="button"
                                    disabled={idx === 0 || isReassigning}
                                    onClick={() => handleShiftStopPosition(dr.driverName, c.id, -1)}
                                    title="Subir parada"
                                    className="p-1 rounded hover:bg-slate-700 text-slate-400 hover:text-white disabled:opacity-25 cursor-pointer"
                                  >
                                    <ArrowUp className="w-3 h-3" />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={idx === dr.clients.length - 1 || isReassigning}
                                    onClick={() => handleShiftStopPosition(dr.driverName, c.id, 1)}
                                    title="Bajar parada"
                                    className="p-1 rounded hover:bg-slate-700 text-slate-400 hover:text-white disabled:opacity-25 cursor-pointer"
                                  >
                                    <ArrowDown className="w-3 h-3" />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={isReassigning || dr.clients.length < 2}
                                    onClick={() => handleSetStopAnchor(dr.driverName, c.id, 'last')}
                                    title="Fijar como última parada y re-optimizar el resto hacia aquí"
                                    className="p-1 rounded hover:bg-cyan-700/50 text-cyan-400 hover:text-white disabled:opacity-25 cursor-pointer"
                                  >
                                    <Flag className="w-3 h-3" />
                                  </button>

                                  {aiResult.driverRoutes.length > 1 && (
                                    <select
                                      value={dr.driverName}
                                      disabled={isReassigning || isApplying}
                                      onChange={(e) =>
                                        handleMoveClientToDriver(c.id, dr.driverName, e.target.value)
                                      }
                                      title="Mover este cliente a otro repartidor"
                                      className="ml-0.5 bg-slate-800 border border-slate-700 rounded px-1 py-0.5 text-[10px] font-bold text-slate-200 focus:outline-none focus:border-indigo-500 cursor-pointer"
                                    >
                                      {aiResult.driverRoutes.map((opt) => (
                                        <option key={opt.driverName} value={opt.driverName}>
                                          {opt.driverName}
                                        </option>
                                      ))}
                                    </select>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                </div>
              </div>

              {/* Natural-Language Feedback Box */}
              {showFeedbackInput && (
                <div className="p-4 rounded-xl bg-amber-950/30 border border-amber-800/40 space-y-3 animate-fade-in">
                  <label className="text-sm font-semibold text-amber-300 flex items-center gap-2">
                    <Edit3 className="w-4 h-4" />
                    Reglas adicionales (puedes poner varias separadas por punto y coma):
                  </label>
                  <textarea
                    rows={2}
                    placeholder="Ej. Mueve a Juan Perez con Brayan; Alvaro max 10"
                    value={userFeedbackText}
                    onChange={(e) => setUserFeedbackText(e.target.value)}
                    className="w-full p-3 rounded-xl bg-slate-900 border border-slate-700 text-white text-sm focus:outline-none focus:border-amber-500"
                  />
                  <div className="flex justify-end gap-2">
                    <button
                      onClick={() => setShowFeedbackInput(false)}
                      className="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-400 text-xs font-medium hover:text-white cursor-pointer"
                    >
                      Cancelar
                    </button>
                    <button
                      onClick={() =>
                        handleGenerateAISuggestion({
                          feedbackOverride: userFeedbackText,
                          autoApplyAndDistribute: false,
                        })
                      }
                      disabled={isLoading || !userFeedbackText.trim()}
                      className="px-4 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-xs font-bold flex items-center gap-1.5 transition-colors disabled:opacity-50 cursor-pointer"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
                      Recalcular con reglas
                    </button>
                  </div>
                </div>
              )}

              {/* Footer Action Bar */}
              <div className="pt-4 border-t border-slate-800 flex flex-col gap-3 shrink-0">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={distributeSheetsOnApply}
                      onChange={(e) => setDistributeSheetsOnApply(e.target.checked)}
                      className="rounded border-slate-600 bg-slate-800 text-emerald-500 focus:ring-emerald-500"
                    />
                    <span>
                      Al aplicar, <strong>distribuir automáticamente</strong> las hojas de Google Sheets de
                      todos los choferes y sincronizar la hoja maestra
                    </span>
                  </label>

                  <button
                    onClick={() => {
                      setMapOrderMode(false);
                      setMapOrderSequence([]);
                      setStep(1);
                    }}
                    className="text-xs text-slate-400 hover:text-white flex items-center gap-1 cursor-pointer"
                  >
                    <Sliders className="w-3.5 h-3.5" />
                    Cambiar choferes / zonas ({selectedDrivers.length})
                  </button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    {isCurrentlyApplied && onUndoApplied && (
                      <button
                        onClick={handleUndoClick}
                        disabled={isUndoing || isApplying}
                        className="px-4 py-2.5 rounded-xl bg-rose-950/60 hover:bg-rose-900/70 text-rose-300 border border-rose-700/50 text-xs sm:text-sm font-semibold flex items-center gap-2 transition-colors disabled:opacity-50 cursor-pointer"
                      >
                        <RotateCcw className={`w-4 h-4 ${isUndoing ? 'animate-spin' : ''}`} />
                        {isUndoing ? 'Revirtiendo...' : 'Deshacer última distribución'}
                      </button>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5 w-full sm:w-auto justify-end">
                    <button
                      onClick={onClose}
                      disabled={isApplying}
                      className="px-5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer"
                    >
                      <XCircle className="w-4 h-4 text-slate-400" />
                      {isCurrentlyApplied && !hasUnsavedEdits ? 'Cerrar' : 'Cancelar'}
                    </button>

                    <button
                      onClick={() => setShowFeedbackInput(!showFeedbackInput)}
                      disabled={isApplying}
                      className="px-4 py-2.5 rounded-xl bg-amber-600/20 hover:bg-amber-600/30 text-amber-300 border border-amber-500/40 text-sm font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer"
                    >
                      <Edit3 className="w-4 h-4" />
                      Reglas
                    </button>

                    {(!isCurrentlyApplied || hasUnsavedEdits) && (
                      <button
                        onClick={handleApplyClick}
                        disabled={isApplying || isReassigning}
                        className="px-6 py-2.5 rounded-xl bg-gradient-to-r from-emerald-500 to-teal-600 hover:from-emerald-600 hover:to-teal-700 text-white text-sm font-bold shadow-lg shadow-emerald-500/25 flex items-center justify-center gap-2 transition-all disabled:opacity-50 cursor-pointer"
                      >
                        {isApplying ? (
                          <>
                            <RefreshCw className="w-4 h-4 animate-spin" />
                            Guardando y distribuyendo...
                          </>
                        ) : (
                          <>
                            <Zap className="w-4 h-4" />
                            {distributeSheetsOnApply
                              ? 'Aplicar y Distribuir Hojas (1-Click)'
                              : 'Guardar solo en Base de Datos'}
                          </>
                        )}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

/**
 * Interactive Leaflet Map with persistent LayerGroup (zero flicker on pin taps/reorders!),
 * real OSRM street polylines, finish-zone marker, Tap-to-Sequence ordering, and direct pin popup actions.
 */
const RealStreetMapVisualizer: React.FC<{
  driverRoutes: DriverRouteSuggestion[];
  baseCoords: { lat: number; lng: number };
  focusedDriver: string;
  hoveredClientId: string | null;
  setHoveredClientId: (id: string | null) => void;
  isRealRoad: boolean;
  mapOrderMode: boolean;
  mapOrderSequence: string[];
  onTapPinInOrderMode: (clientId: string) => void;
  onPinAction: (
    driverName: string,
    clientId: string,
    action: 'up' | 'down' | 'first' | 'last' | 'last_and_remember'
  ) => void;
}> = ({
  driverRoutes,
  baseCoords,
  focusedDriver,
  hoveredClientId,
  setHoveredClientId,
  isRealRoad,
  mapOrderMode,
  mapOrderSequence,
  onTapPinInOrderMode,
  onPinAction,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapInstanceRef = useRef<any>(null);
  const tileLayerRef = useRef<any>(null);
  const overlayGroupRef = useRef<any>(null);
  const markersByClientIdRef = useRef<Map<string, any>>(new Map());
  const lastFitKeyRef = useRef<string>('');
  const onPinActionRef = useRef(onPinAction);
  const onTapPinRef = useRef(onTapPinInOrderMode);
  onPinActionRef.current = onPinAction;
  onTapPinRef.current = onTapPinInOrderMode;

  const [mapType, setMapType] = useState<'streets' | 'satellite'>('streets');
  const [leafletLoaded, setLeafletLoaded] = useState<boolean>(false);

  // Load Leaflet CDN once
  useEffect(() => {
    if ((window as any).L) {
      setLeafletLoaded(true);
      return;
    }

    if (!document.getElementById('leaflet-css')) {
      const cssLink = document.createElement('link');
      cssLink.id = 'leaflet-css';
      cssLink.rel = 'stylesheet';
      cssLink.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
      document.head.appendChild(cssLink);
    }

    const existingScript = document.getElementById('leaflet-js');
    if (!existingScript) {
      const script = document.createElement('script');
      script.id = 'leaflet-js';
      script.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
      script.onload = () => setLeafletLoaded(true);
      document.body.appendChild(script);
    } else {
      const timer = setInterval(() => {
        if ((window as any).L) {
          setLeafletLoaded(true);
          clearInterval(timer);
        }
      }, 100);
      return () => clearInterval(timer);
    }
  }, []);

  // Initialize Leaflet map ONCE so camera zoom/pan never jumps during edits!
  useEffect(() => {
    if (!leafletLoaded || !containerRef.current || typeof (window as any).L === 'undefined') return;
    const L = (window as any).L;

    const map = L.map(containerRef.current, {
      center: [baseCoords.lat, baseCoords.lng],
      zoom: 11,
      zoomControl: true,
      attributionControl: false,
    });
    mapInstanceRef.current = map;
    overlayGroupRef.current = L.layerGroup().addTo(map);

    return () => {
      markersByClientIdRef.current.clear();
      try {
        map.remove();
      } catch {
        // ignore
      }
      mapInstanceRef.current = null;
      tileLayerRef.current = null;
      overlayGroupRef.current = null;
      lastFitKeyRef.current = '';
    };
  }, [leafletLoaded]);

  // Swap tile layer smoothly when switching Streets <-> Satellite
  useEffect(() => {
    const map = mapInstanceRef.current;
    const L = (window as any).L;
    if (!map || !L) return;

    if (tileLayerRef.current) {
      map.removeLayer(tileLayerRef.current);
    }
    const tileUrl =
      mapType === 'satellite'
        ? 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
        : 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
    tileLayerRef.current = L.tileLayer(tileUrl, { maxZoom: 19 }).addTo(map);
  }, [leafletLoaded, mapType]);

  // Render routes, pins, finish targets, and tap-to-order preview into LayerGroup (zero flicker!)
  useEffect(() => {
    const map = mapInstanceRef.current;
    const group = overlayGroupRef.current;
    const L = (window as any).L;
    if (!map || !group || !L) return;

    group.clearLayers();
    markersByClientIdRef.current.clear();

    const baseIcon = L.divIcon({
      className: 'custom-base-icon',
      html: `<div style="background:#4F46E5;color:white;font-weight:900;font-size:11px;padding:3px 9px;border-radius:8px;border:2px solid white;box-shadow:0 4px 10px rgba(0,0,0,0.45);white-space:nowrap;">BASE</div>`,
      iconSize: [54, 24],
      iconAnchor: [27, 12],
    });

    L.marker([baseCoords.lat, baseCoords.lng], { icon: baseIcon, zIndexOffset: 1000 })
      .addTo(group)
      .bindPopup('<b>BASE DE SALIDA</b><br>Cocina Healthy Dreams');

    const bounds = L.latLngBounds([[baseCoords.lat, baseCoords.lng]]);

    const visibleRoutes =
      focusedDriver === 'all'
        ? driverRoutes
        : driverRoutes.filter((dr) => dr.driverName === focusedDriver);

    visibleRoutes.forEach((dr) => {
      // 1. Real street polyline
      const polyCoords: [number, number][] =
        dr.routeGeometry && dr.routeGeometry.length >= 2
          ? dr.routeGeometry
          : [
              [baseCoords.lat, baseCoords.lng],
              ...dr.clients
                .filter((c) => Number(c.lat) && Number(c.lng))
                .map((c) => [Number(c.lat), Number(c.lng)] as [number, number]),
            ];

      if (polyCoords.length >= 2) {
        L.polyline(polyCoords, {
          color: '#0f172a',
          weight: focusedDriver === dr.driverName ? 7 : 5.5,
          opacity: mapOrderMode ? 0.25 : 0.55,
          dashArray: isRealRoad ? undefined : '6, 6',
        }).addTo(group);

        L.polyline(polyCoords, {
          color: dr.color,
          weight: focusedDriver === dr.driverName ? 4.5 : 3.2,
          opacity: mapOrderMode ? 0.32 : 0.92,
          dashArray: isRealRoad ? undefined : '6, 6',
        }).addTo(group);
      }

      // 2. If single driver focused & has a finish target (e.g. Brayan -> Santa Catarina), show finish badge
      if (
        focusedDriver === dr.driverName &&
        dr.finishProfile &&
        Number(dr.finishProfile.lat) &&
        Number(dr.finishProfile.lng)
      ) {
        const homeIcon = L.divIcon({
          className: 'custom-finish-icon',
          html: `<div style="background:#0891b2;color:white;font-weight:800;font-size:10px;padding:2px 7px;border-radius:999px;border:2px solid white;box-shadow:0 3px 8px rgba(0,0,0,0.45);white-space:nowrap;">🏠 Fin: ${dr.finishProfile.zoneLabel}</div>`,
          iconSize: [120, 22],
          iconAnchor: [60, 11],
        });
        L.marker([dr.finishProfile.lat, dr.finishProfile.lng], {
          icon: homeIcon,
          zIndexOffset: 800,
        })
          .addTo(group)
          .bindPopup(
            `<b>Orientación de cierre (${dr.driverName})</b><br>${dr.finishProfile.zoneLabel}<br><small>${
              dr.finishProfile.source === 'custom' ? 'Zona fijada manualmente' : 'Aprendido del historial'
            }</small>`
          );
      }

      // 3. Numbered stop markers (interactive in BOTH normal mode & tap-to-order mode!)
      dr.clients.forEach((c, idx) => {
        const lat = Number(c.lat);
        const lng = Number(c.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat === 0 || lng === 0) return;

        bounds.extend([lat, lng]);
        const stopNum = idx + 1;
        const tappedPos = mapOrderMode ? mapOrderSequence.indexOf(String(c.id)) : -1;

        let bg = dr.color;
        let label = String(stopNum);
        let border = '#0f172a';
        let size = 26;

        if (mapOrderMode) {
          if (tappedPos >= 0) {
            bg = '#10b981'; // Emerald for newly assigned sequence!
            label = String(tappedPos + 1);
            border = '#ffffff';
            size = 30;
          } else {
            bg = '#334155'; // Muted slate waiting to be tapped
            label = String(stopNum);
            border = dr.color;
            size = 26;
          }
        }

        const markerIcon = L.divIcon({
          className: 'custom-stop-icon',
          html: `<div style="background:${bg};color:white;font-weight:900;font-size:11px;width:${size}px;height:${size}px;border-radius:50%;display:flex;align-items:center;justify-content:center;border:2.5px solid ${border};box-shadow:0 2px 7px rgba(0,0,0,0.55);cursor:pointer;">${label}</div>`,
          iconSize: [size, size],
          iconAnchor: [size / 2, size / 2],
        });

        const m = L.marker([lat, lng], {
          icon: markerIcon,
          zIndexOffset: tappedPos >= 0 ? 900 : 200,
        }).addTo(group);

        if (mapOrderMode) {
          m.bindTooltip(`${c.name} (actual #${stopNum})`, { direction: 'top', offset: [0, -12] });
          m.on('click', () => onTapPinRef.current(String(c.id)));
        } else {
          // Build rich interactive DOM popup with direct reorder/anchor buttons!
          const popupEl = document.createElement('div');
          popupEl.style.minWidth = '210px';
          popupEl.style.fontFamily = 'system-ui, sans-serif';
          const legLine =
            c.distFromPrevKm > 0
              ? `<div style="color:#4f46e5;font-weight:700;font-size:11px;margin-top:3px;">+${c.distFromPrevKm} km • ~${c.etaFromPrevMin} min${c.legStreetSummary ? ` (${c.legStreetSummary})` : ''}</div>`
              : '';
          popupEl.innerHTML = `
            <div style="font-weight:800;font-size:12px;color:#0f172a;">${dr.driverName} — Parada #${stopNum}</div>
            <div style="font-weight:600;font-size:12px;color:#1e293b;margin-top:2px;">${c.name}</div>
            <div style="font-size:10px;color:#64748b;">${c.address || c.location || ''}</div>
            ${legLine}
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px;margin-top:8px;">
              <button data-act="up" style="padding:4px 6px;border-radius:6px;border:1px solid #cbd5e1;background:#f8fafc;font-size:10px;font-weight:700;cursor:pointer;color:#0f172a;">⬆️ Subir (#${Math.max(1, stopNum - 1)})</button>
              <button data-act="down" style="padding:4px 6px;border-radius:6px;border:1px solid #cbd5e1;background:#f8fafc;font-size:10px;font-weight:700;cursor:pointer;color:#0f172a;">⬇️ Bajar (#${Math.min(dr.clients.length, stopNum + 1)})</button>
              <button data-act="first" style="padding:4px 6px;border-radius:6px;border:1px solid #818cf8;background:#eef2ff;font-size:10px;font-weight:700;cursor:pointer;color:#3730a3;">🚩 1ª Parada</button>
              <button data-act="last" style="padding:4px 6px;border-radius:6px;border:1px solid #06b6d4;background:#ecfeff;font-size:10px;font-weight:700;cursor:pointer;color:#155e75;">🏁 Última</button>
            </div>
            <button data-act="last_and_remember" style="width:100%;margin-top:4px;padding:5px 6px;border-radius:6px;border:1px solid #10b981;background:#ecfdf5;font-size:10px;font-weight:800;cursor:pointer;color:#065f46;">🏠 Última aquí y recordar zona</button>
          `;

          popupEl.querySelectorAll('button[data-act]').forEach((btn) => {
            btn.addEventListener('click', (ev) => {
              ev.stopPropagation();
              const act = (btn as HTMLElement).dataset.act as
                | 'up'
                | 'down'
                | 'first'
                | 'last'
                | 'last_and_remember';
              map.closePopup();
              onPinActionRef.current(dr.driverName, String(c.id), act);
            });
          });

          m.bindPopup(popupEl);
          m.bindTooltip(`${dr.driverName} #${stopNum}: ${c.name}`, { direction: 'top', offset: [0, -10] });
        }

        markersByClientIdRef.current.set(String(c.id), m);
      });

      // 4. Live preview dashed line for user's tapped sequence in Tap-to-Order mode
      if (mapOrderMode && focusedDriver === dr.driverName && mapOrderSequence.length > 0) {
        const previewCoords: [number, number][] = [[baseCoords.lat, baseCoords.lng]];
        for (const id of mapOrderSequence) {
          const found = dr.clients.find((c) => String(c.id) === id);
          if (found && Number(found.lat) && Number(found.lng)) {
            previewCoords.push([Number(found.lat), Number(found.lng)]);
          }
        }
        if (previewCoords.length >= 2) {
          L.polyline(previewCoords, {
            color: '#10b981',
            weight: 4,
            opacity: 0.95,
            dashArray: '8, 6',
          }).addTo(group);
        }
      }
    });

    // Only auto-fit bounds when switching focused driver or loading a fresh driver set (preserves zoom during edits!)
    const fitKey = `${focusedDriver}|${driverRoutes.map((r) => r.driverName).join(',')}`;
    if (bounds.isValid() && lastFitKeyRef.current !== fitKey) {
      map.fitBounds(bounds, { padding: [32, 32] });
      lastFitKeyRef.current = fitKey;
    }
  }, [
    leafletLoaded,
    driverRoutes,
    baseCoords,
    focusedDriver,
    isRealRoad,
    mapOrderMode,
    mapOrderSequence,
  ]);

  // Smoothly open popup when hovering stop in list (disabled during mapOrderMode so popups don't block clicks)
  useEffect(() => {
    if (!hoveredClientId || mapOrderMode) return;
    const marker = markersByClientIdRef.current.get(String(hoveredClientId));
    if (marker && typeof marker.openPopup === 'function') {
      marker.openPopup();
    }
  }, [hoveredClientId, mapOrderMode]);

  return (
    <div className="relative h-80 md:h-[420px] w-full bg-slate-950 rounded-lg border border-slate-800/90 overflow-hidden shadow-inner">
      <div ref={containerRef} className="w-full h-full z-10" />

      <div className="absolute top-3 right-3 z-[1000] flex bg-slate-900/90 backdrop-blur-md p-1 rounded-lg border border-slate-700/80 shadow-lg">
        <button
          onClick={() => setMapType('streets')}
          className={`px-3 py-1 text-xs font-bold rounded transition-colors cursor-pointer ${
            mapType === 'streets' ? 'bg-indigo-600 text-white' : 'text-slate-300 hover:text-white'
          }`}
        >
          Calles Reales
        </button>
        <button
          onClick={() => setMapType('satellite')}
          className={`px-3 py-1 text-xs font-bold rounded transition-colors cursor-pointer ${
            mapType === 'satellite' ? 'bg-indigo-600 text-white' : 'text-slate-300 hover:text-white'
          }`}
        >
          Satélite
        </button>
      </div>

      {!leafletLoaded && (
        <div className="absolute inset-0 bg-slate-950 flex items-center justify-center text-slate-400 text-xs font-medium z-20">
          <RefreshCw className="w-5 h-5 animate-spin mr-2 text-indigo-400" />
          Cargando mapa interactivo de calles reales...
        </div>
      )}
    </div>
  );
};
