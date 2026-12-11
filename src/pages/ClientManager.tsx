import React, { useState, useMemo, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { getBusinesses, updateBusiness, updateBusinessesBatch, addBusiness, getDrivers, getBusinessOrigins, Driver, Business, BusinessOrigin, saveRouteDistributionTelemetry } from '../services/dataService';
import { pushToGoogleSheets, fetchClientsFromGoogleSheet, distributeRoutesToGoogleSheets, deleteClientFromGoogleSheets } from '../services/googleSheetsService';
import { solveTSP, solveTSPWithMatrix } from '../utils/routeOptimizer';
import { AIRouteSuggestionModal } from '../components/AIRouteSuggestionModal';
import {
  AISuggestionResult,
  generateAISmartDistribution,
  detectRecommendedDrivers,
  getOperationalDateMexico,
} from '../services/api/aiRouteService';
import { fetchFullOSRMMatrix } from '../services/osrmService';
declare const google: any;
import { parseCsv } from '../utils/csvParser';
import { calculateBagsForClient, calculateBagsBreakdown, calculateBagsFromPlans, getClientTiempos } from '../utils/bagCalculator';
import {
  parseClientProfile,
  serializeClientProfile,
  serializeClientPlansProfile,
  applyProfileToBusiness,
  parseCoordinates,
  PLAN_OPTIONS,
  SIGLAS_OPTIONS,
  getSiglasConfig,
  normalizeSiglas,
  getNormalizedClientPlans,
  splitClientNames,
  parsePlanTypesList,
  sanitizeSinglePlanType,
  formatCompactPlanTypes,
  ClientPlanItem
} from '../utils/clientProfile';
import { useHealthyDreamsStore } from '../store/useHealthyDreamsStore';

type PlanItem = ClientPlanItem;


// Fetch IDs from environment or fallback
const MORNING_SHEET_ID = import.meta.env.VITE_MORNING_SHEET_ID || "1fWjuO_bGy4cvO0-Ru-u2lbnJcD8ZJFg3ovTaD7kIDzE";
const EVENING_SHEET_ID = import.meta.env.VITE_EVENING_SHEET_ID || "1y7V-6nwmsJv_bY38PzjFhIFWaUPu8EW4IvQD23T008U";

const MORNING_SHEET_URL = `https://docs.google.com/spreadsheets/d/${MORNING_SHEET_ID}/edit?gid=1075208342#gid=1075208342`;
const EVENING_SHEET_URL = `https://docs.google.com/spreadsheets/d/${EVENING_SHEET_ID}/edit?gid=2039339913#gid=2039339913`;

const DAYS_OF_WEEK = [
  { name: 'Domingo', route: 'Vespertina', desc: 'Reparto Vespertina 🌇 (3 días)', isDelivery: true, value: 0 },
  { name: 'Lunes', route: 'Matutina', desc: 'Reparto Matutina 🌅 (3 días)', isDelivery: true, value: 1 },
  { name: 'Martes', route: null, desc: 'Sin reparto ordinario 💤', isDelivery: false, value: 2 },
  { name: 'Miércoles', route: 'Vespertina', desc: 'Reparto Vespertina + Fin de Semana 🌇 (4 días)', isDelivery: true, value: 3 },
  { name: 'Jueves', route: 'Matutina', desc: 'Reparto Matutina + Fin de Semana 🌅 (4 días)', isDelivery: true, value: 4 },
  { name: 'Viernes', route: null, desc: 'Ciclo Fin de Semana activo 📦', isDelivery: false, value: 5 },
  { name: 'Sábado', route: 'Vespertina', desc: 'Cobertura Fin de Semana (Sáb/Dom) 📦', isDelivery: true, value: 6 },
];

const PACKAGE_TIEMPOS: Record<string, number> = {
  'Comida': 1,
  'Comida + Cena': 2,
  'Desayuno + Comida': 2,
  'Desayuno + Comida + Cena': 3,
  'Desayuno + Cena': 2,
  'Desayuno': 1,
  'Cena': 1,
  'Comida y Cena': 2,
  'Desayuno y Comida': 2,
  'Desayuno y Cena': 2,
  'Desayuno, Comida y Cena': 3,
  'Paquete Completo': 3,
  'Snack': 1,
  'Ninguno': 1
};

const PACKAGE_SIGLAS: { [key: string]: string } = {
  'Comida': 'C',
  'Comida + Cena': 'C+C',
  'Desayuno + Comida': 'D+C',
  'Desayuno + Comida + Cena': 'D+C+C',
  'Desayuno + Cena': 'D+Ce',
  'Desayuno': 'De',
  'Cena': 'Ce',
  'Comida y Cena': 'C+C',
  'Desayuno y Comida': 'D+C',
  'Desayuno y Cena': 'D+Ce',
  'Desayuno, Comida y Cena': 'D+C+C',
  'Paquete Completo': 'D+C+C',
  'Snack': 'C',
  'Ninguno': 'C' // Fallback
};

const removeAccents = (str: string): string => {
  if (!str) return '';
  return str.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
};

const ClientManager: React.FC = () => {
  const navigate = useNavigate();
  
  // Zustand operational cache store
  const { 
    clients: dbClients, 
    drivers: systemDrivers, 
    isLoading: storeLoading, 
    fetchClientsAndDrivers, 
    updateClientInStore,
    deleteClientInStore,
    setClients: setDbClients
  } = useHealthyDreamsStore();

  // Dynamic Day Detection
  const [currentDayIndex, setCurrentDayIndex] = useState<number>(new Date().getDay());

  // Processed list of clients to avoid duplicate JSON parsing
  const parsedClients = useMemo(() => {
    return dbClients.map(biz => {
      const profile = parseClientProfile(biz);
      const exclusions = profile.exclusions || 'Ninguna';
      const driver = profile.driver || 'SIN ASIGNAR';
      const isActive = profile.isActive !== false;
      const routeOrder = profile.routeOrder !== undefined ? Number(profile.routeOrder) : 9999;

      const plans = getNormalizedClientPlans(biz.email, biz.name);
      const subNames = splitClientNames(biz.name);
      const bagsBreakdown = calculateBagsBreakdown(biz.email, biz.name, currentDayIndex);

      const planType = formatCompactPlanTypes(plans.map(p => p.planType));
      const siglas = plans.map(p => p.siglas).join(' + ') || 'C';
      const plansCount = plans.length;
      const tiempos = bagsBreakdown.totalTiempos;
      const bags = bagsBreakdown.activeBags;
      const bagsSunMon = bagsBreakdown.bagsSunMon;
      const bagsWedSun = bagsBreakdown.bagsWedSun;

      return {
        ...biz,
        planType,
        plansCount,
        exclusions,
        siglas,
        driver,
        isActive,
        tiempos,
        routeOrder,
        plans,
        subNames,
        bags,
        bagsSunMon,
        bagsWedSun,
        bagsBreakdown
      };
    });
  }, [dbClients, currentDayIndex]);

  const [searchQuery, setSearchQuery] = useState<string>('');
  
  // Sorting and Filtering States
  const [sortField, setSortField] = useState<'name' | 'plan' | 'tiempos' | 'bags' | 'driver' | 'status' | 'routeOrder' | null>('name');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('asc');
  const [driverFilter, setDriverFilter] = useState<string>('TODOS');
  const [planFilter, setPlanFilter] = useState<string>('TODOS');
  
  // Route Optimization States
  const [isOptimizeModalOpen, setIsOptimizeModalOpen] = useState<boolean>(false);
  const [origins, setOrigins] = useState<BusinessOrigin[]>([]);
  const [selectedOriginId, setSelectedOriginId] = useState<string>('DEFAULT');
  const [isClosedRoute, setIsClosedRoute] = useState<boolean>(false);
  const [selectedDriverForOptimize, setSelectedDriverForOptimize] = useState<string>('');
  const [localOptimizeStops, setLocalOptimizeStops] = useState<any[]>([]);
  const [isSavingRouteOrder, setIsSavingRouteOrder] = useState<boolean>(false);
  const [isOptimizingAll, setIsOptimizingAll] = useState<boolean>(false);

  // Auto-sort by routeOrder when a single driver is selected
  useEffect(() => {
    if (driverFilter !== 'TODOS') {
      setSortField('routeOrder');
      setSortDirection('asc');
    } else {
      setSortField('name');
      setSortDirection('asc');
    }
  }, [driverFilter]);
  
  // Custom coordinated menu states: route tabs & active/inactive submenus
  const [selectedRoute, setSelectedRoute] = useState<'Matutina' | 'Vespertina'>(() => {
    const day = new Date().getDay();
    if (day === 0 || day === 3) return 'Vespertina';
    return 'Matutina';
  });
  const [selectedStatus, setSelectedStatus] = useState<'ACTIVE' | 'INACTIVE'>('ACTIVE');
  
  const [savingClientId, setSavingClientId] = useState<string | null>(null);
  const [clientToDelete, setClientToDelete] = useState<any | null>(null);
  const [isDeletingClient, setIsDeletingClient] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [isSyncingSheets, setIsSyncingSheets] = useState<boolean>(false);
  const [isDistributing, setIsDistributing] = useState<boolean>(false);
  const [isAiModalOpen, setIsAiModalOpen] = useState<boolean>(false);
  const [isAutoDistributing, setIsAutoDistributing] = useState<boolean>(false);
  const [aiModalInitialResult, setAiModalInitialResult] = useState<AISuggestionResult | null>(null);
  const [aiModalAlreadyApplied, setAiModalAlreadyApplied] = useState<boolean>(false);
  const [lastDistributionBackup, setLastDistributionBackup] = useState<{
    routeType: 'Matutina' | 'Vespertina';
    snapshots: Business[];
  } | null>(null);

  // Pagination States
  const [pageSize, setPageSize] = useState<number | 'ALL'>(50);
  const [currentPage, setCurrentPage] = useState<number>(1);

  // Modal State for Column Editing & Full Client Editing
  const [editingClient, setEditingClient] = useState<any | null>(null);
  const [modalName, setModalName] = useState<string>('');
  const [modalPhone, setModalPhone] = useState<string>('');
  const [modalLocation, setModalLocation] = useState<string>('');
  const [modalLat, setModalLat] = useState<number>(0);
  const [modalLng, setModalLng] = useState<number>(0);
  const [modalLocationLink, setModalLocationLink] = useState<string>('');
  const [modalRouteType, setModalRouteType] = useState<'Matutina' | 'Vespertina'>('Matutina');
  const [isGeocoding, setIsGeocoding] = useState<boolean>(false);
  const [modalDriver, setModalDriver] = useState<string>('SIN ASIGNAR');
  const [modalExclusions, setModalExclusions] = useState<string>('Ninguna');
  const [modalAccessCode, setModalAccessCode] = useState<string>('');
  const [modalAccessQr, setModalAccessQr] = useState<string>('');

  // Plan builder states inside modal
  const [modalPlansList, setModalPlansList] = useState<PlanItem[]>([]);
  const [modalNewPlanType, setModalNewPlanType] = useState<string>('HEALTHY');
  const [modalNewPackage, setModalNewPackage] = useState<string>('Comida');
  const [modalNewSiglas, setModalNewSiglas] = useState<string>('C');
  const [modalNewCustomPlanName, setModalNewCustomPlanName] = useState<string>('');
  const [modalNewCustomTiempos, setModalNewCustomTiempos] = useState<number>(1);
  const [modalExtraDishes, setModalExtraDishes] = useState<number>(0);

  useEffect(() => {
    if (modalNewPackage !== 'Personalizado...') {
      const defaultSiglas = PACKAGE_SIGLAS[modalNewPackage];
      if (defaultSiglas) {
        setModalNewSiglas(defaultSiglas);
      }
    }
  }, [modalNewPackage]);

  // Reset pagination on filter or search changes
  useEffect(() => {
    setCurrentPage(1);
  }, [searchQuery, selectedRoute, selectedStatus, driverFilter, planFilter, pageSize]);

  const handleGeocodeAddress = () => {
    if (!modalLocation.trim()) {
      showFeedbackToast('⚠️ Ingresa una dirección primero para geocodificar.');
      return;
    }
    setIsGeocoding(true);
    try {
      if (typeof google === 'undefined' || !google.maps || !google.maps.Geocoder) {
        showFeedbackToast('❌ Google Maps no está disponible en este momento.');
        setIsGeocoding(false);
        return;
      }
      const geocoder = new google.maps.Geocoder();
      geocoder.geocode({ address: modalLocation.trim() }, (results: any, status: any) => {
        setIsGeocoding(false);
        if (status === 'OK' && results && results[0]) {
          const loc = results[0].geometry.location;
          const newLat = parseFloat(loc.lat().toFixed(6));
          const newLng = parseFloat(loc.lng().toFixed(6));
          setModalLat(newLat);
          setModalLng(newLng);
          const newLink = `https://www.google.com/maps?q=${newLat},${newLng}`;
          setModalLocationLink(newLink);
          showFeedbackToast('📍 Coordenadas detectadas y actualizadas.');
        } else {
          showFeedbackToast('❌ No se encontró ubicación para esa dirección.');
        }
      });
    } catch (err) {
      setIsGeocoding(false);
      console.error(err);
      showFeedbackToast('❌ Error en el servicio de geocodificación.');
    }
  };

  useEffect(() => {
    // Keep day index updated
    setCurrentDayIndex(new Date().getDay());
    refreshData();
    loadOrigins();
  }, []);

  const loadOrigins = async () => {
    try {
      const fetchedOrigins = await getBusinessOrigins();
      setOrigins(fetchedOrigins);
    } catch (err) {
      console.error("Error loading origins for optimizer:", err);
    }
  };

  const selectedOriginCoords = useMemo(() => {
    if (selectedOriginId === 'DEFAULT') {
      return { lat: 25.781917, lng: -100.191302 }; // DEFAULT kitchen base center (Apodaca/Churubusco)
    }
    const matched = origins.find(o => o.id === selectedOriginId);
    if (matched) {
      return { lat: matched.lat, lng: matched.lng };
    }
    return { lat: 25.781917, lng: -100.191302 };
  }, [selectedOriginId, origins]);

  // Get active drivers on the current route
  const activeDriversForRoute = useMemo(() => {
    const driversSet = new Set<string>();
    parsedClients.forEach(c => {
      if (c.routeType === selectedRoute && c.isActive && c.driver && c.driver !== 'SIN ASIGNAR') {
        driversSet.add(c.driver.trim().toUpperCase());
      }
    });
    return Array.from(driversSet).sort();
  }, [parsedClients, selectedRoute]);

  // Set default selected driver when modal opens or active drivers change
  useEffect(() => {
    if (activeDriversForRoute.length > 0 && !selectedDriverForOptimize) {
      setSelectedDriverForOptimize(activeDriversForRoute[0]);
    }
  }, [activeDriversForRoute, selectedDriverForOptimize]);

  // Fetch stops for the selected driver
  useEffect(() => {
    if (isOptimizeModalOpen && selectedDriverForOptimize) {
      const stops = parsedClients.filter(c => 
        c.routeType === selectedRoute && 
        c.isActive && 
        c.driver.trim().toUpperCase() === selectedDriverForOptimize
      );
      
      const sortedStops = [...stops].sort((a, b) => {
        const orderA = a.routeOrder !== undefined ? a.routeOrder : 9999;
        const orderB = b.routeOrder !== undefined ? b.routeOrder : 9999;
        return orderA - orderB;
      });
      
      setLocalOptimizeStops(sortedStops);
    }
    // Omit parsedClients to prevent overwriting the user's optimized sequence during saving/updates
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOptimizeModalOpen, selectedDriverForOptimize, selectedRoute]);

  const handleAutoOptimize = () => {
    if (localOptimizeStops.length === 0) return;
    
    // Prepare locations for TSP solver
    const tspLocations = localOptimizeStops.map(s => ({
      id: s.id,
      name: s.name,
      lat: s.lat || 0,
      lng: s.lng || 0
    }));
    
    // Run TSP Solver
    const { route: optimizedRoute } = solveTSP(
      tspLocations,
      selectedOriginCoords.lat,
      selectedOriginCoords.lng,
      isClosedRoute
    );
    
    // Map optimized TSP result back to our local stops list
    const newStops = optimizedRoute.map(r => {
      return localOptimizeStops.find(s => s.id === r.id);
    }).filter(Boolean);
    
    setLocalOptimizeStops(newStops);
    showFeedbackToast(`⚡ Ruta de ${selectedDriverForOptimize} optimizada con éxito!`);
  };

  const handleGoogleMapsOptimize = () => {
    if (localOptimizeStops.length === 0) return;
    
    const validStops = localOptimizeStops.filter(
      s => s.lat && s.lng && !isNaN(s.lat) && !isNaN(s.lng) && s.lat !== 0 && s.lng !== 0
    );
    const invalidStops = localOptimizeStops.filter(
      s => !s.lat || !s.lng || isNaN(s.lat) || isNaN(s.lng) || s.lat === 0 || s.lng === 0
    );

    if (validStops.length === 0) {
      showFeedbackToast(`❌ Ninguna parada tiene coordenadas válidas para optimizar.`);
      return;
    }

    if (validStops.length > 23) {
      showFeedbackToast(`❌ Google Maps limita la optimización a 23 paradas. Usa OSRM o Local (Aprox.).`);
      return;
    }

    if (typeof google === 'undefined' || !google.maps) {
      showFeedbackToast(`❌ La API de Google Maps no se ha cargado. Verifica tu conexión.`);
      return;
    }

    showFeedbackToast(`⚡ Optimizando ruta con Google Maps (Tráfico en vivo)...`);
    setIsSavingRouteOrder(true);

    const directionsService = new google.maps.DirectionsService();

    const origin = new google.maps.LatLng(selectedOriginCoords.lat, selectedOriginCoords.lng);
    
    let destination;
    let waypoints: google.maps.DirectionsWaypoint[] = [];
    let orderedStops = [...validStops];

    if (isClosedRoute) {
      // Return to start: Destination is origin
      destination = origin;
      waypoints = validStops.map(s => ({
        location: new google.maps.LatLng(s.lat, s.lng),
        stopover: true
      }));
    } else {
      // Open route: Use local TSP solver first to identify the best logical ending point of the route.
      // This prevents the "fixed destination" issue where Google Maps is forced to end at whatever stop
      // happens to be last in the database sequence.
      const localTspResult = solveTSP(
        validStops.map(s => ({
          id: s.id,
          name: s.name,
          lat: s.lat,
          lng: s.lng
        })),
        selectedOriginCoords.lat,
        selectedOriginCoords.lng,
        false
      );

      // Reorder validStops based on local TSP sequence
      orderedStops = localTspResult.route
        .map(r => validStops.find(s => s.id === r.id))
        .filter((s): s is any => !!s);

      const lastStop = orderedStops[orderedStops.length - 1];
      destination = new google.maps.LatLng(lastStop.lat, lastStop.lng);
      waypoints = orderedStops.slice(0, -1).map(s => ({
        location: new google.maps.LatLng(s.lat, s.lng),
        stopover: true
      }));
    }

    directionsService.route({
      origin,
      destination,
      waypoints,
      optimizeWaypoints: true,
      travelMode: google.maps.TravelMode.DRIVING
    }, (result, status) => {
      setIsSavingRouteOrder(false);
      if (status === google.maps.DirectionsStatus.OK && result && result.routes[0]) {
        const route = result.routes[0];
        const order = route.waypoint_order; // Array of indices of the waypoints in optimized order
        
        let optimizedValid: any[] = [];
        if (isClosedRoute) {
          // Map optimized order back to stops
          optimizedValid = order.map(idx => validStops[idx]);
        } else {
          // Map optimized order of waypoints, and append the destination at the end
          const waypointsStops = orderedStops.slice(0, -1);
          optimizedValid = order.map(idx => waypointsStops[idx]);
          optimizedValid.push(orderedStops[orderedStops.length - 1]);
        }
        
        const newStops = [...optimizedValid, ...invalidStops];
        setLocalOptimizeStops(newStops);
        showFeedbackToast(`✅ ¡Ruta optimizada con Google Maps considerando tráfico en tiempo real!`);
      } else {
        console.error("Google Maps Directions failed:", status, result);
        showFeedbackToast(`❌ Error de Google Maps: ${status}. Intenta con Local u OSRM.`);
      }
    });
  };

  const handleOsrmOptimize = async () => {
    if (localOptimizeStops.length === 0) return;

    const validStops = localOptimizeStops.filter(
      s => s.lat && s.lng && !isNaN(s.lat) && !isNaN(s.lng) && s.lat !== 0 && s.lng !== 0
    );
    const invalidStops = localOptimizeStops.filter(
      s => !s.lat || !s.lng || isNaN(s.lat) || isNaN(s.lng) || s.lat === 0 || s.lng === 0
    );

    if (validStops.length === 0) {
      showFeedbackToast(`❌ Ninguna parada tiene coordenadas válidas para optimizar.`);
      return;
    }

    showFeedbackToast(`⚡ Optimizando secuencia con calles reales (OSRM)...`);
    setIsSavingRouteOrder(true);

    try {
      const points = [
        { lat: selectedOriginCoords.lat, lng: selectedOriginCoords.lng },
        ...validStops.map(s => ({ lat: s.lat, lng: s.lng }))
      ];

      const osrmMatrix = await fetchFullOSRMMatrix(points);
      // Composite directed cost (real driving duration + distance) respects one-way streets, turns & crossings
      const compositeCostMatrix = osrmMatrix.durations.map((row, i) =>
        row.map((dur, j) => dur + 0.03 * (osrmMatrix.distances[i]?.[j] ?? 0))
      );

      // Run TSP Solver with precalculated directed real-road matrix
      const { route: optimizedRoute } = solveTSPWithMatrix(
        validStops.map(s => ({
          id: s.id,
          name: s.name,
          lat: s.lat,
          lng: s.lng
        })),
        compositeCostMatrix,
        isClosedRoute
      );

      // Map optimized TSP result back to our local stops list and append invalid stops at the end
      const newStops = [
        ...optimizedRoute.map(r => validStops.find(s => s.id === r.id)).filter(Boolean),
        ...invalidStops
      ];

      setLocalOptimizeStops(newStops);
      const srcLabel =
        osrmMatrix.source === 'osrm-local' || osrmMatrix.source === 'osrm-custom'
          ? 'OSRM Docker Local (calles y sentidos reales)'
          : osrmMatrix.source === 'osrm-remote'
            ? 'OSRM En Línea (calles reales)'
            : 'Estimación geográfica (OSRM offline)';
      showFeedbackToast(`✅ ¡Ruta optimizada con ${srcLabel}!`);
    } catch (err: any) {
      console.error("OSRM optimization failed:", err);
      showFeedbackToast(`❌ Error al optimizar ruta con OSRM.`);
    } finally {
      setIsSavingRouteOrder(false);
    }
  };

  const handleOptimizeAndDistributeAll = async () => {
    if (activeDriversForRoute.length === 0) {
      showFeedbackToast(`❌ No hay repartidores con clientes activos en la ruta ${selectedRoute}.`);
      return;
    }

    setIsOptimizingAll(true);
    setIsSavingRouteOrder(true);
    showFeedbackToast(`🚀 Iniciando optimización masiva en Docker para ${activeDriversForRoute.length} choferes...`);

    let successCount = 0;
    let failCount = 0;

    try {
      for (let dIdx = 0; dIdx < activeDriversForRoute.length; dIdx++) {
        const driverName = activeDriversForRoute[dIdx];
        showFeedbackToast(`⚡ [${dIdx + 1}/${activeDriversForRoute.length}] Optimizando ruta en Docker para ${driverName}...`);

        // 1. Get driver stops from parsedClients
        const driverStops = parsedClients.filter(c => 
          c.routeType === selectedRoute && 
          c.isActive && 
          c.driver.trim().toUpperCase() === driverName
        );

        const sortedStops = [...driverStops].sort((a, b) => {
          const orderA = a.routeOrder !== undefined ? a.routeOrder : 9999;
          const orderB = b.routeOrder !== undefined ? b.routeOrder : 9999;
          return orderA - orderB;
        });

        if (sortedStops.length === 0) {
          continue;
        }

        // 2. Separate valid & invalid stops
        const validStops = sortedStops.filter(
          s => s.lat && s.lng && !isNaN(s.lat) && !isNaN(s.lng) && s.lat !== 0 && s.lng !== 0
        );
        const invalidStops = sortedStops.filter(
          s => !s.lat || !s.lng || isNaN(s.lat) || isNaN(s.lng) || s.lat === 0 || s.lng === 0
        );

        let newStops = [...sortedStops];

        if (validStops.length > 0) {
          try {
            const points = [
              { lat: selectedOriginCoords.lat, lng: selectedOriginCoords.lng },
              ...validStops.map(s => ({ lat: s.lat, lng: s.lng }))
            ];

            const osrmMatrix = await fetchFullOSRMMatrix(points);
            const compositeCostMatrix = osrmMatrix.durations.map((row, i) =>
              row.map((dur, j) => dur + 0.03 * (osrmMatrix.distances[i]?.[j] ?? 0))
            );

            const { route: optimizedRoute } = solveTSPWithMatrix(
              validStops.map(s => ({
                id: s.id,
                name: s.name,
                lat: s.lat,
                lng: s.lng
              })),
              compositeCostMatrix,
              isClosedRoute
            );

            newStops = [
              ...optimizedRoute.map(r => validStops.find(s => s.id === r.id)).filter(Boolean),
              ...invalidStops
            ];
          } catch (osrmErr: any) {
            console.error(`OSRM optimization failed for ${driverName}:`, osrmErr);
            showFeedbackToast(`❌ Error al optimizar calles reales para ${driverName}.`);
            failCount++;
            await new Promise(r => setTimeout(r, 600));
            continue;
          }
        }

        // 3. Save sequence order in Supabase (batch upsert instead of sequential N+1)
        showFeedbackToast(`💾 [${dIdx + 1}/${activeDriversForRoute.length}] Guardando secuencia de ${driverName}...`);
        const sequenceBatch: Business[] = [];
        for (let index = 0; index < newStops.length; index++) {
          const stop = newStops[index];
          const biz = dbClients.find(c => c.id === stop.id);
          if (!biz) continue;

          const currentConfig = parseClientProfile(biz);
          currentConfig.routeOrder = index + 1;
          const updatedEmail = JSON.stringify(currentConfig);

          sequenceBatch.push(applyProfileToBusiness(biz, updatedEmail));
        }

        if (sequenceBatch.length > 0) {
          const seqSaved = await updateBusinessesBatch(sequenceBatch);
          if (!seqSaved) {
            throw new Error(`No se pudo guardar la secuencia de ${driverName} en Supabase.`);
          }
        }

        // 4. Distribute sequence to driver's Google Sheet
        showFeedbackToast(`🚀 [${dIdx + 1}/${activeDriversForRoute.length}] Actualizando hoja de ${driverName}...`);
        
        const matchedDriverObj = systemDrivers.find(d => 
          d.name.trim().toUpperCase() === driverName
        );

        const sheetUrl = selectedRoute === 'Matutina' 
          ? matchedDriverObj?.morningSheetUrl 
          : matchedDriverObj?.eveningSheetUrl;

        const sheetId = extractSheetId(sheetUrl);

        if (sheetId) {
          const clientsForDistribution = newStops.map((c, index) => {
            const prof = parseClientProfile(c.email);
            const aCode = (c.accessCode || prof.accessCode || '').trim();
            const aQr = (c.accessQr || prof.accessQr || '').trim();
            const bExcl = c.exclusions && c.exclusions !== 'Ninguna' ? c.exclusions : '';
            const combExcl = aCode
              ? (bExcl ? `${bExcl} | 🔑 Acceso: ${aCode}` : `🔑 Acceso: ${aCode}`)
              : (bExcl || 'Ninguna');

            return {
              orden: index + 1,
              name: c.name,
              phone: c.phone || '',
              address: c.location || '',
              locationLink: c.locationLink || '',
              coords: c.lat && c.lng ? `${c.lat}, ${c.lng}` : '',
              planType: c.planType || 'HEALTHY',
              tiempos: c.tiempos || 1,
              exclusions: combExcl,
              bags: c.bags || calculateBagsForClient(c.email, c.name) || 1,
              accessCode: aCode,
              accessQr: aQr
            };
          });

          const distSuccess = await distributeRoutesToGoogleSheets(selectedRoute, [{
            driverName: driverName,
            sheetId,
            clients: clientsForDistribution
          }]);

          if (distSuccess) {
            try {
              const telemetryData = {
                route_date: getOperationalDateMexico(),
                route_type: selectedRoute,
                clients_data: clientsForDistribution.map((c, idx) => ({
                  id: newStops[idx].id,
                  name: c.name,
                  lat: newStops[idx].lat,
                  lng: newStops[idx].lng,
                  driver: driverName,
                  planType: c.planType,
                  tiempos: c.tiempos,
                  bags: c.bags,
                  routeOrder: c.orden,
                  exclusions: c.exclusions,
                  siglas: newStops[idx].siglas
                }))
              };
              await saveRouteDistributionTelemetry(telemetryData);
            } catch (telemetryErr) {
              console.error('[ClientManager] Error saving individual telemetry snapshot:', telemetryErr);
            }
          }
        }

        if (selectedDriverForOptimize === driverName) {
          setLocalOptimizeStops(newStops);
        }

        successCount++;

        // Margen de tiempo entre optimizaciones/distribuciones
        await new Promise(r => setTimeout(r, 600));
      }

      await fetchClientsAndDrivers(true);

      if (failCount === 0) {
        showFeedbackToast(`✅ ¡Proceso completado! Se optimizaron en Docker y distribuyeron ${successCount} rutas con éxito.`);
      } else {
        showFeedbackToast(`⚠️ Finalizado: ${successCount} rutas distribuidas, ${failCount} fallaron.`);
      }
    } catch (err: any) {
      console.error("Error in batch optimization & distribution:", err);
      showFeedbackToast(`❌ Ocurrió un error durante la optimización masiva.`);
    } finally {
      setIsOptimizingAll(false);
      setIsSavingRouteOrder(false);
    }
  };


  const handleMoveStop = (index: number, direction: 'up' | 'down') => {
    if (direction === 'up' && index === 0) return;
    if (direction === 'down' && index === localOptimizeStops.length - 1) return;
    
    const targetIndex = direction === 'up' ? index - 1 : index + 1;
    const newStops = [...localOptimizeStops];
    
    // Swap elements
    const temp = newStops[index];
    newStops[index] = newStops[targetIndex];
    newStops[targetIndex] = temp;
    
    setLocalOptimizeStops(newStops);
  };

  const handleSaveRouteOrder = async () => {
    setIsSavingRouteOrder(true);
    try {
      showFeedbackToast(`💾 Guardando orden de entrega en Supabase...`);
      
      const businessesToUpdate: Business[] = [];
      for (let index = 0; index < localOptimizeStops.length; index++) {
        const stop = localOptimizeStops[index];
        const biz = dbClients.find(c => c.id === stop.id);
        if (!biz) continue;
        
        const currentConfig = parseClientProfile(biz);
        currentConfig.routeOrder = index + 1; // 1-indexed
        const updatedEmail = JSON.stringify(currentConfig);
        
        businessesToUpdate.push(applyProfileToBusiness(biz, updatedEmail));
      }

      if (businessesToUpdate.length > 0) {
        const success = await updateBusinessesBatch(businessesToUpdate);
        if (!success) {
          throw new Error(`Error al actualizar el orden de los ${businessesToUpdate.length} clientes en lote.`);
        }
      }
      
      // Refresh local store
      await fetchClientsAndDrivers(true);
      
      // Automatically distribute sheet for this driver
      showFeedbackToast(`🚀 Actualizando hoja de cálculo de ${selectedDriverForOptimize}...`);
      
      const matchedDriverObj = systemDrivers.find(d => 
        d.name.trim().toUpperCase() === selectedDriverForOptimize
      );

      const sheetUrl = selectedRoute === 'Matutina' 
        ? matchedDriverObj?.morningSheetUrl 
        : matchedDriverObj?.eveningSheetUrl;

      const sheetId = extractSheetId(sheetUrl);

      if (sheetId) {
        // Map stops in localOptimizeStops to clients for distribution
        const clientsForDistribution = localOptimizeStops.map((c, index) => {
          const prof = parseClientProfile(c.email);
          const aCode = (c.accessCode || prof.accessCode || '').trim();
          const aQr = (c.accessQr || prof.accessQr || '').trim();
          const bExcl = c.exclusions && c.exclusions !== 'Ninguna' ? c.exclusions : '';
          const combExcl = aCode
            ? (bExcl ? `${bExcl} | 🔑 Acceso: ${aCode}` : `🔑 Acceso: ${aCode}`)
            : (bExcl || 'Ninguna');

          return {
            orden: index + 1,
            name: c.name,
            phone: c.phone || '',
            address: c.location || '',
            locationLink: c.locationLink || '',
            coords: c.lat && c.lng ? `${c.lat}, ${c.lng}` : '',
            planType: c.planType || 'HEALTHY',
            tiempos: c.tiempos || 1,
            exclusions: combExcl,
            bags: c.bags || calculateBagsForClient(c.email, c.name) || 1,
            accessCode: aCode,
            accessQr: aQr
          };
        });

        const distSuccess = await distributeRoutesToGoogleSheets(selectedRoute, [{
          driverName: selectedDriverForOptimize,
          sheetId,
          clients: clientsForDistribution
        }]);

        if (distSuccess) {
          // Also save telemetry for this specific driver update
          try {
            const telemetryData = {
              route_date: getOperationalDateMexico(),
              route_type: selectedRoute,
              clients_data: clientsForDistribution.map((c, idx) => ({
                id: localOptimizeStops[idx].id,
                name: c.name,
                lat: localOptimizeStops[idx].lat,
                lng: localOptimizeStops[idx].lng,
                driver: selectedDriverForOptimize,
                planType: c.planType,
                tiempos: c.tiempos,
                bags: c.bags,
                routeOrder: c.orden,
                exclusions: c.exclusions,
                siglas: localOptimizeStops[idx].siglas
              }))
            };
            await saveRouteDistributionTelemetry(telemetryData);
          } catch (telemetryErr) {
            console.error('[ClientManager] Error saving individual telemetry snapshot:', telemetryErr);
          }

          showFeedbackToast(`✅ Secuencia guardada y hoja de ${selectedDriverForOptimize} actualizada con éxito!`);
        } else {
          showFeedbackToast(`⚠ Secuencia guardada en BD, pero falló la actualización de la hoja.`);
        }
      } else {
        showFeedbackToast(`✅ Secuencia guardada en BD (Chofer sin hoja configurada).`);
      }
    } catch (err) {
      console.error("Error saving optimized route order:", err);
      showFeedbackToast(`❌ Error al guardar la secuencia de ruta.`);
    } finally {
      setIsSavingRouteOrder(false);
    }
  };

  const getGoogleMapsRouteUrl = () => {
    if (localOptimizeStops.length === 0) return '';
    
    const originStr = `${selectedOriginCoords.lat},${selectedOriginCoords.lng}`;
    
    let destStr = '';
    let waypointsStr = '';
    
    if (isClosedRoute) {
      destStr = originStr;
      waypointsStr = localOptimizeStops.map(s => `${s.lat},${s.lng}`).join('|');
    } else {
      const lastStop = localOptimizeStops[localOptimizeStops.length - 1];
      destStr = `${lastStop.lat},${lastStop.lng}`;
      
      const waypoints = localOptimizeStops.slice(0, -1);
      waypointsStr = waypoints.map(s => `${s.lat},${s.lng}`).join('|');
    }
    
    const baseUrl = 'https://www.google.com/maps/dir/?api=1';
    return `${baseUrl}&origin=${encodeURIComponent(originStr)}&destination=${encodeURIComponent(destStr)}${waypointsStr ? `&waypoints=${encodeURIComponent(waypointsStr)}` : ''}`;
  };

  const refreshData = async () => {
    setLoading(true);
    try {
      await fetchClientsAndDrivers(true);
    } catch (e) {
      console.error("Error fetching clients and drivers:", e);
    } finally {
      setLoading(false);
    }
  };

  const updateClientConfig = async (bizId: string, updates: Partial<any>) => {
    setSavingClientId(bizId);
    try {
      const biz = dbClients.find(c => c.id === bizId);
      if (!biz) return;

      const updatedEmail = serializeClientProfile(biz.email, updates);

      // Save atomically using the Zustand store (optimistic update and automatic sync!)
      await updateClientInStore(applyProfileToBusiness(biz, updatedEmail));
    } catch (err) {
      console.error("Error updating client config:", err);
    } finally {
      setSavingClientId(null);
    }
  };

  const handleInlinePlanOrSiglasUpdate = async (
    biz: any,
    planIndex: number,
    changes: { planType?: string; siglas?: string }
  ) => {
    setSavingClientId(biz.id);
    try {
      const currentPlans = getNormalizedClientPlans(biz.email, biz.name);
      const updatedPlans = currentPlans.map((item, idx) => {
        if (idx !== planIndex) return item;
        const nextPlanType = changes.planType !== undefined ? changes.planType.toUpperCase() : item.planType;
        const nextSiglas = changes.siglas !== undefined ? normalizeSiglas(changes.siglas) : item.siglas;
        const sigConfig = getSiglasConfig(nextSiglas);
        return {
          ...item,
          planType: nextPlanType,
          siglas: sigConfig.siglas,
          package: sigConfig.package,
          tiempos: sigConfig.tiempos
        };
      });

      const updatedEmail = serializeClientPlansProfile(biz.email, updatedPlans);
      const updatedBreakdown = calculateBagsBreakdown(updatedEmail, biz.name, currentDayIndex);
      const parsedUpdated = parseClientProfile(updatedEmail);

      const success = await updateClientInStore(applyProfileToBusiness(biz, updatedEmail));

      if (!success) {
        showFeedbackToast('❌ Error al actualizar el plan del cliente en la base de datos.');
        return;
      }

      pushToGoogleSheets((biz.routeType as 'Matutina' | 'Vespertina') || 'Matutina', {
        name: biz.name,
        phone: biz.phone || '',
        address: biz.location || '',
        locationLink: biz.locationLink || '',
        coords: biz.lat && biz.lng ? `${biz.lat}, ${biz.lng}` : '',
        planType: parsedUpdated.planType || 'HEALTHY',
        plansCount: updatedPlans.length,
        exclusions: parsedUpdated.exclusions || 'Ninguna',
        siglas: parsedUpdated.siglas || 'C',
        driver: parsedUpdated.driver === 'SIN ASIGNAR' ? undefined : parsedUpdated.driver,
        isActive: parsedUpdated.isActive !== false,
        bags: updatedBreakdown.activeBags,
        tiempos: updatedBreakdown.totalTiempos
      });

      showFeedbackToast(
        `✅ ${biz.name}: ${parsedUpdated.planType} • ${parsedUpdated.siglas} (${updatedBreakdown.activeBags} ${updatedBreakdown.activeBags === 1 ? 'bolsa' : 'bolsas'})`
      );
    } catch (err) {
      console.error('Error updating inline plan/siglas:', err);
      showFeedbackToast('❌ Error al actualizar el plan o tiempos.');
    } finally {
      setSavingClientId(null);
    }
  };

  const toggleAllClients = async (active: boolean) => {
    setLoading(true);
    try {
      const filtered = filteredClients;
      const updatedClients = [...dbClients];

      const batchList: Business[] = [];

      // Update filtered clients
      for (const biz of filtered) {
        let config = {
          planType: '',
          plansCount: 1,
          exclusions: 'Ninguna',
          siglas: 'C',
          driver: 'SIN ASIGNAR',
          isActive: true
        };

        if (biz.email && biz.email.startsWith('{') && biz.email.endsWith('}')) {
          try {
            config = { ...config, ...JSON.parse(biz.email) };
          } catch (e) {}
        }

        config.isActive = active;
        const updatedEmail = JSON.stringify(config);

        // Find index in main list and update
        const updatedBiz = applyProfileToBusiness(biz, updatedEmail);
        const idx = updatedClients.findIndex(c => c.id === biz.id);
        if (idx !== -1) {
          updatedClients[idx] = updatedBiz;
        }

        batchList.push(updatedBiz);

        // Notify Google Sheet Webhook
        pushToGoogleSheets(biz.routeType as 'Matutina' | 'Vespertina', {
          name: biz.name,
          phone: biz.phone || '',
          address: biz.location || '',
          locationLink: biz.locationLink || '',
          coords: `${biz.lat}, ${biz.lng}`,
          planType: config.planType,
          plansCount: config.plansCount,
          exclusions: config.exclusions,
          siglas: config.siglas,
          driver: config.driver === 'SIN ASIGNAR' ? undefined : config.driver,
          isActive: active,
          bags: calculateBagsForClient(updatedEmail, biz.name, currentDayIndex),
          tiempos: getClientTiempos(updatedEmail, biz.name)
        });
      }

      if (batchList.length > 0) {
        const batchOk = await updateBusinessesBatch(batchList);
        if (!batchOk) {
          throw new Error('Error al guardar el cambio masivo de clientes en Supabase.');
        }
      }

      setDbClients(updatedClients);

      // Toast notification
      showFeedbackToast(`🔄 ¡Se han ${active ? 'activado' : 'desactivado'} ${filtered.length} clientes masivamente!`);
    } catch (e) {
      console.error("Error bulk toggling clients:", e);
      showFeedbackToast('❌ Error al actualizar el estado masivo de clientes en la base de datos.');
    } finally {
      setLoading(false);
    }
  };

  const showFeedbackToast = (message: string) => {
    const existing = document.getElementById('hd-manager-toast');
    if (existing) existing.remove();

    const alertDiv = document.createElement('div');
    alertDiv.id = 'hd-manager-toast';
    alertDiv.className = "fixed bottom-5 right-5 bg-purple-700/95 text-white font-black text-xs py-3 px-6 rounded-2xl shadow-2xl z-50 backdrop-blur-md border border-purple-400/30 transition-all duration-300";
    alertDiv.innerText = message;
    document.body.appendChild(alertDiv);
    setTimeout(() => {
      if (alertDiv.parentNode) alertDiv.remove();
    }, 3500);
  };

  const handleSwitchClientRoute = async (biz: any) => {
    const isCurrentMorning = (biz.routeType || '').toLowerCase() === 'matutina';
    const currentRoute: 'Matutina' | 'Vespertina' = isCurrentMorning ? 'Matutina' : 'Vespertina';
    const targetRoute: 'Matutina' | 'Vespertina' = isCurrentMorning ? 'Vespertina' : 'Matutina';

    const confirmed = window.confirm(
      `¿Deseas cambiar a "${biz.name}" a la Ruta ${targetRoute}?\n\n` +
      `• Se guardará y activará inmediatamente en la base de datos de Ruta ${targetRoute}.\n` +
      `• Se sincronizará en segundo plano con las hojas de cálculo correspondientes.`
    );
    if (!confirmed) return;

    setSavingClientId(biz.id);

    try {
      const currentConfig = parseClientProfile(biz.email);

      // Validar si el chofer actual opera en el nuevo turno; si no, dejar SIN ASIGNAR
      let nextDriver = 'SIN ASIGNAR';
      if (biz.driver && biz.driver !== 'SIN ASIGNAR') {
        const assignedDriver = systemDrivers.find(
          d => d.name.toUpperCase().trim() === (biz.driver || '').toUpperCase().trim()
        );
        const canDriveTarget = assignedDriver
          ? (targetRoute === 'Matutina' ? !!assignedDriver.morningSheetUrl : !!assignedDriver.eveningSheetUrl)
          : false;
        if (canDriveTarget) {
          nextDriver = biz.driver;
        }
      }

      const updatedConfig = {
        ...currentConfig,
        isActive: true,
        routeOrder: 9999,
        driver: nextDriver
      };

      const updatedClientObject: Business = {
        ...biz,
        routeType: targetRoute,
        routeOrder: 9999,
        isActive: true,
        driver: nextDriver,
        email: JSON.stringify(updatedConfig)
      };

      // 1. Guardar de forma atómica e inmediata en Supabase y estado local (Zustand)
      showFeedbackToast(`💾 Transfiriendo a ${biz.name} a Ruta ${targetRoute}...`);
      const success = await updateClientInStore(updatedClientObject);
      if (!success) {
        showFeedbackToast('❌ Error al actualizar el cliente en la base de datos.');
        setSavingClientId(null);
        return;
      }

      showFeedbackToast(`✅ ¡${biz.name} transferido a Ruta ${targetRoute} con éxito!`);

      // 2. Preparar payload completo para Google Sheets
      const clientPayload = {
        name: biz.name,
        phone: biz.phone || '',
        address: biz.location || '',
        locationLink: biz.locationLink || '',
        coords: biz.lat && biz.lng && (biz.lat !== 0 || biz.lng !== 0) ? `${biz.lat}, ${biz.lng}` : '',
        planType: biz.planType || currentConfig.planType || 'HEALTHY',
        plansCount: biz.plansCount || currentConfig.plansCount || 1,
        exclusions: biz.exclusions || currentConfig.exclusions || 'Ninguna',
        siglas: biz.siglas || currentConfig.siglas || 'C',
        driver: nextDriver !== 'SIN ASIGNAR' ? nextDriver : undefined,
        bags: biz.bags || calculateBagsForClient(biz.email, biz.name, currentDayIndex) || 1,
        tiempos: biz.tiempos || getClientTiempos(biz.email, biz.name) || 1
      };

      // 3. Sincronización en paralelo con Google Sheets (no bloquea la interfaz ni la base de datos)
      Promise.allSettled([
        pushToGoogleSheets(currentRoute, {
          ...clientPayload,
          isActive: false
        }),
        pushToGoogleSheets(targetRoute, {
          ...clientPayload,
          isActive: true
        })
      ]).then((results) => {
        const failed = results.filter(r => r.status === 'rejected');
        if (failed.length === 0) {
          showFeedbackToast(`📋 Sincronizado en Google Sheets: Ruta ${targetRoute}`);
        } else {
          console.warn('[handleSwitchClientRoute] Advertencia al sincronizar hojas de Google:', results);
        }
      }).catch(err => {
        console.warn('[handleSwitchClientRoute] Error en llamada a hojas de cálculo:', err);
      });

    } catch (err) {
      console.error('Error switching client route:', err);
      showFeedbackToast('❌ Error al cambiar de ruta.');
    } finally {
      setSavingClientId(null);
    }
  };

  const handleConfirmDeleteClient = async () => {
    if (!clientToDelete || isDeletingClient) return;

    const target = clientToDelete;
    const targetRoute: 'Matutina' | 'Vespertina' =
      (target.routeType || selectedRoute) === 'Vespertina' ? 'Vespertina' : 'Matutina';

    setIsDeletingClient(true);
    setSavingClientId(target.id);

    try {
      // 1. Eliminar definitivamente de Supabase y del estado local del sistema web
      const dbResult = await deleteClientInStore(target.id);
      if (!dbResult.success) {
        showFeedbackToast(
          `❌ No se pudo eliminar "${target.name}" de la base de datos: ${dbResult.message || 'Error desconocido'}`
        );
        return;
      }

      // 2. Eliminar definitivamente de la hoja de cálculo de Google Sheets (pestañas activas e inactivas)
      const sheetSynced = await deleteClientFromGoogleSheets(targetRoute, {
        name: target.name,
        address: target.location || '',
        phone: target.phone || ''
      });

      setClientToDelete(null);

      if (sheetSynced) {
        showFeedbackToast(
          `🗑️ "${target.name}" eliminado definitivamente del sistema, base de datos y hoja de cálculo (${targetRoute}).`
        );
      } else {
        showFeedbackToast(
          `⚠️ "${target.name}" eliminado del sistema y base de datos, pero falló la sincronización con la hoja de cálculo.`
        );
      }
    } catch (err: any) {
      console.error('[ClientManager] Error deleting client:', err);
      showFeedbackToast(`❌ Error inesperado al eliminar "${target.name}".`);
    } finally {
      setIsDeletingClient(false);
      setSavingClientId(null);
    }
  };

  const handleDownloadCSV = (routeType: 'Matutina' | 'Vespertina') => {
    // 1. Get all active clients from the specified route
    const activeClients = parsedClients.filter(c => c.isActive && c.routeType === routeType);

    // 2. Sort them by name
    const sortedClients = [...activeClients].sort((a, b) => {
      return (a.name || '').localeCompare(b.name || '');
    });

    // 3. Define headers in Spanish
    const headers = [
      'Nombre del Cliente',
      'Teléfono',
      'Dirección',
      'Enlace de Google Maps',
      'Coordenadas',
      'Chofer Asignado',
      'Plan Alimenticio',
      'Siglas / Tiempos',
      'Platillos al Día (Tiempos)',
      'Exclusiones / Alergias',
      'Bolsas (Ciclo 3 Días - Dom/Lun)',
      'Bolsas (Ciclo 4 Días - Mié/Jue + Sáb/Dom)'
    ];

    // Helper to escape CSV values containing commas or quotes
    const escapeCSVValue = (val: any) => {
      if (val === null || val === undefined) return '';
      let str = String(val).trim();
      if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
        str = '"' + str.replace(/"/g, '""') + '"';
      }
      return str;
    };

    // 4. Generate CSV content
    const csvRows = [headers.join(',')];

    sortedClients.forEach(biz => {
      const breakdown = biz.bagsBreakdown || calculateBagsBreakdown(biz.email, biz.name, currentDayIndex);

      const row = [
        biz.name,
        biz.phone || 'SIN TELÉFONO',
        biz.location || 'SIN DIRECCIÓN',
        biz.locationLink || '',
        biz.lat && biz.lng ? `${biz.lat}, ${biz.lng}` : '',
        biz.driver || 'SIN ASIGNAR',
        biz.planType || 'NINGUNO',
        biz.siglas || 'C',
        breakdown.totalTiempos,
        biz.exclusions || 'Ninguna',
        breakdown.bagsSunMon,
        breakdown.bagsWedSun
      ];

      csvRows.push(row.map(escapeCSVValue).join(','));
    });

    const csvContent = '\uFEFF' + csvRows.join('\n'); // UTF-8 BOM for Excel compatibility
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    
    const today = new Date();
    const dateStr = today.toISOString().split('T')[0];
    link.setAttribute('download', `clientes_activos_ruta_${routeType.toLowerCase()}_healthy_dreams_${dateStr}.csv`);
    
    link.style.visibility = 'hidden';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const handleGoogleSheetsSync = async () => {
    setIsSyncingSheets(true);
    try {
      showFeedbackToast(`📥 Descargando datos de Excel para Ruta ${selectedRoute}...`);
      
      const sheetClients = await fetchClientsFromGoogleSheet(selectedRoute);
      if (sheetClients.length === 0) {
        showFeedbackToast(`⚠ No se obtuvieron registros de la hoja de cálculo.`);
        setIsSyncingSheets(false);
        return;
      }

      showFeedbackToast(`🔍 Analizando ${sheetClients.length} registros y sincronizando...`);

      const latestDbClients = await getBusinesses();
      const activeRouteDbClients = latestDbClients.filter(c => c.routeType === selectedRoute);

      const normalizeName = (name: string): string => {
        if (!name) return '';
        return name.toUpperCase()
          .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
          .replace(/[^\w\s]/gi, '')
          .replace(/\s+/g, ' ')
          .trim();
      };

      const normalizeAddress = (addr: string): string => {
        if (!addr) return '';
        return addr.toUpperCase()
          .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
          .replace(/[^\w\s]/gi, '')
          .replace(/\s+/g, ' ')
          .trim();
      };

      let newCount = 0;
      let updatedCount = 0;
      let failedInserts = 0;
      const batchUpdates: Business[] = [];
      const claimedOtherRouteIds = new Set<string>();

      const driverNames = systemDrivers.map(d => d.name.toUpperCase().trim());

      const buildUpdatedMatchedClient = (
        dbClient: Business,
        sheetClient: typeof sheetClients[number],
        lat: number,
        lng: number,
        finalDriver: string,
        forceRouteType?: 'Matutina' | 'Vespertina'
      ): Business | null => {
        const dbConfig = parseClientProfile(dbClient);

        const subNames = splitClientNames(sheetClient.name || dbClient.name);
        const people = subNames.length > 0 ? subNames : [sheetClient.name || dbClient.name];
        const rawNextPlanType = sheetClient.planType || dbConfig.planType || 'HEALTHY';
        const parsedPlanTypes = parsePlanTypesList(rawNextPlanType);
        const targetPlanTypesPerPerson = people.map((_, idx) => parsedPlanTypes[idx] || parsedPlanTypes[0] || 'HEALTHY');
        const nextPlanType = formatCompactPlanTypes(targetPlanTypesPerPerson);

        const statusChanged = dbConfig.isActive !== sheetClient.isActive;
        const routeChanged = Boolean(forceRouteType && dbClient.routeType !== forceRouteType);
        const phoneChanged = (dbClient.phone || '') !== sheetClient.phone;
        const addressChanged = (dbClient.location || '') !== sheetClient.address;
        const isSheetLinkValid = Boolean(sheetClient.locationLink && sheetClient.locationLink.startsWith('http'));
        const linkChanged = isSheetLinkValid && (dbClient.locationLink || '') !== sheetClient.locationLink;
        const hasSheetCoords = lat !== 0 || lng !== 0;
        const coordsChanged = hasSheetCoords && (Math.abs(dbClient.lat - lat) > 0.0001 || Math.abs(dbClient.lng - lng) > 0.0001);
        const driverChanged = dbConfig.driver !== finalDriver;
        const existingPlansCorrupted = Array.isArray(dbConfig.plans) && dbConfig.plans.some(p => (p.planType || '').includes(' + '));
        const planChanged = (Boolean(sheetClient.planType) && dbConfig.planType !== nextPlanType) || existingPlansCorrupted;
        const tiemposChanged = dbConfig.tiempos !== sheetClient.tiempos;
        const exclusionsChanged = dbConfig.exclusions !== sheetClient.exclusions;
        const bagsChanged = dbConfig.plansCount !== sheetClient.bags;

        if (!(statusChanged || routeChanged || phoneChanged || addressChanged || linkChanged || coordsChanged || driverChanged || planChanged || tiemposChanged || exclusionsChanged || bagsChanged)) {
          return null;
        }

        dbConfig.isActive = sheetClient.isActive;
        dbConfig.driver = finalDriver;
        dbConfig.planType = nextPlanType;
        dbConfig.tiempos = sheetClient.tiempos || dbConfig.tiempos;
        dbConfig.exclusions = sheetClient.exclusions !== undefined ? sheetClient.exclusions : dbConfig.exclusions;
        dbConfig.plansCount = sheetClient.bags !== undefined ? sheetClient.bags : dbConfig.plansCount;

        if (planChanged || tiemposChanged || routeChanged) {
          const perPersonTiempos = Math.max(1, Math.round((sheetClient.tiempos || people.length) / people.length));
          const normalizedPlans: PlanItem[] = people.map((subName, idx) => {
            const personPlan = targetPlanTypesPerPerson[idx] || 'HEALTHY';
            const defaultSiglas = PACKAGE_SIGLAS[personPlan] || (perPersonTiempos === 3 ? 'D+C+C' : perPersonTiempos === 2 ? 'C+C' : 'C');
            const sigConfig = getSiglasConfig(defaultSiglas);
            return {
              id: `plan-${idx + 1}`,
              clientName: subName,
              planType: personPlan,
              package: sigConfig.package,
              siglas: sigConfig.siglas,
              tiempos: sigConfig.tiempos
            };
          });
          dbConfig.planType = formatCompactPlanTypes(normalizedPlans.map(p => p.planType));
          dbConfig.siglas = normalizedPlans.map(p => p.siglas).join(' + ');
          dbConfig.package = normalizedPlans.map(p => p.package).join(' + ');
          dbConfig.plansCount = normalizedPlans.length;
          dbConfig.tiempos = normalizedPlans.reduce((sum, p) => sum + p.tiempos, 0);
          dbConfig.plans = normalizedPlans;
        }

        const updatedEmail = JSON.stringify(dbConfig);

        return applyProfileToBusiness(dbClient, updatedEmail, {
          routeType: forceRouteType || dbClient.routeType,
          phone: sheetClient.phone || dbClient.phone,
          location: sheetClient.address || dbClient.location,
          locationLink: isSheetLinkValid ? sheetClient.locationLink : dbClient.locationLink,
          lat: hasSheetCoords ? lat : dbClient.lat,
          lng: hasSheetCoords ? lng : dbClient.lng
        });
      };

      for (const sheetClient of sheetClients) {
        const normalizedSheetName = normalizeName(sheetClient.name);
        const normalizedSheetAddress = normalizeAddress(sheetClient.address);
        
        // Robust composite match: First try exact Name + Address
        const matchedDbClient = activeRouteDbClients.find(c => {
          const cName = normalizeName(c.name);
          if (cName !== normalizedSheetName) return false;
          const cAddr = normalizeAddress(c.location || '');
          if (!normalizedSheetAddress || !cAddr) return true;
          return cAddr === normalizedSheetAddress || cAddr.includes(normalizedSheetAddress) || normalizedSheetAddress.includes(cAddr);
        }) || (
          // Fallback: match by name only if exactly 1 client has that name
          activeRouteDbClients.filter(c => normalizeName(c.name) === normalizedSheetName).length === 1
            ? activeRouteDbClients.find(c => normalizeName(c.name) === normalizedSheetName)
            : undefined
        );

        const { lat, lng } = parseCoordinates(sheetClient.coords);

        let finalDriver = 'SIN ASIGNAR';
        const sheetDriverUpper = sheetClient.driver.trim().toUpperCase();
        if (sheetDriverUpper) {
          const matchedDriver = driverNames.find(d => d === sheetDriverUpper || d.includes(sheetDriverUpper) || sheetDriverUpper.includes(d));
          if (matchedDriver) {
            finalDriver = matchedDriver;
          }
        }

        if (matchedDbClient) {
          const updatedObj = buildUpdatedMatchedClient(matchedDbClient, sheetClient, lat, lng, finalDriver);
          if (updatedObj) {
            batchUpdates.push(updatedObj);
            updatedCount++;
          }
        } else {
          // Si el cliente no está en la ruta seleccionada, verificar si existe en otra ruta o sin ruta asignada
          const existsInAnyRoute = latestDbClients.find(c => {
            if (claimedOtherRouteIds.has(c.id)) return false;
            const cName = normalizeName(c.name);
            if (cName !== normalizedSheetName) return false;
            const cAddr = normalizeAddress(c.location || '');
            if (!normalizedSheetAddress || !cAddr) return true;
            return cAddr === normalizedSheetAddress || cAddr.includes(normalizedSheetAddress) || normalizedSheetAddress.includes(cAddr);
          });

          if (existsInAnyRoute) {
            // Para registros inactivos, evitar duplicar clientes que pertenecen a la otra ruta
            if (!sheetClient.isActive) {
              console.log(`[GoogleSheetsSync] Cliente inactivo "${sheetClient.name}" ya existe en la BD en Ruta ${existsInAnyRoute.routeType}. Omitiendo duplicado.`);
              continue;
            }

            // Si está en la pestaña ACTIVA de la ruta seleccionada y el registro existente no tiene ruta o está inactivo,
            // transferirlo y reactivarlo en la ruta seleccionada en lugar de omitirlo.
            const otherConfig = parseClientProfile(existsInAnyRoute);
            if (!existsInAnyRoute.routeType || otherConfig.isActive === false) {
              const transferred = buildUpdatedMatchedClient(existsInAnyRoute, sheetClient, lat, lng, finalDriver, selectedRoute);
              if (transferred) {
                batchUpdates.push(transferred);
                claimedOtherRouteIds.add(existsInAnyRoute.id);
                updatedCount++;
              }
              continue;
            }
            // Si está activo en la otra ruta, crear el registro independiente para la ruta actual para no perderlo aquí.
          }

          const subNames = splitClientNames(sheetClient.name);
          const people = subNames.length > 0 ? subNames : [sheetClient.name];
          const parsedPlanTypes = parsePlanTypesList(sheetClient.planType || 'HEALTHY');
          const perPersonTiempos = Math.max(1, Math.round((sheetClient.tiempos || people.length) / people.length));
          const initialPlans: PlanItem[] = people.map((subName, idx) => {
            const personPlan = parsedPlanTypes[idx] || parsedPlanTypes[0] || 'HEALTHY';
            const defaultSiglas = PACKAGE_SIGLAS[personPlan] || (perPersonTiempos === 3 ? 'D+C+C' : perPersonTiempos === 2 ? 'C+C' : 'C');
            const sigConfig = getSiglasConfig(defaultSiglas);
            return {
              id: `plan-${idx + 1}`,
              clientName: subName,
              planType: personPlan,
              package: sigConfig.package,
              siglas: sigConfig.siglas,
              tiempos: sigConfig.tiempos
            };
          });
          
          const newConfig = {
            planType: formatCompactPlanTypes(initialPlans.map(p => p.planType)),
            plansCount: initialPlans.length,
            exclusions: sheetClient.exclusions || 'Ninguna',
            siglas: initialPlans.map(p => p.siglas).join(' + '),
            driver: finalDriver,
            isActive: sheetClient.isActive,
            extraDishes: 0,
            tiempos: initialPlans.reduce((sum, p) => sum + p.tiempos, 0),
            package: initialPlans.map(p => p.package).join(' + '),
            plans: initialPlans
          };

          const newEmail = JSON.stringify(newConfig);

          try {
            await addBusiness({
              name: sheetClient.name,
              type: 'Other',
              location: sheetClient.address,
              lat: lat,
              lng: lng,
              phone: sheetClient.phone,
              email: newEmail,
              rfc: '',
              routeType: selectedRoute,
              locationLink: sheetClient.locationLink,
              ...newConfig
            });
            newCount++;
          } catch (insertErr) {
            failedInserts++;
            console.error(`[GoogleSheetsSync] Error inserting "${sheetClient.name}":`, insertErr);
          }
        }
      }

      // Execute batch updates for modified clients
      if (batchUpdates.length > 0) {
        const batchSaved = await updateBusinessesBatch(batchUpdates);
        if (!batchSaved) {
          throw new Error('Error al guardar las actualizaciones de clientes en Supabase.');
        }
      }

      // DESACTIVACIÓN AUTORITATIVA: Desactivar clientes de Supabase que ya no figuran activos en Excel
      // Salvaguarda: solo desactivar si la pestaña activa trajo al menos 1 cliente activo válido
      const sheetActiveKeysStrict = new Set(
        sheetClients
          .filter(sc => sc.isActive)
          .map(sc => `${normalizeName(sc.name)}|||${normalizeAddress(sc.address)}`)
      );

      let autoritativeDeactivated = 0;

      if (sheetActiveKeysStrict.size > 0) {
        const latestBusinesses = await getBusinesses();
        const activeRouteDbClientsCurrent = latestBusinesses.filter(c => c.routeType === selectedRoute);
        const deactivationBatch: Business[] = [];

        for (const dbc of activeRouteDbClientsCurrent) {
          const dbConfig = parseClientProfile(dbc);
          const isActiveInDb = dbConfig.isActive !== false;

          if (isActiveInDb) {
            // If the record was entered manually, do not deactivate it because it's not in Excel
            if (dbConfig.isManual) {
              continue;
            }

            const dbKey = `${normalizeName(dbc.name)}|||${normalizeAddress(dbc.location || '')}`;
            const dbName = normalizeName(dbc.name);

            const hasExactActive = sheetActiveKeysStrict.has(dbKey);
            const hasAnyActiveWithName = Array.from(sheetActiveKeysStrict).some(k => k.startsWith(`${dbName}|||`));

            if (!hasExactActive && !hasAnyActiveWithName) {
              dbConfig.isActive = false;
              deactivationBatch.push(applyProfileToBusiness(dbc, JSON.stringify(dbConfig)));
              autoritativeDeactivated++;
            }
          }
        }

        if (deactivationBatch.length > 0) {
          const deactSaved = await updateBusinessesBatch(deactivationBatch);
          if (!deactSaved) {
            throw new Error('Error al desactivar en Supabase los clientes dados de baja en Excel.');
          }
        }
      } else {
        console.warn('[ClientManager] La pestaña activa de Google Sheets devolvió 0 clientes activos; se omitió la desactivación masiva por seguridad.');
      }

      await fetchClientsAndDrivers(true);
      
      let toastMsg = `✅ ¡Sincronización exitosa! +${newCount} nuevos, *${updatedCount} actualizados.`;
      if (autoritativeDeactivated > 0) {
        toastMsg += ` Se desactivaron ${autoritativeDeactivated} clientes removidos de Excel.`;
      }
      if (failedInserts > 0) {
        toastMsg += ` (⚠ ${failedInserts} no pudieron insertarse; revisa la consola).`;
      }
      showFeedbackToast(toastMsg);
    } catch (e: any) {
      console.error('[ClientManager] Error syncing from Google Sheets:', e);
      showFeedbackToast(`❌ ${e?.message || 'Error al sincronizar datos con Google Sheets.'}`);
    } finally {
      setIsSyncingSheets(false);
    }
  };

  // Helper function to extract Google Sheet ID from URL
  const extractSheetId = (url: string | null | undefined): string | null => {
    if (!url) return null;
    const match = url.match(/\/d\/([a-zA-Z0-9-_]+)/);
    return match ? match[1] : null;
  };

  const handleDistributeSheets = async () => {
    setIsDistributing(true);
    try {
      showFeedbackToast(`🌌 Iniciando distribución de hojas de choferes (${selectedRoute})...`);
      
      // 1. Filter active clients for active route and active status
      const activeClientsForRoute = parsedClients.filter(c => 
        c.routeType === selectedRoute && 
        c.isActive
      );

      if (activeClientsForRoute.length === 0) {
        showFeedbackToast(`⚠ No hay clientes activos en la ruta ${selectedRoute} para distribuir.`);
        setIsDistributing(false);
        return;
      }

      // Sort active clients by routeOrder so they are distributed in the optimized order
      const sortedActiveClients = [...activeClientsForRoute].sort((a, b) => {
        const orderA = a.routeOrder !== undefined ? a.routeOrder : 9999;
        const orderB = b.routeOrder !== undefined ? b.routeOrder : 9999;
        return orderA - orderB;
      });

      // 2. Group clients by driver
      const groupedByDriver: { [driverName: string]: any[] } = {};
      sortedActiveClients.forEach(c => {
        const driverName = c.driver.trim().toUpperCase() || 'SIN ASIGNAR';
        if (!groupedByDriver[driverName]) {
          groupedByDriver[driverName] = [];
        }
        groupedByDriver[driverName].push(c);
      });

      // 3. Match drivers with their database profiles to get sheetId
      const distributions: Array<any> = [];
      let unconfiguredDrivers: string[] = [];

      for (const [driverName, clientsList] of Object.entries(groupedByDriver)) {
        if (driverName === 'SIN ASIGNAR') {
          console.warn(`[Distribute] Skipping ${clientsList.length} clients with no driver assigned.`);
          continue;
        }

        // Find matching driver in database list
        const matchedDriverObj = systemDrivers.find(d => 
          d.name.trim().toUpperCase() === driverName
        );

        const sheetUrl = selectedRoute === 'Matutina' 
          ? matchedDriverObj?.morningSheetUrl 
          : matchedDriverObj?.eveningSheetUrl;

        const sheetId = extractSheetId(sheetUrl);

        if (!sheetId) {
          unconfiguredDrivers.push(driverName);
          continue;
        }

        distributions.push({
          driverName,
          sheetId,
          clients: clientsList.map((c, index) => {
            const prof = parseClientProfile(c.email);
            const aCode = (c.accessCode || prof.accessCode || '').trim();
            const aQr = (c.accessQr || prof.accessQr || '').trim();
            const bExcl = c.exclusions && c.exclusions !== 'Ninguna' ? c.exclusions : '';
            const combExcl = aCode
              ? (bExcl ? `${bExcl} | 🔑 Acceso: ${aCode}` : `🔑 Acceso: ${aCode}`)
              : (bExcl || 'Ninguna');

            return {
              orden: index + 1,
              name: c.name,
              phone: c.phone || '',
              address: c.location || '',
              locationLink: c.locationLink || '',
              coords: c.lat && c.lng ? `${c.lat}, ${c.lng}` : '',
              planType: c.planType || 'HEALTHY',
              tiempos: c.tiempos || 1,
              exclusions: combExcl,
              bags: c.bags || calculateBagsForClient(c.email, c.name, currentDayIndex) || 1,
              accessCode: aCode,
              accessQr: aQr
            };
          })
        });
      }

      if (distributions.length === 0) {
        showFeedbackToast(`⚠ Ninguno de los choferes tiene su hoja de cálculo configurada.`);
        setIsDistributing(false);
        return;
      }

      showFeedbackToast(`🚀 Enviando datos de reparto a las hojas de ${distributions.length} choferes...`);
      
      const success = await distributeRoutesToGoogleSheets(selectedRoute, distributions, {
        syncMasterDrivers: true,
        masterDriverAssignments: sortedActiveClients
          .filter(c => c.driver && c.driver !== 'SIN ASIGNAR')
          .map(c => ({
            name: c.name,
            driver: c.driver.trim().toUpperCase(),
            routeOrder: c.routeOrder
          }))
      });

      if (success) {
        // Save telemetry snapshot of client distribution
        try {
          const telemetryData = {
            route_date: getOperationalDateMexico(),
            route_type: selectedRoute,
            clients_data: activeClientsForRoute.map(c => ({
              id: c.id,
              name: c.name,
              lat: c.lat,
              lng: c.lng,
              driver: c.driver,
              planType: c.planType,
              tiempos: c.tiempos,
              bags: c.bags || calculateBagsForClient(c.email, c.name, currentDayIndex) || 1,
              routeOrder: c.routeOrder,
              exclusions: c.exclusions,
              siglas: c.siglas
            }))
          };
          await saveRouteDistributionTelemetry(telemetryData);
          console.log('[ClientManager] Telemetry snapshot saved successfully.');
        } catch (telemetryErr) {
          console.error('[ClientManager] Error saving telemetry snapshot:', telemetryErr);
        }

        let feedbackMsg = `✅ ¡Hojas distribuidas con éxito! Actualizadas hojas de ${distributions.length} choferes.`;
        if (unconfiguredDrivers.length > 0) {
          feedbackMsg += ` (Ignorados: ${unconfiguredDrivers.join(', ')} por falta de hoja).`;
        }
        showFeedbackToast(feedbackMsg);
      } else {
        showFeedbackToast(`❌ Error al conectar con Google Sheets para la distribución.`);
      }
    } catch (err) {
      console.error("Error distributing sheets:", err);
      showFeedbackToast(`❌ Excepción al distribuir hojas de repartidores.`);
    } finally {
      setIsDistributing(false);
    }
  };

  /**
   * Persists an optimized VRP/AI route distribution into Supabase (with rollback backup),
   * optionally distributes every driver's Google Sheet + Master Sheet in one atomic batch,
   * and saves one clean operational telemetry snapshot.
   */
  const applySuggestionToSystem = async (
    suggestion: AISuggestionResult,
    options: { distributeSheets: boolean }
  ): Promise<{ updatedCount: number; distributedDrivers: number; unconfiguredDrivers: string[] }> => {
    const rawBusinesses = await getBusinesses();
    const rawById = new Map<string, Business>(rawBusinesses.map((b: Business) => [b.id, b]));

    const backupSnapshots: Business[] = [];
    const aiBatchUpdates: Business[] = [];
    let updatedCount = 0;

    for (const dr of suggestion.driverRoutes) {
      for (let i = 0; i < dr.clients.length; i++) {
        const client = dr.clients[i];
        const matchDb = rawById.get(client.id);
        if (matchDb) {
          backupSnapshots.push({ ...matchDb });
          const updatedEmail = serializeClientProfile(matchDb.email, {
            driver: dr.driverName,
            routeOrder: i + 1,
            [selectedRoute]: {
              driver: dr.driverName,
              routeOrder: i + 1
            }
          });
          aiBatchUpdates.push(applyProfileToBusiness(matchDb, updatedEmail));
          updatedCount++;
        }
      }
    }

    if (backupSnapshots.length > 0) {
      setLastDistributionBackup({
        routeType: selectedRoute,
        snapshots: backupSnapshots
      });
    }

    if (aiBatchUpdates.length > 0) {
      const batchOk = await updateBusinessesBatch(aiBatchUpdates);
      if (!batchOk) {
        throw new Error('Error al guardar la distribución optimizada en Supabase.');
      }
    }

    let distributedDrivers = 0;
    const unconfiguredDrivers: string[] = [];

    if (options.distributeSheets) {
      const distributions: Array<any> = [];
      const masterDriverAssignments: Array<{ name: string; driver: string; routeOrder: number }> = [];

      for (const dr of suggestion.driverRoutes) {
        dr.clients.forEach((c: any, idx: number) => {
          masterDriverAssignments.push({
            name: c.name,
            driver: dr.driverName,
            routeOrder: idx + 1
          });
        });

        if (dr.clients.length === 0) continue;

        const matchedDriverObj = systemDrivers.find(
          d => d.name.trim().toUpperCase() === dr.driverName.trim().toUpperCase()
        );
        const sheetUrl =
          selectedRoute === 'Matutina'
            ? matchedDriverObj?.morningSheetUrl
            : matchedDriverObj?.eveningSheetUrl;
        const sheetId = extractSheetId(sheetUrl);

        if (!sheetId) {
          unconfiguredDrivers.push(dr.driverName);
          continue;
        }

        distributions.push({
          driverName: dr.driverName,
          sheetId,
          clients: dr.clients.map((c: any, idx: number) => {
            const prof = parseClientProfile(c.email);
            const aCode = (c.accessCode || prof.accessCode || '').trim();
            const aQr = (c.accessQr || prof.accessQr || '').trim();
            const bExcl = c.exclusions && c.exclusions !== 'Ninguna' ? c.exclusions : '';
            const combExcl = aCode
              ? bExcl
                ? `${bExcl} | 🔑 Acceso: ${aCode}`
                : `🔑 Acceso: ${aCode}`
              : bExcl || 'Ninguna';

            return {
              orden: idx + 1,
              name: c.name,
              phone: c.phone || '',
              address: c.location || '',
              locationLink: c.locationLink || '',
              coords: c.lat && c.lng ? `${c.lat}, ${c.lng}` : '',
              planType: c.planType || 'HEALTHY',
              tiempos: c.tiempos || 1,
              exclusions: combExcl,
              bags: c.bags || calculateBagsForClient(c.email, c.name, currentDayIndex) || 1,
              accessCode: aCode,
              accessQr: aQr
            };
          })
        });
      }

      if (distributions.length > 0) {
        const distOk = await distributeRoutesToGoogleSheets(selectedRoute, distributions, {
          syncMasterDrivers: true,
          masterDriverAssignments
        });
        if (!distOk) {
          throw new Error('Asignaciones guardadas en BD, pero falló la distribución a Google Sheets.');
        }
        distributedDrivers = distributions.length;
      }
    }

    // Save clean full-route telemetry snapshot using Mexico local operational date
    try {
      const activeForTelemetry = suggestion.driverRoutes.flatMap(dr =>
        dr.clients.map((c: any, idx: number) => ({
          id: c.id,
          name: c.name,
          lat: c.lat,
          lng: c.lng,
          driver: dr.driverName,
          planType: c.planType,
          tiempos: c.tiempos,
          bags: c.bags || calculateBagsForClient(c.email, c.name, currentDayIndex) || 1,
          routeOrder: idx + 1,
          exclusions: c.exclusions,
          siglas: c.siglas
        }))
      );

      await saveRouteDistributionTelemetry({
        route_date: getOperationalDateMexico(),
        route_type: selectedRoute,
        clients_data: activeForTelemetry
      });
    } catch (tErr) {
      console.error('[ClientManager] Telemetry save error on route apply:', tErr);
    }

    await fetchClientsAndDrivers(true);
    return { updatedCount, distributedDrivers, unconfiguredDrivers };
  };

  /**
   * TRUE 1-CLICK AUTOMATED ROUTE DISTRIBUTION:
   * Auto-detects active drivers -> calculates full OSRM real-street asymmetric VRP
   * (streets, crossings, one-way directions, balanced times) -> saves to Supabase ->
   * distributes all driver Google Sheets & syncs Master Sheet -> opens real-street map summary with Undo!
   */
  const handleOneClickAutoDistribute = async () => {
    const activeClients = parsedClients.filter(
      c => c.routeType === selectedRoute && c.isActive
    );

    if (activeClients.length === 0) {
      showFeedbackToast(`⚠ No hay clientes activos en la ruta ${selectedRoute} para repartir.`);
      return;
    }

    const recommendedDrivers = detectRecommendedDrivers({
      clients: activeClients,
      systemDrivers,
      routeType: selectedRoute
    });

    if (recommendedDrivers.length === 0) {
      // Open configurator if no drivers are configured yet
      setAiModalInitialResult(null);
      setAiModalAlreadyApplied(false);
      setIsAiModalOpen(true);
      showFeedbackToast('ℹ Selecciona los repartidores activos para iniciar la distribución automática.');
      return;
    }

    setIsAutoDistributing(true);
    try {
      showFeedbackToast(
        `⚡ [1/3] Calculando calles reales, cruces y sentidos para ${activeClients.length} clientes (${recommendedDrivers.length} choferes)...`
      );

      const driverColors: Record<string, string> = {};
      systemDrivers.forEach(d => {
        if (d.name && d.colorHex) {
          driverColors[d.name.trim().toUpperCase()] = d.colorHex;
        }
      });

      const result = await generateAISmartDistribution({
        clients: activeClients,
        activeDrivers: recommendedDrivers,
        routeType: selectedRoute,
        startLat: selectedOriginCoords.lat,
        startLng: selectedOriginCoords.lng,
        mode: 'balanced',
        endAtStart: isClosedRoute,
        driverColors,
        onProgress: (stage) => {
          showFeedbackToast(`⚡ ${stage}`);
        }
      });

      showFeedbackToast('💾 [2/3] Guardando asignaciones y distribuyendo hojas de reparto...');
      const { updatedCount, distributedDrivers, unconfiguredDrivers } =
        await applySuggestionToSystem(result, { distributeSheets: true });

      const savingsLabel =
        result.comparison.hasBaseline && result.comparison.savedKm > 0
          ? ` • Ahorro: -${result.comparison.savedKm} km`
          : '';
      const uncfgLabel =
        unconfiguredDrivers.length > 0
          ? ` (Sin hoja: ${unconfiguredDrivers.join(', ')})`
          : '';

      showFeedbackToast(
        `✅ ¡Ruta ${selectedRoute} repartida en 1-Click! ${updatedCount} clientes en ${distributedDrivers} hojas • ${result.totalDistanceKm} km reales${savingsLabel}${uncfgLabel}`
      );

      // Open interactive real-street summary modal (already applied, with 1-click Undo & fine-tune)
      setAiModalInitialResult(result);
      setAiModalAlreadyApplied(true);
      setIsAiModalOpen(true);
    } catch (err: any) {
      console.error('[ClientManager] Error in 1-Click Auto-Distribute:', err);
      showFeedbackToast(`❌ ${err?.message || 'Error durante el reparto automático 1-Click.'}`);
    } finally {
      setIsAutoDistributing(false);
    }
  };

  /**
   * Reverts the last automated route distribution back to the previous DB state & Google Sheets.
   */
  const handleUndoLastAutoDistribute = async () => {
    if (!lastDistributionBackup || lastDistributionBackup.snapshots.length === 0) {
      showFeedbackToast('⚠ No hay un respaldo reciente para deshacer.');
      return;
    }

    try {
      showFeedbackToast('↩️ Revirtiendo asignaciones anteriores en Supabase...');
      const ok = await updateBusinessesBatch(lastDistributionBackup.snapshots);
      if (!ok) {
        throw new Error('No se pudieron restaurar las asignaciones previas.');
      }

      // Also restore previous Google Sheets distributions so sheets stay aligned with DB
      const groupedPrev: Record<string, Array<{ biz: Business; prof: ReturnType<typeof parseClientProfile> }>> = {};
      const masterDriverAssignments: Array<{ name: string; driver: string; routeOrder: number }> = [];

      for (const snap of lastDistributionBackup.snapshots) {
        const prof = parseClientProfile(snap);
        const drv = (prof.driver || 'SIN ASIGNAR').trim().toUpperCase();
        if (drv && drv !== 'SIN ASIGNAR') {
          if (!groupedPrev[drv]) groupedPrev[drv] = [];
          groupedPrev[drv].push({ biz: snap, prof });
          masterDriverAssignments.push({
            name: snap.name,
            driver: drv,
            routeOrder: prof.routeOrder ?? 9999
          });
        }
      }

      const prevDistributions: Array<any> = [];
      for (const [drvName, items] of Object.entries(groupedPrev)) {
        items.sort((a, b) => (a.prof.routeOrder ?? 9999) - (b.prof.routeOrder ?? 9999));
        const matchedDriverObj = systemDrivers.find(d => d.name.trim().toUpperCase() === drvName);
        const sheetUrl =
          lastDistributionBackup.routeType === 'Matutina'
            ? matchedDriverObj?.morningSheetUrl
            : matchedDriverObj?.eveningSheetUrl;
        const sheetId = extractSheetId(sheetUrl);
        if (!sheetId) continue;

        prevDistributions.push({
          driverName: drvName,
          sheetId,
          clients: items.map(({ biz, prof }, idx) => {
            const aCode = (biz.accessCode || prof.accessCode || '').trim();
            const aQr = (biz.accessQr || prof.accessQr || '').trim();
            const bExcl = prof.exclusions && prof.exclusions !== 'Ninguna' ? prof.exclusions : '';
            const combExcl = aCode
              ? bExcl
                ? `${bExcl} | 🔑 Acceso: ${aCode}`
                : `🔑 Acceso: ${aCode}`
              : bExcl || 'Ninguna';
            return {
              orden: idx + 1,
              name: biz.name,
              phone: biz.phone || '',
              address: biz.location || '',
              locationLink: biz.locationLink || '',
              coords: biz.lat && biz.lng ? `${biz.lat}, ${biz.lng}` : '',
              planType: prof.planType || 'HEALTHY',
              tiempos: prof.tiempos || 1,
              exclusions: combExcl,
              bags: calculateBagsForClient(biz.email, biz.name, currentDayIndex) || 1,
              accessCode: aCode,
              accessQr: aQr
            };
          })
        });
      }

      if (prevDistributions.length > 0) {
        await distributeRoutesToGoogleSheets(lastDistributionBackup.routeType, prevDistributions, {
          syncMasterDrivers: true,
          masterDriverAssignments
        });
      }

      await fetchClientsAndDrivers(true);
      setLastDistributionBackup(null);
      setAiModalAlreadyApplied(false);
      showFeedbackToast('✅ Distribución anterior restaurada en base de datos y hojas de reparto.');
    } catch (err: any) {
      console.error('[ClientManager] Error undoing distribution:', err);
      showFeedbackToast(`❌ ${err?.message || 'Error al deshacer la distribución.'}`);
    }
  };

  // Dynamic extraction of unique drivers and plan types (sanitized to avoid oversized select options)
  const uniqueDrivers = useMemo(() => {
    const drivers = new Set<string>();
    parsedClients.forEach(biz => {
      if (biz.driver) {
        const clean = biz.driver.toUpperCase().trim();
        if (clean && clean.length <= 28 && !clean.includes('{') && !clean.includes('@')) {
          drivers.add(clean);
        }
      }
    });
    return ['TODOS', ...Array.from(drivers).sort()];
  }, [parsedClients]);

  const uniquePlans = useMemo(() => {
    const plans = new Set<string>();
    parsedClients.forEach(biz => {
      if (biz.planType) {
        biz.planType
          .split('+')
          .map((p: string) => p.toUpperCase().trim())
          .forEach((clean: string) => {
            if (
              clean &&
              clean.length <= 28 &&
              !clean.includes('{') &&
              !clean.includes(':') &&
              !clean.includes('@') &&
              !clean.includes('/')
            ) {
              plans.add(clean);
            }
          });
      }
    });
    return ['TODOS', ...Array.from(plans).sort()];
  }, [parsedClients]);

  const handleSort = (field: 'name' | 'plan' | 'tiempos' | 'bags' | 'driver' | 'status' | 'routeOrder') => {
    if (sortField === field) {
      setSortDirection(prev => prev === 'asc' ? 'desc' : 'asc');
    } else {
      setSortField(field);
      setSortDirection('asc');
    }
  };

  // Filter and sort clients dynamically based on multiple criteria
  const filteredClients = useMemo(() => {
    // 1. Apply route, status, driver, and plan dropdown filters first
    const baseFiltered = parsedClients.filter(biz => {
      if (biz.routeType !== selectedRoute) return false;

      const targetActive = selectedStatus === 'ACTIVE';
      if (biz.isActive !== targetActive) return false;

      if (driverFilter !== 'TODOS' && biz.driver.toUpperCase() !== driverFilter.toUpperCase()) return false;

      if (planFilter !== 'TODOS' && !biz.planType.toUpperCase().includes(planFilter.toUpperCase())) return false;

      return true;
    });

    // 2. Apply smart search query (prioritizing client first/second name by word start)
    let filtered = baseFiltered;
    const scoreMap = new Map<string, number>();

    const trimmedQuery = searchQuery.trim();
    if (trimmedQuery) {
      const fullQuery = removeAccents(trimmedQuery.toLowerCase());
      const queryTokens = fullQuery.split(/\s+/).filter(Boolean);
      const queryDigits = trimmedQuery.replace(/\D/g, '');

      const getNameMatchScore = (biz: any): number => {
        const rawName = removeAccents((biz.name || '').toLowerCase()).trim();
        if (!rawName) return 0;

        // Also support multi-person cards ("Maria & Betsy")
        const candidateNames: string[] = [
          rawName,
          ...((biz.subNames || []) as string[]).map(s => removeAccents(String(s || '').toLowerCase()).trim()),
        ].filter(Boolean);

        let bestScore = 0;

        for (const cand of candidateNames) {
          const words = cand.split(/[^a-z0-9]+/).filter(Boolean);
          if (words.length === 0) continue;

          // Exact start of the client's name (e.g. typing "Ana" or "Ana Sofia" matches "Ana Sofia..." first)
          if (cand.startsWith(fullQuery)) {
            bestScore = Math.max(bestScore, 100);
            continue;
          }

          // Every typed word matches the beginning of a word in the client's name
          const allTokensMatchWordStart = queryTokens.every(token =>
            words.some(w => w.startsWith(token))
          );
          if (allTokensMatchWordStart) {
            const matchesFirstWord = words[0].startsWith(queryTokens[0]);
            bestScore = Math.max(bestScore, matchesFirstWord ? 90 : 75);
            continue;
          }

          // Substring fallback inside name (only used if no word-start matches exist)
          const allTokensInName = queryTokens.every(token => cand.includes(token));
          if (allTokensInName) {
            bestScore = Math.max(bestScore, 40);
          }
        }

        // Phone number search if user typed digits
        if (bestScore === 0 && queryDigits.length >= 3) {
          const phoneDigits = String(biz.phone || '').replace(/\D/g, '');
          if (phoneDigits.includes(queryDigits)) {
            bestScore = 60;
          }
        }

        return bestScore;
      };

      const scored = baseFiltered.map(biz => ({
        biz,
        score: getNameMatchScore(biz),
      }));

      // If there are word-start matches on client name (score >= 60), show ONLY those so typing a first name
      // like "Ana", "Luis", or "Pedro" doesn't get polluted by surnames ("Santana"), driver names, or addresses ("San Pedro")
      const strongNameMatches = scored.filter(item => item.score >= 60);
      if (strongNameMatches.length > 0) {
        strongNameMatches.forEach(item => scoreMap.set(item.biz.id, item.score));
        filtered = strongNameMatches.map(item => item.biz);
      } else {
        const substringNameMatches = scored.filter(item => item.score > 0);
        if (substringNameMatches.length > 0) {
          substringNameMatches.forEach(item => scoreMap.set(item.biz.id, item.score));
          filtered = substringNameMatches.map(item => item.biz);
        } else {
          // Fallback to address search only when no client name/phone matches the query
          filtered = baseFiltered.filter(biz => {
            const addr = removeAccents((biz.location || '').toLowerCase());
            return queryTokens.every(token => addr.includes(token));
          });
        }
      }
    }

    // 3. Sort list (when searching, rank best name match first, then by selected sortField)
    filtered.sort((a, b) => {
      if (trimmedQuery) {
        const sA = scoreMap.get(a.id) || 0;
        const sB = scoreMap.get(b.id) || 0;
        if (sB !== sA) return sB - sA;
      }

      if (!sortField) return 0;

      let valA: any = '';
      let valB: any = '';

      if (sortField === 'name') {
        valA = a.name || '';
        valB = b.name || '';
      } else if (sortField === 'plan') {
        valA = a.planType || '';
        valB = b.planType || '';
      } else if (sortField === 'tiempos') {
        valA = a.tiempos || 0;
        valB = b.tiempos || 0;
      } else if (sortField === 'bags') {
        valA = a.bags || 0;
        valB = b.bags || 0;
      } else if (sortField === 'driver') {
        valA = a.driver || '';
        valB = b.driver || '';
      } else if (sortField === 'status') {
        valA = a.isActive ? 1 : 0;
        valB = b.isActive ? 1 : 0;
      } else if (sortField === 'routeOrder') {
        valA = a.routeOrder !== undefined ? a.routeOrder : 9999;
        valB = b.routeOrder !== undefined ? b.routeOrder : 9999;
      }

      let comparison = 0;
      if (typeof valA === 'number' && typeof valB === 'number') {
        comparison = valA - valB;
      } else {
        comparison = String(valA).localeCompare(String(valB), 'es', { numeric: true, sensitivity: 'base' });
      }

      return sortDirection === 'asc' ? comparison : -comparison;
    });

    return filtered;
  }, [parsedClients, searchQuery, selectedRoute, selectedStatus, driverFilter, planFilter, sortField, sortDirection]);

  const totalPages = pageSize === 'ALL' ? 1 : Math.max(1, Math.ceil(filteredClients.length / pageSize));

  const paginatedClients = useMemo(() => {
    if (pageSize === 'ALL') return filteredClients;
    const start = (currentPage - 1) * pageSize;
    return filteredClients.slice(start, start + pageSize);
  }, [filteredClients, currentPage, pageSize]);

  const openEditModal = (client: any) => {
    setEditingClient(client);
    setModalName(client.name || '');
    setModalPhone(client.phone || '');
    setModalLocation(client.location || '');
    setModalLat(client.lat || 0);
    setModalLng(client.lng || 0);
    setModalLocationLink(client.locationLink || '');
    setModalRouteType(client.routeType || selectedRoute || 'Matutina');
    
    // Parse client config from biz.email JSON string
    let exclusions = 'Ninguna';
    let driver = 'SIN ASIGNAR';
    let extraDishes = 0;
    let accessCode = '';
    let accessQr = '';

    if (client.email && client.email.startsWith('{') && client.email.endsWith('}')) {
      try {
        const parsed = JSON.parse(client.email);
        exclusions = parsed.exclusions || 'Ninguna';
        driver = parsed.driver || 'SIN ASIGNAR';
        extraDishes = parseInt(parsed.extraDishes) || 0;
        accessCode = parsed.accessCode || '';
        accessQr = parsed.accessQr || '';
      } catch (e) {}
    }

    const plans = getNormalizedClientPlans(client.email, client.name);

    setModalDriver(driver);
    setModalExclusions(exclusions);
    setModalAccessCode(accessCode || client.accessCode || '');
    setModalAccessQr(accessQr || client.accessQr || '');
    setModalPlansList(plans);
    setModalNewPlanType('HEALTHY');
    setModalNewPackage('Comida');
    setModalNewSiglas('C');
    setModalNewCustomPlanName('');
    setModalNewCustomTiempos(1);
    setModalExtraDishes(extraDishes);
  };

  const handleSaveModal = async () => {
    if (!editingClient) return;

    let isActive = true;
    if (editingClient.email && editingClient.email.startsWith('{') && editingClient.email.endsWith('}')) {
      try {
        const parsed = JSON.parse(editingClient.email);
        isActive = parsed.isActive !== false;
      } catch (e) {}
    }

    const finalName = (modalName || editingClient.name).trim().toUpperCase();
    const subNames = splitClientNames(finalName);

    // Ensure each plan item has its corresponding person name if client is multi-name (&)
    const normalizedModalPlans: PlanItem[] = modalPlansList.map((p, idx) => {
      const sigConfig = getSiglasConfig(p.siglas);
      return {
        ...p,
        clientName: subNames[idx] || p.clientName || finalName,
        planType: sanitizeSinglePlanType(p.planType || 'HEALTHY', idx),
        siglas: sigConfig.siglas,
        package: sigConfig.package,
        tiempos: sigConfig.tiempos
      };
    });

    const finalPlanType = formatCompactPlanTypes(normalizedModalPlans.map(p => p.planType));
    const finalSiglas = normalizedModalPlans.map(p => p.siglas).join(' + ') || 'C';
    const finalPackage = normalizedModalPlans.map(p => p.package).join(' + ') || 'Comida';
    const totalPlansCount = normalizedModalPlans.length;
    const bagsResult = calculateBagsFromPlans(normalizedModalPlans, finalName, modalExtraDishes, currentDayIndex);
    const sumTiempos = bagsResult.totalTiempos;
    const activeBags = bagsResult.activeBags;

    const finalPhone = modalPhone.trim();
    const finalLocation = modalLocation.trim();
    const finalLocationLink = modalLocationLink.trim();
    const finalRouteType = modalRouteType;

    const baseConfig = parseClientProfile(editingClient.email);
    const updatedConfig = {
      ...baseConfig,
      planType: finalPlanType.toUpperCase(),
      plansCount: totalPlansCount,
      siglas: finalSiglas,
      driver: modalDriver.toUpperCase(),
      exclusions: modalExclusions,
      isActive: isActive,
      extraDishes: modalExtraDishes,
      tiempos: sumTiempos,
      package: finalPackage,
      plans: normalizedModalPlans,
      accessCode: modalAccessCode.trim(),
      accessQr: modalAccessQr.trim()
    };

    const updatedClientObject: Business = applyProfileToBusiness(editingClient, JSON.stringify(updatedConfig), {
      name: finalName,
      phone: finalPhone,
      location: finalLocation,
      lat: modalLat,
      lng: modalLng,
      locationLink: finalLocationLink,
      routeType: finalRouteType,
      accessCode: modalAccessCode.trim(),
      accessQr: modalAccessQr.trim()
    });

    // Save atomically in Supabase & Zustand store
    const success = await updateClientInStore(updatedClientObject);
    if (!success) {
      showFeedbackToast('❌ Error al actualizar el cliente en la base de datos.');
      return;
    }

    const baseExcl = modalExclusions && modalExclusions !== 'Ninguna' ? modalExclusions : '';
    const displayExcl = modalAccessCode.trim()
      ? (baseExcl ? `${baseExcl} | 🔑 Acceso: ${modalAccessCode.trim()}` : `🔑 Acceso: ${modalAccessCode.trim()}`)
      : (baseExcl || 'Ninguna');

    // Notify GAS Webhook to sync Google Sheets
    const oldRoute = (editingClient.routeType as 'Matutina' | 'Vespertina') || 'Matutina';
    if (oldRoute !== finalRouteType) {
      // Inactive in old route sheet
      pushToGoogleSheets(oldRoute, {
        name: finalName,
        phone: finalPhone,
        address: finalLocation,
        locationLink: finalLocationLink,
        coords: modalLat && modalLng ? `${modalLat}, ${modalLng}` : '',
        planType: finalPlanType.toUpperCase(),
        plansCount: totalPlansCount,
        exclusions: displayExcl,
        siglas: finalSiglas.toUpperCase(),
        driver: modalDriver.toUpperCase(),
        isActive: false,
        bags: activeBags,
        tiempos: sumTiempos,
        accessCode: modalAccessCode.trim(),
        accessQr: modalAccessQr.trim()
      });
    }

    // Sync to target Google Sheets
    pushToGoogleSheets(finalRouteType as 'Matutina' | 'Vespertina', {
      name: finalName,
      phone: finalPhone,
      address: finalLocation,
      locationLink: finalLocationLink,
      coords: modalLat && modalLng ? `${modalLat}, ${modalLng}` : '',
      planType: finalPlanType.toUpperCase(),
      plansCount: totalPlansCount,
      exclusions: displayExcl,
      siglas: finalSiglas.toUpperCase(),
      driver: modalDriver.toUpperCase(),
      isActive: isActive,
      bags: activeBags,
      tiempos: sumTiempos,
      accessCode: modalAccessCode.trim(),
      accessQr: modalAccessQr.trim()
    });

    setEditingClient(null);
    showFeedbackToast(`💾 ¡Cliente ${finalName} actualizado y sincronizado!`);
  };

  return (
    <div className="flex flex-col h-full w-full bg-[#f8fafc] overflow-y-auto p-4 md:p-8 custom-scrollbar">
      
      {/* ── HEADER ──────────────────────────────────────────────────────────── */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-6 mb-8">
        <div>
          <h1 className="text-3xl font-black text-slate-900 tracking-tight flex items-center gap-3">
            <span className="material-symbols-outlined text-4xl text-purple-600 bg-purple-50 p-2 rounded-2xl shadow-sm">group</span>
            Gestión de Clientes
          </h1>
          <p className="text-slate-500 font-medium mt-1 ml-1">Activa o desactiva clientes semanalmente y sincroniza de inmediato con las hojas de ruta en Excel.</p>
        </div>

        <div className="flex items-center gap-3">
          <button 
            onClick={refreshData}
            title="Recargar clientes desde la base de datos (para traer cambios de la hoja de cálculo usa 'Sincronizar con Excel')"
            className="flex items-center gap-2 px-5 py-3 bg-slate-900 border border-slate-800 hover:bg-black text-white font-black text-xs uppercase tracking-wider rounded-2xl shadow-md transition-all hover:-translate-y-0.5"
          >
            <span className="material-symbols-outlined text-[18px]">sync</span>
            Sincronizar DB
          </button>

          <button 
            onClick={() => navigate('/etiquetas')}
            className="flex items-center gap-2 px-5 py-3 bg-purple-600 hover:bg-purple-700 text-white font-black text-xs uppercase tracking-wider rounded-2xl shadow-lg hover:shadow-purple-600/20 transition-all hover:-translate-y-0.5"
          >
            <span className="material-symbols-outlined text-[18px]">label</span>
            Generar Etiquetas
          </button>
        </div>
      </div>

      {/* ── CLIENT ACTIVATION MANAGEMENT ─────────────────────────────────────── */}
      <div className="bg-white rounded-[2rem] border border-slate-100 shadow-xl shadow-slate-200/50 p-6 mb-8">
        
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-slate-100">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-purple-50 text-purple-600 flex items-center justify-center">
              <span className="material-symbols-outlined text-[24px]">group</span>
            </div>
            <div>
              <h3 className="text-base font-black text-slate-800 tracking-tight flex items-center gap-2">
                Planificación Semanal de Clientes
                <span className="text-[10px] font-bold px-2 py-0.5 bg-purple-100 text-purple-800 rounded-full">
                  {loading ? 'Cargando...' : `${filteredClients.length} Filtrados / ${dbClients.length} Total`}
                </span>
              </h3>
              <p className="text-xs font-semibold text-slate-500">Activa/desactiva clientes y gestiona sus datos. Cambios en tiempo real con Supabase y Excel.</p>
            </div>
          </div>

        </div>

        <div className="pt-4 space-y-5">
          
          {/* ── MENUS & FILTERS ────────────────────────────────────────────────── */}
          <div className="flex flex-col gap-3">
            
            {/* BARRA UNIFICADA EN UNA SOLA LÍNEA: Ruta (Matutina/Vespertina) + Estado (Activos/Inactivos) + Acciones */}
            <div className="flex flex-wrap items-center gap-2 bg-slate-50/80 p-1.5 rounded-xl border border-slate-200/70">
              
              {/* 1. Selector de Ruta (Matutina / Vespertina) — solo icono */}
              <div className="flex items-center bg-white p-0.5 rounded-lg border border-slate-200/80 gap-1 shadow-xs shrink-0">
                <button
                  onClick={() => setSelectedRoute('Matutina')}
                  aria-label="Ruta Matutina (L/J)"
                  title="Ruta Matutina (Lunes y Jueves)"
                  className={`group relative flex items-center justify-center w-9 h-8 rounded-md transition-all cursor-pointer ${
                    selectedRoute === 'Matutina'
                      ? 'bg-gradient-to-r from-blue-500 to-indigo-600 text-white shadow-sm shadow-blue-500/20'
                      : 'text-slate-400 hover:text-blue-600 hover:bg-blue-50/60'
                  }`}
                >
                  <span className="material-symbols-outlined text-[19px]">wb_twilight</span>
                  <span className="pointer-events-none absolute -top-8 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-[10px] font-bold text-white opacity-0 shadow-md transition-opacity group-hover:opacity-100 z-30">
                    Ruta Matutina (L/J)
                  </span>
                </button>

                <button
                  onClick={() => setSelectedRoute('Vespertina')}
                  aria-label="Ruta Vespertina (D/M)"
                  title="Ruta Vespertina (Domingo y Miércoles)"
                  className={`group relative flex items-center justify-center w-9 h-8 rounded-md transition-all cursor-pointer ${
                    selectedRoute === 'Vespertina'
                      ? 'bg-gradient-to-r from-amber-500 to-rose-500 text-white shadow-sm shadow-amber-500/20'
                      : 'text-slate-400 hover:text-amber-600 hover:bg-amber-50/60'
                  }`}
                >
                  <span className="material-symbols-outlined text-[19px]">wb_sunny</span>
                  <span className="pointer-events-none absolute -top-8 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-[10px] font-bold text-white opacity-0 shadow-md transition-opacity group-hover:opacity-100 z-30">
                    Ruta Vespertina (D/M)
                  </span>
                </button>
              </div>

              {/* 2. Selector de Estado (Activos / Inactivos) — solo icono */}
              <div className="flex items-center bg-white p-0.5 rounded-lg border border-slate-200/80 gap-1 shadow-xs shrink-0">
                <button
                  onClick={() => setSelectedStatus('ACTIVE')}
                  aria-label="Clientes Activos"
                  title="Ver Clientes Activos"
                  className={`group relative flex items-center justify-center w-9 h-8 rounded-md transition-all cursor-pointer ${
                    selectedStatus === 'ACTIVE'
                      ? 'bg-emerald-500 text-white shadow-sm shadow-emerald-500/25'
                      : 'text-slate-400 hover:text-emerald-600 hover:bg-emerald-50/60'
                  }`}
                >
                  <span className="material-symbols-outlined text-[18px]">check_circle</span>
                  <span className="pointer-events-none absolute -top-8 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-[10px] font-bold text-white opacity-0 shadow-md transition-opacity group-hover:opacity-100 z-30">
                    Activos
                  </span>
                </button>

                <button
                  onClick={() => setSelectedStatus('INACTIVE')}
                  aria-label="Clientes Inactivos"
                  title="Ver Clientes Inactivos"
                  className={`group relative flex items-center justify-center w-9 h-8 rounded-md transition-all cursor-pointer ${
                    selectedStatus === 'INACTIVE'
                      ? 'bg-rose-500 text-white shadow-sm shadow-rose-500/25'
                      : 'text-slate-400 hover:text-rose-600 hover:bg-rose-50/60'
                  }`}
                >
                  <span className="material-symbols-outlined text-[18px]">cancel</span>
                  <span className="pointer-events-none absolute -top-8 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-[10px] font-bold text-white opacity-0 shadow-md transition-opacity group-hover:opacity-100 z-30">
                    Inactivos
                  </span>
                </button>
              </div>

              <div className="h-6 w-px bg-slate-200/90 hidden sm:block shrink-0" />

              {/* 3. Botones de acción compactos (solo icono + tooltip intuitivo) */}
              <div className="flex items-center gap-1.5 shrink-0">
                  {/* 1. Sincronizar con Excel */}
                  <button
                    onClick={handleGoogleSheetsSync}
                    disabled={isSyncingSheets}
                    aria-label="Sincronizar con Excel"
                    title="Sincronizar con Excel (traer cambios manuales de rutas/inactivos)"
                    className={`group relative flex items-center justify-center w-9 h-9 border rounded-xl transition-all shrink-0 ${
                      isSyncingSheets
                        ? 'bg-slate-100 border-slate-200 text-slate-400 cursor-not-allowed'
                        : 'bg-emerald-50 border-emerald-200/80 text-emerald-700 hover:bg-emerald-100 hover:border-emerald-300 hover:-translate-y-0.5 active:scale-95 shadow-sm cursor-pointer'
                    }`}
                  >
                    <span className={`material-symbols-outlined text-[19px] ${isSyncingSheets ? 'animate-spin' : ''}`}>sync</span>
                    <span className="pointer-events-none absolute -top-8 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-[10px] font-bold text-white opacity-0 shadow-md transition-opacity group-hover:opacity-100 z-30">
                      {isSyncingSheets ? 'Sincronizando...' : 'Sincronizar con Excel'}
                    </span>
                  </button>

                  {/* 2A. Auto-Repartir Ruta 1-Click (Motor VRP + OSRM Calles Reales) */}
                  <button
                    onClick={handleOneClickAutoDistribute}
                    disabled={isAutoDistributing || isDistributing}
                    aria-label="Auto-Repartir 1-Click"
                    title="Repartir y optimizar TODA la ruta automáticamente en 1-Click usando calles reales, cruces y sentidos (OSRM + VRP)"
                    className={`group relative flex items-center justify-center gap-1.5 h-9 px-3 border rounded-xl transition-all shrink-0 font-black text-[11px] tracking-wide ${
                      isAutoDistributing
                        ? 'bg-slate-200 border-slate-300 text-slate-500 cursor-wait'
                        : 'bg-gradient-to-r from-emerald-600 via-teal-600 to-indigo-600 border-indigo-400 text-white hover:from-emerald-500 hover:to-indigo-500 hover:border-indigo-300 hover:-translate-y-0.5 active:scale-95 shadow-md shadow-emerald-600/25 cursor-pointer'
                    }`}
                  >
                    <span className={`material-symbols-outlined text-[18px] ${isAutoDistributing ? 'animate-spin' : ''}`}>
                      {isAutoDistributing ? 'sync' : 'bolt'}
                    </span>
                    <span className="hidden sm:inline whitespace-nowrap">
                      {isAutoDistributing ? 'Repartiendo...' : 'Auto-Repartir 1-Click'}
                    </span>
                    <span className="pointer-events-none absolute -top-8 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-[10px] font-bold text-white opacity-0 shadow-md transition-opacity group-hover:opacity-100 z-30">
                      {isAutoDistributing ? 'Optimizando calles reales...' : 'Reparto Automático 1-Click (Calles Reales)'}
                    </span>
                  </button>

                  {/* 2B. Configurar / Previsualizar Reparto IA */}
                  <button
                    onClick={() => {
                      setAiModalInitialResult(null);
                      setAiModalAlreadyApplied(false);
                      setIsAiModalOpen(true);
                    }}
                    disabled={isAutoDistributing}
                    aria-label="Configurar y Previsualizar Rutas IA"
                    title="Configurar choferes, previsualizar calles reales y ajustar antes de repartir"
                    className="group relative flex items-center justify-center w-9 h-9 border rounded-xl transition-all bg-gradient-to-r from-indigo-50 to-teal-50 border-indigo-200/90 text-indigo-700 hover:from-indigo-100 hover:to-teal-100 hover:border-indigo-300 hover:-translate-y-0.5 active:scale-95 shadow-sm shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    <span className="material-symbols-outlined text-[19px]">psychology</span>
                    <span className="pointer-events-none absolute -top-8 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-[10px] font-bold text-white opacity-0 shadow-md transition-opacity group-hover:opacity-100 z-30">
                      Configurar / Previsualizar IA
                    </span>
                  </button>

                  {/* 3. Optimizar Rutas */}
                  <button
                    onClick={() => setIsOptimizeModalOpen(true)}
                    aria-label="Optimizar Rutas"
                    title="Optimizar Rutas (secuencia de entrega para cada chofer)"
                    className="group relative flex items-center justify-center w-9 h-9 border rounded-xl transition-all bg-gradient-to-r from-blue-50 to-indigo-50 border-blue-200/80 text-blue-700 hover:from-blue-100 hover:to-indigo-100 hover:border-blue-300 hover:-translate-y-0.5 active:scale-95 shadow-sm shrink-0 cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[19px]">route</span>
                    <span className="pointer-events-none absolute -top-8 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-[10px] font-bold text-white opacity-0 shadow-md transition-opacity group-hover:opacity-100 z-30">
                      Optimizar Rutas
                    </span>
                  </button>

                  {/* 4. Distribuir Hojas */}
                  <button
                    onClick={handleDistributeSheets}
                    disabled={isDistributing}
                    aria-label="Distribuir Hojas"
                    title="Distribuir Hojas a cada repartidor asignado en esta ruta"
                    className={`group relative flex items-center justify-center w-9 h-9 border rounded-xl transition-all shrink-0 ${
                      isDistributing
                        ? 'bg-slate-100 border-slate-200 text-slate-400 cursor-not-allowed'
                        : 'bg-gradient-to-r from-purple-50 to-indigo-50 border-purple-200/80 text-purple-700 hover:from-purple-100 hover:to-indigo-100 hover:border-purple-300 hover:-translate-y-0.5 active:scale-95 shadow-sm cursor-pointer'
                    }`}
                  >
                    <span className={`material-symbols-outlined text-[19px] ${isDistributing ? 'animate-spin' : ''}`}>auto_awesome</span>
                    <span className="pointer-events-none absolute -top-8 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-[10px] font-bold text-white opacity-0 shadow-md transition-opacity group-hover:opacity-100 z-30">
                      {isDistributing ? 'Distribuyendo...' : 'Distribuir Hojas'}
                    </span>
                  </button>

                  {/* 5. Descargar Matutina (CSV) */}
                  <button
                    onClick={() => handleDownloadCSV('Matutina')}
                    aria-label="Descargar Matutina (CSV)"
                    title="Descargar Matutina (CSV)"
                    className="group relative flex items-center justify-center w-9 h-9 bg-blue-50 border border-blue-200/80 text-blue-700 hover:bg-blue-100 hover:border-blue-300 hover:-translate-y-0.5 active:scale-95 shadow-sm rounded-xl transition-all shrink-0 cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[18px]">wb_twilight</span>
                    <span className="material-symbols-outlined text-[11px] absolute bottom-0.5 right-0.5 bg-blue-600 text-white rounded-full p-[1px] leading-none">download</span>
                    <span className="pointer-events-none absolute -top-8 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-[10px] font-bold text-white opacity-0 shadow-md transition-opacity group-hover:opacity-100 z-30">
                      Descargar Matutina (CSV)
                    </span>
                  </button>

                  {/* 6. Descargar Vespertina (CSV) */}
                  <button
                    onClick={() => handleDownloadCSV('Vespertina')}
                    aria-label="Descargar Vespertina (CSV)"
                    title="Descargar Vespertina (CSV)"
                    className="group relative flex items-center justify-center w-9 h-9 bg-amber-50 border border-amber-200/80 text-amber-700 hover:bg-amber-100 hover:border-amber-300 hover:-translate-y-0.5 active:scale-95 shadow-sm rounded-xl transition-all shrink-0 cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[18px]">wb_sunny</span>
                    <span className="material-symbols-outlined text-[11px] absolute bottom-0.5 right-0.5 bg-amber-600 text-white rounded-full p-[1px] leading-none">download</span>
                    <span className="pointer-events-none absolute -top-8 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-[10px] font-bold text-white opacity-0 shadow-md transition-opacity group-hover:opacity-100 z-30">
                      Descargar Vespertina (CSV)
                    </span>
                  </button>
                </div>
            </div>

            {/* BUSCADOR PROMINENTE Y FILTROS AVANZADOS */}
            <div className="flex flex-wrap items-center gap-2 bg-white border border-slate-200/90 p-2 rounded-xl shadow-sm overflow-hidden">
              {/* Buscador Prominente (siempre visible y con ancho mínimo garantizado) */}
              <div className="relative flex-1 min-w-[200px]">
                <span className="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-purple-600 text-[17px] pointer-events-none">search</span>
                <input
                  type="text"
                  placeholder="Buscar cliente por nombre, teléfono o dirección..."
                  className="w-full pl-9 pr-8 py-1.5 text-xs border border-purple-200 focus:border-purple-600 bg-slate-50 focus:bg-white rounded-lg focus:outline-none focus:ring-2 focus:ring-purple-500/20 transition-all font-semibold text-slate-800 shadow-inner"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
                {searchQuery && (
                  <button
                    onClick={() => setSearchQuery('')}
                    title="Borrar búsqueda"
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-0.5 rounded-full hover:bg-slate-200 transition-colors cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[15px]">close</span>
                  </button>
                )}
              </div>

              {/* Filtros Dropdown compactos con ancho máximo controlado */}
              <div className="flex items-center gap-1.5 shrink-0 max-w-full">
                {/* Repartidor Select Dropdown */}
                <div className="relative w-[132px] sm:w-[148px] shrink-0">
                  <span className="material-symbols-outlined absolute left-2 top-1/2 -translate-y-1/2 text-purple-650 text-[14px] pointer-events-none">sports_motorsports</span>
                  <select
                    value={driverFilter}
                    onChange={(e) => setDriverFilter(e.target.value)}
                    title="Filtrar por repartidor"
                    className="w-full truncate bg-slate-50 border border-slate-200 focus:border-purple-500 rounded-lg pl-7 pr-6 py-1.5 text-[10px] font-bold text-slate-700 focus:outline-none transition-all appearance-none cursor-pointer shadow-sm"
                  >
                    {uniqueDrivers.map(driver => (
                      <option key={driver} value={driver}>
                        {driver === 'TODOS' ? 'CHOFER: TODOS' : driver}
                      </option>
                    ))}
                  </select>
                  <span className="material-symbols-outlined absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none text-[14px]">unfold_more</span>
                </div>

                {/* Plan Select Dropdown */}
                <div className="relative w-[128px] sm:w-[144px] shrink-0">
                  <span className="material-symbols-outlined absolute left-2 top-1/2 -translate-y-1/2 text-purple-650 text-[14px] pointer-events-none">restaurant</span>
                  <select
                    value={planFilter}
                    onChange={(e) => setPlanFilter(e.target.value)}
                    title="Filtrar por tipo de plan"
                    className="w-full truncate bg-slate-50 border border-slate-200 focus:border-purple-500 rounded-lg pl-7 pr-6 py-1.5 text-[10px] font-bold text-slate-700 focus:outline-none transition-all appearance-none cursor-pointer shadow-sm"
                  >
                    {uniquePlans.map(plan => (
                      <option key={plan} value={plan}>
                        {plan === 'TODOS' ? 'PLAN: TODOS' : plan}
                      </option>
                    ))}
                  </select>
                  <span className="material-symbols-outlined absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none text-[14px]">unfold_more</span>
                </div>

                {/* Limpiar Filtros Button (compacto) */}
                {(driverFilter !== 'TODOS' || planFilter !== 'TODOS' || searchQuery !== '') && (
                  <button
                    onClick={() => {
                      setDriverFilter('TODOS');
                      setPlanFilter('TODOS');
                      setSearchQuery('');
                    }}
                    title="Limpiar filtros y búsqueda"
                    className="flex items-center justify-center w-8 h-8 border border-purple-200 bg-purple-50 hover:bg-purple-100 text-purple-700 rounded-lg transition-all hover:-translate-y-0.5 active:scale-95 shadow-sm cursor-pointer shrink-0"
                  >
                    <span className="material-symbols-outlined text-[16px]">filter_alt_off</span>
                  </button>
                )}
              </div>
            </div>

          </div>
        </div>

        {/* GLASSMORPHIC ROW COUNT SUMMARY CARD */}
        {!loading && (
          <div className="bg-gradient-to-r from-white to-slate-50 border border-slate-150 p-2 px-3.5 rounded-xl flex flex-col sm:flex-row items-center justify-between gap-3 shadow-sm select-none mb-2">
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-purple-600 bg-purple-50 p-1.5 rounded-lg shadow-sm text-[18px]">bar_chart</span>
              <div className="flex flex-col">
                <span className="text-[9px] font-black text-slate-400 uppercase tracking-widest leading-none">Resumen de registros</span>
                <h4 className="text-xs font-black text-slate-800 tracking-tight mt-0.5 flex items-center gap-1.5">
                  Mostrando <strong className="text-purple-650 text-xs md:text-sm font-black">{filteredClients.length}</strong> de <strong className="text-slate-650 font-bold">{parsedClients.filter(c => c.routeType === selectedRoute && (selectedStatus === 'ACTIVE' ? c.isActive !== false : c.isActive === false)).length}</strong> clientes en la lista actual.
                </h4>
              </div>
            </div>
            
            <div className="flex items-center gap-2 shrink-0">
              <span className={`text-[10px] font-black uppercase tracking-wider px-3.5 py-1.5 rounded-full flex items-center gap-1.5 shadow-sm border ${
                selectedStatus === 'ACTIVE'
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                  : 'bg-rose-50 text-rose-700 border-rose-200'
              }`}>
                <span className={`w-2.5 h-2.5 rounded-full ${selectedStatus === 'ACTIVE' ? 'bg-emerald-500 animate-pulse' : 'bg-rose-500 animate-pulse'}`}></span>
                Ruta {selectedRoute === 'Matutina' ? 'Matutina 🌅' : 'Vespertina 🌇'} • {selectedStatus === 'ACTIVE' ? '🟢 Activos' : '🔴 Inactivos'}
              </span>
            </div>
          </div>
        )}

        <div className="pt-4 space-y-5">

          {/* List Loader / Grid */}
          {loading ? (
            <div className="py-20 flex flex-col items-center justify-center">
              <div className="h-10 w-10 animate-spin rounded-full border-4 border-purple-600 border-t-transparent mb-3"></div>
              <p className="text-xs font-bold text-slate-500">Cargando base de clientes...</p>
            </div>
          ) : filteredClients.length === 0 ? (
            <div className="py-12 text-center bg-slate-50 border border-dashed border-slate-200 rounded-2xl">
              <span className="material-symbols-outlined text-4xl text-slate-350">search_off</span>
              <p className="text-xs font-bold text-slate-500 mt-2">No se encontraron clientes para esta sección.</p>
            </div>
          ) : (
            <>
            <div className="flex flex-col gap-2 max-h-[70vh] overflow-y-auto pr-1.5 scrollbar-thin">
              {/* Header Titles (Hidden on Mobile) */}
              <div className="hidden lg:flex items-center gap-4 px-4 py-1.5 bg-slate-50 border border-slate-100 rounded-lg text-[9px] font-black text-slate-400 uppercase tracking-widest select-none">
                {/* 1. Toggle Switch Header */}
                <div className="w-12 shrink-0 text-center">Estado</div>

                {/* 2. Sortable grid column headers aligning with row contents */}
                <div className="flex-1 min-w-0 flex items-center gap-4">
                  {/* Route Order Column */}
                  <button 
                    onClick={() => handleSort('routeOrder')} 
                    className="w-[8%] min-w-[70px] shrink-0 flex items-center gap-1 hover:text-purple-650 transition-colors text-left font-black"
                  >
                    <span>Ruta №</span>
                    <span className="material-symbols-outlined text-[14px]">
                      {sortField === 'routeOrder' ? (sortDirection === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}
                    </span>
                  </button>

                  {/* Name Column */}
                  <button 
                    onClick={() => handleSort('name')} 
                    className="w-[16%] min-w-[150px] shrink-0 flex items-center gap-1 hover:text-purple-650 transition-colors text-left font-black"
                  >
                    <span>Cliente</span>
                    <span className="material-symbols-outlined text-[14px]">
                      {sortField === 'name' ? (sortDirection === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}
                    </span>
                  </button>

                  {/* Address Column (Non-sortable descriptive field) */}
                  <div className="flex-1 text-left">
                    Dirección
                  </div>

                  {/* Plan Column */}
                  <button 
                    onClick={() => handleSort('plan')} 
                    className="w-[14%] min-w-[135px] shrink-0 flex items-center gap-1 hover:text-purple-650 transition-colors text-left font-black"
                  >
                    <span>Plan</span>
                    <span className="material-symbols-outlined text-[14px]">
                      {sortField === 'plan' ? (sortDirection === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}
                    </span>
                  </button>

                  {/* Tiempos Column */}
                  <button 
                    onClick={() => handleSort('tiempos')} 
                    className="w-[16%] min-w-[155px] shrink-0 flex items-center gap-1 hover:text-purple-650 transition-colors text-left font-black"
                  >
                    <span>Tiempos / Siglas</span>
                    <span className="material-symbols-outlined text-[14px]">
                      {sortField === 'tiempos' ? (sortDirection === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}
                    </span>
                  </button>

                  {/* Bolsas Column */}
                  <button 
                    onClick={() => handleSort('bags')} 
                    className="w-[11%] min-w-[110px] shrink-0 flex items-center gap-1 hover:text-purple-650 transition-colors text-left font-black"
                  >
                    <span>Bolsas</span>
                    <span className="material-symbols-outlined text-[14px]">
                      {sortField === 'bags' ? (sortDirection === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}
                    </span>
                  </button>

                  {/* Repartidor Column */}
                  <button 
                    onClick={() => handleSort('driver')} 
                    className="w-[14%] min-w-[130px] shrink-0 flex items-center gap-1 hover:text-purple-650 transition-colors text-left font-black"
                  >
                    <span>Repartidor</span>
                    <span className="material-symbols-outlined text-[14px]">
                      {sortField === 'driver' ? (sortDirection === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}
                    </span>
                  </button>
                </div>

                {/* 3. Action Button Header */}
                <div className="w-40 shrink-0 text-center">Acciones</div>
              </div>

              {/* Rows */}
              {paginatedClients.map((biz) => {
                const { planType, plansCount, exclusions, siglas, driver, isActive, plans, subNames, bags, bagsSunMon, bagsWedSun } = biz;


                const isMorning = (biz.routeType || '').toLowerCase() === 'matutina';
                const isMultiClient = (plans && plans.length > 1) || (subNames && subNames.length > 1);

                return (
                  <div
                    key={biz.id}
                    className={`relative flex flex-col lg:flex-row lg:items-center justify-between gap-2 md:gap-3 p-2 md:p-2.5 px-3 md:px-4 rounded-xl border transition-all ${
                      isActive 
                        ? 'bg-white border-slate-200/80 shadow-sm hover:border-purple-300 hover:shadow-md hover:shadow-purple-500/5' 
                        : 'bg-slate-50/50 border-slate-200/60 opacity-60'
                    }`}
                  >
                    {/* Saving Indicator */}
                    {savingClientId === biz.id && (
                      <div className="absolute top-3 right-3 flex items-center gap-1 text-[8px] bg-purple-600 text-white font-bold py-0.5 px-2 rounded-full animate-pulse z-20">
                        <span>Sincronizando...</span>
                      </div>
                    )}

                    {/* Left side content: Toggle + Row Columns */}
                    <div className="flex flex-col lg:flex-row lg:items-center gap-4 flex-1 min-w-0">
                      
                      {/* 1. Toggle Switch */}
                      <div className="pt-0.5 shrink-0 flex items-center">
                        <label className="relative inline-flex items-center cursor-pointer">
                          <input
                            type="checkbox"
                            checked={isActive}
                            onChange={async (e) => {
                              const val = e.target.checked;
                              
                              // Reactively update locally & Supabase
                              await updateClientConfig(biz.id, { isActive: val });
                              
                              // Instantly mirror to GAS Webhook Google Sheet
                              pushToGoogleSheets(biz.routeType as 'Matutina' | 'Vespertina', {
                                name: biz.name,
                                phone: biz.phone || '',
                                address: biz.location || '',
                                locationLink: biz.locationLink || '',
                                coords: `${biz.lat}, ${biz.lng}`,
                                planType: planType,
                                plansCount: plansCount,
                                exclusions: exclusions,
                                siglas: siglas,
                                driver: driver === 'SIN ASIGNAR' ? undefined : driver,
                                isActive: val,
                                bags: calculateBagsForClient(biz.email, biz.name, currentDayIndex),
                                tiempos: getClientTiempos(biz.email, biz.name)
                              });
                            }}
                            className="sr-only peer"
                          />
                          <div className="w-10 h-5 bg-slate-200 rounded-full peer peer-checked:after:translate-x-full after:content-[''] after:absolute after:top-[3px] after:left-[3px] after:bg-white after:border-slate-350 after:border after:rounded-full after:h-3.5 after:w-3.5 after:transition-all peer-checked:bg-purple-600 animate-transition"></div>
                        </label>
                      </div>

                      {/* 2. Unified Row Columns: Name, Address, Plan, Tiempos, Bolsas, Driver */}
                      <div className="flex-1 min-w-0 flex flex-col lg:flex-row lg:items-center gap-2 md:gap-2.5">
                        
                        {/* Route Order Column */}
                        <div className="w-full lg:w-[7%] lg:min-w-[65px] shrink-0 bg-gradient-to-br from-blue-50/70 to-blue-50/30 text-blue-900 border border-blue-200/50 p-1.5 px-2 rounded-lg flex items-center gap-1 select-none shadow-sm hover:shadow hover:border-blue-350 transition-all duration-200">
                          <span className="material-symbols-outlined text-[14px] text-blue-650 bg-blue-100 p-0.5 rounded border border-blue-200/20 shrink-0">tag</span>
                          <div className="flex flex-col text-left min-w-0">
                            <span className="text-[7px] font-black uppercase tracking-wider text-blue-500/85 leading-none">Ruta №</span>
                            <span className="text-[11px] font-black mt-0.5 text-blue-950 truncate">
                              {biz.routeOrder === 9999 ? 'N/A' : biz.routeOrder}
                            </span>
                          </div>
                        </div>

                        {/* A. Name & Route Type Column */}
                        <div className="w-full lg:w-[16%] lg:min-w-[160px] shrink-0 flex flex-col gap-1 min-w-0">
                          <h4 className="text-xs md:text-sm font-black text-slate-900 uppercase tracking-tight truncate" title={biz.name || ''}>
                            {(biz.name || '').toUpperCase()}
                          </h4>
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className={`text-[8px] md:text-[9px] font-black uppercase tracking-wider px-2 py-0.5 rounded shrink-0 ${
                              isMorning 
                                ? 'bg-blue-50 text-blue-750 border border-blue-200' 
                                : 'bg-amber-50 text-amber-750 border border-amber-250'
                            }`}>
                              {isMorning ? '🌅 Matutina' : '🌇 Vespertina'}
                            </span>
                            {isMultiClient && (
                              <span
                                className="text-[8px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded bg-purple-100 text-purple-800 border border-purple-200 shrink-0"
                                title={`Mismo domicilio (${plans.length} clientes individuales separados por &)`}
                              >
                                👥 {plans.length} Planes (&amp;)
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() => handleSwitchClientRoute(biz)}
                              disabled={savingClientId === biz.id}
                              title={`Cambiar a Ruta ${isMorning ? 'Vespertina 🌇' : 'Matutina 🌅'}`}
                              className={`inline-flex items-center gap-1 text-[8px] md:text-[9px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded border transition-all cursor-pointer shadow-2xs hover:shadow-xs active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed ${
                                isMorning
                                  ? 'bg-amber-50 hover:bg-amber-100 text-amber-800 border-amber-250 hover:border-amber-400'
                                  : 'bg-blue-50 hover:bg-blue-100 text-blue-800 border-blue-250 hover:border-blue-400'
                              }`}
                            >
                              <span className="material-symbols-outlined text-[12px] text-purple-600">swap_horiz</span>
                              <span>Pasar a {isMorning ? 'Vespertina' : 'Matutina'}</span>
                            </button>
                          </div>
                        </div>

                        {/* B. Address Card Column with GPS Health Semaphore */}
                        <div className="w-full lg:flex-1 min-w-0 text-xs text-slate-700 font-bold flex items-start gap-2 p-1.5 px-2.5 rounded-lg bg-slate-50 border border-slate-100 hover:bg-slate-100/50 hover:border-slate-200 transition-all duration-200" title={biz.location}>
                          <span className={`material-symbols-outlined text-[16px] p-1 rounded-lg shrink-0 shadow-sm border ${
                            biz.lat && biz.lng && (biz.lat !== 0 || biz.lng !== 0)
                              ? 'text-emerald-650 bg-emerald-100 border-emerald-200/50'
                              : 'text-rose-650 bg-rose-100 border-rose-200/50'
                          }`}>
                            {biz.lat && biz.lng && (biz.lat !== 0 || biz.lng !== 0) ? 'location_on' : 'wrong_location'}
                          </span>
                          <div className="flex flex-col min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-1 mb-0.5">
                              <span className="text-[8px] font-black text-slate-450 uppercase tracking-widest leading-none">Dirección</span>
                              {biz.lat && biz.lng && (biz.lat !== 0 || biz.lng !== 0) ? (
                                <span className="inline-flex items-center gap-1 text-[8px] font-black text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded border border-emerald-200 uppercase tracking-wider" title={`GPS: ${biz.lat}, ${biz.lng}`}>
                                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
                                  GPS OK
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => openEditModal(biz)}
                                  className="inline-flex items-center gap-1 text-[8px] font-black text-rose-700 bg-rose-50 hover:bg-rose-100 px-1.5 py-0.5 rounded border border-rose-200 uppercase tracking-wider transition-colors cursor-pointer"
                                  title="Haz clic para geocodificar y asignar coordenadas"
                                >
                                  <span className="w-1.5 h-1.5 rounded-full bg-rose-500 animate-pulse"></span>
                                  Sin GPS • Geocodificar
                                </button>
                              )}
                            </div>
                            <span className="text-[11px] md:text-xs font-black text-slate-800 leading-tight break-words">
                              {biz.location || "Sin dirección registrada"}
                            </span>
                            {biz.locationLink && (
                              <a 
                                href={biz.locationLink} 
                                target="_blank" 
                                rel="noreferrer" 
                                className="text-[9px] text-purple-650 hover:text-purple-750 hover:underline flex items-center gap-1 mt-1 font-black tracking-wide"
                              >
                                <span className="material-symbols-outlined text-[10px]">map</span>
                                Abrir mapa
                              </a>
                            )}
                          </div>
                        </div>

                        {/* C. Logistics Badges - Horizontal on Desktop */}
                        {isActive ? (
                          <>
                            {/* Plan Dropdown Card */}
                            <div className="w-full lg:w-[14%] lg:min-w-[135px] shrink-0 bg-gradient-to-br from-purple-50/70 to-purple-50/30 text-purple-900 border border-purple-200/50 p-1.5 px-2 rounded-lg flex items-start gap-1.5 shadow-sm hover:shadow hover:border-purple-300 transition-all duration-200">
                              <span className="material-symbols-outlined text-[15px] text-purple-650 bg-purple-100 p-1 rounded-lg border border-purple-200/20 shrink-0 mt-0.5">restaurant</span>
                              <div className="flex flex-col text-left min-w-0 flex-1 gap-1">
                                <span className="text-[7px] font-black uppercase tracking-wider text-purple-500/85 leading-none">
                                  Plan {plans.length > 1 ? `(${plans.length})` : ''}
                                </span>
                                <div className="flex flex-col gap-1">
                                  {plans.map((pItem: PlanItem, pIdx: number) => {
                                    const currentPlanUpper = (pItem.planType || 'HEALTHY').toUpperCase();
                                    const planOptionsList = PLAN_OPTIONS.includes(currentPlanUpper as any)
                                      ? [...PLAN_OPTIONS]
                                      : [currentPlanUpper, ...PLAN_OPTIONS];
                                    const personLabel = pItem.clientName || subNames[pIdx] || `P${pIdx + 1}`;

                                    return (
                                      <div key={pItem.id || pIdx} className="flex flex-col gap-0.5">
                                        {plans.length > 1 && (
                                          <span className="text-[7px] font-black text-purple-700/80 uppercase truncate" title={personLabel}>
                                            {personLabel}
                                          </span>
                                        )}
                                        <select
                                          value={currentPlanUpper}
                                          disabled={savingClientId === biz.id}
                                          onChange={(e) => handleInlinePlanOrSiglasUpdate(biz, pIdx, { planType: e.target.value })}
                                          className="w-full bg-white/90 hover:bg-white border border-purple-200 focus:border-purple-500 rounded px-1.5 py-0.5 text-[10px] font-black uppercase text-purple-950 focus:outline-none focus:ring-1 focus:ring-purple-500 cursor-pointer shadow-2xs transition-all"
                                          title={`Actualizar Plan de ${personLabel}`}
                                        >
                                          {planOptionsList.map(opt => (
                                            <option key={opt} value={opt}>{opt}</option>
                                          ))}
                                        </select>
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>
                            </div>

                            {/* Tiempos / Siglas Dropdown Card */}
                            <div className="w-full lg:w-[16%] lg:min-w-[155px] shrink-0 bg-gradient-to-br from-indigo-50/70 to-indigo-50/30 text-indigo-900 border border-indigo-200/50 p-1.5 px-2 rounded-lg flex items-start gap-1.5 shadow-sm hover:shadow hover:border-indigo-300 transition-all duration-200">
                              <span className="material-symbols-outlined text-[15px] text-indigo-650 bg-indigo-100 p-1 rounded-lg border border-indigo-200/20 shrink-0 mt-0.5">nutrition</span>
                              <div className="flex flex-col text-left min-w-0 flex-1 gap-1">
                                <span className="text-[7px] font-black uppercase tracking-wider text-indigo-500/85 leading-none">
                                  Tiempos / Siglas
                                </span>
                                <div className="flex flex-col gap-1">
                                  {plans.map((pItem: PlanItem, pIdx: number) => {
                                    const currentSiglas = normalizeSiglas(pItem.siglas);
                                    const personLabel = pItem.clientName || subNames[pIdx] || `P${pIdx + 1}`;

                                    return (
                                      <div key={pItem.id || pIdx} className="flex flex-col gap-0.5">
                                        {plans.length > 1 && (
                                          <span className="text-[7px] font-black text-indigo-700/80 uppercase truncate" title={personLabel}>
                                            {personLabel}
                                          </span>
                                        )}
                                        <div className="flex items-center gap-1">
                                          <select
                                            value={currentSiglas}
                                            disabled={savingClientId === biz.id}
                                            onChange={(e) => handleInlinePlanOrSiglasUpdate(biz, pIdx, { siglas: e.target.value })}
                                            className="flex-1 min-w-0 bg-white/90 hover:bg-white border border-indigo-200 focus:border-indigo-500 rounded px-1.5 py-0.5 text-[10px] font-black text-indigo-950 focus:outline-none focus:ring-1 focus:ring-indigo-500 cursor-pointer shadow-2xs transition-all"
                                            title={`Actualizar Tiempos / Siglas de ${personLabel}`}
                                          >
                                            {SIGLAS_OPTIONS.map(opt => (
                                              <option key={opt.siglas} value={opt.siglas}>
                                                {opt.siglas} — {opt.package} ({opt.tiempos}T)
                                              </option>
                                            ))}
                                          </select>
                                          <span className="font-mono text-[9px] text-indigo-700 bg-white border border-indigo-200 px-1 py-0.5 rounded font-black shadow-2xs shrink-0" title={`${pItem.tiempos} platillo(s) al día`}>
                                            {pItem.tiempos}T
                                          </span>
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>
                            </div>

                            {/* Informative Bolsas Card */}
                            <div
                              className="w-full lg:w-[11%] lg:min-w-[110px] shrink-0 bg-gradient-to-br from-pink-50/80 to-rose-50/40 text-pink-950 border border-pink-200/70 p-1.5 px-2 rounded-lg flex items-center gap-1.5 select-none shadow-sm hover:shadow hover:border-pink-300 transition-all duration-200"
                              title={`Dom/Lun (3 días): ${bagsSunMon} bolsa(s) • Mié/Jue + Sáb/Dom (4 días): ${bagsWedSun} bolsa(s)`}
                            >
                              <span className="material-symbols-outlined text-[15px] text-pink-650 bg-pink-100 p-1 rounded-lg border border-pink-200/40 shrink-0">shopping_bag</span>
                              <div className="flex flex-col text-left min-w-0">
                                <span className="text-[7px] font-black uppercase tracking-wider text-pink-600/90 leading-none">Bolsas</span>
                                <span className="text-[11px] font-black mt-0.5 text-pink-950 flex items-center gap-1 truncate">
                                  <span>{bags}</span>
                                  <span className="text-[8px] font-extrabold uppercase text-pink-700">{bags === 1 ? 'Bolsa' : 'Bolsas'}</span>
                                </span>
                                <span className="text-[7px] font-bold text-pink-700/80 leading-none mt-0.5 truncate">
                                  3d:{bagsSunMon} • 4d:{bagsWedSun}
                                </span>
                              </div>
                            </div>

                            {/* Repartidor Card */}
                            <div className={`w-full lg:w-[14%] lg:min-w-[130px] shrink-0 border p-1.5 px-2 rounded-lg flex items-center gap-1.5 select-none shadow-sm hover:shadow transition-all duration-200 ${
                              driver === 'SIN ASIGNAR'
                                ? 'bg-gradient-to-br from-rose-50/80 to-rose-50/40 text-rose-800 border-rose-200/60 animate-pulse'
                                : 'bg-gradient-to-br from-emerald-50/70 to-emerald-50/30 text-emerald-900 border-emerald-250/50 hover:border-emerald-350'
                            }`}>
                              <span className={`material-symbols-outlined text-[15px] p-1 rounded-lg border shrink-0 ${
                                driver === 'SIN ASIGNAR' 
                                  ? 'text-rose-650 bg-rose-100 border-rose-200/20' 
                                  : 'text-emerald-650 bg-emerald-100 border-emerald-200/20'
                              }`}>
                                {driver === 'SIN ASIGNAR' ? 'warning' : 'sports_motorsports'}
                              </span>
                              <div className="flex flex-col text-left min-w-0">
                                <span className={`text-[7px] font-black uppercase tracking-wider leading-none ${
                                  driver === 'SIN ASIGNAR' ? 'text-rose-500' : 'text-emerald-650'
                                }`}>Repartidor</span>
                                <span className="text-[11px] font-black mt-0.5 uppercase text-slate-800 truncate">{driver}</span>
                              </div>
                            </div>
                          </>
                        ) : (
                          <div className="w-full lg:flex-1 lg:max-w-md bg-slate-100 text-slate-500 border border-slate-200 p-2 rounded-lg shrink-0 select-none flex items-center justify-center gap-2 font-black text-[10px] uppercase tracking-widest">
                            <span className="material-symbols-outlined text-[16px] text-slate-400">pause_circle</span>
                            <span>PAUSADO E INACTIVO</span>
                          </div>
                        )}

                      </div>
                    </div>

                    {/* 3. Action Icons: Edit Configuration & Permanent Delete */}
                    <div className="w-full lg:w-40 shrink-0 flex items-center justify-end lg:justify-center gap-1.5 border-t lg:border-t-0 pt-2 lg:pt-0 border-slate-100">
                      <button
                        type="button"
                        onClick={() => openEditModal(biz)}
                        disabled={savingClientId === biz.id}
                        className="flex items-center justify-center gap-1.5 px-3 py-1.5 flex-1 lg:flex-initial bg-slate-900 border border-slate-800 text-white hover:bg-purple-600 hover:border-purple-500 rounded-lg transition-all shadow-sm hover:shadow-purple-500/20 active:scale-95 group font-black text-[10px] uppercase tracking-widest disabled:opacity-50"
                        title="Editar Columnas Completas"
                      >
                        <span className="material-symbols-outlined text-[16px] group-hover:rotate-12 transition-transform">edit_note</span>
                        <span>Configurar</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setClientToDelete(biz)}
                        disabled={savingClientId === biz.id}
                        className="flex items-center justify-center p-1.5 bg-rose-50 border border-rose-200 text-rose-600 hover:bg-rose-600 hover:border-rose-600 hover:text-white rounded-lg transition-all shadow-sm active:scale-95 disabled:opacity-50"
                        title="Eliminar registro definitivamente"
                        aria-label={`Eliminar ${biz.name}`}
                      >
                        <span className="material-symbols-outlined text-[17px]">delete_forever</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Pagination Controls */}
            {filteredClients.length > 0 && (
              <div className="flex flex-col sm:flex-row items-center justify-between gap-3 px-4 py-3 bg-white border border-slate-200 rounded-xl shadow-sm">
                <div className="flex flex-wrap items-center gap-2 text-xs font-bold text-slate-600">
                  <span>Mostrar</span>
                  <select
                    value={pageSize}
                    onChange={(e) => setPageSize(e.target.value === 'ALL' ? 'ALL' : Number(e.target.value))}
                    className="bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1 text-xs font-black text-slate-800 focus:outline-none focus:ring-1 focus:ring-purple-600 cursor-pointer"
                  >
                    <option value={25}>25 por página</option>
                    <option value={50}>50 por página</option>
                    <option value={100}>100 por página</option>
                    <option value="ALL">Mostrar Todos ({filteredClients.length})</option>
                  </select>
                  <span className="text-slate-300">|</span>
                  <span className="text-[11px] text-slate-500 font-medium">
                    Mostrando {pageSize === 'ALL' ? `1 - ${filteredClients.length}` : `${Math.min((currentPage - 1) * (pageSize as number) + 1, filteredClients.length)} - ${Math.min((currentPage) * (pageSize as number), filteredClients.length)}`} de <strong className="text-slate-800 font-black">{filteredClients.length}</strong> clientes
                  </span>
                </div>

                {pageSize !== 'ALL' && totalPages > 1 && (
                  <div className="flex items-center gap-1 select-none">
                    <button
                      onClick={() => setCurrentPage(1)}
                      disabled={currentPage === 1}
                      className="p-1.5 rounded-lg border border-slate-200 hover:bg-slate-100 disabled:opacity-30 disabled:cursor-not-allowed transition-colors text-slate-700"
                      title="Primera Página"
                    >
                      <span className="material-symbols-outlined text-[16px]">first_page</span>
                    </button>
                    <button
                      onClick={() => setCurrentPage(prev => Math.max(1, prev - 1))}
                      disabled={currentPage === 1}
                      className="p-1.5 rounded-lg border border-slate-200 hover:bg-slate-100 disabled:opacity-30 disabled:cursor-not-allowed transition-colors text-slate-700"
                      title="Página Anterior"
                    >
                      <span className="material-symbols-outlined text-[16px]">chevron_left</span>
                    </button>

                    <span className="px-3 py-1 text-xs font-black text-purple-700 bg-purple-50 border border-purple-200 rounded-lg">
                      {currentPage} / {totalPages}
                    </span>

                    <button
                      onClick={() => setCurrentPage(prev => Math.min(totalPages, prev + 1))}
                      disabled={currentPage === totalPages}
                      className="p-1.5 rounded-lg border border-slate-200 hover:bg-slate-100 disabled:opacity-30 disabled:cursor-not-allowed transition-colors text-slate-700"
                      title="Página Siguiente"
                    >
                      <span className="material-symbols-outlined text-[16px]">chevron_right</span>
                    </button>
                    <button
                      onClick={() => setCurrentPage(totalPages)}
                      disabled={currentPage === totalPages}
                      className="p-1.5 rounded-lg border border-slate-200 hover:bg-slate-100 disabled:opacity-30 disabled:cursor-not-allowed transition-colors text-slate-700"
                      title="Última Página"
                    >
                      <span className="material-symbols-outlined text-[16px]">last_page</span>
                    </button>
                  </div>
                )}
              </div>
            )}
            </>
          )}
        </div>
      </div>

      {/* ── COMPLETE COLUMNS EDITOR MODAL ────────────────────────────────────── */}
      {editingClient && (() => {
        const isMorning = (editingClient.routeType || '').toLowerCase() === 'matutina';

        return (
          <div className="fixed inset-0 bg-slate-950/70 backdrop-blur-md z-50 flex items-center justify-center p-4">
            <div className="bg-[#051024] text-white w-full max-w-xl max-h-[90vh] rounded-[2rem] border border-white/10 shadow-2xl flex flex-col overflow-hidden animate-in fade-in zoom-in-95 duration-200">
              
              {/* Modal Header */}
              <div className="p-6 pb-4 border-b border-white/10 flex items-center justify-between bg-gradient-to-r from-purple-950/20 to-indigo-950/20 shrink-0">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-2xl bg-purple-500/10 text-purple-400 flex items-center justify-center border border-purple-500/20">
                    <span className="material-symbols-outlined text-[22px]">edit_note</span>
                  </div>
                  <div>
                    <h3 className="text-[10px] font-black uppercase tracking-widest text-purple-400">Editar Columnas</h3>
                    <h2 className="text-base font-black text-white truncate max-w-[280px] uppercase mt-0.5" title={editingClient.name}>
                      {editingClient.name}
                    </h2>
                  </div>
                </div>
                
                <button
                  onClick={() => setEditingClient(null)}
                  className="w-8 h-8 rounded-xl bg-white/5 hover:bg-white/10 text-white/70 hover:text-white flex items-center justify-center transition-all"
                >
                  <span className="material-symbols-outlined text-[20px]">close</span>
                </button>
              </div>

              {/* Modal Body */}
              <div className="flex-1 overflow-y-auto p-6 space-y-5 custom-scrollbar">
                
                {/* Client General Info Editable Section */}
                <div className="bg-white/5 border border-white/10 rounded-2xl p-4 space-y-3.5">
                  <div className="flex items-center justify-between border-b border-white/10 pb-2.5">
                    <div className="flex items-center gap-2">
                      <span className="material-symbols-outlined text-[16px] text-purple-400">person</span>
                      <span className="text-[10px] font-black uppercase tracking-wider text-purple-300">Datos Generales del Cliente</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <label className="text-[9px] font-bold text-white/60 uppercase">Ruta:</label>
                      <select
                        value={modalRouteType}
                        onChange={(e) => setModalRouteType(e.target.value as 'Matutina' | 'Vespertina')}
                        className="bg-slate-900 border border-white/20 rounded-lg px-2.5 py-1 text-xs font-bold text-white focus:outline-none focus:ring-1 focus:ring-purple-500 cursor-pointer"
                      >
                        <option value="Matutina">🌅 Matutina (L/J)</option>
                        <option value="Vespertina">🌇 Vespertina (D/M)</option>
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[9px] font-black uppercase tracking-wider text-white/55 mb-1">Nombre Completo</label>
                      <input
                        type="text"
                        value={modalName}
                        onChange={(e) => setModalName(e.target.value.toUpperCase())}
                        className="w-full bg-white/5 border border-white/10 focus:border-purple-500 rounded-xl px-3 py-2 text-xs font-bold text-white focus:outline-none focus:ring-1 focus:ring-purple-500 uppercase transition-all"
                        placeholder="Nombre del cliente"
                      />
                    </div>
                    <div>
                      <label className="block text-[9px] font-black uppercase tracking-wider text-white/55 mb-1">Teléfono</label>
                      <input
                        type="text"
                        value={modalPhone}
                        onChange={(e) => setModalPhone(e.target.value)}
                        className="w-full bg-white/5 border border-white/10 focus:border-purple-500 rounded-xl px-3 py-2 text-xs font-mono font-bold text-white focus:outline-none focus:ring-1 focus:ring-purple-500 transition-all"
                        placeholder="Teléfono"
                      />
                    </div>
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="block text-[9px] font-black uppercase tracking-wider text-white/55">Dirección de Entrega</label>
                      <button
                        type="button"
                        onClick={handleGeocodeAddress}
                        disabled={isGeocoding}
                        className="inline-flex items-center gap-1 text-[9px] font-black text-sky-300 hover:text-sky-200 bg-sky-500/20 hover:bg-sky-500/30 px-2.5 py-1 rounded-lg border border-sky-500/30 transition-all uppercase tracking-wider cursor-pointer active:scale-95 disabled:opacity-50"
                        title="Obtener coordenadas geográficas de esta dirección automáticamente"
                      >
                        <span className={`material-symbols-outlined text-[13px] ${isGeocoding ? 'animate-spin' : ''}`}>my_location</span>
                        <span>{isGeocoding ? 'Geocodificando...' : 'Geocodificar Dirección'}</span>
                      </button>
                    </div>
                    <textarea
                      value={modalLocation}
                      onChange={(e) => setModalLocation(e.target.value)}
                      rows={2}
                      className="w-full bg-white/5 border border-white/10 focus:border-purple-500 rounded-xl px-3 py-2 text-xs font-medium text-white focus:outline-none focus:ring-1 focus:ring-purple-500 transition-all"
                      placeholder="Calle, Número, Colonia, Municipio..."
                    />
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="block text-[9px] font-black uppercase tracking-wider text-white/55">Coordenadas GPS</label>
                        {modalLat && modalLng && (modalLat !== 0 || modalLng !== 0) ? (
                          <span className="text-[8px] font-black text-emerald-400 uppercase tracking-widest">● Coordenadas OK</span>
                        ) : (
                          <span className="text-[8px] font-black text-rose-400 uppercase tracking-widest">● Sin Coordenadas</span>
                        )}
                      </div>
                      <div className="flex gap-2">
                        <input
                          type="number"
                          step="0.000001"
                          value={modalLat || ''}
                          onChange={(e) => setModalLat(parseFloat(e.target.value) || 0)}
                          className="w-1/2 bg-white/5 border border-white/10 focus:border-purple-500 rounded-xl px-2.5 py-1.5 text-xs font-mono font-bold text-white focus:outline-none focus:ring-1 focus:ring-purple-500"
                          placeholder="Latitud"
                        />
                        <input
                          type="number"
                          step="0.000001"
                          value={modalLng || ''}
                          onChange={(e) => setModalLng(parseFloat(e.target.value) || 0)}
                          className="w-1/2 bg-white/5 border border-white/10 focus:border-purple-500 rounded-xl px-2.5 py-1.5 text-xs font-mono font-bold text-white focus:outline-none focus:ring-1 focus:ring-purple-500"
                          placeholder="Longitud"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="block text-[9px] font-black uppercase tracking-wider text-white/55 mb-1">Link de Google Maps</label>
                      <input
                        type="text"
                        value={modalLocationLink}
                        onChange={(e) => setModalLocationLink(e.target.value)}
                        className="w-full bg-white/5 border border-white/10 focus:border-purple-500 rounded-xl px-3 py-1.5 text-xs font-bold text-white focus:outline-none focus:ring-1 focus:ring-purple-500 transition-all"
                        placeholder="https://maps.google.com/..."
                      />
                    </div>
                  </div>
                </div>

                {/* Repartidor */}
                <div className="bg-white/5 border border-white/10 rounded-xl p-4">
                  <div className="space-y-1.5">
                    <label className="block text-[9px] font-black uppercase tracking-wider text-white/55">Repartidor</label>
                    <div className="relative">
                      <span className="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-purple-400 text-[18px]">sports_motorsports</span>
                      <select
                        className="w-full bg-white/5 border border-white/10 focus:border-purple-500 rounded-xl pl-10 pr-4 py-2 text-xs font-bold text-white focus:outline-none focus:ring-1 focus:ring-purple-500 transition-all appearance-none"
                        value={modalDriver}
                        onChange={(e) => setModalDriver(e.target.value.toUpperCase())}
                      >
                        <option value="SIN ASIGNAR" className="bg-slate-900">SIN ASIGNAR</option>
                        {systemDrivers.map((d) => (
                          <option key={d.id} value={(d.name || '').toUpperCase()} className="bg-slate-900">
                            {(d.name || '').toUpperCase()}
                          </option>
                        ))}
                      </select>
                      <span className="material-symbols-outlined absolute right-3 top-1/2 -translate-y-1/2 text-white/30 pointer-events-none text-[16px]">unfold_more</span>
                    </div>
                  </div>
                </div>

                {/* Dynamic Plans Manager Panel */}
                <div className="bg-blue-500/5 border border-blue-500/10 rounded-xl p-4 mt-2 space-y-4">
                  <label className="block text-[10px] font-black text-blue-400 uppercase tracking-widest flex items-center gap-2">
                    <span className="material-symbols-outlined text-[16px]">restaurant_menu</span>
                    Planes Alimenticios ({modalPlansList.length})
                  </label>

                  {modalPlansList.length === 0 ? (
                    <div className="p-3 bg-red-500/10 border border-red-500/20 text-red-400 text-xs rounded-lg text-center font-bold">
                      No has agregado ningún plan. Debes agregar al menos uno para guardar los cambios.
                    </div>
                  ) : (
                    <div className="space-y-2 max-h-[210px] overflow-y-auto pr-1 custom-scrollbar">
                      {modalPlansList.map((plan, pIdx) => {
                        const modalSubNames = splitClientNames(modalName || editingClient.name);
                        const personLabel = plan.clientName || modalSubNames[pIdx] || `Cliente #${pIdx + 1}`;
                        const currentPlanUpper = (plan.planType || 'HEALTHY').toUpperCase();
                        const planOptionsList = PLAN_OPTIONS.includes(currentPlanUpper as any)
                          ? [...PLAN_OPTIONS]
                          : [currentPlanUpper, ...PLAN_OPTIONS];

                        return (
                          <div key={plan.id || pIdx} className="flex flex-col gap-2 p-3 bg-black/40 border border-white/5 rounded-lg group hover:border-blue-500/30 transition-all">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[10px] font-black text-blue-300 uppercase tracking-wider truncate">
                                👤 {personLabel}
                              </span>
                              <button
                                type="button"
                                onClick={() => {
                                  setModalPlansList(modalPlansList.filter((_, idx) => idx !== pIdx));
                                }}
                                className="text-gray-500 hover:text-red-400 p-1 rounded-lg hover:bg-red-500/10 transition-all"
                                title="Eliminar este plan"
                              >
                                <span className="material-symbols-outlined text-[16px]">delete</span>
                              </button>
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="block text-[8px] font-bold text-gray-400 mb-0.5 uppercase tracking-wider">Plan</label>
                                <select
                                  value={currentPlanUpper}
                                  onChange={(e) => {
                                    const nextPlan = e.target.value.toUpperCase();
                                    setModalPlansList(modalPlansList.map((item, idx) => idx === pIdx ? { ...item, planType: nextPlan } : item));
                                  }}
                                  className="w-full bg-slate-900 border border-white/15 rounded-lg px-2 py-1 text-xs font-bold text-white focus:outline-none focus:ring-1 focus:ring-blue-500"
                                >
                                  {planOptionsList.map(opt => (
                                    <option key={opt} value={opt}>{opt}</option>
                                  ))}
                                </select>
                              </div>
                              <div>
                                <label className="block text-[8px] font-bold text-gray-400 mb-0.5 uppercase tracking-wider">Tiempos / Siglas</label>
                                <select
                                  value={normalizeSiglas(plan.siglas)}
                                  onChange={(e) => {
                                    const sigConfig = getSiglasConfig(e.target.value);
                                    setModalPlansList(modalPlansList.map((item, idx) => idx === pIdx ? {
                                      ...item,
                                      siglas: sigConfig.siglas,
                                      package: sigConfig.package,
                                      tiempos: sigConfig.tiempos
                                    } : item));
                                  }}
                                  className="w-full bg-slate-900 border border-white/15 rounded-lg px-2 py-1 text-xs font-bold text-white focus:outline-none focus:ring-1 focus:ring-blue-500"
                                >
                                  {SIGLAS_OPTIONS.map(opt => (
                                    <option key={opt.siglas} value={opt.siglas}>
                                      {opt.siglas} — {opt.package} ({opt.tiempos}T)
                                    </option>
                                  ))}
                                </select>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Form for adding a new plan */}
                  <div className="border-t border-white/10 pt-4 space-y-3">
                    <label className="block text-[9px] font-black text-gray-400 uppercase tracking-widest">
                      Configurar e Incorporar Nuevo Plan
                    </label>
                    
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[9px] font-bold text-gray-400 mb-1 uppercase tracking-wider">Tipo de Plan</label>
                        <select
                          className="w-full bg-black/40 border border-white/10 rounded-lg px-2.5 py-2 text-xs text-white focus:outline-none focus:ring-1 focus:ring-blue-500"
                          value={modalNewPlanType}
                          onChange={(e) => {
                            setModalNewPlanType(e.target.value);
                            if (e.target.value !== 'PERSONALIZADO') {
                              setModalNewCustomPlanName('');
                            }
                          }}
                        >
                          <option value="NINGUNO">NINGUNO</option>
                          <option value="HEALTHY">HEALTHY</option>
                          <option value="SLIM">SLIM</option>
                          <option value="STRONG">STRONG</option>
                          <option value="SLIM/HEALTHY">SLIM/HEALTHY</option>
                          <option value="PERSONALIZADO">OTRO PLAN...</option>
                        </select>
                      </div>
                      
                      <div>
                        <label className="block text-[9px] font-bold text-gray-400 mb-1 uppercase tracking-wider">Paquete Contratado</label>
                        <select
                          className="w-full bg-black/40 border border-white/10 rounded-lg px-2.5 py-2 text-xs text-white focus:outline-none focus:ring-1 focus:ring-blue-500"
                          value={modalNewPackage}
                          onChange={(e) => {
                            const pkg = e.target.value;
                            setModalNewPackage(pkg);
                            if (pkg !== 'Personalizado...') {
                              setModalNewSiglas(PACKAGE_SIGLAS[pkg] || 'C');
                            }
                          }}
                        >
                          <option value="Comida">C — Comida (1 tiempo)</option>
                          <option value="Comida + Cena">C+C — Comida + Cena (2 tiempos)</option>
                          <option value="Desayuno + Comida">D+C — Desayuno + Comida (2 tiempos)</option>
                          <option value="Desayuno + Comida + Cena">D+C+C — Desayuno + Comida + Cena (3 tiempos)</option>
                          <option value="Desayuno">De — Desayuno (1 tiempo)</option>
                          <option value="Cena">Ce — Cena (1 tiempo)</option>
                          <option value="Desayuno + Cena">D+Ce — Desayuno + Cena (2 tiempos)</option>
                          <option value="Personalizado...">Personalizado / Otro...</option>
                        </select>
                      </div>
                    </div>

                    {modalNewPlanType === 'PERSONALIZADO' && (
                      <div>
                        <label className="block text-[9px] font-bold text-gray-400 mb-1 uppercase tracking-wider">Nombre del Plan Personalizado</label>
                        <input
                          type="text"
                          placeholder="Ej: KETO, VEGAN..."
                          className="w-full bg-black/40 border border-white/10 rounded-lg px-2.5 py-2 text-xs text-white focus:outline-none focus:ring-1 focus:ring-blue-500 uppercase font-bold"
                          value={modalNewCustomPlanName}
                          onChange={(e) => setModalNewCustomPlanName(e.target.value)}
                        />
                      </div>
                    )}

                    {modalNewPackage === 'Personalizado...' && (
                      <div>
                        <label className="block text-[9px] font-bold text-gray-400 mb-1 uppercase tracking-wider">Tiempos del Plan (Platillos por día)</label>
                        <input
                          type="number"
                          min="1"
                          placeholder="Ej: 4, 5"
                          className="w-full bg-black/40 border border-white/10 rounded-lg px-2.5 py-2 text-xs text-white focus:outline-none focus:ring-1 focus:ring-blue-500 font-mono"
                          value={modalNewCustomTiempos}
                          onChange={(e) => setModalNewCustomTiempos(parseInt(e.target.value) || 1)}
                        />
                      </div>
                    )}

                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[9px] font-bold text-gray-400 mb-1 uppercase tracking-wider">Siglas de Comida (Referencia)</label>
                        <input
                          type="text"
                          disabled
                          placeholder="Ej: C"
                          className="w-full bg-black/20 border border-white/5 rounded-lg px-2.5 py-2 text-xs text-gray-400 font-mono cursor-not-allowed"
                          value={modalNewSiglas}
                        />
                      </div>
                      
                      <div className="flex items-end">
                        <button
                          type="button"
                          onClick={() => {
                            const finalPlanType = modalNewPlanType === 'PERSONALIZADO' 
                              ? (modalNewCustomPlanName.trim().toUpperCase() || 'OTRO') 
                              : modalNewPlanType;
                            
                            const finalTiempos = modalNewPackage === 'Personalizado...' 
                              ? modalNewCustomTiempos 
                              : (PACKAGE_TIEMPOS[modalNewPackage] || 1);

                            const modalSubNames = splitClientNames(modalName || editingClient.name);
                            const nextIdx = modalPlansList.length;

                            const newPlanItem: PlanItem = {
                              id: Date.now().toString(),
                              clientName: modalSubNames[nextIdx] || (modalName || editingClient.name).trim(),
                              planType: finalPlanType,
                              package: modalNewPackage,
                              siglas: modalNewSiglas || 'C',
                              tiempos: finalTiempos
                            };

                            setModalPlansList([...modalPlansList, newPlanItem]);

                            // Reset custom inputs
                            if (modalNewPlanType === 'PERSONALIZADO') {
                              setModalNewCustomPlanName('');
                            }
                          }}
                          className="w-full py-2 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white rounded-lg text-[10px] font-bold uppercase tracking-wider flex items-center justify-center gap-1.5 transition-all shadow-md active:scale-95 border border-white/5"
                        >
                          <span className="material-symbols-outlined text-[14px]">add_circle</span>
                          Agregar Plan
                        </button>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Exclusions / Allergies */}
                <div className="space-y-1.5">
                  <label className="block text-[9px] font-black uppercase tracking-wider text-white/55">Exclusiones / Alergias</label>
                  <div className="relative">
                    <span className="material-symbols-outlined absolute left-3 top-2.5 text-purple-400 text-[18px]">warning</span>
                    <textarea
                      rows={2}
                      className="w-full bg-white/5 border border-white/10 focus:border-purple-500 rounded-xl pl-10 pr-4 py-2 text-xs font-medium text-white focus:outline-none focus:ring-1 focus:ring-purple-500 transition-all placeholder-white/30 resize-none"
                      placeholder="Ninguna (Ej. Sin gluten, no picante...)"
                      value={modalExclusions}
                      onChange={(e) => setModalExclusions(e.target.value)}
                    />
                  </div>
                </div>

                {/* Acceso a Colonia Privada / Caseta */}
                <div className="p-4 rounded-xl bg-amber-500/5 border border-amber-500/20 space-y-3">
                  <label className="block text-[10px] font-black uppercase tracking-wider text-amber-400 flex items-center gap-2">
                    <span className="material-symbols-outlined text-[16px]">vpn_key</span>
                    Acceso a Colonia Privada / Caseta
                  </label>
                  <p className="text-[10px] text-white/50 leading-tight">
                    PIN numérico de caseta o código QR para que el repartidor tenga acceso expedito al fraccionamiento.
                  </p>

                  <div className="space-y-1">
                    <label className="block text-[9px] font-bold text-white/60 uppercase">Código Numérico / PIN / Interfón</label>
                    <input
                      type="text"
                      className="w-full bg-white/5 border border-white/10 focus:border-amber-500 rounded-xl px-3 py-2 text-xs text-white focus:outline-none font-mono"
                      placeholder="Ej: 4590#, Interfón 204, Pedir pase..."
                      value={modalAccessCode}
                      onChange={(e) => setModalAccessCode(e.target.value)}
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="block text-[9px] font-bold text-white/60 uppercase">Código QR de Acceso (Imagen, Enlace o Código)</label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        className="flex-1 bg-white/5 border border-white/10 focus:border-amber-500 rounded-xl px-3 py-2 text-xs text-white focus:outline-none font-mono"
                        placeholder="https://... o texto/código del QR"
                        value={modalAccessQr}
                        onChange={(e) => setModalAccessQr(e.target.value)}
                      />
                      <label className="cursor-pointer px-3 py-2 bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/30 rounded-xl text-xs font-bold flex items-center gap-1 transition-all">
                        <span className="material-symbols-outlined text-[16px]">upload_file</span>
                        <span>Subir QR</span>
                        <input
                          type="file"
                          accept="image/*"
                          className="hidden"
                          onChange={(e) => {
                            const file = e.target.files?.[0];
                            if (file) {
                              const reader = new FileReader();
                              reader.onloadend = () => {
                                setModalAccessQr(reader.result as string);
                                showFeedbackToast('Imagen del QR cargada con éxito');
                              };
                              reader.readAsDataURL(file);
                            }
                          }}
                        />
                      </label>
                    </div>

                    {modalAccessQr && (
                      <div className="mt-2 p-3 bg-black/40 rounded-xl border border-amber-500/30 flex items-center gap-3">
                        <div className="w-16 h-16 bg-white p-1 rounded-lg flex items-center justify-center shrink-0 shadow">
                          <img
                            src={modalAccessQr.startsWith('data:image/') || modalAccessQr.match(/\.(jpeg|jpg|gif|png|webp)($|\?)/i) || modalAccessQr.startsWith('http')
                              ? modalAccessQr
                              : `https://quickchart.io/qr?text=${encodeURIComponent(modalAccessQr)}&size=200`}
                            alt="Previsualización QR"
                            className="w-full h-full object-contain"
                            onError={(e) => {
                              (e.target as HTMLImageElement).src = `https://quickchart.io/qr?text=${encodeURIComponent(modalAccessQr)}&size=200`;
                            }}
                          />
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center justify-between">
                            <span className="text-[10px] font-bold text-amber-400 uppercase">Vista previa de QR</span>
                            <button
                              type="button"
                              onClick={() => setModalAccessQr('')}
                              className="text-[10px] text-red-400 hover:text-red-300 underline font-bold cursor-pointer"
                            >
                              Quitar
                            </button>
                          </div>
                          <p className="text-[10px] text-gray-400 truncate mt-0.5 font-mono">
                            {modalAccessQr.startsWith('data:image/') ? 'Imagen de captura cargada' : modalAccessQr}
                          </p>
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                {/* Real-time Bags Calculator Card */}
                {(() => {
                  const bagsCalc = calculateBagsFromPlans(
                    modalPlansList,
                    modalName || editingClient.name,
                    modalExtraDishes,
                    currentDayIndex
                  );
                  const sumTiempos = bagsCalc.totalTiempos;
                  const dishesSunMon = (sumTiempos * 3) + modalExtraDishes;
                  const bagsSunMon = bagsCalc.bagsSunMon;
                  
                  const dishesWedSun = (sumTiempos * 4) + modalExtraDishes;
                  const bagsWedSun = bagsCalc.bagsWedSun;
                  
                  const isSundayOrMonday = bagsCalc.activeCycle === 'DOM_LUN_3D';
                  
                  return (
                     <div className="bg-pink-500/5 border border-pink-500/10 rounded-xl p-4 mt-2 space-y-3">
                      <label className="block text-[10px] font-black text-pink-400 uppercase tracking-widest flex items-center gap-2">
                        <span className="material-symbols-outlined text-[16px]">shopping_bag</span>
                        Cálculo de Bolsas en Tiempo Real {modalPlansList.length > 1 ? `(${modalPlansList.length} clientes en el domicilio)` : ''}
                      </label>
                      
                      {/* Sunday/Monday (3 days) */}
                      <div className={`flex items-center justify-between p-3 rounded-lg border transition-all ${isSundayOrMonday ? 'bg-pink-500/10 border-pink-500/30' : 'bg-black/20 border-white/5 opacity-70'}`}>
                        <div className="flex flex-col gap-0.5">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-bold text-white">Entrega Domingo / Lunes (Lun, Mar, Mié)</span>
                            {isSundayOrMonday && (
                              <span className="bg-pink-500 text-white font-black text-[8px] px-1.5 py-0.5 rounded-full uppercase tracking-wider animate-pulse">ACTIVA</span>
                            )}
                          </div>
                          <span className="text-[10px] text-gray-400 font-mono">
                            3 días × ({sumTiempos} platillos/día) + {modalExtraDishes} extras = {dishesSunMon} platillos (máx 6/bolsa por cliente)
                          </span>
                        </div>
                        <div className="text-right">
                          <div className="bg-pink-500/20 text-pink-300 font-mono font-black text-sm px-3 py-1.5 rounded-lg border border-pink-500/30 flex items-center gap-1">
                            {bagsSunMon} <span className="text-[10px] font-bold">{bagsSunMon === 1 ? 'BOLSA' : 'BOLSAS'}</span>
                          </div>
                        </div>
                      </div>

                      {/* Wednesday/Thursday + Weekend (4 days) */}
                      <div className={`flex items-center justify-between p-3 rounded-lg border transition-all ${!isSundayOrMonday ? 'bg-pink-500/10 border-pink-500/30' : 'bg-black/20 border-white/5 opacity-70'}`}>
                        <div className="flex flex-col gap-0.5">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-bold text-white">Entrega Mié / Jue + Sábado y Domingo</span>
                            {!isSundayOrMonday && (
                              <span className="bg-pink-500 text-white font-black text-[8px] px-1.5 py-0.5 rounded-full uppercase tracking-wider animate-pulse">ACTIVA</span>
                            )}
                          </div>
                          <span className="text-[10px] text-gray-400 font-mono">
                            4 días (Jue, Vie, Sáb, Dom) × ({sumTiempos} platillos/día) + {modalExtraDishes} extras = {dishesWedSun} platillos
                          </span>
                        </div>
                        <div className="text-right">
                          <div className="bg-pink-500/20 text-pink-300 font-mono font-black text-sm px-3 py-1.5 rounded-lg border border-pink-500/30 flex items-center gap-1">
                            {bagsWedSun} <span className="text-[10px] font-bold">{bagsWedSun === 1 ? 'BOLSA' : 'BOLSAS'}</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })()}

              </div>

              {/* Modal Footer */}
              <div className="p-6 border-t border-white/10 bg-white/2 flex items-center justify-end gap-3 shrink-0">
                <button
                  type="button"
                  onClick={() => setEditingClient(null)}
                  className="px-5 py-2 bg-white/5 hover:bg-white/10 text-white text-[10px] font-black uppercase tracking-wider rounded-xl transition-all"
                >
                  Cancelar
                </button>
                
                <button
                  type="button"
                  onClick={handleSaveModal}
                  disabled={modalPlansList.length === 0}
                  className="px-6 py-2 bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-700 hover:to-indigo-700 text-white text-[10px] font-black uppercase tracking-wider rounded-xl shadow-lg shadow-purple-600/10 hover:shadow-purple-600/25 transition-all flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <span className="material-symbols-outlined text-[15px]">save</span>
                  Guardar Cambios
                </button>
              </div>

            </div>
          </div>
        );
      })()}

      {/* ── ROUTE SEQUENCE OPTIMIZATION MODAL ────────────────────────────────── */}
      {isOptimizeModalOpen && (
        <div className="fixed inset-0 bg-slate-950/70 backdrop-blur-md z-50 flex items-center justify-center p-4">
          <div className="bg-[#051024] text-white w-full max-w-2xl max-h-[90vh] rounded-[2rem] border border-white/10 shadow-2xl flex flex-col overflow-hidden animate-in fade-in zoom-in-95 duration-200">
            
            {/* Modal Header */}
            <div className="p-6 pb-4 border-b border-white/10 flex items-center justify-between bg-gradient-to-r from-blue-950/20 to-indigo-950/20 shrink-0">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-blue-500/10 text-blue-400 flex items-center justify-center border border-blue-500/20">
                  <span className="material-symbols-outlined text-[22px]">map</span>
                </div>
                <div>
                  <h3 className="text-[10px] font-black uppercase tracking-widest text-blue-400">Eficientar Recorrido</h3>
                  <h2 className="text-base font-black text-white uppercase mt-0.5">
                    Optimizar Secuencia de Ruta ({selectedRoute === 'Matutina' ? '🌅 Matutina' : '🌇 Vespertina'})
                  </h2>
                </div>
              </div>
              
              <button
                onClick={() => setIsOptimizeModalOpen(false)}
                className="w-8 h-8 rounded-xl bg-white/5 hover:bg-white/10 text-white/70 hover:text-white flex items-center justify-center transition-all"
              >
                <span className="material-symbols-outlined text-[20px]">close</span>
              </button>
            </div>

            {/* Modal Body */}
            <div className="flex-1 overflow-y-auto p-6 space-y-4 custom-scrollbar">
              
              {/* Configuration Panel */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 bg-white/5 border border-white/10 rounded-2xl p-4">
                
                {/* Selector de Punto de Inicio */}
                <div className="space-y-1">
                  <label className="block text-[8px] font-black uppercase tracking-widest text-white/50">📍 Punto de Partida (Origen)</label>
                  <select
                    className="w-full bg-black/40 border border-white/10 rounded-xl px-3 py-2 text-xs font-bold text-white focus:outline-none focus:ring-1 focus:ring-blue-500 appearance-none cursor-pointer"
                    value={selectedOriginId}
                    onChange={(e) => setSelectedOriginId(e.target.value)}
                  >
                    <option value="DEFAULT" className="bg-slate-900">Cocina Healthy Dreams (Central)</option>
                    {origins.map(origin => (
                      <option key={origin.id} value={origin.id} className="bg-slate-900">
                        {origin.name.toUpperCase()} ({origin.address})
                      </option>
                    ))}
                  </select>
                </div>

                {/* Tipo de Ruta / Retorno */}
                <div className="space-y-1 flex flex-col justify-center">
                  <label className="block text-[8px] font-black uppercase tracking-widest text-white/50 mb-2">🏁 Retorno al Inicio</label>
                  <label className="flex items-center gap-2 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={isClosedRoute}
                      onChange={(e) => setIsClosedRoute(e.target.checked)}
                      className="rounded border-white/10 bg-black/40 text-blue-600 focus:ring-blue-500 focus:ring-opacity-25"
                    />
                    <span className="text-xs font-bold text-white/80">Retornar a Cocina al Finalizar</span>
                  </label>
                </div>

              </div>

              {/* Driver Select Dropdown */}
              <div className="space-y-1">
                <label className="block text-[8px] font-black uppercase tracking-widest text-white/50">🚚 Chofer a Optimizar</label>
                <select
                  className="w-full bg-black/40 border border-white/10 rounded-xl px-3 py-2 text-xs font-bold text-white focus:outline-none focus:ring-1 focus:ring-blue-500 appearance-none cursor-pointer"
                  value={selectedDriverForOptimize}
                  onChange={(e) => setSelectedDriverForOptimize(e.target.value.toUpperCase())}
                >
                  {activeDriversForRoute.length === 0 ? (
                    <option className="bg-slate-900">NO HAY CHOFERES CON CLIENTES ACTIVOS</option>
                  ) : (
                    activeDriversForRoute.map(driver => (
                      <option key={driver} value={driver} className="bg-slate-900">
                        {driver} ({parsedClients.filter(c => c.routeType === selectedRoute && c.isActive && c.driver.trim().toUpperCase() === driver).length} paradas)
                      </option>
                    ))
                  )}
                </select>
              </div>

              {/* Optimization Methods Card Group */}
              <div className="space-y-2">
                <label className="block text-[8px] font-black uppercase tracking-widest text-white/50">⚡ Métodos de Optimización de Ruta</label>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                  {/* Local Heuristic */}
                  <button
                    type="button"
                    onClick={handleAutoOptimize}
                    disabled={localOptimizeStops.length === 0 || isOptimizingAll || isSavingRouteOrder}
                    className="p-3 bg-white/5 border border-white/10 hover:bg-blue-600/10 hover:border-blue-500/40 text-white rounded-xl text-left transition-all active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed group flex flex-col gap-1 cursor-pointer"
                  >
                    <div className="flex items-center gap-1.5 text-blue-400 font-black text-[10px] uppercase tracking-wider">
                      <span className="material-symbols-outlined text-[16px]">calculate</span>
                      Local (Aprox.)
                    </div>
                    <span className="text-[9px] font-semibold text-white/50 leading-tight">Matemático lineal (Haversine). Rápido, gratis e ilimitado.</span>
                  </button>

                  {/* Google Maps */}
                  <button
                    type="button"
                    onClick={handleGoogleMapsOptimize}
                    disabled={isOptimizingAll || isSavingRouteOrder || localOptimizeStops.length === 0 || localOptimizeStops.filter(s => s.lat && s.lng && !isNaN(s.lat) && !isNaN(s.lng) && s.lat !== 0 && s.lng !== 0).length > 23}
                    className="p-3 bg-white/5 border border-white/10 hover:bg-emerald-600/10 hover:border-emerald-500/40 text-white rounded-xl text-left transition-all active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed group flex flex-col gap-1 cursor-pointer"
                    title={localOptimizeStops.filter(s => s.lat && s.lng && !isNaN(s.lat) && !isNaN(s.lng) && s.lat !== 0 && s.lng !== 0).length > 23 ? "Máximo 23 paradas para Google Maps" : "Optimizar con tráfico real"}
                  >
                    <div className="flex items-center gap-1.5 text-emerald-400 font-black text-[10px] uppercase tracking-wider">
                      <span className="material-symbols-outlined text-[16px]">traffic</span>
                      Google Maps
                    </div>
                    <span className="text-[9px] font-semibold text-white/50 leading-tight">
                      {localOptimizeStops.filter(s => s.lat && s.lng && !isNaN(s.lat) && !isNaN(s.lng) && s.lat !== 0 && s.lng !== 0).length > 23 
                        ? "Deshabilitado: Excede el límite de 23 paradas permitidas por Google." 
                        : "Callejero real considerando sentidos y tráfico en vivo (< 24 paradas)."}
                    </span>
                  </button>

                  {/* OSRM Local Docker */}
                  <button
                    type="button"
                    onClick={handleOsrmOptimize}
                    disabled={localOptimizeStops.length === 0 || isOptimizingAll || isSavingRouteOrder}
                    className="p-3 bg-white/5 border border-white/10 hover:bg-purple-600/10 hover:border-purple-500/40 text-white rounded-xl text-left transition-all active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed group flex flex-col gap-1 cursor-pointer"
                  >
                    <div className="flex items-center gap-1.5 text-purple-400 font-black text-[10px] uppercase tracking-wider">
                      <span className="material-symbols-outlined text-[16px]">dns</span>
                      OSRM (Docker)
                    </div>
                    <span className="text-[9px] font-semibold text-white/50 leading-tight">Callejero local gratuito e ilimitado (computadora del usuario en puerto 5000).</span>
                  </button>

                  {/* Batch Docker Optimization */}
                  <button
                    type="button"
                    onClick={handleOptimizeAndDistributeAll}
                    disabled={activeDriversForRoute.length === 0 || isOptimizingAll || isSavingRouteOrder}
                    className="p-3 bg-gradient-to-br from-purple-900/40 via-indigo-900/40 to-blue-900/40 border border-purple-500/40 hover:border-purple-400/60 hover:bg-purple-600/20 text-white rounded-xl text-left transition-all active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed group flex flex-col gap-1 cursor-pointer relative overflow-hidden shadow-lg shadow-purple-900/20"
                    title="Optimiza con OSRM (Docker) y aplica la secuencia a las hojas de TODOS los choferes automáticamente"
                  >
                    <div className="flex items-center gap-1.5 text-amber-400 font-black text-[10px] uppercase tracking-wider">
                      <span className={`material-symbols-outlined text-[16px] text-amber-400 ${isOptimizingAll ? 'animate-spin' : ''}`}>
                        {isOptimizingAll ? 'sync' : 'bolt'}
                      </span>
                      Optimizar y Distribuir Todo
                    </div>
                    <span className="text-[9px] font-semibold text-purple-200/70 leading-tight">
                      {isOptimizingAll 
                        ? "Optimizando y distribuyendo todas las rutas..." 
                        : `Optimiza con Docker y distribuye a todos los repartidores (${activeDriversForRoute.length}) en 1-click.`}
                    </span>
                  </button>
                </div>
              </div>

              {/* Stops list with manual arrows */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="block text-[8px] font-black uppercase tracking-widest text-white/50">📋 Secuencia de Visitas ({localOptimizeStops.length} Paradas)</label>
                  
                  {localOptimizeStops.length > 0 && (
                    <a
                      href={getGoogleMapsRouteUrl()}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-[10px] text-blue-400 hover:text-blue-300 font-bold flex items-center gap-1 transition-colors"
                      title="Ver el itinerario completo trazado en Google Maps"
                    >
                      <span className="material-symbols-outlined text-[14px]">map</span>
                      Ver Ruta en Google Maps ↗
                    </a>
                  )}
                </div>

                {localOptimizeStops.length === 0 ? (
                  <div className="py-12 border border-dashed border-white/10 rounded-2xl text-center text-white/40 text-xs font-bold bg-white/2">
                    Ninguna parada de entrega activa encontrada para este chofer.
                  </div>
                ) : (
                  <div className="space-y-1.5 max-h-[30vh] overflow-y-auto pr-1 custom-scrollbar">
                    {localOptimizeStops.map((stop, index) => {
                      const hasCoords = stop.lat && stop.lng && stop.lat !== 0 && stop.lng !== 0;

                      return (
                        <div key={stop.id} className="flex items-center justify-between p-2.5 bg-black/40 border border-white/5 hover:border-white/10 rounded-xl group transition-all">
                          <div className="flex items-center gap-3 min-w-0">
                            {/* Sequence Number Badge */}
                            <span className="w-6 h-6 rounded-lg bg-blue-500/20 text-blue-300 border border-blue-500/20 flex items-center justify-center font-mono font-black text-xs shrink-0 select-none">
                              {index + 1}
                            </span>
                            
                            <div className="flex flex-col min-w-0">
                              <span className="text-xs font-black uppercase text-white truncate max-w-[280px]">
                                {stop.name}
                              </span>
                              <span className="text-[9px] text-white/50 truncate max-w-[320px]">
                                {stop.location || 'Sin dirección'}
                              </span>
                            </div>
                          </div>

                          <div className="flex items-center gap-2 shrink-0">
                            {/* Coordinate Warning */}
                            {!hasCoords && (
                              <span className="material-symbols-outlined text-[16px] text-amber-500" title="Cliente sin coordenadas. Se agrupará al final.">
                                error
                              </span>
                            )}

                            {/* Manual Reordering Controls */}
                            <button
                              onClick={() => handleMoveStop(index, 'up')}
                              disabled={index === 0 || isOptimizingAll || isSavingRouteOrder}
                              className="w-7 h-7 rounded-lg bg-white/5 hover:bg-white/10 text-white/70 hover:text-white flex items-center justify-center transition-all disabled:opacity-20"
                            >
                              <span className="material-symbols-outlined text-[18px]">arrow_upward</span>
                            </button>

                            <button
                              onClick={() => handleMoveStop(index, 'down')}
                              disabled={index === localOptimizeStops.length - 1 || isOptimizingAll || isSavingRouteOrder}
                              className="w-7 h-7 rounded-lg bg-white/5 hover:bg-white/10 text-white/70 hover:text-white flex items-center justify-center transition-all disabled:opacity-20"
                            >
                              <span className="material-symbols-outlined text-[18px]">arrow_downward</span>
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

            </div>

            {/* Modal Footer */}
            <div className="p-6 border-t border-white/10 bg-white/2 flex flex-col sm:flex-row items-center justify-between gap-3 shrink-0">
              <button
                type="button"
                onClick={() => setIsOptimizeModalOpen(false)}
                disabled={isOptimizingAll || isSavingRouteOrder}
                className="w-full sm:w-auto px-5 py-2 bg-white/5 hover:bg-white/10 text-white text-[10px] font-black uppercase tracking-wider rounded-xl transition-all disabled:opacity-50"
              >
                Cancelar
              </button>
              
              <div className="flex flex-col sm:flex-row items-center gap-2.5 w-full sm:w-auto">
                <button
                  type="button"
                  onClick={handleOptimizeAndDistributeAll}
                  disabled={activeDriversForRoute.length === 0 || isOptimizingAll || isSavingRouteOrder}
                  className="w-full sm:w-auto px-6 py-2 bg-gradient-to-r from-purple-600 via-indigo-600 to-blue-600 hover:from-purple-500 hover:to-blue-500 text-white text-[10px] font-black uppercase tracking-wider rounded-xl shadow-lg shadow-purple-600/20 hover:shadow-purple-600/35 transition-all flex items-center justify-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                  title="Optimizar con OSRM (Docker) y aplicar secuencia a las hojas de TODOS los repartidores"
                >
                  <span className={`material-symbols-outlined text-[15px] ${isOptimizingAll ? 'animate-spin' : ''}`}>
                    {isOptimizingAll ? 'sync' : 'bolt'}
                  </span>
                  {isOptimizingAll ? 'Optimizando Todo...' : 'Optimizar y Distribuir Todo'}
                </button>

                <button
                  type="button"
                  onClick={handleSaveRouteOrder}
                  disabled={localOptimizeStops.length === 0 || isSavingRouteOrder || isOptimizingAll}
                  className="w-full sm:w-auto px-6 py-2 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-700 hover:to-indigo-700 text-white text-[10px] font-black uppercase tracking-wider rounded-xl shadow-lg shadow-blue-600/10 hover:shadow-blue-600/25 transition-all flex items-center justify-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  <span className={`material-symbols-outlined text-[15px] ${isSavingRouteOrder && !isOptimizingAll ? 'animate-spin' : ''}`}>
                    {isSavingRouteOrder && !isOptimizingAll ? 'sync' : 'save'}
                  </span>
                  {isSavingRouteOrder && !isOptimizingAll ? 'Guardando...' : 'Aplicar Secuencia'}
                </button>
              </div>
            </div>

          </div>
        </div>
      )}

      {/* Modal de Motor Automático de Distribución Vial (VRP + OSRM) */}
      <AIRouteSuggestionModal
        isOpen={isAiModalOpen}
        onClose={() => {
          setIsAiModalOpen(false);
          setAiModalInitialResult(null);
          setAiModalAlreadyApplied(false);
        }}
        onImplement={async (suggestion: AISuggestionResult, opts) => {
          showFeedbackToast(
            opts.distributeSheets
              ? '🤖 Guardando asignaciones y distribuyendo hojas de reparto...'
              : '🤖 Guardando asignaciones optimizadas en Supabase...'
          );
          try {
            const { updatedCount, distributedDrivers, unconfiguredDrivers } =
              await applySuggestionToSystem(suggestion, opts);

            const uncfgMsg =
              unconfiguredDrivers.length > 0
                ? ` (Sin hoja: ${unconfiguredDrivers.join(', ')})`
                : '';

            showFeedbackToast(
              opts.distributeSheets
                ? `✅ ¡Rutas aplicadas y distribuidas! ${updatedCount} clientes asignados en ${distributedDrivers} hojas${uncfgMsg}.`
                : `✅ ¡Rutas guardadas en BD! Actualizadas ${updatedCount} asignaciones.`
            );
            setAiModalInitialResult(suggestion);
            setAiModalAlreadyApplied(true);
            setIsAiModalOpen(false);
          } catch (err: any) {
            console.error('[ClientManager] Error implementing optimized route:', err);
            showFeedbackToast(`❌ ${err?.message || 'Error al implementar las rutas optimizadas.'}`);
          }
        }}
        clients={parsedClients.filter(c => c.routeType === selectedRoute && c.isActive)}
        routeType={selectedRoute}
        allAvailableDrivers={systemDrivers.map(d => d.name.trim().toUpperCase())}
        systemDrivers={systemDrivers}
        startLat={selectedOriginCoords.lat}
        startLng={selectedOriginCoords.lng}
        initialResult={aiModalInitialResult}
        alreadyApplied={aiModalAlreadyApplied}
        onUndoApplied={lastDistributionBackup ? handleUndoLastAutoDistribute : undefined}
      />

      {/* Modal de Confirmación de Eliminación Definitiva */}
      {clientToDelete && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4"
          onClick={() => {
            if (!isDeletingClient) setClientToDelete(null);
          }}
        >
          <div
            className="w-full max-w-md bg-white rounded-2xl border border-rose-200 shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-150"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="bg-gradient-to-r from-rose-600 to-red-600 px-5 py-4 flex items-center gap-3 text-white">
              <div className="w-10 h-10 rounded-xl bg-white/15 border border-white/25 flex items-center justify-center shrink-0">
                <span className="material-symbols-outlined text-[24px]">delete_forever</span>
              </div>
              <div className="min-w-0">
                <h3 className="text-sm font-black uppercase tracking-wider leading-tight">
                  Eliminar registro definitivamente
                </h3>
                <p className="text-[11px] text-rose-100 font-semibold mt-0.5">
                  Esta acción es permanente y no se puede deshacer
                </p>
              </div>
            </div>

            {/* Body */}
            <div className="p-5 space-y-4">
              <p className="text-xs sm:text-sm font-bold text-slate-800 leading-relaxed">
                ¿Estás de acuerdo en eliminar definitivamente este registro del{' '}
                <span className="text-rose-700 font-black">sistema web</span>, de la{' '}
                <span className="text-rose-700 font-black">base de datos interna</span> y de la{' '}
                <span className="text-rose-700 font-black">hoja de cálculo</span>?
              </p>

              {/* Client Summary Card */}
              <div className="rounded-xl bg-slate-50 border border-slate-200 p-3 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-black text-slate-900 uppercase truncate" title={clientToDelete.name}>
                    {clientToDelete.name}
                  </span>
                  <span
                    className={`text-[9px] font-black uppercase px-2 py-0.5 rounded shrink-0 ${
                      (clientToDelete.routeType || selectedRoute) === 'Vespertina'
                        ? 'bg-amber-100 text-amber-800 border border-amber-200'
                        : 'bg-blue-100 text-blue-800 border border-blue-200'
                    }`}
                  >
                    {(clientToDelete.routeType || selectedRoute) === 'Vespertina' ? '🌇 Vespertina' : '🌅 Matutina'}
                  </span>
                </div>
                <p className="text-[11px] text-slate-600 font-medium break-words">
                  <span className="font-bold text-slate-500">Dirección:</span>{' '}
                  {clientToDelete.location || 'Sin dirección registrada'}
                </p>
                <p className="text-[10px] font-bold text-slate-500">
                  Estado actual:{' '}
                  <span className={clientToDelete.isActive ? 'text-emerald-700' : 'text-rose-700'}>
                    {clientToDelete.isActive ? 'ACTIVO' : 'INACTIVO'}
                  </span>
                </p>
              </div>

              {/* Scope checklist */}
              <ul className="space-y-1.5 text-[11px] font-bold text-slate-700 bg-rose-50/70 border border-rose-200/80 rounded-xl p-3">
                <li className="flex items-center gap-2">
                  <span className="material-symbols-outlined text-[15px] text-rose-600 shrink-0">web</span>
                  <span>Se quitará inmediatamente del sistema web y rutas.</span>
                </li>
                <li className="flex items-center gap-2">
                  <span className="material-symbols-outlined text-[15px] text-rose-600 shrink-0">database</span>
                  <span>Se eliminará definitivamente de la base de datos interna (Supabase).</span>
                </li>
                <li className="flex items-center gap-2">
                  <span className="material-symbols-outlined text-[15px] text-rose-600 shrink-0">table_view</span>
                  <span>Se eliminará su fila correspondiente en Google Sheets (activos e inactivos).</span>
                </li>
              </ul>
            </div>

            {/* Footer */}
            <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setClientToDelete(null)}
                disabled={isDeletingClient}
                className="px-4 py-2 rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 font-black text-xs uppercase tracking-wider transition-colors disabled:opacity-50"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleConfirmDeleteClient}
                disabled={isDeletingClient}
                className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-black text-xs uppercase tracking-wider shadow-sm transition-all active:scale-95 disabled:opacity-60"
              >
                <span className={`material-symbols-outlined text-[16px] ${isDeletingClient ? 'animate-spin' : ''}`}>
                  {isDeletingClient ? 'progress_activity' : 'delete_forever'}
                </span>
                <span>{isDeletingClient ? 'Eliminando...' : 'Sí, eliminar'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};

export default ClientManager;
