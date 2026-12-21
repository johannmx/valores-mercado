import Fastify from 'fastify';
import type { FastifyRequest, FastifyReply } from 'fastify';
import axios from 'axios';
import cors from '@fastify/cors';
import fs from 'fs';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import NodeCache from 'node-cache';

// Set a default timeout of 10 seconds for all external API requests to prevent hanging connections
axios.defaults.timeout = 10000;

// Security Enhancement: Set maximum response size to 500KB to prevent DoS via memory exhaustion from upstream APIs
axios.defaults.maxContentLength = 500000;
axios.defaults.maxBodyLength = 500000;

// Security Enhancement: Prevent Server-Side Request Forgery (SSRF) by disabling HTTP redirects
axios.defaults.maxRedirects = 0;

const server = Fastify({
    logger: true,
    // Security Enhancement: Only trust proxies from local network to prevent IP spoofing rate-limit bypass
    trustProxy: ['127.0.0.1', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'],
    // Security Enhancement: Limit request body size to 10KB to prevent DoS via payload memory exhaustion
    bodyLimit: 10485
});

const PORT = (process.env.PORT && parseInt(process.env.PORT)) || 3001;
const DATA_DIR = 'data';
const HISTORY_FILE = `${DATA_DIR}/history.json`;

// Cache configuration: 60 seconds standard TTL
const rateCache = new NodeCache({ stdTTL: 60, checkperiod: 60 });

// In-memory cache for historical data to avoid repeated disk I/O and JSON parsing overhead
export let inMemoryHistory: HistoryItem[] = [];

// Security Middleware
server.register(helmet, {
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'", "https://umami.johatech.ar"],
            connectSrc: ["'self'", "https://umami.johatech.ar"],
            styleSrc: ["'self'", "'unsafe-inline'"],
            imgSrc: ["'self'", "data:"],
            fontSrc: ["'self'", "data:"],
            frameAncestors: ["'none'"],
            objectSrc: ["'none'"],
        },
    },
    referrerPolicy: { policy: 'no-referrer-when-downgrade' },
    hsts: { maxAge: 31536000, includeSubDomains: true },
    xContentTypeOptions: true,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    crossOriginOpenerPolicy: { policy: 'same-origin' },
});

server.addHook('onRequest', async (request, reply) => {
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), browsing-topics=()');
});

// Security Enhancement: Use a validated array of domains for CORS instead of blindly parsing environment variables
const getStricterCorsOrigins = (): string[] => {
    const defaultOrigins = process.env.NODE_ENV === 'production'
        ? []
        : [
            'http://localhost:5173',
            'http://localhost:4173',
            'http://localhost:3000'
        ];

    if (!process.env.ALLOWED_ORIGINS) {
        return defaultOrigins;
    }

    // Parse and strictly validate origins to ensure they are valid URLs
    const envOrigins = process.env.ALLOWED_ORIGINS.split(',')
        .map(origin => origin.trim())
        .filter(origin => {
            try {
                const url = new URL(origin);
                return url.protocol === 'http:' || url.protocol === 'https:';
            } catch {
                return false;
            }
        });

    return [...new Set([...defaultOrigins, ...envOrigins])];
};

server.register(cors, {
    origin: getStricterCorsOrigins(),
    methods: ['GET'],
    allowedHeaders: ['Content-Type']
});

server.register(rateLimit, {
    max: 100,
    timeWindow: '15 minutes',
    errorResponseBuilder: function (request, context) {
        return {
            statusCode: 429,
            error: 'Too Many Requests',
            message: 'Too many requests, please try again later.'
        }
    }
});

// Ensure data directory exists
if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

// URLs de APIs externas
const DOLAR_API_ARS_URL = 'https://dolarapi.com/v1/dolares';
const DOLAR_API_VES_URL = 'https://ve.dolarapi.com/v1/dolares/paralelo';
const DOLAR_API_VES_OFFICIAL_URL = 'https://ve.dolarapi.com/v1/dolares/oficial';
const DOLAR_API_UYU_URL = 'https://uy.dolarapi.com/v1/cotizaciones/usd';
const DOLAR_API_CLP_URL = 'https://cl.dolarapi.com/v1/cotizaciones/usd';
const DOLAR_API_BRL_URL = 'https://br.dolarapi.com/v1/cotacoes/usd';
const DOLAR_API_UYU_AR_URL = 'https://dolarapi.com/v1/cotizaciones/uyu';
const DOLAR_API_CLP_AR_URL = 'https://dolarapi.com/v1/cotizaciones/clp';
const DOLAR_API_BRL_AR_URL = 'https://dolarapi.com/v1/cotizaciones/brl';
const DOLAR_API_EURO_URL = 'https://dolarapi.com/v1/cotizaciones/eur';
const DOLAR_API_VES_EURO_OFFICIAL_URL = 'https://ve.dolarapi.com/v1/euros/oficial';
const DOLAR_API_VES_EURO_PARALELO_URL = 'https://ve.dolarapi.com/v1/euros/paralelo';
const DOLAR_API_STATUS_URL = 'https://dolarapi.com/v1/estado';
const BINANCE_API_URL = 'https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT';
const WALLBIT_RATES_URLS = {
    ARS_TO_USD: 'https://api.wallbit.io/api/public/v1/rates?source_currency=ARS&dest_currency=USD',
    USD_TO_ARS: 'https://api.wallbit.io/api/public/v1/rates?source_currency=USD&dest_currency=ARS'
} as const;

export type WallbitDirection = keyof typeof WALLBIT_RATES_URLS;

interface WallbitPairState {
    lastRate: number;
    lastFetched: number;
}

interface WallbitState {
    pairs: Record<WallbitDirection, WallbitPairState>;
    cooldownUntil: number;
}

let wallbitState: WallbitState = {
    pairs: {
        ARS_TO_USD: { lastRate: 0, lastFetched: 0 },
        USD_TO_ARS: { lastRate: 0, lastFetched: 0 }
    },
    cooldownUntil: 0
};

const WALLBIT_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const WALLBIT_DEFAULT_COOLDOWN_MS = 60 * 1000; // 1 minute on 429 if no retry-after header

export const fetchWallbitRate = async (direction: WallbitDirection = 'ARS_TO_USD'): Promise<{ rate: number; success: boolean }> => {
    const apiKey = process.env.WALLBIT_API_KEY;
    if (!apiKey) {
        return { rate: 0, success: false };
    }

    const now = Date.now();
    const pairState = wallbitState.pairs[direction];

    // If we have a fresh cached rate, return it immediately without hitting API
    if (pairState.lastRate > 0 && (now - pairState.lastFetched) < WALLBIT_CACHE_TTL_MS) {
        return { rate: pairState.lastRate, success: true };
    }

    // If currently in cooldown due to a previous 429 rate limit
    if (now < wallbitState.cooldownUntil) {
        return { rate: pairState.lastRate, success: false };
    }

    try {
        const response = await axios.get(WALLBIT_RATES_URLS[direction], {
            headers: {
                'X-API-Key': apiKey,
                'User-Agent': 'ValoresMercado/1.0 (+https://github.com/johannmx/valores-mercado)',
                'Accept': 'application/json'
            },
            timeout: 8000
        });

        const rate = response.data?.data?.rate || 0;
        if (typeof rate === 'number' && rate > 0) {
            pairState.lastRate = rate;
            pairState.lastFetched = now;
            return { rate, success: true };
        }

        return { rate: pairState.lastRate || 0, success: false };
    } catch (error: any) {
        const status = error?.response?.status;
        if (status === 429) {
            const retryAfterHeader = error?.response?.headers?.['retry-after'];
            let waitMs = WALLBIT_DEFAULT_COOLDOWN_MS;
            if (retryAfterHeader) {
                const parsed = parseInt(retryAfterHeader, 10);
                if (!isNaN(parsed) && parsed > 0) {
                    waitMs = parsed * 1000;
                }
            } else if (error?.response?.data?.retry_after) {
                const parsed = parseInt(error.response.data.retry_after, 10);
                if (!isNaN(parsed) && parsed > 0) {
                    waitMs = parsed * 1000;
                }
            }
            wallbitState.cooldownUntil = now + waitMs;
            console.warn(`[Wallbit API] Rate limited (429) on ${direction}. Cooldown activated for ${Math.round(waitMs / 1000)}s.`);
        } else {
            console.warn(`[Wallbit API] Fetch error (${direction}): ${error?.message || 'Unknown error'}`);
        }

        // Return fallback last known rate if available
        return { rate: pairState.lastRate || 0, success: false };
    }
};

export const fetchWallbitRates = async (): Promise<{ buyUsdRate: number; sellUsdRate: number; success: boolean }> => {
    const buyUsd = await fetchWallbitRate('ARS_TO_USD');
    const sellUsd = await fetchWallbitRate('USD_TO_ARS');
    return {
        buyUsdRate: buyUsd.rate,
        sellUsdRate: sellUsd.rate,
        success: buyUsd.success || sellUsd.success
    };
};

export const resetWallbitState = (initialRate = 0, initialSellRate = 0) => {
    wallbitState = {
        pairs: {
            ARS_TO_USD: { lastRate: initialRate, lastFetched: 0 },
            USD_TO_ARS: { lastRate: initialSellRate, lastFetched: 0 }
        },
        cooldownUntil: 0
    };
};


interface MarketData {
    timestamp: string;
    usd_oficial: number;
    usd_oficial_compra: number;
    usd_blue: number;
    usd_blue_compra: number;
    usd_mep: number;
    usd_mep_compra: number;
    usd_ccl: number;
    usd_ccl_compra: number;
    usd_cripto: number;
    usd_cripto_compra: number;
    usd_tarjeta: number;
    usd_tarjeta_compra: number;
    ves_oficial: number;
    ves_paralelo: number;
    ves_eur_oficial: number;
    ves_eur_paralelo: number;
    ves_compra: number;
    uyu_venta: number;
    uyu_compra: number;
    clp_venta: number;
    clp_compra: number;
    brl_venta: number;
    brl_compra: number;
    eur_venta: number;
    eur_compra: number;
    uyu_ar: number;
    clp_ar: number;
    brl_ar: number;
    btc_usd: number;
    usd_wallbit: number;
    usd_wallbit_compra: number;
    changes: {
        usd_oficial_percent: number;
        usd_blue_percent: number;
        ves_oficial_percent: number;
        ves_paralelo_percent: number;
        ves_eur_oficial_percent: number;
        ves_eur_paralelo_percent: number;
        uyu_percent: number;
        clp_percent: number;
        brl_percent: number;
        eur_percent: number;
        uyu_ar_percent: number;
        clp_ar_percent: number;
        brl_ar_percent: number;
        otros_dolares_percents: Record<string, number>;
        bitcoin_percent: number;
    };
    api_status: {
        dolar_api_ar: boolean;
        dolar_api_ve: boolean;
        dolar_api_latam: boolean;
        binance_api: boolean;
        wallbit_api: boolean;
    };
}

export interface HistoryItem {
    timestamp: string;
    usd_blue: number;
    usd_oficial: number;
    usd_mep: number;
    usd_ccl: number;
    usd_cripto: number;
    usd_tarjeta: number;
    ves_oficial: number;
    ves_paralelo: number;
    ves_eur_oficial: number;
    ves_eur_paralelo: number;
    uyu_venta: number;
    clp_venta: number;
    brl_venta: number;
    eur_venta: number;
    uyu_ar: number;
    clp_ar: number;
    brl_ar: number;
    btc_usd: number;
    usd_wallbit: number;
}

export const getVentaByCasa = (data: any, casa: string): number => {
    if (!Array.isArray(data)) return 0;
    return data.find((d: any) => d?.casa === casa)?.venta || 0;
};

export const getCompraByCasa = (data: any, casa: string): number => {
    if (!Array.isArray(data)) return 0;
    return data.find((d: any) => d?.casa === casa)?.compra || 0;
};

const calculateChange = (current: number, last: number): number => {
    if (!last || last === 0) return 0;
    return ((current - last) / last) * 100;
};

export const generateMockHistory = () => {
    const history: HistoryItem[] = [];
    const today = new Date();
    for (let i = 24; i >= 0; i--) {
        const date = new Date(today);
        date.setHours(today.getHours() - i); 
        const baseAr = 1300 + Math.random() * 50;
        const baseVe = 580 + Math.random() * 20;
        history.push({
            timestamp: date.toISOString(),
            usd_oficial: baseAr - 20,
            usd_blue: baseAr,
            usd_mep: baseAr + 10,
            usd_ccl: baseAr + 20,
            usd_cripto: baseAr + 50,
            usd_tarjeta: baseAr + 30,
            ves_oficial: baseVe,
            ves_paralelo: baseVe + 5,
            ves_eur_oficial: baseVe + 10,
            ves_eur_paralelo: baseVe + 15,
            uyu_venta: 38 + Math.random() * 0.5,
            clp_venta: 950 + Math.random() * 10,
            brl_venta: 5 + Math.random() * 0.1,
            eur_venta: 1100 + Math.random() * 20,
            uyu_ar: 20 + Math.random() * 2,
            clp_ar: 1.2 + Math.random() * 0.2,
            brl_ar: 200 + Math.random() * 20,
            btc_usd: 90000 + Math.random() * 500,
            usd_wallbit: baseAr + 15
        });
    }
    return history;
};

const initializeHistory = async () => {
    try {
        // Asegurar que el directorio de datos existe
        try {
            await fs.promises.access(DATA_DIR);
        } catch {
            await fs.promises.mkdir(DATA_DIR, { recursive: true });
        }

        let shouldReset = false;
        let loadedHistory: HistoryItem[] = [];
        try {
            await fs.promises.access(HISTORY_FILE);
            try {
                const fileContent = await fs.promises.readFile(HISTORY_FILE, 'utf-8');
                loadedHistory = JSON.parse(fileContent);
                if (loadedHistory.length > 0 && !loadedHistory[0].usd_oficial) { // Check for new field
                    shouldReset = true;
                }
            } catch (e) {
                shouldReset = true;
            }
        } catch {
            shouldReset = true;
        }

        if (shouldReset) {
            inMemoryHistory = generateMockHistory();
            await fs.promises.writeFile(HISTORY_FILE, JSON.stringify(inMemoryHistory, null, 2));
        } else {
            // Map legacy history items to backfill ves_paralelo if needed
            inMemoryHistory = loadedHistory.map((item: any) => ({
                ...item,
                ves_paralelo: item.ves_paralelo ?? item.ves_oficial
            }));
        }
    } catch (error) {
        console.error('CRITICAL: Failed to initialize history file due to permission errors.');
        console.error('Check if the "data" directory is writable by the user running the process.');
        console.error(error);
    }
};

const saveCurrentToHistory = async () => {
    try {
        const [arsRes, vesRes, vesOficialRes, uyuRes, clpRes, brlRes, eurRes, uyuArRes, clpArRes, brlArRes, vesEurOficialRes, vesEurParaleloRes, btcRes, wallbitRes] = await Promise.all([
            axios.get(DOLAR_API_ARS_URL).catch(e => ({ data: [] })),
            axios.get(DOLAR_API_VES_URL).catch(e => ({ data: {} })),
            axios.get(DOLAR_API_VES_OFFICIAL_URL).catch(e => ({ data: {} })),
            axios.get(DOLAR_API_UYU_URL).catch(e => ({ data: {} })),
            axios.get(DOLAR_API_CLP_URL).catch(e => ({ data: {} })),
            axios.get(DOLAR_API_BRL_URL).catch(e => ({ data: {} })),
            axios.get(DOLAR_API_EURO_URL).catch(e => ({ data: {} })),
            axios.get(DOLAR_API_UYU_AR_URL).catch(e => ({ data: {} })),
            axios.get(DOLAR_API_CLP_AR_URL).catch(e => ({ data: {} })),
            axios.get(DOLAR_API_BRL_AR_URL).catch(e => ({ data: {} })),
            axios.get(DOLAR_API_VES_EURO_OFFICIAL_URL).catch(e => ({ data: {} })),
            axios.get(DOLAR_API_VES_EURO_PARALELO_URL).catch(e => ({ data: {} })),
            axios.get(BINANCE_API_URL).catch(e => ({ data: { price: "0" } })),
            fetchWallbitRate()
        ]);

        const arsData = arsRes.data as any[];
        const vesData = vesRes.data as any;
        const vesOficialData = vesOficialRes.data as any;
        const uyuData = uyuRes.data as any;
        const clpData = clpRes.data as any;
        const brlData = brlRes.data as any;
        const eurData = eurRes.data as any;
        const uyuArData = uyuArRes.data as any;
        const clpArData = clpArRes.data as any;
        const brlArData = brlArRes.data as any;
        const vesEurOficialData = vesEurOficialRes.data as any;
        const vesEurParaleloData = vesEurParaleloRes.data as any;
        const btcData = btcRes.data as any;
        const wallbitRate = wallbitRes.rate || 0;

        const newItem: HistoryItem = {
            timestamp: new Date().toISOString(),
            usd_oficial: getVentaByCasa(arsData, 'oficial'),
            usd_blue: getVentaByCasa(arsData, 'blue'),
            usd_mep: getVentaByCasa(arsData, 'bolsa'),
            usd_ccl: getVentaByCasa(arsData, 'contadoconliqui'),
            usd_cripto: getVentaByCasa(arsData, 'cripto'),
            usd_tarjeta: getVentaByCasa(arsData, 'tarjeta'),
            ves_oficial: vesOficialData?.promedio || vesOficialData?.venta || 0,
            ves_paralelo: vesData?.promedio || vesData?.venta || 0,
            uyu_venta: uyuData?.venta || 0,
            clp_venta: clpData?.venta || 0,
            brl_venta: brlData?.venda || 0,
            eur_venta: eurData?.venta || 0,
            uyu_ar: uyuArData?.venta || 0,
            clp_ar: clpArData?.venta || 0,
            brl_ar: brlArData?.venta || 0,
            ves_eur_oficial: vesEurOficialData?.promedio || vesEurOficialData?.venta || 0,
            ves_eur_paralelo: vesEurParaleloData?.promedio || vesEurParaleloData?.venta || 0,
            btc_usd: btcData?.price ? parseFloat(btcData.price) : 0,
            usd_wallbit: wallbitRate
        };
        
        inMemoryHistory.push(newItem);
        if (inMemoryHistory.length > 2016) inMemoryHistory.shift();
        try {
            await fs.promises.writeFile(HISTORY_FILE, JSON.stringify(inMemoryHistory, null, 2));
            // Invalidate history cache after successful write
            rateCache.del('history_data');
        } catch (writeError) {
            console.error('Failed to write history file during background save:', writeError instanceof Error ? writeError.message : writeError);
        }
    } catch (error) {
        console.error('Error saving to history:', error);
    }
};

await initializeHistory();
setInterval(saveCurrentToHistory, 300000); // 5 minutes

server.get('/api/rates', {
    config: {
        rateLimit: {
            max: 100,
            timeWindow: '15 minutes'
        }
    }
}, async (request: FastifyRequest, reply: FastifyReply) => {
    // Check Cache first
    const cachedData = rateCache.get('market_data');
    if (cachedData) {
        return reply.send(cachedData);
    }

    const apiStatus: MarketData['api_status'] & { api_health?: string } = {
        dolar_api_ar: false,
        dolar_api_ve: false,
        dolar_api_latam: false,
        binance_api: false,
        wallbit_api: false,
        api_health: 'unknown'
    };

    try {
        const requests = [
            axios.get(DOLAR_API_ARS_URL).then(r => { apiStatus.dolar_api_ar = true; return r; }).catch(e => { return {data: []}; }),
            axios.get(DOLAR_API_VES_URL).then(r => { apiStatus.dolar_api_ve = true; return r; }).catch(e => { return {data: {}}; }),
            axios.get(DOLAR_API_VES_OFFICIAL_URL).catch(e => { return {data: {}}; }),
            axios.get(DOLAR_API_UYU_URL).catch(e => ({ data: {} })),
            axios.get(DOLAR_API_CLP_URL).catch(e => ({ data: {} })),
            axios.get(DOLAR_API_BRL_URL).catch(e => ({ data: {} })),
            axios.get(DOLAR_API_EURO_URL).catch(e => ({ data: {} })),
            axios.get(DOLAR_API_UYU_AR_URL).catch(e => ({ data: {} })),
            axios.get(DOLAR_API_CLP_AR_URL).catch(e => ({ data: {} })),
            axios.get(DOLAR_API_BRL_AR_URL).catch(e => ({ data: {} })),
            axios.get(DOLAR_API_VES_EURO_OFFICIAL_URL).catch(e => ({ data: {} })),
            axios.get(DOLAR_API_VES_EURO_PARALELO_URL).catch(e => ({ data: {} })),
            axios.get(BINANCE_API_URL).then(r => { apiStatus.binance_api = true; return r; }).catch(e => { return {data: {price: "0"}}; }),
            fetchWallbitRates().then(r => { if (r.success || ((r.buyUsdRate > 0 || r.sellUsdRate > 0) && process.env.WALLBIT_API_KEY)) apiStatus.wallbit_api = true; return r; }),
            axios.get(DOLAR_API_STATUS_URL).then(r => { apiStatus.api_health = r.data?.estado || 'error'; return r; }).catch(e => { apiStatus.api_health = 'error'; return {data: {estado: 'error'}}; })
        ];

        const [arsRes, vesRes, vesOficialRes, uyuRes, clpRes, brlRes, eurRes, uyuArRes, clpArRes, brlArRes, vesEurOficialRes, vesEurParaleloRes, btcRes, wallbitRes, statusRes] = await Promise.all(requests) as any[];

        const history = inMemoryHistory;
        
        const arsData = arsRes.data;
        const vesData = vesRes.data;
        const vesOficialData = vesOficialRes.data;
        const uyuData = uyuRes.data;
        const clpData = clpRes.data;
        const brlData = brlRes.data;
        const eurData = eurRes.data;
        const uyuArData = uyuArRes.data;
        const clpArData = clpArRes.data;
        const brlArData = brlArRes.data;
        const vesEurOficialData = vesEurOficialRes.data;
        const vesEurParaleloData = vesEurParaleloRes.data;
        const btcData = btcRes.data;
        const wallbitRate = wallbitRes.buyUsdRate || 0;
        const wallbitCompraRate = wallbitRes.sellUsdRate || 0;

        apiStatus.dolar_api_latam = uyuRes.status === 200 && clpRes.status === 200 && brlRes.status === 200;

        const targetTimeString = new Date(Date.now() - (24 * 60 * 60 * 1000)).toISOString();
        const last24h = history.length > 0 ? (history.find(h => h.timestamp >= targetTimeString) || history[0]) : null;

        const uyuChange = calculateChange(uyuData?.venta || 0, last24h?.uyu_venta || uyuData?.compra || 0);
        const clpChange = clpData?.ultimoCierre ? calculateChange(clpData?.venta || 0, clpData?.ultimoCierre) : calculateChange(clpData?.venta || 0, last24h?.clp_venta || clpData?.compra || 0);
        const brlChange = brlData?.fechoAnterior ? calculateChange(brlData?.venda || 0, brlData?.fechoAnterior) : calculateChange(brlData?.venda || 0, last24h?.brl_venta || brlData?.compra || 0);
        const eurChange = calculateChange(eurData?.venta || 0, last24h?.eur_venta || eurData?.compra || 0);
        const uyuArChange = calculateChange(uyuArData?.venta || 0, last24h?.uyu_ar || uyuArData?.compra || 0);
        const clpArChange = calculateChange(clpArData?.venta || 0, last24h?.clp_ar || clpArData?.compra || 0);
        const brlArChange = calculateChange(brlArData?.venta || 0, last24h?.brl_ar || brlArData?.compra || 0);

        const usd_oficial_venta = getVentaByCasa(arsData, 'oficial');
        const usd_oficial_compra = getCompraByCasa(arsData, 'oficial');
        const usd_blue_venta = getVentaByCasa(arsData, 'blue');
        const usd_blue_compra = getCompraByCasa(arsData, 'blue');
        const usd_mep_venta = getVentaByCasa(arsData, 'bolsa');
        const usd_mep_compra = getCompraByCasa(arsData, 'bolsa');
        const usd_ccl_venta = getVentaByCasa(arsData, 'contadoconliqui');
        const usd_ccl_compra = getCompraByCasa(arsData, 'contadoconliqui');
        const usd_cripto_venta = getVentaByCasa(arsData, 'cripto');
        const usd_cripto_compra = getCompraByCasa(arsData, 'cripto');
        const usd_tarjeta_venta = getVentaByCasa(arsData, 'tarjeta');
        const usd_tarjeta_compra = getCompraByCasa(arsData, 'tarjeta');

        const ves_oficial_venta = vesOficialData?.promedio || vesOficialData?.venta || 0;
        const ves_paralelo_venta = vesData?.promedio || vesData?.venta || 0;
        const ves_eur_oficial_venta = vesEurOficialData?.promedio || vesEurOficialData?.venta || 0;
        const ves_eur_paralelo_venta = vesEurParaleloData?.promedio || vesEurParaleloData?.venta || 0;

        const usd_wallbit_venta = wallbitRate;

        const marketData: MarketData = {
            timestamp: new Date().toISOString(),
            usd_oficial: usd_oficial_venta,
            usd_oficial_compra,
            usd_blue: usd_blue_venta,
            usd_blue_compra,
            usd_mep: usd_mep_venta,
            usd_mep_compra,
            usd_ccl: usd_ccl_venta,
            usd_ccl_compra,
            usd_cripto: usd_cripto_venta,
            usd_cripto_compra,
            usd_tarjeta: usd_tarjeta_venta,
            usd_tarjeta_compra,
            ves_oficial: ves_oficial_venta,
            ves_paralelo: ves_paralelo_venta,
            ves_compra: ves_oficial_venta,
            uyu_venta: uyuData?.venta || 0,
            uyu_compra: uyuData?.compra || 0,
            clp_venta: clpData?.venta || 0,
            clp_compra: clpData?.compra || 0,
            brl_venta: brlData?.venda || 0,
            brl_compra: brlData?.compra || 0,
            eur_venta: eurData?.venta || 0,
            eur_compra: eurData?.compra || 0,
            uyu_ar: uyuArData?.venta || 0,
            clp_ar: clpArData?.venta || 0,
            brl_ar: brlArData?.venta || 0,
            ves_eur_oficial: vesEurOficialData?.promedio || vesEurOficialData?.venta || 0,
            ves_eur_paralelo: vesEurParaleloData?.promedio || vesEurParaleloData?.venta || 0,
            btc_usd: btcData?.price ? parseFloat(btcData.price) : 0,
            usd_wallbit: usd_wallbit_venta,
            usd_wallbit_compra: wallbitCompraRate,
            changes: {
                usd_oficial_percent: calculateChange(usd_oficial_venta, last24h?.usd_oficial || 0),
                usd_blue_percent: calculateChange(usd_blue_venta, last24h?.usd_blue || 0),
                ves_oficial_percent: calculateChange(ves_oficial_venta, last24h?.ves_oficial || 0),
                ves_paralelo_percent: calculateChange(ves_paralelo_venta, last24h?.ves_paralelo || 0),
                ves_eur_oficial_percent: calculateChange(ves_eur_oficial_venta, last24h?.ves_eur_oficial || 0),
                ves_eur_paralelo_percent: calculateChange(ves_eur_paralelo_venta, last24h?.ves_eur_paralelo || 0),
                uyu_percent: uyuChange,
                clp_percent: clpChange,
                brl_percent: brlChange,
                eur_percent: eurChange,
                uyu_ar_percent: uyuArChange,
                clp_ar_percent: clpArChange,
                brl_ar_percent: brlArChange,
                otros_dolares_percents: {
                    mep: calculateChange(usd_mep_venta, last24h?.usd_mep || 0),
                    ccl: calculateChange(usd_ccl_venta, last24h?.usd_ccl || 0),
                    tarjeta: calculateChange(usd_tarjeta_venta, last24h?.usd_tarjeta || 0),
                    wallbit: calculateChange(usd_wallbit_venta, last24h?.usd_wallbit || 0)
                },
                bitcoin_percent: calculateChange(btcData?.price ? parseFloat(btcData.price) : 0, last24h?.btc_usd || 0)
            },
            api_status: apiStatus
        };

        // Guardar en caché antes de devolver
        rateCache.set('market_data', marketData);

        return reply.send(marketData);
    } catch (error) {
        server.log.error('API Error:', error);
        return reply.status(500).send({ error: 'Failed to fetch market data' });
    }
});

// lgtm [js/missing-rate-limiting]
server.get<{ Params: { casa: string } }>('/api/historical/:casa', {
    schema: {
        params: {
            type: 'object',
            properties: {
                casa: {
                    type: 'string',
                    enum: ['oficial', 'blue', 'bolsa', 'contadoconliqui', 'cripto', 'tarjeta']
                }
            },
            required: ['casa']
        }
    },
    config: {
        rateLimit: {
            max: 100,
            timeWindow: '15 minutes'
        }
    }
}, async (request: FastifyRequest<{ Params: { casa: string } }>, reply: FastifyReply) => {
    try {
        const { casa } = request.params;

        const cacheKey = `historical_${casa}`;
        const cachedData = rateCache.get(cacheKey);
        if (cachedData) {
            return reply.send(cachedData);
        }

        const CASA_ALLOWLIST: Record<string, string> = {
            oficial: 'oficial',
            blue: 'blue',
            bolsa: 'bolsa',
            contadoconliqui: 'contadoconliqui',
            cripto: 'cripto',
            tarjeta: 'tarjeta'
        };

        const upstreamCasa = CASA_ALLOWLIST[casa];
        if (!upstreamCasa) {
            return reply.status(400).send({ error: 'Invalid casa value' });
        }

        const response = await axios.get(`https://api.argentinadatos.com/v1/cotizaciones/dolares/${upstreamCasa}`);

        // Security Enhancement: Cache external API response to prevent upstream DoS
        rateCache.set(cacheKey, response.data);

        return reply.send(response.data);
    } catch (error) {
        server.log.error('Historical Fetch Error:', error instanceof Error ? error.message : error);
        return reply.status(500).send({ error: 'Failed to fetch historical data' });
    }
});

server.get('/api/history', {
    config: {
        rateLimit: {
            max: 100,
            timeWindow: '15 minutes'
        }
    }
}, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
        // Check Cache first
        const cachedHistory = rateCache.get('history_data');
        if (cachedHistory) {
            return reply.send(cachedHistory);
        }

        // Cache the processed history
        rateCache.set('history_data', inMemoryHistory);

        return reply.send(inMemoryHistory);
    } catch (error) {
        return reply.status(500).send({ error: 'Failed to read history' });
    }
});

// Start the server
const startServer = async () => {
    try {
        if (process.env.NODE_ENV !== 'test') {
            await server.listen({ port: PORT as number, host: '0.0.0.0' });
            console.log(`🚀 [API] Fastify Server running on port ${PORT}`);
        }
    } catch (err) {
        server.log.error(err);
        process.exit(1);
    }
};

startServer();
if (server.server) {
    // Security Enhancement: Protect against Slowloris attacks by enforcing timeouts
    // In Fastify, these properties must be set on the underlying Node.js server
    server.server.keepAliveTimeout = 65000;
    server.server.headersTimeout = 66000;
}

// Graceful shutdown handlers
['SIGINT', 'SIGTERM'].forEach(signal => {
    process.on(signal, async () => {
        console.log(`🛑 [API] ${signal} received. Starting graceful shutdown...`);
        try {
            await server.close();
            console.log('✅ [API] Fastify Server closed. Process terminated.');
            process.exit(0);
        } catch (err) {
            console.error('Error during graceful shutdown:', err);
            process.exit(1);
        }
    });
});
