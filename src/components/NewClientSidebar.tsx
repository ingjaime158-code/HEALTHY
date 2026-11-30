import React, { useState, useEffect, useMemo } from 'react';
import { useMap } from '@vis.gl/react-google-maps';
import { useAppStore } from '../store/useStore';
import { addBusiness, getBusinesses, getDrivers, Driver, Business } from '../services/dataService';
import { pushToGoogleSheets } from '../services/googleSheetsService';
import { parseClientProfile, serializeClientProfile, formatCompactPlanTypes, ClientPlanItem } from '../utils/clientProfile';
import { calculateBagsFromPlans } from '../utils/bagCalculator';
import { useHealthyDreamsStore } from '../store/useHealthyDreamsStore';

type PlanItem = ClientPlanItem;

interface Props {
    showToast: (message: string, type?: 'success' | 'error' | 'info') => void;
    setBusinesses: (biz: any[]) => void;
}

const extractCoordsFromLink = (link: string) => {
    const atMatch = link.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
    if (atMatch) return `${atMatch[1]}, ${atMatch[2]}`;
    const qMatch = link.match(/[?&](?:q|query)=(-?\d+\.\d+),(-?\d+\.\d+)/);
    if (qMatch) return `${qMatch[1]}, ${qMatch[2]}`;
    return null;
};

export const NewClientSidebar: React.FC<Props> = ({ showToast, setBusinesses }) => {
    const map = useMap();
    const isSidebarOpen = useAppStore(state => state.isSidebarOpen);
    const setSidebarOpen = useAppStore(state => state.setSidebarOpen);
    const newClient = useAppStore(state => state.newClient);
    const setNewClient = useAppStore(state => state.setNewClient);
    const resetNewClient = useAppStore(state => state.resetNewClient);
    const setSelectingFor = useAppStore(state => state.setSelectingFor);
    const setDraftMarker = useAppStore(state => state.setDraftMarker);
    const [creatingTrip, setCreatingTrip] = useState(false);
    const [systemDrivers, setSystemDrivers] = useState<Driver[]>([]);
    
    // Plans list state
    const [plansList, setPlansList] = useState<PlanItem[]>([]);

    // State for first customer draft when combining clients at same address
    const [firstCustomerDraft, setFirstCustomerDraft] = useState<{
        name: string;
        phone: string;
        exclusions: string;
        plans: PlanItem[];
        extraDishes: number;
    } | null>(null);

    // Sub-form states for configuring new plan
    const [newPlanType, setNewPlanType] = useState('HEALTHY');
    const [newPackage, setNewPackage] = useState('Comida');
    const [newSiglas, setNewSiglas] = useState('C');
    const [newCustomPlanName, setNewCustomPlanName] = useState('');
    const [newCustomTiempos, setNewCustomTiempos] = useState(1);

    const [extraDishes, setExtraDishes] = useState(0);

    // Acceso a colonia privada / caseta
    const [accessCode, setAccessCode] = useState('');
    const [accessQr, setAccessQr] = useState('');

    const packageTiempos: Record<string, number> = {
        'Comida': 1,
        'Comida + Cena': 2,
        'Desayuno + Comida': 2,
        'Desayuno + Comida + Cena': 3,
        'Desayuno + Cena': 2,
        'Desayuno': 1,
        'Cena': 1
    };

    const packageSiglas: Record<string, string> = {
        'Comida': 'C',
        'Comida + Cena': 'C+C',
        'Desayuno + Comida': 'D+C',
        'Desayuno + Comida + Cena': 'D+C+C',
        'Desayuno + Cena': 'D+Ce',
        'Desayuno': 'De',
        'Cena': 'Ce'
    };

    useEffect(() => {
        if (newPackage !== 'Personalizado...') {
            const defaultSiglas = packageSiglas[newPackage];
            if (defaultSiglas) {
                setNewSiglas(defaultSiglas);
            }
        }
    }, [newPackage]);

    useEffect(() => {
        getDrivers().then(setSystemDrivers).catch(console.error);
    }, []);

    // Auto-populate Google Maps location link when coordinates change
    useEffect(() => {
        if (newClient.coords) {
            const parts = newClient.coords.split(',').map(s => s.trim());
            if (parts.length === 2) {
                const lat = parseFloat(parts[0]);
                const lng = parseFloat(parts[1]);
                if (!isNaN(lat) && !isNaN(lng)) {
                    const generated = `https://www.google.com/maps?q=${lat},${lng}`;
                    if (newClient.locationLink !== generated) {
                        setNewClient({ locationLink: generated });
                    }
                }
            }
        }
    }, [newClient.coords, newClient.locationLink, setNewClient]);

    const today = new Date();
    const dayOfWeek = today.getDay();
    const previewPlans = firstCustomerDraft
        ? [...firstCustomerDraft.plans, ...plansList]
        : plansList;
    const previewName = firstCustomerDraft
        ? `${firstCustomerDraft.name} & ${newClient.name || 'CLIENTE 2'}`
        : (newClient.name || 'CLIENTE');
    const previewExtra = firstCustomerDraft
        ? firstCustomerDraft.extraDishes + extraDishes
        : extraDishes;

    const bagsCalc = calculateBagsFromPlans(previewPlans, previewName, previewExtra, dayOfWeek);
    const sumTiempos = bagsCalc.totalTiempos;
    const totalPlansCount = previewPlans.length;

    const dishesSunMon = (sumTiempos * 3) + previewExtra;
    const bagsSunMon = bagsCalc.bagsSunMon;

    const dishesWedThu = (sumTiempos * 4) + previewExtra;
    const bagsWedThu = bagsCalc.bagsWedSun;

    const isSundayOrMonday = bagsCalc.activeCycle === 'DOM_LUN_3D';
    const activeBags = bagsCalc.activeBags;

    // Zustand system clients for duplicate detection
    const systemClients = useHealthyDreamsStore(state => state.clients);
    const fetchClientsAndDrivers = useHealthyDreamsStore(state => state.fetchClientsAndDrivers);

    useEffect(() => {
        fetchClientsAndDrivers();
    }, [fetchClientsAndDrivers]);

    const cleanString = (str: string) =>
        (str || '')
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .toLowerCase()
            .replace(/[^a-z0-9]/g, "");

    const cleanPhone = (phone: string) =>
        (phone || '').replace(/\D/g, '');

    const duplicateStatus = useMemo(() => {
        const rawName = (newClient.name || '').trim();
        const normName = cleanString(rawName);
        const rawAddress = (newClient.address || '').trim();
        const normAddress = cleanString(rawAddress);
        const rawPhone = cleanPhone(newClient.phone || '');

        if (!normName && rawPhone.length < 10) {
            return null;
        }

        let exactMatch: Business | null = null;
        let recurringMatch: Business | null = null;

        for (const c of systemClients) {
            const cNormName = cleanString(c.name || '');
            const cNormAddress = cleanString(c.location || '');
            const cNormPhone = cleanPhone(c.phone || '');

            // Phone exact match (at least 10 digits)
            const isSamePhone = rawPhone.length >= 10 && cNormPhone.length >= 10 && (cNormPhone.includes(rawPhone) || rawPhone.includes(cNormPhone));

            // Name match
            const isSameName = normName.length >= 3 && cNormName.length >= 3 && normName === cNormName;

            // Address match
            const isSameAddress = normAddress.length >= 5 && cNormAddress.length >= 5 && (
                normAddress === cNormAddress ||
                normAddress.includes(cNormAddress) ||
                cNormAddress.includes(normAddress)
            );

            if ((isSameName && isSameAddress) || (isSamePhone && rawPhone.length >= 10)) {
                exactMatch = c;
                break;
            }

            if (isSameName && normAddress.length >= 5 && !isSameAddress) {
                recurringMatch = c;
            }
        }

        if (exactMatch) {
            let isActive = true;
            try {
                if (exactMatch.email && exactMatch.email.startsWith('{')) {
                    const parsed = JSON.parse(exactMatch.email);
                    if (parsed.isActive === false) isActive = false;
                }
            } catch (e) {}

            return {
                type: 'EXACT' as const,
                client: exactMatch,
                isActive,
                message: `Ya existe un cliente con los mismos datos: "${exactMatch.name}" en Ruta ${exactMatch.routeType || 'Sin Ruta'} (${isActive ? 'Activo' : 'Inactivo'}). Dirección: "${exactMatch.location || 'Sin dirección registrada'}".`
            };
        }

        if (recurringMatch) {
            return {
                type: 'RECURRING' as const,
                client: recurringMatch,
                message: `Cliente recurrente detectado: "${recurringMatch.name}" ya existe con dirección "${recurringMatch.location || 'N/A'}". Esta nueva dirección se registrará como sucursal o dirección adicional válida.`
            };
        }

        return null;
    }, [newClient.name, newClient.address, newClient.phone, systemClients]);

    const handleClearAndReset = () => {
        resetNewClient();
        setSelectingFor(null);
        setDraftMarker(null);
        setPlansList([]);
        setNewPlanType('HEALTHY');
        setNewPackage('Comida');
        setNewSiglas('C');
        setNewCustomPlanName('');
        setNewCustomTiempos(1);
        setExtraDishes(0);
        setFirstCustomerDraft(null);
        setAccessCode('');
        setAccessQr('');
    };

    return (
        <div className={`absolute top-4 left-4 bottom-4 z-[800] w-[540px] flex flex-col glass-panel bg-black/80 border border-white/10 rounded-2xl shadow-2xl overflow-hidden transition-all duration-300 ease-in-out ${isSidebarOpen ? 'translate-x-0 opacity-100 pointer-events-auto' : '-translate-x-[120%] opacity-0 pointer-events-none'}`}>
            <div className="px-5 py-4 border-b border-white/10 flex justify-between items-center bg-white/5 shrink-0">
                <button
                    type="button"
                    title="Limpiar todos los campos y comenzar un nuevo registro"
                    onClick={handleClearAndReset}
                    className="flex items-center gap-2 group bg-transparent border-none outline-none cursor-pointer"
                >
                    <div className="w-8 h-8 rounded-lg bg-primary/20 flex items-center justify-center group-hover:bg-primary/40 transition-colors">
                        <span className="material-symbols-outlined text-primary text-[18px] group-hover:rotate-180 transition-transform duration-300">refresh</span>
                    </div>
                    <h3 className="text-base font-bold text-white uppercase tracking-wide group-hover:text-primary transition-colors">Nuevo Cliente</h3>
                </button>
                <button onClick={() => {
                    setSidebarOpen(false);
                    handleClearAndReset();
                }} className="text-gray-400 hover:text-white transition-colors p-1 rounded-lg hover:bg-white/10">
                    <span className="material-symbols-outlined">close</span>
                </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-4 scrollbar-hide">
                <div className="space-y-4">
                    {firstCustomerDraft && (
                        <div className="bg-purple-500/10 border border-purple-500/20 text-purple-300 text-xs rounded-xl p-3.5 flex items-center justify-between font-bold shadow-md shadow-purple-900/5 animate-pulse shrink-0">
                            <div className="flex items-center gap-2">
                                <span className="material-symbols-outlined text-[16px] text-purple-400">house</span>
                                <span>Misma casa con: <strong className="text-white uppercase">{firstCustomerDraft.name}</strong></span>
                            </div>
                            <button 
                                type="button"
                                onClick={() => {
                                    setFirstCustomerDraft(null);
                                    showToast('Se canceló la captura combinada', 'info');
                                }}
                                className="text-purple-400 hover:text-red-400 text-[10px] uppercase font-black bg-purple-500/10 hover:bg-purple-500/20 px-2.5 py-1 rounded-lg transition-colors border border-purple-500/20"
                            >
                                Cancelar
                            </button>
                        </div>
                    )}
                    {duplicateStatus && duplicateStatus.type === 'EXACT' && (
                        <div className="bg-red-500/15 border border-red-500/40 text-red-300 text-xs rounded-xl p-3.5 flex flex-col gap-1.5 font-medium shadow-lg shadow-red-950/20">
                            <div className="flex items-center gap-2 font-bold text-red-200 uppercase tracking-wide">
                                <span className="material-symbols-outlined text-[18px] text-red-400">warning</span>
                                <span>Cliente Duplicado Detectado</span>
                            </div>
                            <p className="text-[11px] leading-relaxed text-red-200/90">{duplicateStatus.message}</p>
                            <span className="text-[10px] text-red-300/70 font-semibold italic">El registro está bloqueado para evitar datos duplicados. Si deseas modificar este cliente, edítalo desde Gestión de Clientes.</span>
                        </div>
                    )}

                    {duplicateStatus && duplicateStatus.type === 'RECURRING' && (
                        <div className="bg-sky-500/15 border border-sky-500/40 text-sky-200 text-xs rounded-xl p-3.5 flex flex-col gap-1.5 font-medium shadow-lg shadow-sky-950/20">
                            <div className="flex items-center gap-2 font-bold text-sky-300 uppercase tracking-wide">
                                <span className="material-symbols-outlined text-[18px] text-sky-400">add_location_alt</span>
                                <span>Nueva Dirección para Cliente Recurrente</span>
                            </div>
                            <p className="text-[11px] leading-relaxed text-sky-200/90">{duplicateStatus.message}</p>
                        </div>
                    )}

                    <div>
                        <label className="block text-[10px] font-bold text-gray-400 mb-1.5 uppercase tracking-wider">Nombre del Cliente</label>
                        <input
                            type="text"
                            placeholder="Nombre del nuevo cliente"
                            className="w-full bg-black/30 border border-white/10 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:ring-1 focus:ring-primary placeholder-gray-500 transition-all uppercase"
                            value={newClient.name}
                            onChange={(e) => setNewClient({ name: e.target.value })}
                        />
                    </div>
                    <div>
                        <label className="block text-[10px] font-bold text-gray-400 mb-1.5 uppercase tracking-wider">Teléfono</label>
                        <input
                            type="tel"
                            placeholder="Ej: 81 1234 5678"
                            className="w-full bg-black/30 border border-white/10 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:ring-1 focus:ring-primary placeholder-gray-500 transition-all font-mono"
                            value={newClient.phone}
                            onChange={(e) => setNewClient({ phone: e.target.value.replace(/\D/g, '') })}
                        />
                    </div>
                    <div>
                        <label className="block text-[10px] font-bold text-gray-400 mb-1.5 uppercase tracking-wider">Dirección</label>
                        <textarea
                            placeholder="Calle, Número, Colonia..."
                            className="w-full bg-black/30 border border-white/10 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:ring-1 focus:ring-primary placeholder-gray-500 transition-all min-h-[80px]"
                            value={newClient.address}
                            onChange={(e) => setNewClient({ address: e.target.value })}
                        />
                        <button 
                            onClick={() => {
                                if (!newClient.address) return showToast('Ingresa una dirección primero', 'info');
                                const geocoder = new window.google.maps.Geocoder();
                                geocoder.geocode({ address: newClient.address }, (results, status) => {
                                    if (status === 'OK' && results && results[0]) {
                                        const loc = results[0].geometry.location;
                                        const lat = loc.lat();
                                        const lng = loc.lng();
                                        setNewClient({ coords: `${lat.toFixed(6)}, ${lng.toFixed(6)}` });
                                        setDraftMarker({ lat, lng });
                                        if (map) {
                                            map.panTo({ lat, lng });
                                            map.setZoom(17);
                                        }
                                    } else {
                                        alert('No se pudo encontrar la ubicación de esa dirección');
                                    }
                                });
                            }}
                            className="mt-1.5 w-full py-2 bg-blue-600/20 border border-blue-500/30 text-blue-400 hover:bg-blue-600/30 rounded-lg text-[10px] font-bold uppercase tracking-wider transition-all"
                        >
                            Detectar por Dirección
                        </button>
                    </div>
                    <div>
                        <label className="block text-[10px] font-bold text-gray-400 mb-1.5 uppercase tracking-wider">Link de Ubicación (Google Maps)</label>
                        <input
                            type="text"
                            placeholder="https://maps.google.com/..."
                            className="w-full bg-black/30 border border-white/10 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:ring-1 focus:ring-primary placeholder-gray-500 transition-all"
                            value={newClient.locationLink}
                            onChange={(e) => {
                                const link = e.target.value;
                                const coords = extractCoordsFromLink(link);
                                if (coords) {
                                    const [latStr, lngStr] = coords.split(',');
                                    const lat = parseFloat(latStr.trim());
                                    const lng = parseFloat(lngStr.trim());
                                    setNewClient({ 
                                        locationLink: link,
                                        coords: coords
                                    });
                                    setDraftMarker({ lat, lng });
                                    if (map) {
                                        map.panTo({ lat, lng });
                                        map.setZoom(17);
                                    }
                                } else {
                                    setNewClient({ locationLink: link });
                                }
                             }}
                        />
                        <div className="flex gap-2 mt-1.5">
                            <button 
                                onClick={() => {
                                    const link = newClient.locationLink;
                                    if (!link) return showToast('Ingresa un link primero', 'info');
                                    
                                    const coords = extractCoordsFromLink(link);
                                    if (coords) {
                                        const [latStr, lngStr] = coords.split(',');
                                        const lat = parseFloat(latStr.trim());
                                        const lng = parseFloat(lngStr.trim());
                                        
                                        setNewClient({ coords });
                                        setDraftMarker({ lat, lng });
                                        
                                        if (map) {
                                            map.panTo({ lat, lng });
                                            map.setZoom(17);
                                        }
                                        alert('Ubicación encontrada y centrada en el mapa.');
                                    } else {
                                        alert('Este es un enlace corto (maps.app.goo.gl) que no contiene coordenadas directamente.\n\nEl sistema abrirá el mapa en una pestaña nueva para que puedas copiar la dirección o ver el punto, pero se recomienda usar "Detectar por Dirección" aquí mismo.');
                                        window.open(link, '_blank');
                                    }
                                }}
                                className="flex-1 py-2 bg-blue-600/30 border border-blue-500/40 text-blue-300 hover:bg-blue-600/40 rounded-lg text-[10px] font-bold uppercase tracking-wider transition-all"
                            >
                                <div className="flex items-center justify-center gap-1">
                                    <span className="material-symbols-outlined text-[14px]">explore</span>
                                    Encontrar en Mapa
                                </div>
                            </button>
                            <button 
                                onClick={() => {
                                    if (newClient.coords) {
                                        const parts = newClient.coords.split(',').map(s => parseFloat(s.trim()));
                                        if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
                                            setDraftMarker({ lat: parts[0], lng: parts[1] });
                                            alert('Se ha colocado un pin en las coordenadas detectadas. Puedes moverlo en el mapa.');
                                            return;
                                        }
                                    }
                                    alert('No se detectaron coordenadas. Usa "Detectar por Dirección" o mueve el pin manualmente.');
                                }}
                                className="flex-1 py-2 bg-amber-600/20 border border-amber-500/30 text-amber-400 hover:bg-amber-600/30 rounded-lg text-[10px] font-bold uppercase tracking-wider transition-all"
                            >
                                Poner Pin
                            </button>
                        </div>
                    </div>
                    <div>
                        <label className="block text-[10px] font-bold text-gray-400 mb-1.5 uppercase tracking-wider">Ubicación (Coordenadas)</label>
                        <input
                            type="text"
                            placeholder="Lat, Lng"
                            className="w-full bg-black/30 border border-white/10 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:ring-1 focus:ring-primary placeholder-gray-500 transition-all font-mono"
                            value={newClient.coords}
                            onChange={(e) => {
                                const val = e.target.value;
                                setNewClient({ coords: val });
                                const parts = val.split(',').map(s => parseFloat(s.trim()));
                                if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
                                    setDraftMarker({ lat: parts[0], lng: parts[1] });
                                }
                            }}
                        />
                    </div>
                    
                    {/* Dynamic Plans Manager Panel */}
                    <div className="bg-blue-500/5 border border-blue-500/10 rounded-xl p-4 mt-2 space-y-4">
                        <label className="block text-[10px] font-black text-blue-400 uppercase tracking-widest flex items-center gap-2">
                            <span className="material-symbols-outlined text-[16px]">restaurant_menu</span>
                            Planes Alimenticios ({plansList.length})
                        </label>

                        {plansList.length === 0 ? (
                            <div className="p-3 bg-red-500/10 border border-red-500/20 text-red-400 text-xs rounded-lg text-center font-bold">
                                No has agregado ningún plan. Debes agregar al menos uno para guardar el cliente.
                            </div>
                        ) : (
                            <div className="space-y-2 max-h-[220px] overflow-y-auto pr-1">
                                {plansList.map((plan) => (
                                    <div key={plan.id} className="flex items-center justify-between p-3 bg-black/40 border border-white/5 rounded-lg group hover:border-blue-500/30 transition-all">
                                        <div className="flex flex-col gap-0.5">
                                            <div className="flex items-center gap-2">
                                                <span className="bg-blue-500/20 text-blue-300 text-[10px] font-black px-2 py-0.5 rounded uppercase tracking-wider">
                                                    {plan.planType}
                                                </span>
                                                <span className="text-xs text-white font-bold">{plan.package}</span>
                                            </div>
                                            <div className="flex items-center gap-3 text-[10px] text-gray-400 font-mono mt-0.5">
                                                <span>Siglas: <strong className="text-gray-200 font-bold">{plan.siglas}</strong></span>
                                                <span>•</span>
                                                <span>Platos/día: <strong className="text-gray-200 font-bold">{plan.tiempos}</strong></span>
                                            </div>
                                        </div>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                setPlansList(plansList.filter(p => p.id !== plan.id));
                                            }}
                                            className="text-gray-500 hover:text-red-400 p-1.5 rounded-lg hover:bg-red-500/10 transition-all opacity-0 group-hover:opacity-100 focus:opacity-100"
                                            title="Eliminar este plan"
                                        >
                                            <span className="material-symbols-outlined text-[18px]">delete</span>
                                        </button>
                                    </div>
                                ))}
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
                                        value={newPlanType}
                                        onChange={(e) => {
                                            setNewPlanType(e.target.value);
                                            if (e.target.value !== 'PERSONALIZADO') {
                                                setNewCustomPlanName('');
                                            }
                                        }}
                                    >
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
                                        value={newPackage}
                                        onChange={(e) => {
                                            const pkg = e.target.value;
                                            setNewPackage(pkg);
                                            if (pkg !== 'Personalizado...') {
                                                setNewSiglas(packageSiglas[pkg] || 'C');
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

                            {newPlanType === 'PERSONALIZADO' && (
                                <div>
                                    <label className="block text-[9px] font-bold text-gray-400 mb-1 uppercase tracking-wider">Nombre del Plan Personalizado</label>
                                    <input
                                        type="text"
                                        placeholder="Ej: KETO, VEGAN..."
                                        className="w-full bg-black/40 border border-white/10 rounded-lg px-2.5 py-2 text-xs text-white focus:outline-none focus:ring-1 focus:ring-blue-500 uppercase"
                                        value={newCustomPlanName}
                                        onChange={(e) => setNewCustomPlanName(e.target.value)}
                                    />
                                </div>
                            )}

                            {newPackage === 'Personalizado...' && (
                                <div>
                                    <label className="block text-[9px] font-bold text-gray-400 mb-1 uppercase tracking-wider">Tiempos del Plan (Platillos por día)</label>
                                    <input
                                        type="number"
                                        min="1"
                                        placeholder="Ej: 4, 5"
                                        className="w-full bg-black/40 border border-white/10 rounded-lg px-2.5 py-2 text-xs text-white focus:outline-none focus:ring-1 focus:ring-blue-500 font-mono"
                                        value={newCustomTiempos}
                                        onChange={(e) => setNewCustomTiempos(parseInt(e.target.value) || 1)}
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
                                        className="w-full bg-black/20 border border-white/5 rounded-lg px-2.5 py-2 text-xs text-gray-400 uppercase font-mono cursor-not-allowed"
                                        value={newSiglas}
                                    />
                                </div>
                                <div className="flex items-end">
                                    <button
                                        type="button"
                                        onClick={() => {
                                            const finalPlanType = newPlanType === 'PERSONALIZADO' 
                                                ? (newCustomPlanName.trim().toUpperCase() || 'OTRO') 
                                                : newPlanType;
                                            
                                            const finalTiempos = newPackage === 'Personalizado...' 
                                                ? newCustomTiempos 
                                                : (packageTiempos[newPackage] || 1);

                                            const newPlanItem: PlanItem = {
                                                id: Date.now().toString(),
                                                clientName: (newClient.name || '').trim().toUpperCase() || undefined,
                                                planType: finalPlanType,
                                                package: newPackage,
                                                siglas: newSiglas || 'C',
                                                tiempos: finalTiempos
                                            };

                                            setPlansList([...plansList, newPlanItem]);

                                            // Reset custom inputs
                                            if (newPlanType === 'PERSONALIZADO') {
                                                setNewCustomPlanName('');
                                            }
                                            showToast('Plan agregado con éxito', 'success');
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

                    {/* General Additional Configurations */}
                    <div className="bg-white/5 border border-white/10 rounded-xl p-4 mt-2 space-y-4">
                        <label className="block text-[10px] font-black text-gray-300 uppercase tracking-widest flex items-center gap-2">
                            <span className="material-symbols-outlined text-[16px]">settings</span>
                            Configuración Adicional
                        </label>
                        
                        <div>
                            <label className="block text-[9px] font-bold text-gray-400 mb-1 uppercase tracking-wider">Exclusiones / Alergias</label>
                            <input
                                type="text"
                                placeholder="Ej: Sin Cebolla, Sin Lácteos"
                                className="w-full bg-black/40 border border-white/10 rounded-lg px-2.5 py-2 text-xs text-white focus:outline-none focus:ring-1 focus:ring-blue-500"
                                value={newClient.exclusions}
                                onChange={(e) => setNewClient({ exclusions: e.target.value })}
                            />
                        </div>
                    </div>

                    {/* Acceso a Colonia Privada / Caseta */}
                    <div className="bg-amber-500/5 border border-amber-500/20 rounded-xl p-4 mt-2 space-y-3.5">
                        <label className="block text-[10px] font-black text-amber-400 uppercase tracking-widest flex items-center gap-2">
                            <span className="material-symbols-outlined text-[16px]">vpn_key</span>
                            Acceso a Colonia Privada / Caseta
                        </label>
                        <p className="text-[10px] text-gray-400 leading-tight">
                            Si el cliente reside en privada o fraccionamiento, ingresa el PIN de caseta o sube el código QR para que el chofer acceda de inmediato.
                        </p>

                        <div>
                            <label className="block text-[9px] font-bold text-gray-400 mb-1 uppercase tracking-wider">
                                Código Numérico / PIN / Interfón
                            </label>
                            <input
                                type="text"
                                placeholder="Ej: 4590#, Interfón 204, Pase: Familia Arana..."
                                className="w-full bg-black/40 border border-white/10 rounded-lg px-2.5 py-2 text-xs text-white focus:outline-none focus:ring-1 focus:ring-amber-500 font-mono"
                                value={accessCode}
                                onChange={(e) => setAccessCode(e.target.value)}
                            />
                        </div>

                        <div>
                            <label className="block text-[9px] font-bold text-gray-400 mb-1 uppercase tracking-wider">
                                Código QR de Acceso (Imagen, Enlace o Código)
                            </label>
                            <div className="flex gap-2">
                                <input
                                    type="text"
                                    placeholder="https://... o texto/código del QR"
                                    className="flex-1 bg-black/40 border border-white/10 rounded-lg px-2.5 py-2 text-xs text-white focus:outline-none focus:ring-1 focus:ring-amber-500 font-mono"
                                    value={accessQr}
                                    onChange={(e) => setAccessQr(e.target.value)}
                                />
                                <label className="cursor-pointer px-3 py-2 bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/30 rounded-lg text-xs font-bold flex items-center gap-1 transition-all">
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
                                                    setAccessQr(reader.result as string);
                                                    showToast('Imagen del QR cargada con éxito', 'success');
                                                };
                                                reader.readAsDataURL(file);
                                            }
                                        }}
                                    />
                                </label>
                            </div>

                            {/* Previsualización del QR */}
                            {accessQr && (
                                <div className="mt-2.5 p-3 bg-black/40 rounded-lg border border-amber-500/30 flex items-center gap-3">
                                    <div className="w-16 h-16 bg-white p-1 rounded-md flex items-center justify-center shrink-0 shadow">
                                        <img
                                            src={accessQr.startsWith('data:image/') || accessQr.match(/\.(jpeg|jpg|gif|png|webp)($|\?)/i) || accessQr.startsWith('http')
                                                ? accessQr
                                                : `https://quickchart.io/qr?text=${encodeURIComponent(accessQr)}&size=200`}
                                            alt="Previsualización QR"
                                            className="w-full h-full object-contain"
                                            onError={(e) => {
                                                (e.target as HTMLImageElement).src = `https://quickchart.io/qr?text=${encodeURIComponent(accessQr)}&size=200`;
                                            }}
                                        />
                                    </div>
                                    <div className="flex-1 min-w-0">
                                        <div className="flex items-center justify-between">
                                            <span className="text-[10px] font-bold text-amber-400 uppercase">Vista previa de QR</span>
                                            <button
                                                type="button"
                                                onClick={() => setAccessQr('')}
                                                className="text-[10px] text-red-400 hover:text-red-300 underline font-bold cursor-pointer"
                                            >
                                                Quitar
                                            </button>
                                        </div>
                                        <p className="text-[10px] text-gray-400 truncate mt-0.5 font-mono">
                                            {accessQr.startsWith('data:image/') ? 'Imagen de captura cargada' : accessQr}
                                        </p>
                                    </div>
                                </div>
                            )}
                        </div>
                    </div>

                    {/* Real-time Bags Calculator Card */}
                    <div className="bg-pink-500/5 border border-pink-500/10 rounded-xl p-4 mt-2 space-y-3">
                        <label className="block text-[10px] font-black text-pink-400 uppercase tracking-widest flex items-center gap-2">
                            <span className="material-symbols-outlined text-[16px]">shopping_bag</span>
                            Cálculo de Bolsas en Tiempo Real
                        </label>
                        
                        {/* Sunday/Monday Delivery (3 days) */}
                        <div className={`flex items-center justify-between p-3 rounded-lg border transition-all ${isSundayOrMonday ? 'bg-pink-500/10 border-pink-500/30' : 'bg-black/20 border-white/5 opacity-70'}`}>
                            <div className="flex flex-col gap-0.5">
                                <div className="flex items-center gap-2">
                                    <span className="text-xs font-bold text-white">Entrega Domingo / Lunes</span>
                                    {isSundayOrMonday && (
                                        <span className="bg-pink-500 text-white font-black text-[8px] px-1.5 py-0.5 rounded-full uppercase tracking-wider animate-pulse">ACTIVA</span>
                                    )}
                                </div>
                                <span className="text-[10px] text-gray-400 font-mono">
                                    3 días × ({sumTiempos} platillos/día) + {extraDishes} extras = {dishesSunMon} platillos
                                </span>
                            </div>
                            <div className="text-right">
                                <div className="bg-pink-500/20 text-pink-300 font-mono font-black text-sm px-3 py-1.5 rounded-lg border border-pink-500/30 flex items-center gap-1">
                                    {bagsSunMon} <span className="text-[10px] font-bold">{bagsSunMon === 1 ? 'BOLSA' : 'BOLSAS'}</span>
                                </div>
                            </div>
                        </div>

                        {/* Wednesday/Thursday Delivery + Weekend (4 days) */}
                        <div className={`flex items-center justify-between p-3 rounded-lg border transition-all ${!isSundayOrMonday ? 'bg-pink-500/10 border-pink-500/30' : 'bg-black/20 border-white/5 opacity-70'}`}>
                            <div className="flex flex-col gap-0.5">
                                <div className="flex items-center gap-2">
                                    <span className="text-xs font-bold text-white">Entrega Mié / Jue + Sábado y Domingo</span>
                                    {!isSundayOrMonday && (
                                        <span className="bg-pink-500 text-white font-black text-[8px] px-1.5 py-0.5 rounded-full uppercase tracking-wider animate-pulse">ACTIVA</span>
                                    )}
                                </div>
                                <span className="text-[10px] text-gray-400 font-mono">
                                    4 días (Jue, Vie, Sáb, Dom) × ({sumTiempos} platillos/día) + {previewExtra} extras = {dishesWedThu} platillos
                                </span>
                            </div>
                            <div className="text-right">
                                <div className="bg-pink-500/20 text-pink-300 font-mono font-black text-sm px-3 py-1.5 rounded-lg border border-pink-500/30 flex items-center gap-1">
                                    {bagsWedThu} <span className="text-[10px] font-bold">{bagsWedThu === 1 ? 'BOLSA' : 'BOLSAS'}</span>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>

                <div className="grid grid-cols-1 gap-2 mt-6">
                    {!firstCustomerDraft && (
                        <button 
                            type="button"
                            onClick={() => {
                                if (!newClient.name) return showToast('El nombre es requerido para el primer cliente', 'error');
                                if (plansList.length === 0) return showToast('Debes agregar al menos un plan para el primer cliente', 'error');
                                
                                const firstClientUpper = newClient.name.trim().toUpperCase();
                                setFirstCustomerDraft({
                                    name: firstClientUpper,
                                    phone: newClient.phone || '',
                                    exclusions: newClient.exclusions || 'Ninguna',
                                    plans: plansList.map(p => ({ ...p, clientName: firstClientUpper })),
                                    extraDishes: extraDishes
                                });

                                // Clear fields for the second customer while keeping address/location
                                setNewClient({
                                    name: '',
                                    phone: '',
                                    exclusions: 'Ninguna'
                                });
                                setPlansList([]);
                                setExtraDishes(0);

                                showToast('Dirección y mapa retenidos. Captura el segundo cliente en la misma dirección.', 'info');
                            }}
                            disabled={creatingTrip || plansList.length === 0}
                            className="w-full py-4 bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-500 hover:to-indigo-500 disabled:from-purple-800 disabled:to-indigo-800 text-white rounded-xl font-black text-sm uppercase tracking-widest shadow-xl shadow-purple-900/20 flex items-center justify-center gap-3 transition-all active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed border border-purple-500/20 mb-2"
                        >
                            <span className="material-symbols-outlined font-bold">house</span>
                            Agregar cliente en misma dirección (&amp;)
                        </button>
                    )}

                    {(() => {
                        const handleSaveClient = async (routeType: 'Matutina' | 'Vespertina') => {
                            if (duplicateStatus?.type === 'EXACT') {
                                return showToast('Registro bloqueado: este cliente ya existe en el sistema', 'error');
                            }
                            if (!newClient.name || !newClient.name.trim()) {
                                return showToast('El nombre del cliente es requerido', 'error');
                            }
                            if (plansList.length === 0) {
                                return showToast('Debes agregar al menos un plan alimenticio', 'error');
                            }

                            setCreatingTrip(true);
                            try {
                                const coordsParts = (newClient.coords || '').split(',').map(s => s.trim());
                                const lat = coordsParts.length === 2 ? parseFloat(coordsParts[0]) : 0;
                                const lng = coordsParts.length === 2 ? parseFloat(coordsParts[1]) : 0;

                                const isCombined = firstCustomerDraft !== null;
                                const currentClientUpper = newClient.name.trim().toUpperCase();
                                
                                const finalName = isCombined 
                                    ? `${firstCustomerDraft.name.trim()} & ${currentClientUpper}`.toUpperCase()
                                    : currentClientUpper;
                                
                                const finalPhone = isCombined
                                    ? [firstCustomerDraft.phone, newClient.phone].filter(Boolean).join(' / ')
                                    : newClient.phone;
                                
                                const finalExclusions = isCombined
                                    ? [firstCustomerDraft.exclusions, newClient.exclusions]
                                        .filter(e => e && e !== 'Ninguna' && e !== 'Ninguno' && e !== '')
                                        .join(' / ') || 'Ninguna'
                                    : newClient.exclusions || 'Ninguna';

                                const taggedCurrentPlans = plansList.map(p => ({ ...p, clientName: currentClientUpper }));
                                const combinedPlans = isCombined
                                    ? [...firstCustomerDraft.plans, ...taggedCurrentPlans]
                                    : taggedCurrentPlans;

                                const combinedExtraDishes = isCombined
                                    ? firstCustomerDraft.extraDishes + extraDishes
                                    : extraDishes;

                                const finalPlanType = formatCompactPlanTypes(combinedPlans.map(p => p.planType));
                                const finalSiglas = combinedPlans.map(p => p.siglas).join(' + ') || 'C';
                                const finalPackage = combinedPlans.map(p => p.package).join(' + ') || 'Comida';
                                const combinedBagsCalc = calculateBagsFromPlans(combinedPlans, finalName, combinedExtraDishes, dayOfWeek);
                                const combinedTiempos = combinedBagsCalc.totalTiempos;
                                const combinedPlansCount = combinedPlans.length;
                                const finalBags = combinedBagsCalc.activeBags;

                                // Serialize label config to the email field
                                const labelConfig = {
                                    planType: finalPlanType,
                                    plansCount: combinedPlansCount,
                                    exclusions: finalExclusions,
                                    siglas: finalSiglas,
                                    driver: 'SIN ASIGNAR',
                                    extraDishes: combinedExtraDishes,
                                    tiempos: combinedTiempos,
                                    package: finalPackage,
                                    plans: combinedPlans,
                                    accessCode: accessCode.trim(),
                                    accessQr: accessQr.trim(),
                                    isManual: true
                                };
                                const emailJson = JSON.stringify(labelConfig);

                                // 1. Guardar y verificar en Base de Datos (Supabase)
                                const savedBusiness = await addBusiness({
                                    name: finalName,
                                    type: 'Moral', 
                                    location: newClient.address,
                                    phone: finalPhone,
                                    lat,
                                    lng,
                                    locationLink: newClient.locationLink,
                                    routeType,
                                    email: emailJson,
                                    accessCode: accessCode.trim(),
                                    accessQr: accessQr.trim()
                                } as any);

                                if (!savedBusiness) {
                                    throw new Error('No se pudo confirmar el guardado en la base de datos');
                                }

                                // 2. Guardar y verificar en Hoja de Cálculo (Google Sheets)
                                let sheetOk = false;
                                try {
                                    const baseExcl = labelConfig.exclusions && labelConfig.exclusions !== 'Ninguna' ? labelConfig.exclusions : '';
                                    const displayExcl = accessCode.trim()
                                        ? (baseExcl ? `${baseExcl} | 🔑 Acceso: ${accessCode.trim()}` : `🔑 Acceso: ${accessCode.trim()}`)
                                        : (baseExcl || 'Ninguna');

                                    sheetOk = await pushToGoogleSheets(routeType, {
                                        name: finalName,
                                        phone: finalPhone,
                                        address: newClient.address,
                                        locationLink: newClient.locationLink,
                                        coords: newClient.coords,
                                        bags: finalBags,
                                        planType: labelConfig.planType,
                                        plansCount: labelConfig.plansCount,
                                        exclusions: displayExcl,
                                        siglas: labelConfig.siglas,
                                        driver: labelConfig.driver,
                                        tiempos: labelConfig.tiempos,
                                        isActive: true,
                                        accessCode: accessCode.trim(),
                                        accessQr: accessQr.trim()
                                    });
                                } catch (sheetErr) {
                                    console.warn('[NewClientSidebar] Error en sincronización con Google Sheets:', sheetErr);
                                    sheetOk = false;
                                }

                                // 3. Notificación de éxito verificada
                                if (sheetOk) {
                                    showToast(`✅ ¡Cliente guardado exitosamente en el sistema y en Google Sheets (${routeType.toUpperCase()})!`, 'success');
                                } else {
                                    showToast(`✅ ¡Cliente guardado en el sistema (${routeType.toUpperCase()})! Sincronizando en segundo plano con Google Sheets.`, 'success');
                                }

                                // 4. Limpiar toda la ventana de nuevo cliente
                                handleClearAndReset();

                                // 5. Cerrar la ventana para evitar confusiones
                                setSidebarOpen(false);

                                // 6. Refrescar listas de clientes en el mapa y store
                                getBusinesses().then(setBusinesses);
                                useHealthyDreamsStore.getState().fetchClientsAndDrivers(true);
                            } catch (err: any) {
                                console.error(err);
                                showToast('Error al guardar cliente: ' + (err.message || 'Fallo de conexión'), 'error');
                            } finally {
                                setCreatingTrip(false);
                            }
                        };

                        return (
                            <>
                                <button 
                                    type="button"
                                    onClick={() => handleSaveClient('Matutina')}
                                    disabled={creatingTrip || plansList.length === 0 || duplicateStatus?.type === 'EXACT'}
                                    className="w-full py-4 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white rounded-xl font-black text-sm uppercase tracking-widest shadow-xl shadow-blue-900/20 flex items-center justify-center gap-3 transition-all active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                                >
                                    <span className={`material-symbols-outlined font-bold ${creatingTrip ? 'animate-spin' : ''}`}>
                                        {creatingTrip ? 'sync' : 'wb_twilight'}
                                    </span>
                                    {creatingTrip ? 'Guardando y verificando...' : (firstCustomerDraft ? 'Guardar Ambos en Ruta Matutina' : 'Guardar en Ruta Matutina')}
                                </button>

                                <button 
                                    type="button"
                                    onClick={() => handleSaveClient('Vespertina')}
                                    disabled={creatingTrip || plansList.length === 0 || duplicateStatus?.type === 'EXACT'}
                                    className="w-full py-4 bg-gradient-to-r from-amber-600 to-orange-600 hover:from-amber-500 hover:to-orange-500 text-white rounded-xl font-black text-sm uppercase tracking-widest shadow-xl shadow-orange-900/20 flex items-center justify-center gap-3 transition-all active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                                >
                                    <span className={`material-symbols-outlined font-bold ${creatingTrip ? 'animate-spin' : ''}`}>
                                        {creatingTrip ? 'sync' : 'wb_sunny'}
                                    </span>
                                    {creatingTrip ? 'Guardando y verificando...' : (firstCustomerDraft ? 'Guardar Ambos en Ruta Vespertina' : 'Guardar en Ruta Vespertina')}
                                </button>
                            </>
                        );
                    })()}
                </div>
            </div>
        </div>
    );
};
