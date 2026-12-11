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
} from 'lucide-react';
import {
  generateAISmartDistribution,
  reassignClientAndReoptimize,
  detectRecommendedDrivers,
  AISuggestionResult,
  DriverRouteSuggestion,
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
  /** Optional precomputed result (used to display the result immediately) */
  initialResult?: AISuggestionResult | null;
  /** True when initialResult was already applied & distributed */
  alreadyApplied?: boolean;
  /** Optional undo handler when opened after applying */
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

  const [osrmHealth, setOsrmHealth] = useState<OSRMHealthStatus | null>(null);
  const [showFeedbackInput, setShowFeedbackInput] = useState<boolean>(false);
  const [userFeedbackText, setUserFeedbackText] = useState<string>('');
  const [activeDriverTab, setActiveDriverTab] = useState<string>('all');
  const [hoveredClientId, setHoveredClientId] = useState<string | null>(null);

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
    const registered: string[] = Array.from(new Set<string>(fromSystem.length > 0 ? fromSystem : fromProp));
    // Sort: drivers with configured sheet for this routeType first, then alphabetically
    return registered.sort((a, b) => {
      const metaA = systemDrivers.find((d) => d.name.trim().toUpperCase() === a);
      const metaB = systemDrivers.find((d) => d.name.trim().toUpperCase() === b);
      const hasA = routeType === 'Matutina' ? Boolean(metaA?.morningSheetUrl) : Boolean(metaA?.eveningSheetUrl);
      const hasB = routeType === 'Matutina' ? Boolean(metaB?.morningSheetUrl) : Boolean(metaB?.eveningSheetUrl);
      if (hasA !== hasB) return hasA ? -1 : 1;
      return a.localeCompare(b);
    });
  }, [systemDrivers, allAvailableDrivers, routeType]);

  // Initialize state whenever modal opens
  useEffect(() => {
    if (!isOpen) return;

    setShowFeedbackInput(false);
    setUserFeedbackText('');
    setActiveDriverTab('all');
    setHasUnsavedEdits(false);
    setDistributeSheetsOnApply(true);
    setLocalApplied(Boolean(alreadyApplied));

    // Check live OSRM health badge
    checkOSRMStatus().then(setOsrmHealth).catch(() => {});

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
      // 1. First prefer last drivers explicitly chosen by the user for THIS routeType
      const saved = loadSavedDriversForRoute(routeType, driverPool);
      if (saved.length > 0) {
        setSelectedDrivers(saved);
      } else {
        // 2. Otherwise pre-select only drivers currently assigned to active clients on THIS route
        //    (intersected with registered drivers in the system)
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
      prev.includes(driverName)
        ? prev.filter((d) => d !== driverName)
        : [...prev, driverName]
    );
  };

  const handleGenerateAISuggestion = async (
    options?: { feedbackOverride?: string; autoApplyAndDistribute?: boolean }
  ) => {
    if (selectedDrivers.length === 0) {
      alert('Por favor selecciona al menos un repartidor dado de alta para esta ruta.');
      return;
    }

    const autoDistribute = Boolean(options?.autoApplyAndDistribute);
    // Remember chosen drivers for this routeType so next time they are pre-selected!
    saveDriversForRoute(routeType, selectedDrivers);

    setIsLoading(true);
    setLoadingAction(autoDistribute ? 'distribute' : 'preview');
    setProgressStage('Conectando con red vial real (OSRM)...');
    setProgressPct(10);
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

  const handleApplyClick = async () => {
    if (!aiResult) return;
    setIsApplying(true);
    try {
      await onImplement(aiResult, { distributeSheets: distributeSheetsOnApply });
      setHasUnsavedEdits(false);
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
                Caminos reales, cruces, retornos, sentidos de calle y balance equitativo de tiempos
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
          {/* STEP 1: Configuration */}
          {step === 1 && (
            <div className="space-y-5 animate-fade-in">
              {/* Live OSRM Engine Banner */}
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

              <div className="p-4 rounded-xl bg-indigo-950/40 border border-indigo-800/40 text-indigo-200 flex items-start space-x-3">
                <BrainCircuit className="w-6 h-6 text-indigo-400 shrink-0 mt-0.5" />
                <div className="text-sm">
                  <p className="font-semibold text-white">
                    Configura la jornada {routeType} ({clients.length} clientes activos)
                  </p>
                  <p className="text-slate-300 mt-1 text-xs sm:text-sm">
                    El motor calcula la matriz completa de calles reales, cruces y sentidos para los{' '}
                    <strong>{clients.length} clientes</strong>, optimiza los corredores sin cruces ni
                    vueltas innecesarias y asigna automáticamente cada zona a su chofer más afín.
                  </p>
                </div>
              </div>

              {/* Registered System Drivers Selection */}
              <div className="bg-slate-800/50 p-4 sm:p-5 rounded-xl border border-slate-700/60 space-y-3.5">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div>
                    <label className="text-sm font-bold text-white flex items-center gap-2">
                      <Users className="w-4 h-4 text-indigo-400" />
                      Paso 1: Selecciona qué repartidores harán la ruta {routeType}
                    </label>
                    <span className="text-xs text-slate-400 block mt-0.5">
                      {selectedDrivers.length > 0
                        ? `${selectedDrivers.length} seleccionado(s) • Promedio ~${Math.round(clients.length / selectedDrivers.length)} clientes por chofer (se recordará para este turno)`
                        : 'Marca los repartidores dados de alta que cubrirán este turno'}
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
                    No se encontraron repartidores dados de alta en el sistema. Regístralos primero en el catálogo de Repartidores.
                  </div>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2.5">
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

                      return (
                        <button
                          key={driver}
                          type="button"
                          onClick={() => handleToggleDriver(driver)}
                          className={`p-3 rounded-xl border font-medium text-sm flex items-center justify-between transition-all cursor-pointer ${
                            isSelected
                              ? 'bg-indigo-600/30 border-indigo-400 text-white shadow-lg shadow-indigo-500/15 ring-1 ring-indigo-400/40'
                              : 'bg-slate-900/50 border-slate-700/60 text-slate-400 hover:border-slate-500 hover:text-slate-200'
                          }`}
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className="w-2.5 h-2.5 rounded-full shrink-0"
                              style={{ backgroundColor: dotColor }}
                            />
                            <div className="flex flex-col text-left min-w-0">
                              <span className="font-bold truncate">{driver}</span>
                              <span
                                className={`text-[10px] font-normal truncate ${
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
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Optimization Strategy & Return Type */}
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
                        desc: 'Minimiza km/tiempo con calles reales y asigna cada zona a su chofer habitual.',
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
                        <div className="text-[10px] text-slate-400">Termina en última entrega</div>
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

                  {/* Progress Indicator while loading */}
                  {isLoading && (
                    <div className="space-y-1.5 pt-2">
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
                          Solo Previsualizar en Mapa antes de repartir
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* STEP 2: Real-Street Interactive Map & Breakdown */}
          {step === 2 && aiResult && (
            <div className="space-y-5 animate-fade-in">
              {/* Road Source & Before/After Savings Banner */}
              <div className="flex flex-col lg:flex-row gap-3">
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
                        : 'Modo aproximado (OSRM offline): distancias estimadas por coordenadas'}
                  </span>
                  <span className="text-[10px] bg-black/30 px-2 py-0.5 rounded font-mono shrink-0">
                    {(aiResult.solveTimeMs / 1000).toFixed(2)}s
                  </span>
                </div>

                {aiResult.comparison.hasBaseline && (
                  <div className="p-3 rounded-xl bg-indigo-950/50 border border-indigo-600/40 text-indigo-200 text-xs flex items-center gap-3 shrink-0">
                    <TrendingDown className="w-4 h-4 text-emerald-400 shrink-0" />
                    <div>
                      <span className="font-bold text-white">Vs. asignación previa: </span>
                      <span className={aiResult.comparison.savedKm >= 0 ? 'text-emerald-300 font-bold' : 'text-amber-300 font-bold'}>
                        {aiResult.comparison.savedKm >= 0
                          ? `-${aiResult.comparison.savedKm} km (${aiResult.comparison.savedKmPct}%)`
                          : `+${Math.abs(aiResult.comparison.savedKm)} km`}
                      </span>
                      {' • '}
                      <span className={aiResult.comparison.savedDriveMin >= 0 ? 'text-emerald-300 font-bold' : 'text-amber-300 font-bold'}>
                        {aiResult.comparison.savedDriveMin >= 0
                          ? `-${aiResult.comparison.savedDriveMin} min manejo`
                          : `+${Math.abs(aiResult.comparison.savedDriveMin)} min`}
                      </span>
                      {' • '}
                      <span className="text-cyan-300 font-semibold">
                        Brecha: {aiResult.comparison.currentTimeSpreadMin}m → {aiResult.comparison.optimizedTimeSpreadMin}m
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

              {/* REAL STREET LEAFLET MAP */}
              <div className="bg-slate-950 p-3.5 rounded-xl border border-slate-800 space-y-2.5">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <span className="text-xs sm:text-sm font-semibold text-slate-200 flex items-center gap-2">
                    <MapPin className="w-4 h-4 text-indigo-400" />
                    Trazado Exacto sobre Calles Reales (clic en un chofer para aislar su ruta)
                  </span>

                  <div className="flex flex-wrap items-center gap-1.5">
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
                    {aiResult.driverRoutes.map((dr) => (
                      <button
                        key={dr.driverName}
                        onClick={() =>
                          setActiveDriverTab(
                            activeDriverTab === dr.driverName ? 'all' : dr.driverName
                          )
                        }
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

                <RealStreetMapVisualizer
                  driverRoutes={aiResult.driverRoutes}
                  baseCoords={aiResult.baseCoords}
                  focusedDriver={activeDriverTab}
                  hoveredClientId={hoveredClientId}
                  setHoveredClientId={setHoveredClientId}
                  isRealRoad={isRealRoad}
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

              {/* Driver Breakdown Cards with Direct Reassignment */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-bold text-slate-200 flex items-center gap-2">
                    <Route className="w-4 h-4 text-indigo-400" />
                    Rutas Optimizadas por Repartidor
                    {isReassigning && (
                      <span className="text-[11px] text-indigo-300 flex items-center gap-1 font-normal">
                        <RefreshCw className="w-3 h-3 animate-spin" /> Re-optimizando calles...
                      </span>
                    )}
                  </h3>
                  <span className="text-[11px] text-slate-400">
                    Puedes mover cualquier cliente a otro chofer y las calles se re-optimizan al instante
                  </span>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                  {aiResult.driverRoutes
                    .filter((dr) => activeDriverTab === 'all' || activeDriverTab === dr.driverName)
                    .map((dr) => (
                      <div
                        key={dr.driverName}
                        className="p-4 rounded-xl bg-slate-800/50 border border-slate-700/60 space-y-3 shadow-md"
                      >
                        <div className="flex items-center justify-between gap-2">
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
                              <Package className="w-3 h-3" /> {dr.totalBags} bolsas
                            </span>
                          </div>
                          {aiResult.analyzedDaysCount > 0 && (
                            <span className="text-[11px] font-semibold text-emerald-400 bg-emerald-950/40 px-2 py-0.5 rounded border border-emerald-800/40">
                              {dr.confidenceScore}% zona habitual
                            </span>
                          )}
                        </div>

                        <div className="grid grid-cols-3 gap-2 text-xs text-slate-300 bg-slate-900/80 p-2.5 rounded-lg border border-slate-800">
                          <span className="flex items-center gap-1">
                            <Navigation className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                            <strong>{dr.totalDistanceKm} km</strong>
                          </span>
                          <span className="flex items-center gap-1" title={`Manejo: ${dr.driveTimeMin}m + Entregas: ${dr.serviceTimeMin}m`}>
                            <Clock className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                            <strong>
                              {Math.floor(dr.estimatedTimeMin / 60)}h {dr.estimatedTimeMin % 60}m
                            </strong>
                          </span>
                          <span className="text-[11px] text-slate-400 text-right">
                            Manejo: {dr.driveTimeMin}m
                          </span>
                        </div>

                        {/* Ordered stops list with inline move-to-driver */}
                        <div className="space-y-1.5 max-h-52 overflow-y-auto pr-1">
                          {dr.clients.map((c, idx) => (
                            <div
                              key={c.id}
                              onMouseEnter={() => setHoveredClientId(c.id)}
                              onMouseLeave={() => setHoveredClientId(null)}
                              className={`text-xs py-1.5 px-2.5 rounded transition-all flex items-center justify-between gap-2 border ${
                                hoveredClientId === c.id
                                  ? 'bg-indigo-900/40 border-indigo-500 text-white'
                                  : 'bg-slate-900/50 border-slate-800/80 text-slate-300'
                              }`}
                            >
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

                              {/* Inline quick move to another driver */}
                              {aiResult.driverRoutes.length > 1 && (
                                <div className="flex items-center gap-1 shrink-0">
                                  <ArrowRightLeft className="w-3 h-3 text-slate-500" />
                                  <select
                                    value={dr.driverName}
                                    disabled={isReassigning || isApplying}
                                    onChange={(e) =>
                                      handleMoveClientToDriver(c.id, dr.driverName, e.target.value)
                                    }
                                    title="Mover este cliente a otro repartidor y re-optimizar"
                                    className="bg-slate-800 border border-slate-700 rounded px-1.5 py-0.5 text-[10px] font-bold text-slate-200 focus:outline-none focus:border-indigo-500 cursor-pointer"
                                  >
                                    {aiResult.driverRoutes.map((opt) => (
                                      <option key={opt.driverName} value={opt.driverName}>
                                        {opt.driverName}
                                      </option>
                                    ))}
                                  </select>
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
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
                      onClick={() => handleGenerateAISuggestion({ feedbackOverride: userFeedbackText, autoApplyAndDistribute: false })}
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
                {/* Auto-distribute toggle */}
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
                    onClick={() => setStep(1)}
                    className="text-xs text-slate-400 hover:text-white flex items-center gap-1 cursor-pointer"
                  >
                    <Sliders className="w-3.5 h-3.5" />
                    Cambiar choferes / modo ({selectedDrivers.length})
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
 * Interactive Leaflet Map rendering REAL OSRM street-following polylines,
 * direction flow, numbered stops, and per-driver focus highlighting.
 */
const RealStreetMapVisualizer: React.FC<{
  driverRoutes: DriverRouteSuggestion[];
  baseCoords: { lat: number; lng: number };
  focusedDriver: string;
  hoveredClientId: string | null;
  setHoveredClientId: (id: string | null) => void;
  isRealRoad: boolean;
}> = ({
  driverRoutes,
  baseCoords,
  focusedDriver,
  hoveredClientId,
  setHoveredClientId,
  isRealRoad,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapInstanceRef = useRef<any>(null);
  const markersByClientIdRef = useRef<Map<string, any>>(new Map());
  const [mapType, setMapType] = useState<'streets' | 'satellite'>('streets');
  const [leafletLoaded, setLeafletLoaded] = useState<boolean>(false);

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

  useEffect(() => {
    if (!leafletLoaded || !containerRef.current || typeof (window as any).L === 'undefined') return;
    const L = (window as any).L;

    if (mapInstanceRef.current) {
      try {
        mapInstanceRef.current.remove();
      } catch {
        // ignore
      }
      mapInstanceRef.current = null;
    }

    const map = L.map(containerRef.current, {
      center: [baseCoords.lat, baseCoords.lng],
      zoom: 11,
      zoomControl: true,
      attributionControl: false,
    });
    mapInstanceRef.current = map;

    const tileUrl =
      mapType === 'satellite'
        ? 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
        : 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';

    L.tileLayer(tileUrl, { maxZoom: 19 }).addTo(map);

    const baseIcon = L.divIcon({
      className: 'custom-base-icon',
      html: `<div style="background:#4F46E5;color:white;font-weight:900;font-size:11px;padding:3px 9px;border-radius:8px;border:2px solid white;box-shadow:0 4px 10px rgba(0,0,0,0.45);white-space:nowrap;">BASE</div>`,
      iconSize: [54, 24],
      iconAnchor: [27, 12],
    });

    L.marker([baseCoords.lat, baseCoords.lng], { icon: baseIcon, zIndexOffset: 1000 })
      .addTo(map)
      .bindPopup('<b>BASE DE SALIDA</b><br>Cocina Healthy Dreams');

    const bounds = L.latLngBounds([[baseCoords.lat, baseCoords.lng]]);
    markersByClientIdRef.current.clear();

    const visibleRoutes =
      focusedDriver === 'all'
        ? driverRoutes
        : driverRoutes.filter((dr) => dr.driverName === focusedDriver);

    visibleRoutes.forEach((dr) => {
      // Draw REAL OSRM street geometry polyline (solid road path with high-contrast dark casing!)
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
        // Dark casing underneath for crisp contrast over streets & satellite
        L.polyline(polyCoords, {
          color: '#0f172a',
          weight: focusedDriver === dr.driverName ? 7 : 5.5,
          opacity: 0.55,
          dashArray: isRealRoad ? undefined : '6, 6',
        }).addTo(map);

        // Main colored street path
        L.polyline(polyCoords, {
          color: dr.color,
          weight: focusedDriver === dr.driverName ? 4.5 : 3.2,
          opacity: 0.92,
          dashArray: isRealRoad ? undefined : '6, 6',
        }).addTo(map);
      }

      // Draw numbered stop markers
      dr.clients.forEach((c, idx) => {
        const lat = Number(c.lat);
        const lng = Number(c.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat === 0 || lng === 0) return;

        bounds.extend([lat, lng]);
        const stopNum = idx + 1;
        const size = 24;

        const markerIcon = L.divIcon({
          className: 'custom-stop-icon',
          html: `<div style="background:${dr.color};color:white;font-weight:900;font-size:11px;width:${size}px;height:${size}px;border-radius:50%;display:flex;align-items:center;justify-content:center;border:2px solid #0f172a;box-shadow:0 2px 6px rgba(0,0,0,0.5);cursor:pointer;">${stopNum}</div>`,
          iconSize: [size, size],
          iconAnchor: [size / 2, size / 2],
        });

        const m = L.marker([lat, lng], {
          icon: markerIcon,
          zIndexOffset: 200,
        }).addTo(map);

        const legInfo =
          c.distFromPrevKm > 0
            ? `<br><span style="color:#6366f1;font-weight:600;">+${c.distFromPrevKm} km • ~${c.etaFromPrevMin} min${c.legStreetSummary ? ` (${c.legStreetSummary})` : ''}</span>`
            : '';

        m.bindPopup(
          `<b>${dr.driverName} — Parada #${stopNum}</b><br>${c.name}<br><small>${c.address || c.location || ''}</small>${legInfo}`
        );

        m.on('mouseover', () => setHoveredClientId(c.id));
        m.on('mouseout', () => setHoveredClientId(null));
        markersByClientIdRef.current.set(String(c.id), m);
      });
    });

    if (bounds.isValid()) {
      map.fitBounds(bounds, { padding: [32, 32] });
    }

    return () => {
      markersByClientIdRef.current.clear();
      if (mapInstanceRef.current) {
        try {
          mapInstanceRef.current.remove();
        } catch {
          // ignore
        }
        mapInstanceRef.current = null;
      }
    };
  }, [leafletLoaded, driverRoutes, baseCoords, focusedDriver, mapType, isRealRoad]);

  // Smoothly open popup / highlight hovered stop without recreating the map
  useEffect(() => {
    if (!hoveredClientId) return;
    const marker = markersByClientIdRef.current.get(String(hoveredClientId));
    if (marker && typeof marker.openPopup === 'function') {
      marker.openPopup();
    }
  }, [hoveredClientId]);

  return (
    <div className="relative h-80 md:h-96 w-full bg-slate-950 rounded-lg border border-slate-800/90 overflow-hidden shadow-inner">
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
