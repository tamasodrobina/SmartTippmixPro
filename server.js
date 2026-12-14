import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { initTracker, recordTip, recordTipsBatch, evaluatePendingTips, getStats, resetTracker, getHistory, recordEvaluatedTip, attachHistoricalAccuracyToTips, recordAnalyzedTicket, recordTicketReplacements, evaluatePendingTickets, getTicketStats, recordBuilderTicket, getBuilderTicketStats, buildAiFeedbackSummaryForBuilder } from './tracker.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = parseInt(process.env.PORT, 10) || 3000;

app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ============================================================================
// 1. KIZÁRÓLAGOS SPORTÁGAK: NFL, FOCI (LABDARÚGÁS), TENISZ
// ============================================================================

const ALL_SPORTS_MASTER = [
  { key: '1', tippmixId: 1, name: 'Labdarúgás (Foci)', shortName: 'Foci', icon: '⚽', searchTerms: ['football', 'soccer', 'labdarúgás'], featured: true },
  { key: '5', tippmixId: 5, name: 'Tenisz', shortName: 'Tenisz', icon: '🎾', searchTerms: ['tennis', 'ATP', 'WTA', 'ITF', 'tenisz'], featured: true },
  { key: '16', tippmixId: 16, name: 'Amerikai futball (NFL)', shortName: 'NFL', icon: '🏈', searchTerms: ['american football', 'NFL', 'NCAA'], featured: true }
];

const ALLOWED_SPORT_IDS = new Set([1, 5, 16]);

// Segédfüggvény: a következő 24 órában (gördülő 24h) kezdődik-e a mérkőzés
function isWithinNext24Hours(dateInput) {
  if (!dateInput) return false;
  try {
    const t = new Date(dateInput).getTime();
    if (isNaN(t)) return false;
    const now = Date.now();
    const max = now + 24 * 60 * 60 * 1000;
    return t >= now && t <= max;
  } catch (_) {
    return false;
  }
}

// Segédfüggvény: pontosan ma játszódik-e a mérkőzés a magyar időzóna szerint (Europe/Budapest)
function isTodayInHungary(dateInput) {
  if (!dateInput) return false;
  try {
    const d = new Date(dateInput);
    const now = new Date();
    const dStr = d.toLocaleDateString('hu-HU', { timeZone: 'Europe/Budapest' });
    const nowStr = now.toLocaleDateString('hu-HU', { timeZone: 'Europe/Budapest' });
    return dStr === nowStr;
  } catch (_) {
    return false;
  }
}

// ============================================================================
// 2. BAJNOKSÁG RANGSOROLÓ (PRESTIGE SCORING)
// ============================================================================

function getCompetitionPrestigeScore(sportId, groupName = '', compName = '') {
  const full = `${groupName} ${compName}`.toLowerCase();
  const cName = compName.toLowerCase().trim();
  const gName = groupName.toLowerCase().trim();

  if (Number(sportId) === 1) { // Labdarúgás
    // Tier 1: Nemzetközi elitsorozatok
    if (cName === 'bl' || full.includes('bajnokok ligája') || full.includes('champions league')) return 1000;
    if (cName === 'el' || full.includes('európa-liga') || full.includes('európa liga') || full.includes('europa league')) return 960;
    if (cName === 'kl' || full.includes('konferencia liga') || full.includes('conference league')) return 920;
    if (full.includes('világbajnokság') || full.includes('world cup') || full.includes('nemzetek ligája') || full.includes('európa-bajnokság')) return 910;

    // Tier 2: Top 5 európai liga + NB I
    if (full.includes('premier league') || (gName.includes('anglia') && cName.includes('premier'))) return 880;
    if (full.includes('la liga') || full.includes('primera divisi') || (gName.includes('spanyol') && cName.includes('la liga'))) return 870;
    if (full.includes('serie a') || (gName.includes('olasz') && cName.includes('serie a'))) return 860;
    if (full.includes('bundesliga') || (gName.includes('német') && cName.includes('bundesliga'))) return 850;
    if (full.includes('ligue 1') || (gName.includes('francia') && cName.includes('ligue 1'))) return 840;
    if (full.includes('nb i') || full.includes('otp bank') || (gName.includes('magyar') && cName.includes('nb i'))) return 830;

    // Tier 3: Top kupák és rangos másodosztályok
    if (full.includes('fa-kupa') || full.includes('fa cup') || full.includes('efl cup') || full.includes('copa del rey') || full.includes('coppa italia') || full.includes('dfb-pokal')) return 780;
    if (full.includes('championship') || (gName.includes('anglia') && cName.includes('championship'))) return 750;
    if (full.includes('eredivisie') || full.includes('liga portugal') || full.includes('süper lig')) return 730;
    if (full.includes('magyar kupa') || full.includes('nb ii')) return 700;

    // Tier 4: További európai első osztályok & Dél-Amerika
    if (full.includes('copa libertadores') || full.includes('copa sudamericana')) return 680;
    if (['belga', 'skót', 'osztrák', 'svájci', 'görög', 'lengyel', 'dán', 'svéd', 'norvég', 'cseh', 'horvát'].some(w => full.includes(w))) return 600;

    return 300;
  }

  if (Number(sportId) === 5) { // Tenisz
    if (['wimbledon', 'us open', 'roland garros', 'australian open'].some(w => full.includes(w))) return 1000;
    if (full.includes('atp finals') || full.includes('wta finals') || full.includes('atp masters') || full.includes('1000')) return 950;
    if (full.includes('atp') && !full.includes('challenger')) return 900;
    if (full.includes('wta') && !full.includes('challenger')) return 850;
    if (full.includes('davis') || full.includes('billie jean')) return 800;
    if (full.includes('challenger')) return 600;
    return 300;
  }

  if (Number(sportId) === 16) { // NFL
    if (cName === 'nfl' || full.includes('nfl')) return 1000;
    if (full.includes('ncaa') || full.includes('egyetemi')) return 750;
    return 400;
  }

  return 100;
}

// ============================================================================
// 3. GYORSÍTÓTÁR (CACHE & RATE-LIMIT VÉDELEM)
// ============================================================================

const CATALOG_CACHE_TTL_MS = 60 * 60 * 1000;        // 60 perc: óránkénti intelligens katalógus frissítés
const EVENT_MARKET_CACHE_TTL_MS = 15 * 60 * 1000;  // 15 perc: mérkőzés piacai
const WEB_RESEARCH_CACHE_TTL_MS = 60 * 60 * 1000;  // 60 perc: internetes statisztikák
const AI_ANALYSIS_CACHE_TTL_MS = 20 * 60 * 1000;   // 20 perc: AI elemzés

let catalogCache = {
  timestamp: 0,
  events: [],
  sports: []
};

const eventMarketCache = new Map();
const webResearchCache = new Map();
const aiAnalysisCache = new Map();

function cleanExpiredCaches() {
  const now = Date.now();
  for (const [k, v] of eventMarketCache.entries()) {
    if (now - v.timestamp > EVENT_MARKET_CACHE_TTL_MS) eventMarketCache.delete(k);
  }
  for (const [k, v] of webResearchCache.entries()) {
    if (now - v.timestamp > WEB_RESEARCH_CACHE_TTL_MS) webResearchCache.delete(k);
  }
  for (const [k, v] of aiAnalysisCache.entries()) {
    if (now - v.timestamp > AI_ANALYSIS_CACHE_TTL_MS) aiAnalysisCache.delete(k);
  }
}

setInterval(cleanExpiredCaches, 5 * 60 * 1000).unref();

function createAnalysisFingerprint({ mode, sportId, minOdds, maxOdds, tipsCount, riskFilter = 'all', eventIds = [], customQuery = '' }) {
  const raw = JSON.stringify({
    v: 'v5_deep_special_stats',
    mode,
    sportId,
    minOdds: Number(minOdds).toFixed(2),
    maxOdds: Number(maxOdds).toFixed(2),
    tipsCount: Number(tipsCount),
    riskFilter: String(riskFilter || 'all'),
    eventIds: [...eventIds].sort(),
    customQuery: customQuery.toLowerCase().trim()
  });
  return crypto.createHash('sha1').update(raw).digest('hex');
}

function getRiskFilterPromptBlock(riskFilter = 'all', minOdds = 1.3, maxOdds = 2.0) {
  if (riskFilter === 'low') {
    return `
KÖTELEZŐ KOCKÁZATI SZINT SZŰRÉS — KIZÁRÓLAG ALACSONY KOCKÁZATÚ (1–3 / 10) TIPPEK:
- A felhasználó kifejezetten **ALACSONY KOCKÁZATÚ (1–3/10)** tippeket kér a megadott **${minOdds.toFixed(2)} – ${maxOdds.toFixed(2)}** odds-sávon belül!
- **NE SKATULYÁZD BE A PIACOKAT!** Bármilyen piactípus (pl. Mindkét csapat szerez gólt / BTTS, Gólszám 2,5 felett/alatt, 1X2, Kétesély, DNB, Csapat gólszám, Szögletszám, Büntetőlapok, Hendikep stb.) lehet Alacsony kockázatú, amennyiben az adott mérkőzésen a két csapat formája, statisztikája, egymás elleni eredményei (H2H) és a hiányzók/kezdők alapján az a kimenetel kiemelkedően magas valószínűséggel (erős statisztikai megalapozottsággal, minimális bizonytalansággal) várható!
- Minden visszaadott tippnél a "riskAssessment.level" értéke KÖTELEZŐEN "Alacsony", a "riskAssessment.score" értéke pedig szigorúan 1, 2 vagy 3 legyen!`;
  }
  if (riskFilter === 'medium') {
    return `
KÖTELEZŐ KOCKÁZATI SZINT SZŰRÉS — KIZÁRÓLAG KÖZEPES KOCKÁZATÚ (4–6 / 10) TIPPEK:
- A felhasználó kifejezetten **KÖZEPES KOCKÁZATÚ (4–6/10)** tippeket kér a megadott **${minOdds.toFixed(2)} – ${maxOdds.toFixed(2)}** odds-sávon belül!
- **NE SKATULYÁZD BE A PIACOKAT!** Bármilyen elérhető piactípusból (1X2, Mindkét csapat szerez gólt, Gólszám/Pontszám, Kétesély, DNB, Szögletek, Lapok, Hendikep, Játékos piacok stb.) szabadon választhatsz, ahol a statisztikák, a forma és a keretek alapján a tipp jó értéket képvisel, de mérsékelt (4–6/10-es) kockázati faktorral bír!
- Minden visszaadott tippnél a "riskAssessment.level" értéke KÖTELEZŐEN "Közepes", a "riskAssessment.score" értéke pedig szigorúan 4, 5 vagy 6 legyen!`;
  }
  if (riskFilter === 'high') {
    return `
KÖTELEZŐ KOCKÁZATI SZŰRÉS — KIZÁRÓLAG MAGAS KOCKÁZATÚ (7–10 / 10) TIPPEK:
- A felhasználó kifejezetten **MAGAS KOCKÁZATÚ (7–10/10)** tippeket kér a megadott **${minOdds.toFixed(2)} – ${maxOdds.toFixed(2)}** odds-sávon belül!
- **NE SKATULYÁZD BE A PIACOKAT!** Bármilyen piactípusból (1X2, Mindkét csapat szerez gólt, Gólszám/Pontszám, Hendikep, Kombinált piacok, Félidő, Gólszerző/Touchdown, Szöglet, Lapok stb.) választhatsz olyan kimenetelt, amely a statisztikák alapján reális értéket hordoz, de a mérkőzés képe vagy a szorzó alapján magasabb (7–10/10-es) kockázati szintű!
- Minden visszaadott tippnél a "riskAssessment.level" értéke KÖTELEZŐEN "Magas", a "riskAssessment.score" értéke pedig szigorúan 7, 8, 9 vagy 10 legyen!`;
  }
  return '';
}

function enforceTipRiskFilter(tips = [], riskFilter = 'all') {
  if (!Array.isArray(tips) || riskFilter === 'all') return;
  for (const t of tips) {
    if (!t) continue;
    if (!t.riskAssessment) t.riskAssessment = {};
    const rawScore = Number(t.riskAssessment.score) || 4;
    if (riskFilter === 'low') {
      t.riskAssessment.level = 'Alacsony';
      t.riskAssessment.score = Math.min(3, Math.max(1, rawScore <= 3 ? rawScore : 2));
    } else if (riskFilter === 'medium') {
      t.riskAssessment.level = 'Közepes';
      t.riskAssessment.score = Math.min(6, Math.max(4, (rawScore >= 4 && rawScore <= 6) ? rawScore : 5));
    } else if (riskFilter === 'high') {
      t.riskAssessment.level = 'Magas';
      t.riskAssessment.score = Math.min(10, Math.max(7, rawScore >= 7 ? rawScore : 7));
    }
  }
}

// Hivatalos TippmixPro piac+kimenetel párosítás (megelőzi, hogy az AI eltérő határértéket írjon a piacnévbe és a kimenetelbe)
function snapTipsToOfficialMarkets(tips = [], enrichedEvents = []) {
  if (!Array.isArray(tips) || !Array.isArray(enrichedEvents) || enrichedEvents.length === 0) return;
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9\u00C0-\u017F]/g, '');
  const stripPeriod = s => String(s || '').replace(/\s*-\s*(rendes játékidő|hosszabbítással)$/i, '').trim();
  const baseType = m => stripPeriod(String(m || '').split('(')[0]).replace(/[0-9,.\-+]+/g, '').trim().toLowerCase();

  for (const t of tips) {
    if (!t || !t.marketName || !t.outcomeName) continue;
    const ev = enrichedEvents.find(e => norm(e.eventName) === norm(t.eventName)) || (enrichedEvents.length === 1 ? enrichedEvents[0] : null);
    if (!ev) continue;

    // Mindig átmásoljuk a hivatalos sportágat, azonosítót, bajnokságot és kezdési időpontot az eseményből!
    if (ev.sportId) t.sportId = ev.sportId;
    if (ev.sportName) t.sportName = ev.sportName;
    if (ev.eventId) t.eventId = ev.eventId;
    if (ev.eventDate) t.eventDate = ev.eventDate;
    if (ev.competitionName) {
      t.competitionName = ev.competitionGroupName ? `${ev.competitionGroupName} - ${ev.competitionName}` : ev.competitionName;
    }

    const pool = [...(ev.availableTargetMarkets || []), ...(ev.allMarketsList || [])];
    if (pool.length === 0) continue;

    // 1. Pontos egyezés (piac + kimenetel)
    const exact = pool.find(m =>
      (norm(m.marketName) === norm(t.marketName) || norm(stripPeriod(m.marketName)) === norm(stripPeriod(t.marketName))) &&
      norm(m.outcomeName) === norm(t.outcomeName)
    );
    if (exact) {
      t.marketName = exact.marketName;
      t.outcomeName = exact.outcomeName;
      t.odds = exact.odds;
      continue;
    }

    // 2. Ha a piactípus egyezik (pl. "Büntetőlap-szám" vagy játékos piac), és a kimenetel pontosan szerepel
    const tBase = baseType(t.marketName);
    const byOutcomeAndBase = pool.find(m => baseType(m.marketName) === tBase && norm(m.outcomeName) === norm(t.outcomeName));
    if (byOutcomeAndBase) {
      t.marketName = byOutcomeAndBase.marketName;
      t.outcomeName = byOutcomeAndBase.outcomeName;
      t.odds = byOutcomeAndBase.odds;
      continue;
    }

    // 3. Ha a piacnév pontosan egyezik, és a kimenetel "Több, mint..." vagy "Kevesebb, mint..." (vagy "Játékos: Több, mint...")
    const outLower = String(t.outcomeName).toLowerCase();
    if (outLower.includes('több, mint') || outLower.includes('kevesebb, mint')) {
      const dir = outLower.includes('több, mint') ? 'több, mint' : 'kevesebb, mint';
      const byMarketAndDir = pool.find(m =>
        (norm(m.marketName) === norm(t.marketName) || norm(stripPeriod(m.marketName)) === norm(stripPeriod(t.marketName))) &&
        String(m.outcomeName).toLowerCase().includes(dir)
      );
      if (byMarketAndDir) {
        t.marketName = byMarketAndDir.marketName;
        t.outcomeName = byMarketAndDir.outcomeName;
        t.odds = byMarketAndDir.odds;
      }
    }
  }
}

// Kockázati szint és Odds-sáv összeférhetőség vizsgálata + javaslatok generálása
function evaluateRiskAndOddsConflict(riskFilter = 'all', minOdds = 1.30, maxOdds = 2.00) {
  // 1. Melyik kockázati szint illik legjobban a jelenlegi minOdds–maxOdds sávhoz?
  let suggestedRiskForOdds = { key: 'medium', label: '🟡 Közepes kockázat (4–6)' };
  if (maxOdds <= 1.60 || (minOdds + maxOdds) / 2 <= 1.48) {
    suggestedRiskForOdds = { key: 'low', label: '🟢 Alacsony kockázat (1–3)' };
  } else if (minOdds >= 1.80 || (minOdds + maxOdds) / 2 >= 1.95) {
    suggestedRiskForOdds = { key: 'high', label: '🔴 Magas kockázat (7–10)' };
  }

  // 2. Milyen odds-sáv illik a kiválasztott kockázati szinthez?
  let suggestedOddsForRisk = { min: 1.30, max: 2.00, label: '1.30 – 2.00' };
  let currentRiskLabel = '🎯 Minden szint';
  if (riskFilter === 'low') {
    suggestedOddsForRisk = { min: 1.20, max: 1.60, label: '1.20 – 1.60' };
    currentRiskLabel = '🟢 Alacsony kockázat (1–3)';
  } else if (riskFilter === 'medium') {
    suggestedOddsForRisk = { min: 1.45, max: 2.10, label: '1.45 – 2.10' };
    currentRiskLabel = '🟡 Közepes kockázat (4–6)';
  } else if (riskFilter === 'high') {
    suggestedOddsForRisk = { min: 1.80, max: 3.20, label: '1.80 – 3.20' };
    currentRiskLabel = '🔴 Magas kockázat (7–10)';
  }

  if (riskFilter === 'all') {
    return { hasConflict: false, suggestedRiskForOdds, suggestedOddsForRisk, currentRiskLabel };
  }

  let hasConflict = false;
  let conflictMessage = '';

  if (riskFilter === 'high' && maxOdds < 1.60) {
    hasConflict = true;
    conflictMessage = `Nincs találat a beállított ${minOdds.toFixed(2)} – ${maxOdds.toFixed(2)} szorzósáv és a 🔴 Magas kockázat (7–10) kombinációjával, mert ${maxOdds.toFixed(2)} alatti szorzóknál nagy valószínűségű (Alacsony vagy Közepes kockázatú) kimenetelek szerepelnek.`;
  } else if (riskFilter === 'low' && minOdds > 1.90) {
    hasConflict = true;
    conflictMessage = `Nincs találat a beállított ${minOdds.toFixed(2)} – ${maxOdds.toFixed(2)} szorzósáv és a 🟢 Alacsony kockázat (1–3) kombinációjával, mert ${minOdds.toFixed(2)} feletti szorzóknál a matematikai találati esély már a Közepes vagy Magas kockázati sávba esik.`;
  } else if (riskFilter === 'medium' && maxOdds < 1.35) {
    hasConflict = true;
    conflictMessage = `Nincs találat a beállított ${minOdds.toFixed(2)} – ${maxOdds.toFixed(2)} szorzósáv és a 🟡 Közepes kockázat (4–6) kombinációjával, mert ez az alacsony szorzósáv a 🟢 Alacsony kockázatú biztonsági tippeknek felel meg.`;
  } else if (riskFilter === 'medium' && minOdds > 2.45) {
    hasConflict = true;
    conflictMessage = `Nincs találat a beállított ${minOdds.toFixed(2)} – ${maxOdds.toFixed(2)} szorzósáv és a 🟡 Közepes kockázat (4–6) kombinációjával, mert ${minOdds.toFixed(2)} feletti szorzóknál a tippek már a 🔴 Magas kockázati kategóriába tartoznak.`;
  }

  return {
    hasConflict,
    conflictMessage,
    currentRiskKey: riskFilter,
    currentRiskLabel,
    currentOddsLabel: `${minOdds.toFixed(2)} – ${maxOdds.toFixed(2)}`,
    suggestedRiskForOdds,
    suggestedOddsForRisk
  };
}

// Diagnosztika generálása, ha 0 piac esik a beállított minOdds–maxOdds sávba
function buildNoMarketsDiagnostics(enrichedEvents = [], minOdds = 1.30, maxOdds = 2.00, riskFilter = 'all') {
  const allOdds = [];
  for (const ev of enrichedEvents) {
    for (const m of (ev.allMarketsList || [])) {
      const o = Number(m.odds);
      if (o > 1.0) allOdds.push(o);
    }
  }
  allOdds.sort((a, b) => a - b);

  const totalAllMarkets = allOdds.length;
  const isTooNarrow = (maxOdds - minOdds) < 0.10;
  const minAvail = totalAllMarkets > 0 ? allOdds[0] : null;
  const maxAvail = totalAllMarkets > 0 ? allOdds[allOdds.length - 1] : null;

  let nearestLower = null;
  let nearestHigher = null;
  for (const o of allOdds) {
    if (o < minOdds) nearestLower = o;
    if (o > maxOdds && nearestHigher === null) nearestHigher = o;
  }

  const riskConflict = evaluateRiskAndOddsConflict(riskFilter, minOdds, maxOdds);

  let suggestedMin = 1.25;
  let suggestedMax = 2.20;
  if (nearestLower !== null && nearestHigher !== null) {
    suggestedMin = Math.max(1.05, Number((nearestLower - 0.05).toFixed(2)));
    suggestedMax = Number((nearestHigher + 0.15).toFixed(2));
  } else if (nearestLower !== null) {
    suggestedMin = Math.max(1.05, Number(( Math.min(nearestLower, minAvail || nearestLower) ).toFixed(2)));
    suggestedMax = Number((nearestLower + 0.30).toFixed(2));
  } else if (nearestHigher !== null) {
    suggestedMin = Math.max(1.05, Number((nearestHigher - 0.10).toFixed(2)));
    suggestedMax = Number((nearestHigher + 0.50).toFixed(2));
  }

  let detailMsg = '';
  if (isTooNarrow) {
    detailMsg = `A beállított szorzósáv (${minOdds.toFixed(2)} – ${maxOdds.toFixed(2)}) túl szűk (kevesebb mint 0.10 különbség), ezért egyetlen fogadási opció sem esett bele.`;
  } else if (totalAllMarkets > 0) {
    const nearParts = [];
    if (nearestLower !== null) nearParts.push(`${nearestLower.toFixed(2)} (alatta)`);
    if (nearestHigher !== null) nearParts.push(`${nearestHigher.toFixed(2)} (felette)`);
    detailMsg = `Összesen ${totalAllMarkets} fogadási opció érhető el a TippmixPro-n, de egyik sem esik a beállított ${minOdds.toFixed(2)} – ${maxOdds.toFixed(2)} szorzósávba.${nearParts.length > 0 ? ` A legközelebbi elérhető szorzók: ${nearParts.join(' és ')}.` : ''}`;
  } else {
    detailMsg = `A mérkőzéshez jelenleg nem található nyitott mérkőzés előtti fogadási piac a TippmixPro kínálatában.`;
  }

  return {
    totalAllMarkets,
    isTooNarrow,
    minAvail,
    maxAvail,
    nearestLower,
    nearestHigher,
    detailMsg,
    suggestedOddsRange: { min: suggestedMin, max: suggestedMax },
    riskConflict
  };
}

// ============================================================================
// 4. TIPPMIXPRO WAMP v2 WEBSOCKET MOTOR (ELSŐDLEGES) + TIPPMIX FALLBACK
// ============================================================================

const TIPPMIXPRO_WS_URL = 'wss://sportsapi.tippmixpro.hu/v2';
const TIPPMIXPRO_REALM = 'www.tippmixpro.hu';
const TIPPMIXPRO_OPERATOR_ID = '2901';

const TIPPMIX_SEARCH_URL = 'https://api.tippmix.hu/tippmix/search';
const TIPPMIX_EVENT_URL = 'https://api.tippmix.hu/tippmix/event';

const TIPPMIX_HEADERS = {
  'Content-Type': 'application/json',
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'hu-HU,hu;q=0.9,en-US;q=0.8,en;q=0.7',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Origin': 'https://www.tippmix.hu',
  'Referer': 'https://www.tippmix.hu/'
};

// TippmixPro (EveryMatrix) sportId <-> Belső sportId leképezés:
// TippmixPro: '1' = Labdarúgás, '3' = Tenisz, '5' = Amerikai futball
// Belső rendszer: 1 = Labdarúgás (Foci), 5 = Tenisz, 16 = Amerikai futball (NFL)
function mapProSportIdToInternal(proSportId) {
  const s = String(proSportId);
  if (s === '1') return { sportId: 1, sportName: 'Labdarúgás' };
  if (s === '3') return { sportId: 5, sportName: 'Tenisz' };
  if (s === '5') return { sportId: 16, sportName: 'Amerikai futball' };
  return null;
}

function normalizeMatchLookupKey(name = '') {
  return String(name || '').toLowerCase().replace(/[^a-z0-9\u00C0-\u017F]/g, '');
}

// Multiplexelt WAMP v2 lekérdező: egyetlen WebSocket kapcsolaton párhuzamosan kér le több topicot (~0.3–0.8 mp)
async function callTippmixProWampTopics(topics = [], timeoutMs = 8500) {
  if (!Array.isArray(topics) || topics.length === 0) return new Map();

  return new Promise((resolve) => {
    const results = new Map();
    let settled = false;
    let ws = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (ws && ws.readyState <= 1) ws.close();
      } catch (_) {}
      resolve(results);
    };

    const timer = setTimeout(finish, timeoutMs);

    try {
      ws = new WebSocket(TIPPMIXPRO_WS_URL, 'wamp.2.json');
    } catch (_) {
      finish();
      return;
    }

    let pendingCount = topics.length;

    ws.onopen = () => {
      try {
        ws.send(JSON.stringify([1, TIPPMIXPRO_REALM, { roles: { caller: {}, subscriber: {} } }]));
      } catch (_) {
        finish();
      }
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        const msgType = msg[0];

        // 2 = WELCOME -> elküldjük az összes CALL (48) kérést párhuzamosan
        if (msgType === 2) {
          topics.forEach((topic, idx) => {
            const callId = idx + 1;
            ws.send(JSON.stringify([48, callId, {}, '/sports#initialDump', [], { topic }]));
          });
          return;
        }

        // 50 = RESULT ([50, callId, details, args, kwargs])
        if (msgType === 50) {
          const callId = msg[1];
          const topic = topics[callId - 1];
          const payload = msg[4] || (Array.isArray(msg[3]) ? msg[3][0] : null);
          if (topic && payload) {
            results.set(topic, payload);
          }
          pendingCount--;
          if (pendingCount <= 0) finish();
          return;
        }

        // 8 = ERROR ([8, 48, callId, details, errorUri, ...])
        if (msgType === 8) {
          pendingCount--;
          if (pendingCount <= 0) finish();
        }
      } catch (_) {}
    };

    ws.onerror = () => finish();
    ws.onclose = () => finish();
  });
}

// TippmixPro WAMP MATCH rekord átalakítása a rendszer egységes esemény formátumára
function transformTippmixProMatchRecord(m) {
  if (!m || m._type !== 'MATCH' || !m.id) return null;
  const mappedSport = mapProSportIdToInternal(m.sportId);
  if (!mappedSport) return null;

  let cleanName = String(m.name || m.shortName || '').trim();
  // Ha "CsapatA-CsapatB" formában van szóköz nélkül, de nem kötőjeles csapatnév, egységesítjük "CsapatA - CsapatB"-re
  if (!cleanName.includes(' - ') && m.homeParticipantName && m.awayParticipantName) {
    cleanName = `${m.homeParticipantName} - ${m.awayParticipantName}`;
  }

  const startMs = Number(m.startTime) || Date.now();
  const eventDateIso = new Date(startMs).toISOString();

  return {
    eventId: String(m.id),
    tippmixProId: String(m.id),
    sportId: mappedSport.sportId,
    sportName: mappedSport.sportName,
    competitionGroupName: m.venueName || m.categoryName || m.shortVenueName || '',
    competitionName: m.shortParentName || m.parentName || '',
    eventName: cleanName,
    homeParticipantName: m.homeParticipantName || '',
    awayParticipantName: m.awayParticipantName || '',
    eventDate: eventDateIso,
    isLive: Boolean(m.statusId === '2'),
    totalMarketCount: Number(m.numberOfMarkets) || 0,
    totalBettingOffers: Number(m.numberOfBettingOffers) || 0,
    source: 'tippmixpro',
    markets: []
  };
}

// TippmixPro /:matchId/match-odds WAMP válasz átalakítása a rendszer egységes piac+kimenetel listájává
function parseTippmixProMatchOddsRecords(records = [], fallbackEvent = null) {
  if (!Array.isArray(records) || records.length === 0) return null;

  let matchRecord = null;
  const marketsMap = new Map();
  const outcomesMap = new Map();
  const offersByOutcomeId = new Map();
  const outcomeIdsByMarketId = new Map();

  for (const r of records) {
    if (!r || !r._type) continue;
    if (r._type === 'MATCH') {
      matchRecord = r;
    } else if (r._type === 'MARKET') {
      if (!r.isClosed && r.isAvailable !== false) {
        marketsMap.set(r.id, r);
      }
    } else if (r._type === 'OUTCOME') {
      outcomesMap.set(r.id, r);
    } else if (r._type === 'BETTING_OFFER') {
      const oddsVal = Number(r.odds);
      if (r.isAvailable !== false && oddsVal > 1.0) {
        offersByOutcomeId.set(r.outcomeId, r);
      }
    } else if (r._type === 'MARKET_OUTCOME_RELATION') {
      if (!outcomeIdsByMarketId.has(r.marketId)) {
        outcomeIdsByMarketId.set(r.marketId, []);
      }
      outcomeIdsByMarketId.get(r.marketId).push(r.outcomeId);
    }
  }

  const builtMarkets = [];
  for (const [mId, m] of marketsMap.entries()) {
    const outIds = outcomeIdsByMarketId.get(mId) || [];
    if (outIds.length === 0) continue;

    const builtOutcomes = [];
    for (const oId of outIds) {
      const o = outcomesMap.get(oId);
      const bo = offersByOutcomeId.get(oId);
      if (!o || !bo) continue;

      const outName = String(o.translatedName || o.shortTranslatedName || o.typeName || '').trim();
      if (!outName) continue;

      builtOutcomes.push({
        outcomeId: String(o.id),
        outcomeName: outName,
        fixedOdds: Number(bo.odds)
      });
    }

    if (builtOutcomes.length > 0) {
      // A m.name tartalmazza a pontos határértéket is (pl. "Gólszám 2.5 - Rendes játékidő" vagy "Colston Loveland elkapott yard-jainak száma 50.5 - Hosszabbítással")
      const fullMarketName = String(m.name || m.displayName || m.bettingTypeName || 'Piac').trim();
      builtMarkets.push({
        marketId: String(m.id),
        marketName: fullMarketName,
        eventPartName: m.eventPartName || '',
        outcomes: builtOutcomes
      });
    }
  }

  const baseEvent = matchRecord
    ? transformTippmixProMatchRecord(matchRecord)
    : (fallbackEvent ? { ...fallbackEvent } : { eventId: '' });

  return {
    ...baseEvent,
    totalMarketCount: Math.max(baseEvent?.totalMarketCount || 0, builtMarkets.length),
    markets: builtMarkets
  };
}

async function fetchTippmixCatalog(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && catalogCache.events.length > 0 && now - catalogCache.timestamp < CATALOG_CACHE_TTL_MS) {
    return catalogCache;
  }

  // 1. ELSŐDLEGES FORRÁS: TippmixPro WAMP v2 WebSocket (Labdarúgás='1', Tenisz='3', Amerikai futball='5')
  const op = TIPPMIXPRO_OPERATOR_ID;
  const wampTopics = [
    // Labdarúgás (Foci): Top 200 népszerű + 0-48 órás időszeletek
    `/sports/${op}/hu/popular-matches-aggregator/1/200/no-odds`,
    `/sports/${op}/hu/next-matches-aggregator-main/1/0-6/200/1`,
    `/sports/${op}/hu/next-matches-aggregator-main/1/6-12/200/1`,
    `/sports/${op}/hu/next-matches-aggregator-main/1/12-24/200/1`,
    `/sports/${op}/hu/next-matches-aggregator-main/1/24-48/200/1`,
    // Tenisz: Top 200 népszerű + 0-48 órás időszeletek
    `/sports/${op}/hu/popular-matches-aggregator/3/200/no-odds`,
    `/sports/${op}/hu/next-matches-aggregator-main/3/0-24/200/1`,
    `/sports/${op}/hu/next-matches-aggregator-main/3/24-48/200/1`,
    // Amerikai futball (NFL): Top 200 népszerű + 0-48 órás időszelet
    `/sports/${op}/hu/popular-matches-aggregator/5/200/no-odds`,
    `/sports/${op}/hu/next-matches-aggregator-main/5/0-48/200/1`
  ];

  // Párhuzamosan elindítjuk a TippmixPro WAMP lekérést és a másodlagos api.tippmix.hu keresést (tartalék és kiegészítő meccsekhez)
  const [wampMap, legacyRes] = await Promise.all([
    callTippmixProWampTopics(wampTopics, 8000),
    fetch(TIPPMIX_SEARCH_URL, {
      method: 'POST',
      headers: TIPPMIX_HEADERS,
      body: JSON.stringify({ hitsPerPage: 1500, page: 1 })
    }).then(r => (r.ok ? r.json() : null)).catch(() => null)
  ]);

  const proEventsById = new Map();
  const proEventsByLookupKey = new Map();

  for (const payload of wampMap.values()) {
    const records = Array.isArray(payload?.records) ? payload.records : [];
    for (const rec of records) {
      if (rec?._type === 'MATCH') {
        const ev = transformTippmixProMatchRecord(rec);
        if (ev && ALLOWED_SPORT_IDS.has(Number(ev.sportId))) {
          const existing = proEventsById.get(ev.eventId);
          if (!existing || (ev.totalMarketCount || 0) >= (existing.totalMarketCount || 0)) {
            proEventsById.set(ev.eventId, ev);
          }
          const lookupKey = `${ev.sportId}_${normalizeMatchLookupKey(ev.eventName)}`;
          proEventsByLookupKey.set(lookupKey, ev);
        }
      }
    }
  }

  // Kiegészítjük a másodlagos api.tippmix.hu katalógusból azokkal a mérkőzésekkel, amik esetleg nem voltak a WAMP szeletekben,
  // illetve összekapcsoljuk a legacyTippmixId-t a TippmixPro eseményekkel.
  const rawLegacyEvents = legacyRes?.data?.events || [];
  const legacyFiltered = rawLegacyEvents.filter(ev => ev && ALLOWED_SPORT_IDS.has(Number(ev.sportId)));

  for (const legEv of legacyFiltered) {
    const lookupKey = `${Number(legEv.sportId)}_${normalizeMatchLookupKey(legEv.eventName)}`;
    const matchedPro = proEventsByLookupKey.get(lookupKey);
    if (matchedPro) {
      matchedPro.legacyEventId = legEv.eventId;
      if (!matchedPro.betradarId && legEv.betradarId) matchedPro.betradarId = legEv.betradarId;
    } else {
      const legIdStr = String(legEv.eventId);
      if (!proEventsById.has(legIdStr)) {
        proEventsById.set(legIdStr, {
          ...legEv,
          eventId: legIdStr,
          legacyEventId: legEv.eventId,
          source: 'tippmix_legacy'
        });
      }
    }
  }

  const events = Array.from(proEventsById.values());
  if (events.length === 0) {
    throw new Error('Nem sikerült elérni sem a TippmixPro, sem a Tippmix szerverét.');
  }

  const nowMs = now;
  const max24hMs = nowMs + 24 * 60 * 60 * 1000;
  const totalCountsById = new Map();
  const next24hCountsById = new Map();

  for (const ev of events) {
    const spId = Number(ev.sportId);
    totalCountsById.set(spId, (totalCountsById.get(spId) || 0) + 1);

    const t = new Date(ev.eventDate).getTime();
    if (t >= nowMs && t <= max24hMs) {
      next24hCountsById.set(spId, (next24hCountsById.get(spId) || 0) + 1);
    }
  }

  const sports = ALL_SPORTS_MASTER.map(s => {
    const count24h = next24hCountsById.get(s.tippmixId) || 0;
    const totalCount = totalCountsById.get(s.tippmixId) || 0;
    return {
      ...s,
      sportId: s.key,
      sportName: s.name,
      count: count24h, // Elsődleges számláló: Következő 24 óra mérkőzései!
      next24hCount: count24h,
      todayUpcomingCount: count24h,
      todayCount: count24h,
      totalCount
    };
  });

  catalogCache = {
    timestamp: now,
    events,
    sports
  };

  return catalogCache;
}

async function fetchEventDetails(eventId, forceRefresh = false) {
  const key = String(eventId || '').trim();
  if (!key) return null;

  const now = Date.now();
  const cached = eventMarketCache.get(key);
  if (!forceRefresh && cached && now - cached.timestamp < EVENT_MARKET_CACHE_TTL_MS) {
    return cached.data;
  }

  // Megnézzük, hogy a katalógusban van-e hozzá TippmixPro 18-jegyű azonosító
  const catalogEv = catalogCache.events.find(
    e => String(e.eventId) === key || String(e.tippmixProId) === key || String(e.legacyEventId) === key
  );
  const proId = catalogEv?.tippmixProId || (key.length >= 15 ? key : null);

  // 1. ELSŐDLEGES: TippmixPro WAMP v2 /:matchId/match-odds (200–1250 piac + Játékosok / Player Props!)
  if (proId) {
    try {
      const topic = `/sports/${TIPPMIXPRO_OPERATOR_ID}/hu/${proId}/match-odds`;
      const wampRes = await callTippmixProWampTopics([topic], 7500);
      const payload = wampRes.get(topic);
      if (payload && Array.isArray(payload.records) && payload.records.length > 0) {
        const parsedEvent = parseTippmixProMatchOddsRecords(payload.records, catalogEv);
        if (parsedEvent && parsedEvent.markets && parsedEvent.markets.length > 0) {
          eventMarketCache.set(key, { timestamp: now, data: parsedEvent });
          if (proId !== key) {
            eventMarketCache.set(String(proId), { timestamp: now, data: parsedEvent });
          }
          return parsedEvent;
        }
      }
    } catch (_) {}
  }

  // 2. MÁSODLAGOS (FALLBACK): api.tippmix.hu/tippmix/event
  const legacyId = catalogEv?.legacyEventId || (key.length < 15 ? Number(key) : null);
  if (legacyId) {
    try {
      const response = await fetch(TIPPMIX_EVENT_URL, {
        method: 'POST',
        headers: TIPPMIX_HEADERS,
        body: JSON.stringify({ eventId: Number(legacyId) })
      });
      if (!response.ok) return null;
      const json = await response.json();
      const eventObj = Array.isArray(json?.data) ? json.data[0] : json?.data;
      if (eventObj) {
        eventMarketCache.set(key, { timestamp: now, data: eventObj });
      }
      return eventObj || null;
    } catch (_) {
      return null;
    }
  }

  return null;
}

// ============================================================================
// PIACI KATEGÓRIÁK, PRIORITÁSOK ÉS TELJES KÍNÁLAT KEZELÉSE
// ============================================================================

// Piac kategória felismerése minden lehetséges TippmixPro fogadási típushoz (beleértve az NFL és Foci Játékos-speciális piacokat is!)
function getMarketCategory(marketName = '') {
  const name = marketName.toLowerCase();

  // 1. Góllövő / Gólszerző / NFL & Foci Játékos statisztikák (Player Props: Touchdown, Yard, Elkapás, Passz, Interception, Lövés, Játékos szabálytalanság)
  if (
    name.includes('gólszerző') ||
    name.includes('góllövő') ||
    name.includes('szerez gólt') ||
    name.includes('szerez legalább') ||
    name.includes('játékos') ||
    name.includes('touchdown') ||
    name.includes('passzolt') ||
    name.includes('sikeres passzok') ||
    name.includes('interception') ||
    name.includes('yard') ||
    name.includes('elkapás') ||
    name.includes('reception') ||
    name.includes('rushing') ||
    name.includes('receiving') ||
    name.includes('passing') ||
    name.includes('futási kísérlet') ||
    name.includes('elkövetett szabálytalanság') ||
    name.includes('kaput eltaláló') ||
    name.includes('gólpassz') ||
    name.includes('első gól') ||
    name.includes('utolsó gól') ||
    name.includes('ki szerzi') ||
    name.includes('melyik játékos')
  ) {
    return 'SCORER_PLAYER';
  }

  // 2. Kiállítás / Piros lap
  if (
    name.includes('kiállítás') ||
    name.includes('piros lap') ||
    name.includes('kiállít') ||
    name.includes('lesz kiállítás') ||
    name.includes('kiállítás a mérkőzésen')
  ) {
    return 'RED_CARD';
  }

  // 3. 11-es / Büntető
  if (
    name.includes('11-es') ||
    name.includes('tizenegyes') ||
    (name.includes('büntető') && !name.includes('büntetőlap')) ||
    name.includes('lesz 11') ||
    name.includes('lesz büntető') ||
    name.includes('büntetőrúgás') ||
    name.includes('büntető a mérkőzésen')
  ) {
    return 'PENALTY';
  }

  // 4. Szögletszám és szögletek
  if (name.includes('szöglet') || name.includes('szögletszám') || name.includes('szögletek')) {
    return 'CORNERS';
  }

  // 5. Lapok és sárga lapok / büntetőlapok
  if (
    name.includes('büntetőlap') ||
    name.includes('sárga lap') ||
    name.includes('lapok száma') ||
    name.includes('lapok') ||
    name.includes('lap ')
  ) {
    return 'CARDS';
  }

  // 6. Fő piacok (1X2, Győztes)
  const cleanMain = name.replace(/\s*-\s*(rendes játékidő|hosszabbítással)$/i, '').trim();
  if (
    cleanMain === '1x2' ||
    cleanMain.includes('mérkőzés győztese') ||
    cleanMain === 'ki nyeri?' ||
    cleanMain === 'győztes'
  ) {
    return 'MAIN_1X2';
  }

  // 7. Kétesély, DNB
  if (cleanMain === 'kétesély' || name.includes('döntetlennél a tét visszajár')) {
    return 'MAIN_CHANCE';
  }

  // 8. Mindkét csapat szerez gólt / pontot
  if (name.includes('mindkét csapat szerez gólt') || name.includes('mindkét csapat szerez pontot') || name.includes('btts')) {
    return 'BTTS';
  }

  // 9. Gólszámok, Pontszámok, Szettszámok, Játékszámok, Mezőnygólok
  if (
    name.includes('gólszám') ||
    name.includes('pontszám') ||
    name.includes('szettszám') ||
    name.includes('játékszám') ||
    name.includes('mezőnygól') ||
    name.includes('gólok száma')
  ) {
    return 'TOTALS';
  }

  // 10. Hendikep és Ázsiai piacok
  if (name.includes('hendikep') || name.includes('ázsiai')) {
    return 'HANDICAP';
  }

  // 11. Félidők, Harmadok, Negyedek, Játszmák
  if (
    name.includes('1. félidő') ||
    name.includes('2. félidő') ||
    name.includes('félidő') ||
    name.includes('játszma') ||
    name.includes('harmad') ||
    name.includes('negyed')
  ) {
    return 'PERIODS';
  }

  // 12. Különleges csapatspecifikus és mérkőzés-statisztikai piacok (Szabálytalanságok száma, Lesszám, Safety, stb.)
  if (
    name.includes('szabálytalanságok száma') ||
    name.includes('lesszám') ||
    name.includes('safety') ||
    name.includes('hosszabbítás') ||
    name.includes('kapott gól nélkül') ||
    name.includes('tisztán tartott') ||
    name.includes('nyer legalább egy') ||
    name.includes('különbség') ||
    name.includes('első 10 perc') ||
    name.includes('perc előtt') ||
    name.includes('tie-break') ||
    name.includes('pontos eredmény') ||
    name.includes('pontos végeredmény')
  ) {
    return 'SPECIAL';
  }

  return 'OTHER';
}

function getCategoryBasePriority(category) {
  switch (category) {
    case 'MAIN_1X2': return 1.0;
    case 'MAIN_CHANCE': return 1.5;
    case 'BTTS': return 2.0;
    case 'TOTALS': return 2.5;
    case 'SCORER_PLAYER': return 2.8; // Gólszerző / Góllövő / Touchdown kiemelten kezelve!
    case 'RED_CARD': return 3.0;      // Kiállítás / Piros lap kiemelten!
    case 'PENALTY': return 3.2;       // 11-es / Büntető kiemelten!
    case 'CORNERS': return 3.5;       // Szögletek
    case 'CARDS': return 3.7;         // Sárga lapok / Büntetőlapok
    case 'SPECIAL': return 4.0;       // Kapott gól nélkül, tie-break, stb.
    case 'HANDICAP': return 4.5;      // Hendikepek
    case 'PERIODS': return 5.0;       // Félidők
    default: return 6.0;
  }
}

// Piaci prioritások meghatározása
function getMarketPriority(marketName = '') {
  const cat = getMarketCategory(marketName);
  return getCategoryBasePriority(cat);
}

// Odds tartományba eső piacok kinyerése és sokszínűségi optimalizálása
function extractTargetOddsMarkets(markets = [], minOdds = 1.30, maxOdds = 2.00, maxOptionsPerEvent = 25) {
  const validOptions = [];
  const midPoint = (minOdds + maxOdds) / 2;

  for (const m of markets) {
    if (!m.outcomes || !Array.isArray(m.outcomes)) continue;
    const cat = getMarketCategory(m.marketName);
    const priority = getMarketPriority(m.marketName);

    for (const o of m.outcomes) {
      const odds = Number(o.fixedOdds);
      if (odds >= minOdds && odds <= maxOdds) {
        validOptions.push({
          marketId: m.marketId,
          marketName: m.marketName + (m.specialOddsValue ? ` (${m.specialOddsValue})` : ''),
          outcomeName: o.outcomeName,
          odds: Number(odds.toFixed(2)),
          category: cat,
          priority
        });
      }
    }
  }

  // Ha nagy opciószámot kérünk (pl. egyedi meccselemzésnél maxOptionsPerEvent >= 50),
  // akkor visszaadjuk a TELJES valós kínálatot prioritás és odds szerint rendezve
  if (maxOptionsPerEvent >= 50) {
    validOptions.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      const distA = Math.abs(a.odds - midPoint);
      const distB = Math.abs(b.odds - midPoint);
      return distA - distB;
    });
    return validOptions.slice(0, maxOptionsPerEvent);
  }

  // Korlátozottabb kvótánál (pl. intervallum keresésnél több mérkőzéshez):
  // Gondoskodunk róla, hogy minden elérhető kategória (Gólszerző, Kiállítás, 11-es, Szöglet, Lapok, Gólszám stb.)
  // képviselve legyen, és ne csak 1X2 vagy sima gólszám töltse ki a helyeket.
  const categoryBuckets = new Map();
  for (const opt of validOptions) {
    if (!categoryBuckets.has(opt.category)) {
      categoryBuckets.set(opt.category, []);
    }
    categoryBuckets.get(opt.category).push(opt);
  }

  for (const bucket of categoryBuckets.values()) {
    bucket.sort((a, b) => {
      const distA = Math.abs(a.odds - midPoint);
      const distB = Math.abs(b.odds - midPoint);
      return distA - distB;
    });
  }

  const selected = [];
  const marketCounts = new Map();

  const sortedCategories = Array.from(categoryBuckets.keys()).sort((catA, catB) => {
    return getCategoryBasePriority(catA) - getCategoryBasePriority(catB);
  });

  let added = true;
  while (selected.length < maxOptionsPerEvent && added) {
    added = false;
    for (const cat of sortedCategories) {
      if (selected.length >= maxOptionsPerEvent) break;
      const bucket = categoryBuckets.get(cat);
      while (bucket.length > 0) {
        const candidate = bucket.shift();
        const baseName = candidate.marketName.split('(')[0].trim().toLowerCase();
        const count = marketCounts.get(baseName) || 0;
        // Maximum 2 kimenetel ugyanabból a konkrét piacnévből a változatosság biztosítására
        if (count < 2) {
          marketCounts.set(baseName, count + 1);
          selected.push(candidate);
          added = true;
          break;
        }
      }
    }
  }

  if (selected.length < maxOptionsPerEvent) {
    const remaining = validOptions.filter(o => !selected.includes(o));
    remaining.sort((a, b) => a.priority - b.priority);
    for (const r of remaining) {
      if (selected.length >= maxOptionsPerEvent) break;
      selected.push(r);
    }
  }

  return selected;
}

// Kötegelt előtöltő: több mérkőzés összes piacát egyetlen multiplexelt WAMP WebSocket kapcsolaton kéri le (~0.6–0.9 mp)
async function prefetchTippmixProEventsBatch(eventsList = [], forceRefresh = false) {
  if (!Array.isArray(eventsList) || eventsList.length === 0) return;
  const now = Date.now();
  const topicsToFetch = [];
  const topicToMeta = new Map();

  for (const ev of eventsList) {
    if (!ev) continue;
    const key = String(ev.eventId || '').trim();
    if (!key) continue;

    if (!forceRefresh) {
      const cached = eventMarketCache.get(key);
      if (cached && now - cached.timestamp < EVENT_MARKET_CACHE_TTL_MS) continue;
    }

    const proId = ev.tippmixProId || (key.length >= 15 ? key : null);
    if (!proId) continue;

    const topic = `/sports/${TIPPMIXPRO_OPERATOR_ID}/hu/${proId}/match-odds`;
    if (!topicToMeta.has(topic)) {
      topicsToFetch.push(topic);
      topicToMeta.set(topic, { key, proId, ev });
    }
  }

  if (topicsToFetch.length === 0) return;

  try {
    const wampRes = await callTippmixProWampTopics(topicsToFetch, 9000);
    for (const [topic, payload] of wampRes.entries()) {
      const meta = topicToMeta.get(topic);
      if (!meta || !payload || !Array.isArray(payload.records) || payload.records.length === 0) continue;
      const parsedEvent = parseTippmixProMatchOddsRecords(payload.records, meta.ev);
      if (parsedEvent && parsedEvent.markets && parsedEvent.markets.length > 0) {
        eventMarketCache.set(meta.key, { timestamp: now, data: parsedEvent });
        if (String(meta.proId) !== meta.key) {
          eventMarketCache.set(String(meta.proId), { timestamp: now, data: parsedEvent });
        }
      }
    }
  } catch (_) {}
}

async function enrichCandidateEvents(candidateEvents, minOdds = 1.30, maxOdds = 2.00, forceRefresh = false, maxOptionsPerEvent = 25) {
  await prefetchTippmixProEventsBatch(candidateEvents, forceRefresh);

  const detailedResults = await Promise.all(
    candidateEvents.map(async (ev) => {
      const detailed = await fetchEventDetails(ev.eventId, false);
      const allMarkets = detailed?.markets?.length ? detailed.markets : (ev.markets || []);
      let filteredOptions = extractTargetOddsMarkets(allMarkets, minOdds, maxOdds, maxOptionsPerEvent);
      // Ha nincs egyetlen piac sem a szűk sávban, enyhe fallback sávval kinyerjük, hogy ne vesszen el a meccs
      if (filteredOptions.length === 0) {
        filteredOptions = extractTargetOddsMarkets(allMarkets, Math.max(1.10, minOdds - 0.20), Math.min(3.50, maxOdds + 0.40), maxOptionsPerEvent);
      }

      return {
        eventId: ev.eventId,
        betradarId: ev.betradarId,
        sportId: ev.sportId,
        sportName: ev.sportName,
        competitionGroupName: ev.competitionGroupName,
        competitionName: ev.competitionName,
        eventName: ev.eventName,
        eventDate: ev.eventDate,
        isLive: ev.isLive,
        totalMarketCount: ev.totalMarketCount || allMarkets.length,
        availableTargetMarkets: filteredOptions,
        allMarketsList: allMarkets
      };
    })
  );

  return detailedResults;
}

// ============================================================================
// ============================================================================
// 5. VALÓS IDEJŰ INTERNETES KUTATÓ & HIVATALOS ESPN SÉRÜLT/FORMA ADATBÁZIS
// ============================================================================

function decodeHtmlEntities(str = '') {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const HU_TO_EN_TEAMS = {
  'magyarország': 'Hungary',
  'németország': 'Germany',
  'hollandia': 'Netherlands',
  'spanyolország': 'Spain',
  'olaszország': 'Italy',
  'franciaország': 'France',
  'anglia': 'England',
  'portugália': 'Portugal',
  'horvátország': 'Croatia',
  'szerbia': 'Serbia',
  'görögország': 'Greece',
  'skócia': 'Scotland',
  'svájc': 'Switzerland',
  'lengyelország': 'Poland',
  'dánia': 'Denmark',
  'svédország': 'Sweden',
  'norvégia': 'Norway',
  'ausztria': 'Austria',
  'szlovénia': 'Slovenia',
  'szlovákia': 'Slovakia',
  'csehország': 'Czech Republic',
  'románia': 'Romania',
  'törökország': 'Turkey',
  'belgium': 'Belgium',
  'wales': 'Wales',
  'írország': 'Republic of Ireland',
  'észak-írország': 'Northern Ireland',
  'izland': 'Iceland',
  'finnország': 'Finland',
  'ukrajna': 'Ukraine',
  'grúzia': 'Georgia',
  'albánia': 'Albania',
  'észak-macedónia': 'North Macedonia',
  'bosznia-hercegovina': 'Bosnia and Herzegovina',
  'montenegró': 'Montenegro',
  'koszovó': 'Kosovo',
  'bulgária': 'Bulgaria',
  'észtország': 'Estonia',
  'lettország': 'Latvia',
  'litvánia': 'Lithuania',
  'fehéroroszország': 'Belarus',
  'moldova': 'Moldova',
  'feröer-szigetek': 'Faroe Islands',
  'ciprus': 'Cyprus',
  'málta': 'Malta',
  'gibraltár': 'Gibraltar',
  'luxemburg': 'Luxembourg',
  'liechtenstein': 'Liechtenstein',
  'andorra': 'Andorra',
  'san marino': 'San Marino',
  'kazahsztán': 'Kazakhstan',
  'azerbajdzsán': 'Azerbaijan',
  'örményország': 'Armenia',
  'izrael': 'Israel',
  'brazília': 'Brazil',
  'argentína': 'Argentina',
  'kolumbia': 'Colombia',
  'mexikó': 'Mexico',
  'kanada': 'Canada',
  'japán': 'Japan',
  'dél-korea': 'South Korea',
  'ausztrália': 'Australia',
  'marokkó': 'Morocco',
  'egyiptom': 'Egypt',
  'szenegál': 'Senegal',
  'nigéria': 'Nigeria',
  'kamerun': 'Cameroon',
  'ghána': 'Ghana',
  'elefántcsontpart': 'Ivory Coast',
  'algéria': 'Algeria',
  'tunézia': 'Tunisia'
};

const NFL_TEAM_MAP = {
  'baltimore': 'Baltimore Ravens',
  'la chargers': 'Los Angeles Chargers',
  'los angeles chargers': 'Los Angeles Chargers',
  'la rams': 'Los Angeles Rams',
  'los angeles rams': 'Los Angeles Rams',
  'kansas city': 'Kansas City Chiefs',
  'buffalo': 'Buffalo Bills',
  'detroit': 'Detroit Lions',
  'san francisco': 'San Francisco 49ers',
  'philadelphia': 'Philadelphia Eagles',
  'dallas': 'Dallas Cowboys',
  'green bay': 'Green Bay Packers',
  'minnesota': 'Minnesota Vikings',
  'chicago': 'Chicago Bears',
  'pittsburgh': 'Pittsburgh Steelers',
  'cincinnati': 'Cincinnati Bengals',
  'cleveland': 'Cleveland Browns',
  'houston': 'Houston Texans',
  'indianapolis': 'Indianapolis Colts',
  'jacksonville': 'Jacksonville Jaguars',
  'tennessee': 'Tennessee Titans',
  'miami': 'Miami Dolphins',
  'new england': 'New England Patriots',
  'ny jets': 'New York Jets',
  'new york jets': 'New York Jets',
  'ny giants': 'New York Giants',
  'new york giants': 'New York Giants',
  'washington': 'Washington Commanders',
  'atlanta': 'Atlanta Falcons',
  'new orleans': 'New Orleans Saints',
  'tampa bay': 'Tampa Bay Buccaneers',
  'carolina': 'Carolina Panthers',
  'seattle': 'Seattle Seahawks',
  'arizona': 'Arizona Cardinals',
  'denver': 'Denver Broncos',
  'las vegas': 'Las Vegas Raiders'
};

function translateTeamNameToEnglish(rawTeam = '', isNfl = false) {
  let clean = rawTeam.trim();
  const lower = clean.toLowerCase();

  if (isNfl) {
    for (const [key, full] of Object.entries(NFL_TEAM_MAP)) {
      if (lower === key || lower.includes(key) || full.toLowerCase().includes(lower)) {
        return full;
      }
    }
  }

  const u21Suffix = /\bu21\b/i.test(clean) ? ' U21' : (/\bu19\b/i.test(clean) ? ' U19' : '');
  const baseLower = lower.replace(/\bu21\b|\bu19\b|\(női\)|\bnői\b/gi, '').trim();

  if (HU_TO_EN_TEAMS[baseLower]) {
    return `${HU_TO_EN_TEAMS[baseLower]}${u21Suffix}`;
  }
  for (const [hu, en] of Object.entries(HU_TO_EN_TEAMS)) {
    if (baseLower.includes(hu)) {
      return `${en}${u21Suffix}`;
    }
  }
  return clean;
}

function parseMatchTeams(eventName = '', isNfl = false) {
  const parts = eventName.split(/\s+[-–vs.]+\s+/i).map(s => s.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const homeHu = parts[0];
    const awayHu = parts[1];
    const homeEn = translateTeamNameToEnglish(homeHu, isNfl);
    const awayEn = translateTeamNameToEnglish(awayHu, isNfl);
    return {
      homeHu,
      awayHu,
      homeEn,
      awayEn,
      englishMatchup: `${homeEn} vs ${awayEn}`
    };
  }
  const singleEn = translateTeamNameToEnglish(eventName, isNfl);
  return { homeHu: eventName, awayHu: '', homeEn: singleEn, awayEn: '', englishMatchup: singleEn };
}

let espnCache = {
  nflInjuries: { timestamp: 0, data: null },
  nflScoreboard: { timestamp: 0, data: null },
  soccerScoreboard: { timestamp: 0, data: null },
  summaries: new Map()
};

async function fetchJsonWithTimeout(url, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'application/json, text/plain, */*'
      }
    });
    if (!r.ok) return null;
    return await r.json();
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Segédfüggvény: TippmixPro speciális piacok, játékos-határok és fő egyensúlyi vonalak (Main Lines) kinyerése
function extractSpecialMarketBenchmarks(ev) {
  const markets = Array.isArray(ev?.allMarketsList) ? ev.allMarketsList : [];
  if (markets.length === 0) return [];

  // Egységesítjük a piacokat { marketName, outcomes: [{ outcomeName, odds }] } formára
  const normalizedMarkets = [];
  for (const m of markets) {
    if (!m || !m.marketName) continue;
    if (Array.isArray(m.outcomes) && m.outcomes.length > 0) {
      normalizedMarkets.push({
        marketName: m.marketName,
        outcomes: m.outcomes.map(o => ({
          outcomeName: o.outcomeName,
          odds: Number(o.fixedOdds || o.odds || 0)
        })).filter(o => o.odds > 1.0)
      });
    } else if (m.outcomeName && Number(m.odds) > 1.0) {
      normalizedMarkets.push({
        marketName: m.marketName,
        outcomes: [{ outcomeName: m.outcomeName, odds: Number(m.odds) }]
      });
    }
  }

  const lines = [];

  // 1. Legesélyesebb Gólszerzők / Touchdown-szerzők (legalacsonyabb szorzójú Top 10 játékos)
  const scorerCandidates = [];
  for (const m of normalizedMarkets) {
    const mn = m.marketName.toLowerCase();
    const isMainScorerMarket =
      (mn.includes('szerez gólt?') && mn.includes('rendes játékidő') && !mn.includes('csodacser')) ||
      (mn.includes('szerez touchdown-t?') && mn.includes('hosszabbítással')) ||
      mn === 'gólszerző' ||
      mn.includes('bármikor gólt szerez');
    if (isMainScorerMarket) {
      for (const o of m.outcomes) {
        const on = String(o.outcomeName || '');
        if (!/nem\b|nincs\b/i.test(on) && o.odds >= 1.20 && o.odds <= 9.50) {
          scorerCandidates.push({ player: on, market: m.marketName, odds: o.odds });
        }
      }
    }
  }
  scorerCandidates.sort((a, b) => a.odds - b.odds);
  if (scorerCandidates.length > 0) {
    const topScorersStr = scorerCandidates
      .slice(0, 10)
      .map(s => `${s.player} (${s.odds.toFixed(2)})`)
      .join(', ');
    lines.push(`   🥅 [TIPPMIXPRO LEGESÉLYESEBB GÓLSZERZŐK / TOUCHDOWN-SZERZŐK (Legalacsonyabb szorzók)]: ${topScorersStr}`);
  }

  // 2. Játékos Speciális Határértékek (NFL Yardok, Elkapások, QB Passzok/TD/INT; Foci Játékos Szabálytalanságok, Lövések)
  const playerPropLines = [];
  for (const m of normalizedMarkets) {
    const mn = m.marketName.toLowerCase();
    const isPlayerStatProp =
      mn.includes('yard-jainak száma') ||
      mn.includes('elkapásainak száma') ||
      mn.includes('leghosszabb elkapása') ||
      mn.includes('futási kísérleteinek száma') ||
      mn.includes('passzolt (passing) touchdown') ||
      mn.includes('sikeres passzok száma') ||
      mn.includes('interception-ök száma') ||
      mn.includes('elkövetett szabálytalanságok száma') ||
      (mn.includes('kaput eltaláló') && !mn.includes('melyik csapat'));
    if (isPlayerStatProp && m.outcomes.length > 0) {
      const outSummary = m.outcomes
        .slice(0, 2)
        .map(o => `${o.outcomeName} @ ${o.odds.toFixed(2)}`)
        .join(' / ');
      playerPropLines.push(`${m.marketName}: [${outSummary}]`);
    }
  }
  if (playerPropLines.length > 0) {
    lines.push(`   🏃 [TIPPMIXPRO JÁTÉKOS-SPECIÁLIS HATÁRÉRTÉKEK (Player Props – ${playerPropLines.length} piac)]: ${playerPropLines.slice(0, 16).join(' | ')}`);
  }

  // 3. Fő Egyensúlyi Határértékek (Main Lines: Büntetőlapok, Szögletek, Szabálytalanságok, Lesek, 11-es, Mezőnygólok, Touchdownok)
  const findBalancedMainLine = (filterFn) => {
    let best = null;
    let bestScore = 999;
    for (const m of normalizedMarkets) {
      if (!filterFn(m.marketName.toLowerCase())) continue;
      if (m.outcomes.length < 2) continue;
      const avgDist = m.outcomes.reduce((acc, o) => acc + Math.abs(o.odds - 1.85), 0) / m.outcomes.length;
      if (avgDist < bestScore) {
        bestScore = avgDist;
        best = m;
      }
    }
    if (!best) return null;
    const outs = best.outcomes.map(o => `${o.outcomeName}: ${o.odds.toFixed(2)}`).join(', ');
    return `${best.marketName} (${outs})`;
  };

  const mainBenchmarks = [];
  const mainCards = findBalancedMainLine(mn => mn.startsWith('büntetőlap-szám') && mn.includes('rendes játékidő') && !mn.includes('hendikep'));
  if (mainCards) mainBenchmarks.push(`Fő Büntetőlap-határ: ${mainCards}`);

  const mainCorners = findBalancedMainLine(mn => mn.startsWith('szögletszám') && mn.includes('rendes játékidő') && !mn.includes('hendikep'));
  if (mainCorners) mainBenchmarks.push(`Fő Szöglet-határ: ${mainCorners}`);

  const mainFouls = findBalancedMainLine(mn => mn.startsWith('szabálytalanságok száma') && mn.includes('rendes játékidő'));
  if (mainFouls) mainBenchmarks.push(`Fő Szabálytalanság-határ: ${mainFouls}`);

  const mainOffsides = findBalancedMainLine(mn => mn.startsWith('lesszám') && mn.includes('rendes játékidő'));
  if (mainOffsides) mainBenchmarks.push(`Fő Les-határ: ${mainOffsides}`);

  const penaltyMarket = normalizedMarkets.find(m => m.marketName.toLowerCase().includes('lesz 11-es?'));
  if (penaltyMarket) {
    mainBenchmarks.push(`Lesz 11-es (Büntető)?: ${penaltyMarket.outcomes.map(o => `${o.outcomeName} @ ${o.odds.toFixed(2)}`).join(' / ')}`);
  }

  const mainTds = findBalancedMainLine(mn => mn.startsWith('touchdown-ok száma') && mn.includes('hosszabbítással'));
  if (mainTds) mainBenchmarks.push(`Fő Touchdown-határ: ${mainTds}`);

  const mainFgs = findBalancedMainLine(mn => mn.startsWith('mezőnygólok száma') && mn.includes('hosszabbítással'));
  if (mainFgs) mainBenchmarks.push(`Fő Mezőnygól-határ: ${mainFgs}`);

  if (mainBenchmarks.length > 0) {
    lines.push(`   ⚖️ [TIPPMIXPRO FŐ STATISZTIKAI HATÁRÉRTÉKEK (Bookmaker Main Lines)]: ${mainBenchmarks.join(' | ')}`);
  }

  return lines;
}

// Segédfüggvény: Utolsó 3 lezárt focimeccs jegyzőkönyvéből (ESPN Summary) kiszámolja a csapat valós sárga lap, szöglet, szabálytalanság, les, 11-es és játékos-szabálytalanság profilját
async function computeSoccerRecentSpecialStats(lastFiveGames = [], now = Date.now()) {
  const specialLines = [];
  if (!Array.isArray(lastFiveGames) || lastFiveGames.length === 0) return specialLines;

  for (const teamBlock of lastFiveGames) {
    const teamName = teamBlock?.team?.displayName || '';
    const teamId = String(teamBlock?.team?.id || '');
    const recentEvents = (teamBlock?.events || []).slice(0, 3);
    if (!teamName || recentEvents.length === 0) continue;

    const pastSummaries = await Promise.all(
      recentEvents.map(async (pe) => {
        if (!pe?.id) return null;
        const cacheKey = `soc_past_${pe.id}`;
        let cached = espnCache.summaries.get(cacheKey);
        if (!cached || now - cached.timestamp > 60 * 60 * 1000) {
          const fetched = await fetchJsonWithTimeout(`https://site.api.espn.com/apis/site/v2/sports/soccer/all/summary?event=${pe.id}`, 4500);
          if (fetched) {
            cached = { timestamp: now, data: fetched };
            espnCache.summaries.set(cacheKey, cached);
          }
        }
        return cached?.data || null;
      })
    );

    let gamesCount = 0;
    let ownYellow = 0, matchYellow = 0;
    let ownRed = 0, matchRed = 0;
    let ownCorners = 0, matchCorners = 0;
    let ownFouls = 0, matchFouls = 0;
    let ownOffsides = 0, matchOffsides = 0;
    let ownShots = 0, ownSot = 0;
    let ownPenTaken = 0, oppPenTaken = 0;

    const playerFoulsMap = new Map(); // name -> { fouls, yellows, shots, sot, goals }

    for (const ps of pastSummaries) {
      if (!ps || !Array.isArray(ps.boxscore?.teams) || ps.boxscore.teams.length < 2) continue;
      const ownTeamBox = ps.boxscore.teams.find(
        tb => String(tb.team?.id) === teamId || (tb.team?.displayName || '').toLowerCase() === teamName.toLowerCase()
      );
      const oppTeamBox = ps.boxscore.teams.find(tb => tb !== ownTeamBox);
      if (!ownTeamBox || !oppTeamBox) continue;

      const getStat = (box, statName) => {
        const found = (box.statistics || []).find(s => s.name === statName);
        return found ? (Number(found.displayValue) || 0) : 0;
      };

      gamesCount++;
      const oy = getStat(ownTeamBox, 'yellowCards');
      const opy = getStat(oppTeamBox, 'yellowCards');
      ownYellow += oy;
      matchYellow += (oy + opy);

      const or = getStat(ownTeamBox, 'redCards');
      const opr = getStat(oppTeamBox, 'redCards');
      ownRed += or;
      matchRed += (or + opr);

      const oc = getStat(ownTeamBox, 'wonCorners');
      const opc = getStat(oppTeamBox, 'wonCorners');
      ownCorners += oc;
      matchCorners += (oc + opc);

      const ofl = getStat(ownTeamBox, 'foulsCommitted');
      const opfl = getStat(oppTeamBox, 'foulsCommitted');
      ownFouls += ofl;
      matchFouls += (ofl + opfl);

      const oof = getStat(ownTeamBox, 'offsides');
      const opof = getStat(oppTeamBox, 'offsides');
      ownOffsides += oof;
      matchOffsides += (oof + opof);

      ownShots += getStat(ownTeamBox, 'totalShots');
      ownSot += getStat(ownTeamBox, 'shotsOnTarget');

      ownPenTaken += getStat(ownTeamBox, 'penaltyKickShots');
      oppPenTaken += getStat(oppTeamBox, 'penaltyKickShots');

      // Játékosok szabálytalanságai, sárga lapjai és lövései a keretből (rosters)
      const ownRoster = (ps.rosters || []).find(
        r => String(r.team?.id) === teamId || (r.team?.displayName || '').toLowerCase() === teamName.toLowerCase()
      );
      if (ownRoster && Array.isArray(ownRoster.roster)) {
        for (const entry of ownRoster.roster) {
          const pName = entry?.athlete?.displayName;
          if (!pName || !Array.isArray(entry.stats)) continue;
          const pStat = (n) => {
            const st = entry.stats.find(s => s.name === n);
            return st ? (Number(st.value ?? st.displayValue) || 0) : 0;
          };
          const fc = pStat('foulsCommitted');
          const yc = pStat('yellowCards');
          const sh = pStat('totalShots');
          const sog = pStat('shotsOnTarget');
          const gl = pStat('totalGoals');
          if (fc > 0 || yc > 0 || sh > 0 || gl > 0) {
            const cur = playerFoulsMap.get(pName) || { fouls: 0, yellows: 0, shots: 0, sot: 0, goals: 0 };
            cur.fouls += fc;
            cur.yellows += yc;
            cur.shots += sh;
            cur.sot += sog;
            cur.goals += gl;
            playerFoulsMap.set(pName, cur);
          }
        }
      }
    }

    if (gamesCount > 0) {
      const avg = (v) => (v / gamesCount).toFixed(1);
      specialLines.push(
        `      • ${teamName} (utolsó ${gamesCount} tétmeccs valós átlaga): ` +
        `Sárga lap: saját ${avg(ownYellow)}/meccs (meccs össz-lap: ${avg(matchYellow)}/meccs, Piros lap: ${ownRed}/${matchRed} db) | ` +
        `Szöglet: saját ${avg(ownCorners)}/meccs (meccs össz-szöglet: ${avg(matchCorners)}/meccs) | ` +
        `Szabálytalanság: saját ${avg(ownFouls)}/meccs (meccs össz-szabálytalanság: ${avg(matchFouls)}/meccs) | ` +
        `Les: saját ${avg(ownOffsides)}/meccs (össz: ${avg(matchOffsides)}) | ` +
        `Kapura lövés: ${avg(ownShots)}/meccs (${avg(ownSot)} kaput találó) | ` +
        `11-esek (Büntetők az utolsó ${gamesCount} meccsen): ${ownPenTaken} kiharcolt / ${oppPenTaken} összehozott (ellenfélnek megítélt) 11-es`
      );

      // Top szabálytalankodó / lapgyűjtő játékosok
      const topFoulers = [...playerFoulsMap.entries()]
        .filter(([, st]) => st.fouls >= 2 || st.yellows >= 1)
        .sort((a, b) => (b[1].fouls * 2 + b[1].yellows * 3) - (a[1].fouls * 2 + a[1].yellows * 3))
        .slice(0, 5)
        .map(([name, st]) => `${name} (${st.fouls} szabálytalanság, ${st.yellows} sárga lap)`);

      if (topFoulers.length > 0) {
        specialLines.push(`        ↳ 🟨 ${teamName} legtöbbet szabálytalankodó / lapveszélyes játékosai (utolsó ${gamesCount} meccs): ${topFoulers.join(', ')}`);
      }

      // Top lövő / gólerős játékosok az utolsó meccseken
      const topShooters = [...playerFoulsMap.entries()]
        .filter(([, st]) => st.shots >= 3 || st.goals >= 1)
        .sort((a, b) => (b[1].goals * 4 + b[1].sot * 2 + b[1].shots) - (a[1].goals * 4 + a[1].sot * 2 + a[1].shots))
        .slice(0, 5)
        .map(([name, st]) => `${name} (${st.shots} lövés, ${st.sot} kaput találó, ${st.goals} gól)`);

      if (topShooters.length > 0) {
        specialLines.push(`        ↳ 🎯 ${teamName} legaktívabb kapura lövői (utolsó ${gamesCount} meccs): ${topShooters.join(', ')}`);
      }
    }
  }

  return specialLines;
}

async function fetchEspnMatchIntelligence(ev, parsedTeams, isFootball, isNfl) {
  const now = Date.now();
  const lines = [];
  const sources = [];

  try {
    if (isNfl) {
      if (!espnCache.nflInjuries.data || now - espnCache.nflInjuries.timestamp > 20 * 60 * 1000) {
        const injData = await fetchJsonWithTimeout('https://site.api.espn.com/apis/site/v2/sports/football/nfl/injuries');
        if (injData) espnCache.nflInjuries = { timestamp: now, data: injData };
      }
      if (!espnCache.nflScoreboard.data || now - espnCache.nflScoreboard.timestamp > 15 * 60 * 1000) {
        const sbData = await fetchJsonWithTimeout('https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard');
        if (sbData) espnCache.nflScoreboard = { timestamp: now, data: sbData };
      }

      const targetTeams = [parsedTeams.homeEn, parsedTeams.awayEn].filter(Boolean);
      const allTeamInjuries = espnCache.nflInjuries.data?.injuries || [];

      for (const tName of targetTeams) {
        const tLower = tName.toLowerCase();
        const foundTeam = allTeamInjuries.find(ti => {
          const dn = (ti.displayName || '').toLowerCase();
          return dn === tLower || dn.includes(tLower) || tLower.includes(dn);
        });

        if (foundTeam && Array.isArray(foundTeam.injuries)) {
          const relevantInjuries = foundTeam.injuries.filter(inj => {
            const st = (inj.status || '').toLowerCase();
            const pos = (inj.athlete?.position?.abbreviation || '').toUpperCase();
            if (st.includes('injured reserve') || st === 'out' || st === 'doubtful' || st === 'questionable') return true;
            if ((pos === 'QB' || pos === 'RB' || pos === 'WR' || pos === 'PK') && (inj.shortComment || inj.longComment)) return true;
            return false;
          });

          if (relevantInjuries.length > 0) {
            lines.push(`   🏥 [HIVATALOS ESPN NFL SÉRÜLTJELENTÉS – ${foundTeam.displayName}]:`);
            for (const inj of relevantInjuries.slice(0, 12)) {
              const player = inj.athlete?.displayName || 'Ismeretlen';
              const pos = inj.athlete?.position?.abbreviation || '?';
              const status = inj.status || 'Unknown';
              const comment = (inj.shortComment || inj.longComment || '').replace(/\s+/g, ' ').trim();
              lines.push(`      - ${player} (${pos}) — Státusz: ${status.toUpperCase()}${comment ? ` | Megjegyzés: ${comment.slice(0, 220)}` : ''}`);
            }
            sources.push({ title: `ESPN Official NFL Injury Report – ${foundTeam.displayName}`, url: 'https://www.espn.com/nfl/injuries' });
          }
        }
      }

      const sbEvents = espnCache.nflScoreboard.data?.events || [];
      const matchedSb = sbEvents.find(e => {
        const en = (e.name || '').toLowerCase();
        return targetTeams.some(t => en.includes(t.toLowerCase().split(' ').pop()));
      });

      if (matchedSb) {
        const comp = matchedSb.competitions?.[0];
        if (comp?.competitors) {
          lines.push(`   🏈 [ESPN NFL CSAPAT MÉRLEG ÉS VEZÉRJÁTÉKOSOK – ${matchedSb.name}]:`);
          for (const c of comp.competitors) {
            const tName = c.team?.displayName || '';
            const rec = c.records?.[0]?.summary || '';
            const leaders = (c.leaders || [])
              .map(l => `${l.displayName}: ${l.leaders?.[0]?.athlete?.displayName || ''} (${l.leaders?.[0]?.displayValue || ''})`)
              .join('; ');
            lines.push(`      - ${tName} (Mérleg: ${rec}) | Vezetők: ${leaders}`);
          }
        }

        // Mély NFL Matchup Summary lekérése (Támadó vs Védő yard/pont átlagok, részletes Játékos statisztikák, Predictor)
        if (matchedSb.id) {
          const nflSumKey = `nfl_sum_${matchedSb.id}`;
          let nflSumCached = espnCache.summaries.get(nflSumKey);
          if (!nflSumCached || now - nflSumCached.timestamp > 20 * 60 * 1000) {
            const fetchedNflSum = await fetchJsonWithTimeout(`https://site.api.espn.com/apis/site/v2/sports/football/nfl/summary?event=${matchedSb.id}`);
            if (fetchedNflSum) {
              nflSumCached = { timestamp: now, data: fetchedNflSum };
              espnCache.summaries.set(nflSumKey, nflSumCached);
            }
          }
          const nflSum = nflSumCached?.data;
          if (nflSum) {
            if (Array.isArray(nflSum.boxscore?.teams) && nflSum.boxscore.teams.length > 0) {
              lines.push(`   📊 [ESPN NFL TÁMADÓ vs VÉDŐ YARD- ÉS PONT-PROFIL (Player Props & Totals elemzéshez)]:`);
              for (const tb of nflSum.boxscore.teams) {
                const tName = tb.team?.displayName || '';
                const stStr = (tb.statistics || [])
                  .map(s => `${s.label || s.name}: ${s.displayValue}`)
                  .join(' | ');
                if (stStr) lines.push(`      - ${tName}: ${stStr}`);
              }
            }
            if (Array.isArray(nflSum.leaders) && nflSum.leaders.length > 0) {
              lines.push(`   🌟 [ESPN NFL JÁTÉKOS SZEZON-STATISZTIKÁK (Passzolt/Futott/Elkapott yardok, TD-k, Sacks, Tackles)]:`);
              for (const tl of nflSum.leaders) {
                const tName = tl.team?.displayName || '';
                const catsStr = (tl.leaders || [])
                  .map(c => {
                    const pList = (c.leaders || [])
                      .slice(0, 3)
                      .map(p => `${p.athlete?.displayName || ''} (${p.displayValue || ''})`)
                      .join(', ');
                    return pList ? `${c.displayName}: ${pList}` : '';
                  })
                  .filter(Boolean)
                  .join(' | ');
                if (catsStr) lines.push(`      - ${tName}: ${catsStr}`);
              }
            }
            if (nflSum.predictor?.homeTeam && nflSum.predictor?.awayTeam) {
              lines.push(
                `   📈 [ESPN FPI GYŐZELMI MODEL]: Hazai esély: ${nflSum.predictor.homeTeam.gameProjection || '?'}% | Vendég esély: ${nflSum.predictor.awayTeam.gameProjection || '?'}%`
              );
            }
            sources.push({ title: `ESPN NFL Game Center & Player Stats – ${matchedSb.name}`, url: `https://www.espn.com/nfl/game/_/gameId/${matchedSb.id}` });
          }
        }
      }
    } else if (isFootball) {
      if (!espnCache.soccerScoreboard.data || now - espnCache.soccerScoreboard.timestamp > 15 * 60 * 1000) {
        const sbData = await fetchJsonWithTimeout('https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard');
        if (sbData) espnCache.soccerScoreboard = { timestamp: now, data: sbData };
      }

      const sbEvents = espnCache.soccerScoreboard.data?.events || [];
      const homeKey = parsedTeams.homeEn.toLowerCase();
      const awayKey = parsedTeams.awayEn.toLowerCase();

      const matchedSb = sbEvents.find(e => {
        const en = (e.name || '').toLowerCase();
        return (homeKey && en.includes(homeKey)) || (awayKey && en.includes(awayKey));
      });

      if (matchedSb && matchedSb.id) {
        let summaryData = espnCache.summaries.get(matchedSb.id);
        if (!summaryData || now - summaryData.timestamp > 20 * 60 * 1000) {
          const fetched = await fetchJsonWithTimeout(`https://site.api.espn.com/apis/site/v2/sports/soccer/all/summary?event=${matchedSb.id}`);
          if (fetched) {
            summaryData = { timestamp: now, data: fetched };
            espnCache.summaries.set(matchedSb.id, summaryData);
          }
        }

        const sum = summaryData?.data;
        if (sum) {
          // 1. Kijelölt Játékvezető (Bíró), ha az ESPN gameInfo-ban már szerepel
          const officials = sum.gameInfo?.officials;
          if (Array.isArray(officials) && officials.length > 0) {
            const refNames = officials.map(o => `${o.displayName || o.fullName} (${o.position?.displayName || 'Referee'})`).join(', ');
            lines.push(`   👨‍⚖️ [HIVATALOS JÁTÉKVEZETŐ (BÍRÓ)]: ${refNames}`);
          }

          // 2. Top 3 játékos kategóriánként (Gólszerzők, Gólpasszok, Összes kapura lövés, Passzok, Védések)
          if (Array.isArray(sum.leaders) && sum.leaders.length > 0) {
            lines.push(`   ⚽ [ESPN SZEZON GÓLSZERZŐK, KAPURA LÖVŐK & KULCSJÁTÉKOSOK (Top 3 / kategória) – ${matchedSb.name}]:`);
            for (const tl of sum.leaders) {
              const tName = tl.team?.displayName || '';
              const lStr = (tl.leaders || [])
                .map(x => {
                  const top3 = (x.leaders || [])
                    .slice(0, 3)
                    .map(p => `${p.athlete?.displayName || ''} [${p.displayValue || ''}]`)
                    .filter(Boolean)
                    .join(', ');
                  return top3 ? `${x.displayName}: ${top3}` : '';
                })
                .filter(Boolean)
                .join(' | ');
              if (lStr) lines.push(`      - ${tName}: ${lStr}`);
            }
          }

          // 3. Utolsó 5 mérkőzés eredmény-forma + Utolsó 3 mérkőzés jegyzőkönyveiből számított VALÓS Sárga lap, Szöglet, Szabálytalanság, Les, 11-es és Játékos-szabálytalanság statisztika!
          if (Array.isArray(sum.lastFiveGames) && sum.lastFiveGames.length > 0) {
            lines.push(`   📈 [UTOLSÓ 5 MÉRKŐZÉS EREDMÉNY-FORMA – ${matchedSb.name}]:`);
            for (const g of sum.lastFiveGames) {
              const tName = g.team?.displayName || '';
              const evStr = (g.events || [])
                .slice(0, 5)
                .map(e => `${e.gameResult || ''} vs ${e.opponent?.displayName || ''} (${e.score || ''})`)
                .join(', ');
              if (evStr) lines.push(`      - ${tName}: ${evStr}`);
            }

            const recentSpecialStats = await computeSoccerRecentSpecialStats(sum.lastFiveGames, now);
            if (recentSpecialStats.length > 0) {
              lines.push(`   🟨🚩 [CSAPATOK VALÓS SÁRGA LAP, SZÖGLET, SZABÁLYTALANSÁG, LES, 11-ES ÉS JÁTÉKOS-PROFILJA (Hivatalos meccsjegyzőkönyvekből)]:`);
              lines.push(...recentSpecialStats);
            }
          }
          sources.push({ title: `ESPN Match Center & Official Boxscore Stats – ${matchedSb.name}`, url: `https://www.espn.com/soccer/match/_/gameId/${matchedSb.id}` });
        }
      }
    }
  } catch (_) {
    // ignore ESPN fallback errors
  }

  // TippmixPro speciális piacok, legesélyesebb gólszerzők/TD-szerzők, játékos-határok és fő egyensúlyi vonalak (Main Lines) hozzáfűzése
  const specialBenchmarks = extractSpecialMarketBenchmarks(ev);
  if (specialBenchmarks.length > 0) {
    lines.push(...specialBenchmarks);
  }

  return { lines, sources };
}

async function searchLiveNewsRssCached(query, maxResults = 5, recentDays = 10) {
  const cacheKey = `rss_${query.toLowerCase().trim()}_${recentDays}`;
  const now = Date.now();
  const cached = webResearchCache.get(cacheKey);
  if (cached && now - cached.timestamp < WEB_RESEARCH_CACHE_TTL_MS) {
    return cached.results;
  }

  const results = [];
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Accept': 'application/rss+xml, application/xml, text/xml, */*'
  };

  try {
    const bingUrl = `https://www.bing.com/news/search?q=${encodeURIComponent(query)}&format=rss`;
    const googleUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(query + (recentDays ? ` when:${recentDays}d` : ''))}&hl=en-US&gl=US&ceid=US:en`;

    const [bingRes, googleRes] = await Promise.allSettled([
      fetch(bingUrl, { headers }),
      fetch(googleUrl, { headers })
    ]);

    if (bingRes.status === 'fulfilled' && bingRes.value.ok) {
      const xml = await bingRes.value.text();
      const itemMatches = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)];
      for (const m of itemMatches.slice(0, maxResults)) {
        const block = m[1];
        const title = decodeHtmlEntities((block.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '');
        const desc = decodeHtmlEntities((block.match(/<description>([\s\S]*?)<\/description>/) || [])[1] || '');
        const link = decodeHtmlEntities((block.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '');
        const pubDate = decodeHtmlEntities((block.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || '');
        if (title && (desc || pubDate)) {
          results.push({
            title,
            snippet: `${desc || title}${pubDate ? ` (${pubDate.slice(0, 16)})` : ''}`,
            url: link
          });
        }
      }
    }

    if (googleRes.status === 'fulfilled' && googleRes.value.ok) {
      const xml = await googleRes.value.text();
      const itemMatches = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)];
      for (const m of itemMatches.slice(0, maxResults)) {
        const block = m[1];
        const title = decodeHtmlEntities((block.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '');
        const desc = decodeHtmlEntities((block.match(/<description>([\s\S]*?)<\/description>/) || [])[1] || '');
        const link = decodeHtmlEntities((block.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '');
        const pubDate = decodeHtmlEntities((block.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || '');
        if (title) {
          results.push({
            title,
            snippet: `${desc && desc !== title ? desc : title}${pubDate ? ` (${pubDate.slice(0, 16)})` : ''}`,
            url: link
          });
        }
      }
    }

    const deduped = [];
    const seen = new Set();
    for (const r of results) {
      const k = r.title.toLowerCase().slice(0, 55);
      if (seen.has(k)) continue;
      seen.add(k);
      deduped.push(r);
      if (deduped.length >= maxResults) break;
    }

    webResearchCache.set(cacheKey, { timestamp: now, results: deduped });
    return deduped;
  } catch (_) {
    return [];
  }
}

async function gatherWebResearchForMatches(eventsList, customQuery = '') {
  const allWebSources = [];
  const seenUrls = new Set();
  const researchSections = [];

  const dedupeAndCollect = (resultsArray) => {
    const unique = [];
    for (const r of resultsArray) {
      if (!r || !r.title || !r.snippet) continue;
      const key = r.title.toLowerCase().slice(0, 55);
      if (seenUrls.has(key)) continue;
      seenUrls.add(key);
      unique.push(r);
      if (r.url) allWebSources.push({ title: r.title, url: r.url });
    }
    return unique;
  };

  if (eventsList && eventsList.length > 0) {
    const isSingleDeepMatch = eventsList.length === 1;
    const topToSearch = eventsList.slice(0, Math.min(12, eventsList.length));

    const perEventBlocks = await Promise.all(topToSearch.map(async (ev, idx) => {
      const sportIdNum = Number(ev.sportId);
      const isFootball = sportIdNum === 1 || ev.sportName?.toLowerCase().includes('foci') || ev.sportName?.toLowerCase().includes('labdarúgás');
      const isNfl = sportIdNum === 16 || ev.sportName?.toLowerCase().includes('nfl') || ev.sportName?.toLowerCase().includes('amerikai');

      const parsedTeams = parseMatchTeams(ev.eventName, isNfl);
      const enMatch = parsedTeams.englishMatchup;

      // Minden meccshez lekérjük a memóriában gyorsítótárazott hivatalos ESPN sérültjelentést és statisztikai vezetőket
      const espnPromise = fetchEspnMatchIntelligence(ev, parsedTeams, isFootball, isNfl);

      // A részletes RSS hírcikk-keresést az első 6 meccsre teljes mélységben, a többire célzottan futtatjuk párhuzamosan
      const rssSearches = [];
      if (idx < 6) {
        const qMain = `${enMatch} preview prediction betting tips stats`;
        let qInjuries = '';
        if (isFootball) {
          qInjuries = `${enMatch} team news injuries suspensions predicted lineup`;
        } else if (isNfl) {
          qInjuries = `${enMatch} injury report out questionable quarterback starters`;
        } else {
          qInjuries = `${enMatch} tennis preview injury form head to head`;
        }

        let qTeamSpecific = '';
        let qSpecialMarkets = '';
        if (isNfl && parsedTeams.homeEn && parsedTeams.awayEn) {
          qTeamSpecific = `${parsedTeams.homeEn} ${parsedTeams.awayEn} quarterback injury report lineup`;
          qSpecialMarkets = `${enMatch} player props projections touchdown scorer receiving rushing yards`;
        } else if (isFootball && parsedTeams.homeEn && parsedTeams.awayEn) {
          qTeamSpecific = `${parsedTeams.homeEn} vs ${parsedTeams.awayEn} starting XI lineup key players goalscorer`;
          qSpecialMarkets = `${enMatch} referee yellow cards penalty corners fouls stats`;
        } else {
          qTeamSpecific = `${enMatch} key players stats`;
          qSpecialMarkets = `${enMatch} head to head stats tiebreak`;
        }

        rssSearches.push(
          searchLiveNewsRssCached(qMain, 5, 10),
          searchLiveNewsRssCached(qInjuries, 5, 10),
          searchLiveNewsRssCached(qTeamSpecific, 4, 14),
          searchLiveNewsRssCached(qSpecialMarkets, 4, 14)
        );

        if (isSingleDeepMatch && isFootball) {
          rssSearches.push(
            searchLiveNewsRssCached(`${enMatch} SportsMole WhoScored lineup referee cards corners prediction`, 4, 10)
          );
        }
      } else {
        rssSearches.push(
          searchLiveNewsRssCached(`${enMatch} injury report prediction lineup`, 4, 10)
        );
      }

      const [espnIntel, ...rssResults] = await Promise.all([espnPromise, ...rssSearches]);
      return { ev, enMatch, espnIntel, rssFlat: rssResults.flat() };
    }));

    for (const { ev, enMatch, espnIntel, rssFlat } of perEventBlocks) {
      const combined = dedupeAndCollect(rssFlat);
      if (espnIntel?.sources?.length > 0) {
        allWebSources.push(...espnIntel.sources);
      }

      const sectionLines = [];
      if (espnIntel?.lines?.length > 0) {
        sectionLines.push(...espnIntel.lines);
      }
      if (combined.length > 0) {
        sectionLines.push(`   📰 [FRISS NEMZETKÖZI SZAKCIKKEK ÉS SÉRÜLÉSI HÍREK (${combined.length} cikk az elmúlt napokból – ${enMatch})]:`);
        for (const r of combined) {
          sectionLines.push(`      • [${r.title}]: ${r.snippet}`);
        }
      }

      if (sectionLines.length > 0) {
        researchSections.push(
          `Mérkőzés valós idejű kutatása [${ev.sportName} - ${ev.eventName} (${enMatch})]:\n${sectionLines.join('\n')}`
        );
      }
    }
  } else if (customQuery) {
    const parsedTeams = parseMatchTeams(customQuery, true);
    const enMatch = parsedTeams.englishMatchup;
    const [espnNfl, r1, r2, r3] = await Promise.all([
      fetchEspnMatchIntelligence({ eventName: customQuery }, parsedTeams, false, true),
      searchLiveNewsRssCached(`${enMatch} preview prediction betting tips`, 6, 10),
      searchLiveNewsRssCached(`${enMatch} injury report team news predicted lineup`, 6, 10),
      searchLiveNewsRssCached(`${enMatch} key players quarterback striker stats`, 5, 14)
    ]);
    const combined = dedupeAndCollect([r1, r2, r3].flat());
    const sectionLines = [];
    if (espnNfl?.lines?.length > 0) sectionLines.push(...espnNfl.lines);
    if (combined.length > 0) {
      sectionLines.push(...combined.map(r => `   • [${r.title}]: ${r.snippet}`));
    }
    if (sectionLines.length > 0) {
      researchSections.push(
        `Internetes és ESPN kutatási találatok ("${customQuery}" / "${enMatch}"):\n${sectionLines.join('\n')}`
      );
    }
  }

  return {
    researchText: researchSections.length > 0
      ? researchSections.join('\n\n')
      : 'Nem érkezett friss külső sérültjelentés ehhez a mérkőzéshez.',
    webSources: allWebSources
  };
}

// ============================================================================
// 6. GEMINI AI ELEMZŐ MOTOR
// ============================================================================

let cachedModelsForKey = { keyHash: '', timestamp: 0, models: [] };

async function discoverActiveGeminiModels(apiKey) {
  const defaultModels = [
    'gemini-flash-lite-latest',
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash-lite',
    'gemini-flash-latest',
    'gemini-3.5-flash'
  ];

  const keyHash = crypto.createHash('md5').update(apiKey).digest('hex');
  const now = Date.now();
  if (cachedModelsForKey.keyHash === keyHash && now - cachedModelsForKey.timestamp < 30 * 60 * 1000 && cachedModelsForKey.models.length > 0) {
    return cachedModelsForKey.models;
  }

  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`);
    if (!r.ok) return defaultModels;
    const d = await r.json();

    const available = (d.models || [])
      .filter(m => m.supportedGenerationMethods?.includes('generateContent'))
      .map(m => m.name.replace(/^models\//, ''))
      .filter(name => {
        if (name.includes('1.5') || name.includes('2.0') || name.includes('2.5')) return false;
        if (name.includes('tts') || name.includes('image') || name.includes('embedding') || name.includes('vision') || name.includes('aqa') || name.includes('transcribe') || name.includes('robotics')) return false;
        return name.startsWith('gemini-');
      });

    if (available.length === 0) return defaultModels;

    available.sort((a, b) => {
      const score = (n) => {
        if (n === 'gemini-flash-lite-latest') return 100;
        if (n === 'gemini-3.1-flash-lite') return 98;
        if (n === 'gemini-3.5-flash-lite') return 96;
        if (n === 'gemini-flash-latest') return 92;
        if (n === 'gemini-3.5-flash') return 88;
        if (n.includes('flash') && n.includes('lite')) return 80;
        if (n.includes('flash')) return 70;
        return 50;
      };
      return score(b) - score(a);
    });

    const finalModels = [...new Set([...available, ...defaultModels])];
    cachedModelsForKey = { keyHash, timestamp: now, models: finalModels };
    return finalModels;
  } catch (_) {
    return defaultModels;
  }
}

async function callGeminiWithSearch({ apiKey, prompt, precollectedSources = [] }) {
  const cleanKey = (apiKey || process.env.GEMINI_API_KEY || '').trim();
  if (!cleanKey) {
    throw new Error('Hiányzik a Gemini API kulcs! Kérlek add meg a .env fájlban (GEMINI_API_KEY).');
  }

  const modelsToTry = await discoverActiveGeminiModels(cleanKey);
  const errorsPerModel = [];

  for (const model of modelsToTry) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(cleanKey)}`;
      const body = {
        contents: [
          {
            role: 'user',
            parts: [{ text: prompt }]
          }
        ],
        generationConfig: {
          temperature: 0.25,
          maxOutputTokens: 8192,
          responseMimeType: 'application/json'
        }
      };

      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });

      const data = await response.json();

      if (!response.ok) {
        const errMsg = data?.error?.message || `HTTP ${response.status}`;
        throw new Error(errMsg);
      }

      const candidate = data?.candidates?.[0];
      const textParts = candidate?.content?.parts?.map(p => p.text || '').join('\n') || '';

      const parsedJson = parseJsonFromAiResponse(textParts);
      return {
        modelUsed: model,
        data: parsedJson,
        webSources: precollectedSources,
        searchQueries: []
      };
    } catch (err) {
      console.warn(`Modell (${model}) hiba, váltás a következőre:`, err.message);
      errorsPerModel.push(`${model}: ${err.message}`);
    }
  }

  throw new Error(errorsPerModel[0] || 'Nem sikerült választ kapni a Gemini API-tól.');
}

function parseJsonFromAiResponse(text) {
  if (!text) throw new Error('Üres válasz érkezett az AI modelltől.');

  try {
    return JSON.parse(text.trim());
  } catch (_) {}

  const codeBlockMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (codeBlockMatch && codeBlockMatch[1]) {
    try {
      return JSON.parse(codeBlockMatch[1].trim());
    } catch (_) {}
  }

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    const candidate = text.slice(firstBrace, lastBrace + 1);
    return JSON.parse(candidate);
  }

  throw new Error('Az AI válasza nem tartalmazott érvényes JSON struktúrát.');
}

// ============================================================================
// 7. REST API VÉGPONTOK
// ============================================================================

// Health check végpont (UptimeRobot / Render pinghez: /api/health és /health is él)
app.get(['/api/health', '/health'], (req, res) => {
  res.json({ ok: true, status: 'alive', time: new Date().toISOString() });
});

// 7.0 STATISZTIKA & TALÁLATI ARÁNY (FOCI, TENISZ, NFL)
app.get('/api/stats', (req, res) => {
  try {
    res.json(getStats());
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Manuális vagy kliens oldali ellenőrzés indítása
app.post('/api/stats/evaluate', (req, res) => {
  try {
    evaluatePendingTips(fetchEventDetails, callGeminiWithSearch).catch(err => {
      console.warn('⚠️ evaluatePendingTips hiba:', err.message);
    });
    res.json({ ok: true, message: 'Kiértékelés elindítva a háttérben.' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// KLIENS OLDALI TIPPEK SZINKRONIZÁLÁSA / HELYREÁLLÍTÁSA (Deploy utáni adatmentés)
app.post('/api/tips/sync', (req, res) => {
  try {
    const incomingTips = Array.isArray(req.body.tips) ? req.body.tips : [];
    if (incomingTips.length === 0) {
      return res.json({ ok: true, addedCount: 0 });
    }
    const addedCount = recordTipsBatch(incomingTips, 'client_sync');
    res.json({ ok: true, addedCount, totalPending: getStats().pendingCount });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// TIPP ELŐZMÉNYEK ÉS FÜGGŐ TIPPEK LEKÉRDEZÉSE (Szűrés: sportId, riskCategory, status, categoryGroup, categorySub)
app.get('/api/tips/history', (req, res) => {
  try {
    const { sportId, riskCategory, status, categoryGroup, categorySub } = req.query;
    const historyList = getHistory({ sportId, riskCategory, status, categoryGroup, categorySub });
    const fullStats = getStats();

    // Függő tippek szűrése az ablakhoz
    let pendingList = fullStats.pendingTipsSummary || [];
    if (sportId && sportId !== 'all') {
      const sId = Number(sportId);
      pendingList = pendingList.filter(t => {
        const tipSportId = Number(t.sportId || (t.sportName?.includes('Tenisz') ? 5 : (t.sportName?.includes('futball') || t.sportName?.includes('NFL') ? 16 : 1)));
        return tipSportId === sId;
      });
    }
    if (categoryGroup && categoryGroup !== 'all') {
      pendingList = pendingList.filter(t => t.categoryGroupKey === categoryGroup);
    }
    if (categorySub && categorySub !== 'all') {
      pendingList = pendingList.filter(t => t.categorySubKey === categorySub);
    }
    if (riskCategory && riskCategory !== 'all') {
      pendingList = pendingList.filter(t => t.riskCategory === riskCategory);
    }

    res.json({
      ok: true,
      history: historyList,
      pending: pendingList,
      stats: fullStats.stats,
      categories: fullStats.categories,
      extraInsights: fullStats.extraInsights,
      counts: {
        totalHistory: historyList.length,
        totalPending: pendingList.length
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// KIÉRTÉKELT TIPP RÖGZÍTÉSE / IMPORTÁLÁSA (pl. már lezárult élő tipp beemelése)
app.post('/api/tips/history/record', (req, res) => {
  try {
    const item = req.body;
    if (!item) {
      return res.status(400).json({ ok: false, error: 'Hiányzó tipp adat.' });
    }
    const recorded = recordEvaluatedTip(item);
    if (!recorded) {
      return res.status(400).json({ ok: false, error: 'Érvénytelen tipp formátum.' });
    }
    res.json({ ok: true, item: recorded, stats: getStats() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// STATISZTIKÁK ÉS FÜGGŐ TIPPEK TELJES NULLÁZÁSA (RESET)
app.post('/api/stats/reset', (req, res) => {
  try {
    const cleanState = resetTracker();
    res.json({ ok: true, message: 'Minden statisztika és függő tipp sikeresen nullázva!', state: cleanState });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 7.1 STÁTUSZ & SPORTÁGAK (GÖRDÜLŐ 24 ÓRÁS SZÁMÍTÁS)
app.get('/api/status', async (req, res) => {
  try {
    const catalog = await fetchTippmixCatalog();
    const now = Date.now();
    const max24h = now + 24 * 60 * 60 * 1000;

    const upcomingCount = catalog.events.filter(e => new Date(e.eventDate).getTime() > now).length;
    const rolling24hCount = catalog.events.filter(e => {
      const t = new Date(e.eventDate).getTime();
      return t >= now && t <= max24h;
    }).length;

    res.json({
      ok: true,
      hasServerApiKey: Boolean(process.env.GEMINI_API_KEY),
      totalEvents: catalog.events.length,
      upcomingEvents: upcomingCount,
      todayEvents: rolling24hCount,
      rolling24hEvents: rolling24hCount,
      sports: catalog.sports,
      cacheStats: {
        cachedAnalyses: aiAnalysisCache.size,
        cachedMatches: eventMarketCache.size,
        cachedWebSearches: webResearchCache.size
      },
      serverTime: new Date(now).toISOString()
    });
  } catch (err) {
    res.json({
      ok: false,
      hasServerApiKey: Boolean(process.env.GEMINI_API_KEY),
      sports: ALL_SPORTS_MASTER.map(s => ({ ...s, sportId: s.key, sportName: s.name, count: 0, todayCount: 0, totalCount: 0 })),
      error: err.message
    });
  }
});

// 7.2 BAJNOKSÁGOK LISTÁJA PRIORITÁS SZERINT (BL, EL, TOP LIGÁK, NB I ELŐRE!)
app.get('/api/competitions', async (req, res) => {
  try {
    const catalog = await fetchTippmixCatalog();
    const rawParam = req.query.sportId || req.query.sports || '1,5,16';
    const rawSports = rawParam.toString().split(',').map(s => Number(s.trim())).filter(Boolean);
    const filterSports = rawSports.length > 0 ? rawSports : [1, 5, 16];

    const now = new Date();
    const todayStr = now.toISOString().slice(0, 10);

    const compMap = new Map();

    for (const ev of catalog.events) {
      if (!filterSports.includes(Number(ev.sportId))) continue;

      const groupName = ev.competitionGroupName || '';
      const compName = ev.competitionName || '';
      const compKey = `${ev.sportId}:${groupName} - ${compName}`;

      if (!compMap.has(compKey)) {
        const prestige = getCompetitionPrestigeScore(ev.sportId, groupName, compName);
        compMap.set(compKey, {
          key: compKey,
          sportId: ev.sportId,
          sportName: ev.sportName,
          competitionGroupName: groupName,
          competitionName: compName,
          displayName: groupName ? `${groupName} - ${compName}` : compName,
          prestigeScore: prestige,
          totalMatches: 0,
          todayMatches: 0,
          next24hMatches: 0
        });
      }

      const item = compMap.get(compKey);
      item.totalMatches++;

      if (isWithinNext24Hours(ev.eventDate)) {
        item.todayMatches++;
        item.next24hMatches = (item.next24hMatches || 0) + 1;
      }
    }

    const competitions = Array.from(compMap.values());
    competitions.sort((a, b) => {
      if (b.prestigeScore !== a.prestigeScore) return b.prestigeScore - a.prestigeScore;
      if (b.todayMatches !== a.todayMatches) return b.todayMatches - a.todayMatches;
      return b.totalMatches - a.totalMatches;
    });

    res.json({
      ok: true,
      competitions
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 7.3 KÖVETKEZŐ 24 ÓRA MÉRKŐZÉSEI ÉS TOP 2 TIPP ADOTT BAJNOKSÁG(OK)HOZ (GÖRDÜLŐ 24H)
app.post('/api/matches/by-competitions', async (req, res) => {
  try {
    const catalog = await fetchTippmixCatalog();
    const competitionKeys = Array.isArray(req.body.competitionKeys) ? req.body.competitionKeys.filter(k => k && k !== 'ALL') : [];
    const competitionGroupName = req.body.competitionGroupName ? String(req.body.competitionGroupName).trim() : null;
    const sportIds = Array.isArray(req.body.sportIds) ? req.body.sportIds.map(Number) : [1];
    const onlyToday = req.body.onlyToday !== false;
    const rawMinOdds = Math.max(1.01, Math.min(20.0, Number(req.body.minOdds) || 1.30));
    const rawMaxOdds = Math.max(1.05, Math.min(50.0, Number(req.body.maxOdds) || 2.00));
    const minOdds = Math.min(rawMinOdds, rawMaxOdds);
    const maxOdds = Math.max(rawMinOdds, rawMaxOdds);

    // Kiszűrjük a mérkőzéseket a kiválasztott bajnokság(ok) alapján
    let matchedEvents = catalog.events.filter(ev => {
      if (!sportIds.includes(Number(ev.sportId))) return false;

      const groupName = ev.competitionGroupName || '';
      const compName = ev.competitionName || '';
      const compKey = `${ev.sportId}:${groupName} - ${compName}`;

      if (competitionGroupName && competitionGroupName !== 'ALL' && groupName !== competitionGroupName) {
        return false;
      }

      if (competitionKeys.length > 0 && !competitionKeys.includes(compKey) && !competitionKeys.includes(compName)) {
        return false;
      }

      // GÖRDÜLŐ 24 ÓRÁS SZŰRÉS: a mostantól számított következő 24 óra meccsei!
      if (onlyToday) {
        if (!isWithinNext24Hours(ev.eventDate)) {
          return false;
        }
      }

      return true;
    });

    // Időrendi sorrend
    matchedEvents.sort((a, b) => new Date(a.eventDate) - new Date(b.eventDate));

    // Limitáljuk a túlterhelés elkerülésére (pl. max 30 mérkőzés)
    const targetEvents = matchedEvents.slice(0, 30);

    // Egyetlen WAMP WebSocket kapcsolaton előtöltjük az összes mérkőzés részletes TippmixPro piacait
    await prefetchTippmixProEventsBatch(targetEvents, Boolean(req.body.forceRefresh));

    // Minden mérkőzéshez lekérjük a részletes piacokat és kiszámítjuk a TOP 2 TIPPEKET
    const enrichedMatches = await Promise.all(
      targetEvents.map(async (ev) => {
        const detailed = await fetchEventDetails(ev.eventId, false);
        const allMarkets = detailed?.markets?.length ? detailed.markets : (ev.markets || []);

        // 1. Megpróbáljuk kinyerni a felhasználó odds sávjából a piacokat
        let targetMarkets = extractTargetOddsMarkets(allMarkets, minOdds, maxOdds, 10);

        // Ha kevesebb mint 2 opció lenne az exact sávban, kicsit tágítunk, hogy mindig legyen Top 2 tipp
        if (targetMarkets.length < 2) {
          const fallbackMarkets = extractTargetOddsMarkets(allMarkets, Math.max(1.10, minOdds - 0.20), Math.min(3.50, maxOdds + 0.50), 10);
          for (const fm of fallbackMarkets) {
            if (!targetMarkets.some(tm => tm.marketId === fm.marketId && tm.outcomeName === fm.outcomeName)) {
              targetMarkets.push(fm);
              if (targetMarkets.length >= 2) break;
            }
          }
        }

        // Kiválasztjuk a TOP 2 tippet (különböző piacokból preferálva)
        const top2 = [];
        const usedMarketNames = new Set();

        for (const tm of targetMarkets) {
          const baseMarketName = tm.marketName.split('(')[0].trim().toLowerCase();
          if (!usedMarketNames.has(baseMarketName)) {
            top2.push(tm);
            usedMarketNames.add(baseMarketName);
          }
          if (top2.length >= 2) break;
        }

        // Ha még mindig nincs 2 tipp, engedjük ugyanazt a piacot más kimenetellel
        if (top2.length < 2 && targetMarkets.length > top2.length) {
          for (const tm of targetMarkets) {
            if (!top2.includes(tm)) {
              top2.push(tm);
              if (top2.length >= 2) break;
            }
          }
        }

        const builtTop2 = attachHistoricalAccuracyToTips(
          top2.map(t => ({
            marketName: t.marketName,
            outcomeName: t.outcomeName,
            odds: t.odds
          })),
          {
            sportId: ev.sportId,
            sportName: ev.sportName,
            competitionName: `${ev.competitionGroupName || ''} - ${ev.competitionName || ''}`.trim(),
            eventName: ev.eventName
          }
        );

        return {
          eventId: ev.eventId,
          sportId: ev.sportId,
          sportName: ev.sportName,
          competitionGroupName: ev.competitionGroupName,
          competitionName: ev.competitionName,
          eventName: ev.eventName,
          eventDate: ev.eventDate,
          totalMarketCount: ev.totalMarketCount || allMarkets.length,
          top2Tips: builtTop2
        };
      })
    );

    res.json({
      ok: true,
      totalCount: matchedEvents.length,
      matches: enrichedMatches
    });
  } catch (err) {
    console.error('Bajnokság meccsek hiba:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 7.4 GYORS KERESŐ AUTOCOMPLETE
app.get('/api/matches/search', async (req, res) => {
  try {
    const q = (req.query.q || '').toString().trim().toLowerCase();
    const catalog = await fetchTippmixCatalog();
    const now = new Date();

    let matches = catalog.events.filter(ev => {
      const evDate = new Date(ev.eventDate);
      if (evDate < new Date(now.getTime() - 2 * 3600 * 1000)) return false;
      if (!q) return true;
      return (
        ev.eventName?.toLowerCase().includes(q) ||
        ev.competitionName?.toLowerCase().includes(q) ||
        ev.competitionGroupName?.toLowerCase().includes(q) ||
        ev.sportName?.toLowerCase().includes(q)
      );
    });

    matches.sort((a, b) => (b.totalMarketCount || 0) - (a.totalMarketCount || 0));

    res.json({
      ok: true,
      matches: matches.slice(0, 18).map(ev => ({
        eventId: ev.eventId,
        sportId: ev.sportId,
        sportName: ev.sportName,
        competitionGroupName: ev.competitionGroupName,
        competitionName: ev.competitionName,
        eventName: ev.eventName,
        eventDate: ev.eventDate,
        totalMarketCount: ev.totalMarketCount
      }))
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 7.5 IDŐINTERVALLUM ALAPJÁN TÖRTÉNŐ ELEMZÉS
app.post('/api/analyze/interval', async (req, res) => {
  try {
    const hours = Math.min(24, Math.max(1, Number(req.body.hours) || 6));
    const sportId = req.body.sportId ? String(req.body.sportId) : 'all';
    const rawMinOdds = Math.max(1.01, Math.min(20.0, Number(req.body.minOdds) || 1.30));
    const rawMaxOdds = Math.max(1.05, Math.min(50.0, Number(req.body.maxOdds) || 2.00));
    const minOdds = Math.min(rawMinOdds, rawMaxOdds);
    const maxOdds = Math.max(rawMinOdds, rawMaxOdds);
    const tipsCount = Math.min(10, Math.max(1, Number(req.body.tipsCount) || 3));
    const riskFilter = ['low', 'medium', 'high'].includes(req.body.riskFilter) ? req.body.riskFilter : 'all';
    const forceRefresh = Boolean(req.body.forceRefresh);
    const apiKey = req.body.apiKey || process.env.GEMINI_API_KEY;

    const catalog = await fetchTippmixCatalog(forceRefresh);
    const selectedSportMeta = ALL_SPORTS_MASTER.find(s => s.key === sportId || String(s.tippmixId) === sportId);
    const now = new Date();
    const endWindow = new Date(now.getTime() + hours * 3600 * 1000);

    let windowEvents = catalog.events.filter(ev => {
      const evDate = new Date(ev.eventDate);
      const inTime = evDate >= now && evDate <= endWindow;
      if (!inTime) return false;
      if (sportId === 'all') return true;
      if (String(ev.sportId) === sportId) return true;
      return false;
    });

    // Ha EGYÁLTALÁN NINCS mérkőzés a megadott intervallumban az adott sportágból
    if (windowEvents.length === 0) {
      const sportLabel = selectedSportMeta ? selectedSportMeta.name : (sportId === 'all' ? 'Összes sportág' : 'a kiválasztott sportág');
      return res.json({
        ok: true,
        mode: 'interval',
        noMatches: true,
        hours,
        sportId,
        minOdds,
        maxOdds,
        tipsCount,
        sportName: selectedSportMeta ? selectedSportMeta.name : 'NFL, Foci, Tenisz',
        noMatchesMessage: `A(z) ${sportLabel} kínálatában a következő ${hours} órában nem található kezdődő mérkőzés a TippmixPro felületén. Kérlek válassz tágabb időintervallumot (pl. 12 vagy 24 óra), vagy válaszd az "Összes sportág" lehetőséget!`,
        result: {
          analysisOverview: `A(z) ${sportLabel} kínálatában a következő ${hours} órában nincs kezdődő mérkőzés a TippmixPro-n.`,
          tips: []
        },
        fromCache: false
      });
    }

    windowEvents.sort((a, b) => (b.totalMarketCount || 1) - (a.totalMarketCount || 1));
    const topCandidates = windowEvents.slice(0, Math.max(12, tipsCount * 2 + 2));

    const fingerprint = createAnalysisFingerprint({
      mode: 'interval',
      sportId,
      minOdds,
      maxOdds,
      tipsCount,
      riskFilter,
      eventIds: topCandidates.map(e => e.eventId)
    });

    const cachedAnalysis = aiAnalysisCache.get(fingerprint);
    if (!forceRefresh && cachedAnalysis && Date.now() - cachedAnalysis.timestamp < AI_ANALYSIS_CACHE_TTL_MS) {
      const cachedTips = cachedAnalysis.payload?.result?.tips;
      if (Array.isArray(cachedTips) && cachedTips.length > 0) {
        attachHistoricalAccuracyToTips(cachedTips, { sportId });
        return res.json({
          ...cachedAnalysis.payload,
          fromCache: true
        });
      }
    }

    const enrichedEvents = topCandidates.length > 0
      ? await enrichCandidateEvents(topCandidates, minOdds, maxOdds, forceRefresh, 35)
      : [];

    const riskConflictCheck = evaluateRiskAndOddsConflict(riskFilter, minOdds, maxOdds);
    if (riskConflictCheck.hasConflict) {
      return res.json({
        ok: true,
        mode: 'interval',
        noMatches: true,
        reasonCode: 'risk_odds_conflict',
        hours,
        sportId,
        minOdds,
        maxOdds,
        tipsCount,
        riskFilter,
        riskOddsConflict: riskConflictCheck,
        noMatchesMessage: riskConflictCheck.conflictMessage,
        result: {
          analysisOverview: riskConflictCheck.conflictMessage,
          tips: []
        },
        fromCache: false
      });
    }

    const totalAvailableMarkets = enrichedEvents.reduce((acc, ev) => acc + (ev.availableTargetMarkets?.length || 0), 0);
    if (totalAvailableMarkets === 0) {
      const diag = buildNoMarketsDiagnostics(enrichedEvents, minOdds, maxOdds, riskFilter);
      return res.json({
        ok: true,
        mode: 'interval',
        noMatches: true,
        reasonCode: diag.isTooNarrow ? 'odds_too_narrow' : 'no_markets_in_odds_range',
        hours,
        sportId,
        minOdds,
        maxOdds,
        tipsCount,
        riskFilter,
        diagnostics: diag,
        riskOddsConflict: diag.riskConflict,
        sportName: selectedSportMeta ? selectedSportMeta.name : 'NFL, Foci, Tenisz',
        noMatchesMessage: `A következő ${hours} órában van ${windowEvents.length} mérkőzés, de: ${diag.detailMsg}`,
        result: {
          analysisOverview: diag.detailMsg,
          tips: []
        },
        fromCache: false
      });
    }

    const webResearch = await gatherWebResearchForMatches(
      enrichedEvents,
      enrichedEvents.length === 0 ? `${selectedSportMeta ? selectedSportMeta.name : 'football tennis NFL'} upcoming matches next ${hours} hours predictions betting tips odds` : ''
    );

    let matchesContextBlock = '';
    if (enrichedEvents.length > 0) {
      matchesContextBlock = `A KÖVETKEZŐ ${hours} ÓRÁBAN ELÉRHETŐ TIPPMIXPRO MÉRKŐZÉSEK ÉS SOKSZÍNŰ ${minOdds.toFixed(2)}-${maxOdds.toFixed(2)} KÖZÖTTI PIACOK (FŐ PIACOK, GÓLSZÁM/PONTSZÁM, MINDKÉT CSAPAT GÓL, JÁTÉKOS-SPECIÁLIS PIACOK: YARDOK, ELKAPÁSOK, TOUCHDOWN, GÓLSZERZŐ, SZABÁLYTALANSÁGOK, LESEK, SZÖGLETEK, LAPOK, FÉLIDŐK/NEGYEDEK, HENDIKEPEK):\n` +
        enrichedEvents.map((ev, idx) => {
          const marketsStr = ev.availableTargetMarkets
            .map(m => `   - Piac: "${m.marketName}" | Tipp: "${m.outcomeName}" | Odds: ${m.odds.toFixed(2)}`)
            .join('\n');
          return `[${idx + 1}] Sportág: ${ev.sportName} | Sorozat: ${ev.competitionGroupName} - ${ev.competitionName}\n    Mérkőzés: ${ev.eventName} (Kezdés: ${ev.eventDate})\n    Elérhető ${minOdds.toFixed(2)} - ${maxOdds.toFixed(2)} közötti opciók (${ev.availableTargetMarkets.length} db):\n${marketsStr}`;
        }).join('\n\n');
    }

    const riskFilterInstruction = getRiskFilterPromptBlock(riskFilter, minOdds, maxOdds);
    const expectedTipsCount = Math.min(tipsCount, totalAvailableMarkets);

    const prompt = `Te egy profi sportfogadási és statisztikai elemző vagy (kiemelt szakterületeid: Labdarúgás, Tenisz, Amerikai futball / NFL).
A felhasználó a következő ${hours} órában keresi a **TOP ${expectedTipsCount} DARAB LEGVALÓSZÍNŰBB fogadási tippet**, amelyek szorzója **SZIGORÚAN ${minOdds.toFixed(2)} és ${maxOdds.toFixed(2)} közé esik**.
Kiválasztott sportág: ${selectedSportMeta ? selectedSportMeta.name : 'Foci, Tenisz vagy NFL'}.
${riskFilterInstruction}

KÜLÖNLEGES SZAKMAI KÖVETELMÉNYEK:
1. **PONTOS DARABSZÁM KÖVETELMÉNY (KÖTELEZŐ PONTOSAN ${expectedTipsCount} DB TIPP!)**:
   - A lenti TippmixPro kínálatban összesen **${enrichedEvents.length} mérkőzés** és **${totalAvailableMarkets} darab** (${minOdds.toFixed(2)}–${maxOdds.toFixed(2)} közötti) fogadható opció áll rendelkezésre.
   - Ezért a \`"tips"\` tömbben **KÖTELEZŐEN PONTOSAN ${expectedTipsCount} DARAB** különböző tippet kell visszaadnod (\`rank: 1\`-től \`rank: ${expectedTipsCount}\`-ig)! **SZIGORÚAN TILOS 3 tippnél megállni, ha a kért darabszám ${expectedTipsCount}!**
2. **SZIGORÚAN VALÓDI MÉRKŐZÉSEK ÉS PIACOK**:
   - KIZÁRÓLAG a fenti "KÖVETKEZŐ ${hours} ÓRÁBAN ELÉRHETŐ TIPPMIXPRO MÉRKŐZÉSEK" listában szereplő mérkőzésekből és opciókból választhatsz tippet! Szigorúan tilos kitalálni bármilyen más meccset vagy oddsot!
3. **PIACI SOKSZÍNŰSÉG, JÁTÉKOS- ÉS SPECIÁLIS TIPPMIXPRO PIACOK TÉNYALAPÚ BEVONÁSA**:
   - Válogass bátran és változatosan a mérkőzések összes elérhető TippmixPro piaca közül: fő piacok (1X2, Ki nyeri?, Kétesély, DNB), Gólszám/Pontszám Alatt-Felett, valamint **játékos- és speciális piacok**, és vesd össze őket a lenti **VALÓS STATISZTIKAI PROFILLAL**:
     * **NFL-nél**: Játékos elkapott (receiving) yardok, futott (rushing) yardok, elkapások (receptions) száma, leghosszabb elkapás, irányító (QB) passzolt touchdownok / sikeres passzok / Interceptionök száma, Szerez touchdown-t?, Csapat touchdown-ok száma, Mezőnygólok száma, Csapat pontszám, Negyedek / Félidők, Ázsiai hendikep! Vesd össze a játékos szezonbeli átlagát (CAR, REC, YDS, TD) az ellenfél védelmének engedett passzolt/futott yardjaival (Pass Yards Allowed / Rush Yards Allowed) és a TippmixPro fő határértékével!
     * **Focinál**: Mindkét csapat szerez gólt (BTTS), Szögletszám (6.5–14.5), Büntetőlap-szám (1.5–8.5) és csapat büntetőlapok, Szabálytalanságok száma, Lesszám, 11-es (Büntető), Játékos gólszerzés (Szerez gólt?), Játékos által elkövetett szabálytalanságok száma, Csapat gólszám, Hendikep! Vesd össze a lenti **utolsó meccses valós sárga lap, szöglet, szabálytalanság, les és 11-es (kiharcolt/összehozott) átlagokat**, a **legtöbbet szabálytalankodó / legtöbbet kapura lövő játékosok adatait**, valamint a **játékvezető (bíró) szigorát** a TippmixPro fő egyensúlyi határértékével (Bookmaker Main Lines)!
   - Ha több tippet (${expectedTipsCount} db) kér a felhasználó, oszd el őket a különböző mérkőzések és különböző piactípusok között (egy mérkőzésről szükség esetén akár 2 különböző piaci tipp is választható, ha kevesebb a meccs, mint a kért tippszám).
4. **SÉRÜLTEK, ELTILTOTTAK ÉS KULCSJÁTÉKOSOK POSZT SZERINTI SÚLYOZÁSA (KIEMELTEN FONTOS!)**:
   - Minden mérkőzésnél vizsgáld meg a lenti **HIVATALOS ESPN SÉRÜLTJELENTÉS**, a **TIPPMIXPRO AKTÍV JÁTÉKOS PIACOK** és a **FRISS NEMZETKÖZI SZAKCIKKEK** alapján a **biztosan hiányzó (Injured Reserve / Out / eltiltott) vagy kérdéses (Questionable) kulcsjátékosokat**:
   - **Gólerős támadó / Házi gólkirály / Kezdő QB / Irányító hiánya:** Ha egy csapat kezdő irányítója (QB, pl. Injured Reserve státuszban), legtöbb gólt szerző csatára vagy legmagasabb osztályzatú támadója nem lép pályára, SZIGORÚAN TILOS rá játékos-tippet adni, és csökkentsd a csapat pont-/gólvárakozását (kerüld a csapat merész Over vagy sima győzelem tippjét, helyette előnyben részesítendő a Kétesély, DNB, Under, a csereirányító/futójáték sajátosságai vagy az ellenfél hendikepje).
   - **Magas átlagosztályzatú vezérvédő vagy 1. számú kapus hiánya:** Ha a védelem legstabilabb belső védője/safety-je vagy a kezdőkapus hiányzik, jelentősen nő a kapott gól/pont esélye — ilyenkor felértékelődik a **Mindkét csapat szerez gólt (BTTS - Igen)**, a **Gólszám 2,5 felett**, vagy az ellenfél gólszerzési piaca!
   - **SZIGORÚ HALLUCINÁCIÓ-TILALOM A SÉRÜLTEKNÉL:** SOHA ne írj általános töltelékszöveget (pl. TILOS olyat írni, hogy "Nincsenek váratlan kulcs-sérülések" vagy "a megszokott kezdőcsapat lép pályára")! A "detailedReasoning.injuriesAndLineup" mezőben KIZÁRÓLAG konkrét, névvel és poszttal megnevezett sérült/hiányzó játékosokat (pl. "Lamar Jackson (QB - Injured Reserve), Jaylinn Hawkins (S - Out)...") és azok hatását írd le! Ha nincs konkrétan ismert sérült kulcsjátékos a megadott adatokban, a "detailedReasoning.injuriesAndLineup" mező KÖTELEZŐEN üres string "" legyen!
5. **RELEVANCIA-SZABÁLY**: Nem kell feleslegesen kiemelni a bírót, a lapokat vagy a szögleteket, KIVÉVE, HA AZ VALÓBAN RELEVÁNS a választott tipp szempontjából (pl. bíró szigora lapos/11-es/kiállítás tippnél, szögletstatisztika sarokrúgás tippnél)! Csak releváns tényezőket említs!
6. **PONTOSAN ${expectedTipsCount} DARAB** prémium tippet adj vissza a fentiek szerint, szakmai indoklással és kockázati besorolással!

${matchesContextBlock}

VALÓS IDEJŰ INTERNETES ELEMZŐ ÉS STATISZTIKAI TALÁLATOK (FORMA, SÉRÜLTEK, KEZDŐK, KULCSJÁTÉKOSOK):
${webResearch.researchText}

VÁLASZ FORMÁTUMA:
Kizárólag egy érvényes JSON objektummal válaszolj az alábbi formában:
{
  "analysisOverview": "Rövid összefoglaló a mérkőzésekről (${minOdds.toFixed(2)} - ${maxOdds.toFixed(2)} odds sávban).",
  "tips": [
    {
      "rank": 1,
      "sportName": "Labdarúgás | Tenisz | Amerikai futball",
      "competitionName": "Bajnokság pontos neve",
      "eventName": "Mérkőzés pontos neve",
      "eventDate": "Kezdési időpont ISO formátumban",
      "marketName": "Piac pontos neve (pl. Gólszám 2,5 / 1X2 / Szögletszám / Büntetőlapok)",
      "outcomeName": "Kimenetel neve",
      "odds": 1.65,
      "estimatedProbability": 75,
      "shortSummary": "1-2 mondatos lényegretörő összegzés.",
      "detailedReasoning": {
        "mainThesis": "Részletes, lényegretörő szakmai indoklás a tipp valószínűsége mellett. Csak a tipp szempontjából releváns tényezőket fejtsd ki!",
        "injuriesAndLineup": "Ha van fontos sérült/eltiltott kulcsjátékos (pl. házi gólkirály vagy magas osztályzatú vezérvédő/kapus) és annak hatása a tippre, írd le itt; ha nincs releváns hiányzó, legyen üres string \"\".",
        "keyFactors": ["1. releváns érv", "2. releváns érv", "3. releváns érv"]
      },
      "riskAssessment": {
        "level": "Alacsony | Alacsony-Közepes | Közepes | Magas",
        "score": 3,
        "explanation": "Részletes kockázati elemzés (1-10 skálán)."
      }
    }
  ]
}`;

    const aiResult = await callGeminiWithSearch({
      apiKey,
      prompt,
      precollectedSources: webResearch.webSources
    });

    if (Array.isArray(aiResult.data?.tips)) {
      snapTipsToOfficialMarkets(aiResult.data.tips, enrichedEvents);
      enforceTipRiskFilter(aiResult.data.tips, riskFilter);
      attachHistoricalAccuracyToTips(aiResult.data.tips, { sportId });
    }

    const returnedTips = Array.isArray(aiResult.data?.tips) ? aiResult.data.tips : [];
    let fewerTipsReason = null;
    if (returnedTips.length > 0 && returnedTips.length < tipsCount) {
      if (totalAvailableMarkets < tipsCount) {
        fewerTipsReason = `A kért ${tipsCount} tipp helyett ${returnedTips.length} tipp jelenik meg, mert a megadott szigorú feltételeknek (Következő ${hours} óra • ${minOdds.toFixed(2)}–${maxOdds.toFixed(2)} odds${riskFilter !== 'all' ? ` • ${riskConflictCheck.currentRiskLabel}` : ''}) összesen ${totalAvailableMarkets} piaci opció felelt meg.`;
      } else {
        fewerTipsReason = `A kért ${tipsCount} tipp helyett az AI a(z) ${returnedTips.length} legkiemelkedőbb, legmagasabb értékű tippet emelte ki a kínálatból (Következő ${hours} óra • ${minOdds.toFixed(2)}–${maxOdds.toFixed(2)} odds${riskFilter !== 'all' ? ` • ${riskConflictCheck.currentRiskLabel}` : ''}).`;
      }
    }

    const responsePayload = {
      ok: true,
      mode: 'interval',
      hours,
      sportId,
      minOdds,
      maxOdds,
      tipsCount,
      riskFilter,
      fewerTipsReason,
      riskOddsConflict: returnedTips.length === 0 && riskFilter !== 'all' ? {
        ...riskConflictCheck,
        hasConflict: true,
        conflictMessage: `A megadott ${minOdds.toFixed(2)} – ${maxOdds.toFixed(2)} szorzósávban és a kiválasztott ${riskConflictCheck.currentRiskLabel} szűrővel jelenleg nem található megfelelő tipp a következő ${hours} órában.`
      } : null,
      sportName: selectedSportMeta ? selectedSportMeta.name : 'NFL, Foci, Tenisz',
      result: aiResult.data,
      fromCache: false
    };

    // Automatikus tipp-mentés (újraelemzéskor lecseréli a korábbi függő tippeket az új elemzésre)
    if (Array.isArray(aiResult.data?.tips)) {
      recordTipsBatch(aiResult.data.tips, 'homepage_interval', {
        replaceInterval: Boolean(forceRefresh),
        sportId
      });
    }

    if (Array.isArray(aiResult.data?.tips) && aiResult.data.tips.length > 0) {
      aiAnalysisCache.set(fingerprint, {
        timestamp: Date.now(),
        payload: responsePayload
      });
    }

    res.json(responsePayload);
  } catch (err) {
    console.error('Interval elemzési hiba:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 7.6 RÉSZLETES MÉRKŐZÉS ELEMZÉS (TOP 3 TIPP + JÁTÉKVEZETŐ + SÁRGA LAPOK & SZÖGLETEK)
app.post('/api/analyze/custom', async (req, res) => {
  try {
    const query = (req.body.query || '').toString().trim();
    const eventId = req.body.eventId ? String(req.body.eventId).trim() : null;
    const rawMinOdds = Math.max(1.01, Math.min(20.0, Number(req.body.minOdds) || 1.30));
    const rawMaxOdds = Math.max(1.05, Math.min(50.0, Number(req.body.maxOdds) || 2.00));
    const minOdds = Math.min(rawMinOdds, rawMaxOdds);
    const maxOdds = Math.max(rawMinOdds, rawMaxOdds);
    const tipsCount = Math.min(10, Math.max(1, Number(req.body.tipsCount) || 3));
    const riskFilter = ['low', 'medium', 'high'].includes(req.body.riskFilter) ? req.body.riskFilter : 'all';
    const forceRefresh = Boolean(req.body.forceRefresh);
    const apiKey = req.body.apiKey || process.env.GEMINI_API_KEY;

    if (!query && !eventId) {
      return res.status(400).json({
        ok: false,
        error: 'Kérlek válassz ki vagy írj be egy mérkőzést!'
      });
    }

    const catalog = await fetchTippmixCatalog(forceRefresh);
    let matchedEvents = [];

    if (eventId) {
      let found = catalog.events.find(
        e => String(e.eventId) === eventId || String(e.tippmixProId) === eventId || String(e.legacyEventId) === eventId
      );
      if (!found) {
        const detailed = await fetchEventDetails(eventId, forceRefresh);
        if (detailed) found = detailed;
      }
      if (found) matchedEvents = [found];
    }

    if (matchedEvents.length === 0 && query) {
      const qLower = query.toLowerCase();
      const terms = qLower.split(/[\s,-]+/).filter(t => t.length >= 2);

      const scored = catalog.events
        .map(ev => {
          const haystack = `${ev.eventName} ${ev.competitionName} ${ev.competitionGroupName} ${ev.sportName}`.toLowerCase();
          let score = 0;
          if (haystack.includes(qLower)) score += 100;
          for (const term of terms) {
            if (haystack.includes(term)) score += 25;
          }
          return { ev, score };
        })
        .filter(item => item.score > 0)
        .sort((a, b) => b.score - a.score);

      matchedEvents = scored.slice(0, 4).map(s => s.ev);
    }

    if (matchedEvents.length === 0) {
      return res.json({
        ok: true,
        mode: 'custom',
        noMatches: true,
        minOdds,
        maxOdds,
        tipsCount,
        noMatchesMessage: `A megadott keresési kifejezésre ("${query}") jelenleg nem található kezdődő mérkőzés a TippmixPro kínálatában. Kérlek ellenőrizd a csapat nevét, vagy válassz a kereső ajánlataiból!`,
        result: {
          analysisOverview: `Nem található aktív TippmixPro mérkőzés erre a keresésre: "${query}".`,
          tips: []
        },
        fromCache: false
      });
    }

    const fingerprint = createAnalysisFingerprint({
      mode: 'custom',
      sportId: 'custom',
      minOdds,
      maxOdds,
      tipsCount,
      riskFilter,
      eventIds: matchedEvents.map(e => e.eventId),
      customQuery: query
    });

    const cachedAnalysis = aiAnalysisCache.get(fingerprint);
    if (!forceRefresh && cachedAnalysis && Date.now() - cachedAnalysis.timestamp < AI_ANALYSIS_CACHE_TTL_MS) {
      const cachedTips = cachedAnalysis.payload?.result?.tips;
      if (Array.isArray(cachedTips) && cachedTips.length > 0) {
        const refEv = matchedEvents[0] || {};
        attachHistoricalAccuracyToTips(cachedTips, {
          sportId: refEv.sportId,
          sportName: refEv.sportName,
          competitionName: `${refEv.competitionGroupName || ''} - ${refEv.competitionName || ''}`.trim(),
          eventName: refEv.eventName || query
        });
        return res.json({
          ...cachedAnalysis.payload,
          fromCache: true
        });
      }
    }

    const enrichedEvents = matchedEvents.length > 0
      ? await enrichCandidateEvents(matchedEvents, minOdds, maxOdds, forceRefresh, 90)
      : [];

    // 1. Ellenőrzés: Már elkezdődött a mérkőzés vagy lezárultak a piacai?
    const nowMs = Date.now();
    const allStarted = matchedEvents.every(ev => ev.eventDate && new Date(ev.eventDate).getTime() <= nowMs - 2 * 60 * 1000);
    const totalAllMarkets = enrichedEvents.reduce((acc, ev) => acc + (ev.allMarketsList?.length || 0), 0);

    if (allStarted || totalAllMarkets === 0) {
      const mName = matchedEvents[0]?.eventName || query;
      const startedMsg = allStarted
        ? `⏱️ A kiválasztott mérkőzés ("${mName}") már elkezdődött (vagy véget ért), ezért a mérkőzés előtti fogadási piacok lezárultak a TippmixPro-n.`
        : `⏱️ A kiválasztott mérkőzéshez ("${mName}") jelenleg nem érhető el nyitott mérkőzés előtti fogadási piac a TippmixPro kínálatában.`;
      return res.json({
        ok: true,
        mode: 'custom',
        noMatches: true,
        reasonCode: 'match_started',
        query,
        minOdds,
        maxOdds,
        tipsCount,
        riskFilter,
        noMatchesMessage: startedMsg,
        result: {
          analysisOverview: startedMsg,
          tips: []
        },
        fromCache: false
      });
    }

    // 2. Ellenőrzés: Kockázati szint és Odds-sáv ellentmondás
    const riskConflictCheck = evaluateRiskAndOddsConflict(riskFilter, minOdds, maxOdds);
    if (riskConflictCheck.hasConflict) {
      return res.json({
        ok: true,
        mode: 'custom',
        noMatches: true,
        reasonCode: 'risk_odds_conflict',
        query,
        minOdds,
        maxOdds,
        tipsCount,
        riskFilter,
        riskOddsConflict: riskConflictCheck,
        noMatchesMessage: riskConflictCheck.conflictMessage,
        result: {
          analysisOverview: riskConflictCheck.conflictMessage,
          tips: []
        },
        fromCache: false
      });
    }

    // 3. Ellenőrzés: Van-e egyáltalán piac a beállított minOdds–maxOdds sávban ezen a meccsen?
    const totalAvailableTargetMarkets = enrichedEvents.reduce((acc, ev) => acc + (ev.availableTargetMarkets?.length || 0), 0);
    if (totalAvailableTargetMarkets === 0) {
      const diag = buildNoMarketsDiagnostics(enrichedEvents, minOdds, maxOdds, riskFilter);
      return res.json({
        ok: true,
        mode: 'custom',
        noMatches: true,
        reasonCode: diag.isTooNarrow ? 'odds_too_narrow' : 'no_markets_in_odds_range',
        query,
        minOdds,
        maxOdds,
        tipsCount,
        riskFilter,
        diagnostics: diag,
        riskOddsConflict: diag.riskConflict,
        noMatchesMessage: diag.detailMsg,
        result: {
          analysisOverview: diag.detailMsg,
          tips: []
        },
        fromCache: false
      });
    }

    console.log(`🌐 [RÉSZLETES ELEMZÉS] Internetes kutatás indítása: "${query}" (Bíró, lapok, 11-es, szögletek, gólszerzők, forma)...`);
    const webResearch = await gatherWebResearchForMatches(enrichedEvents, query);

    let tippmixContextText = '';
    if (enrichedEvents.length > 0) {
      tippmixContextText = `A kiválasztott mérkőzéshez ("${query}") a TippmixPro valós ${minOdds.toFixed(2)} - ${maxOdds.toFixed(2)} közötti teljes piaci kínálata és szorzói:\n\n` +
        enrichedEvents.map((ev, idx) => {
          const marketsStr = ev.availableTargetMarkets
            .map(m => `   - Piac: "${m.marketName}" | Tipp: "${m.outcomeName}" | Odds: ${m.odds.toFixed(2)}`)
            .join('\n');
          return `[${idx + 1}] Sportág: ${ev.sportName} | Bajnokság: ${ev.competitionGroupName} - ${ev.competitionName}\n    Mérkőzés: ${ev.eventName} (Kezdés: ${ev.eventDate})\n    Elérhető ${minOdds.toFixed(2)} - ${maxOdds.toFixed(2)} közötti opciók (${ev.availableTargetMarkets.length} db):\n${marketsStr}`;
        }).join('\n\n');
    }

    const riskFilterInstruction = getRiskFilterPromptBlock(riskFilter, minOdds, maxOdds);
    const expectedCustomTipsCount = Math.min(tipsCount, totalAvailableTargetMarkets);

    const prompt = `Te egy kiemelkedő felkészültségű sportfogadási szakértő és statisztikai elemző vagy (Labdarúgás, Tenisz, Amerikai futball / NFL).
A felhasználó az alábbi konkrét mérkőzés mélyreható szakmai elemzését és a **TOP ${expectedCustomTipsCount} DARAB LEGVALÓSZÍNŰBB TIPPJÉT** kéri: "${query}".
${riskFilterInstruction}

KÖTELEZŐ ELEMZÉSI SZEMPONTOK (SZAKMAI MÉLYSÉG ÉS PIACI SOKSZÍNŰSÉG):
1. **MINDEN ELÉRHETŐ TIPPMIXPRO FOGADÁSI PIAC, JÁTÉKOS-OPCIÓ ÉS SPECIÁLIS STATISZTIKA ÁTTEKINTÉSE**:
   - A mérkőzéshez lent megadott TippmixPro kínálat a teljes odds-sávot tartalmazza: 1X2, Ki nyeri?, Kétesély, Gólszám/Pontszám, Mindkét csapat gólt szerez, Játékos-speciális piacok (NFL-nél: Játékos elkapott/futott yardok, elkapások száma, leghosszabb elkapás, irányító passzolt TD-k / sikeres passzok / Interceptionök, Touchdown-szerzők; Focinál: Gólszerző / Szerez gólt?, Játékos elkövetett szabálytalanságok száma), Csapat touchdown-ok / mezőnygólok száma, Csapat pontszám/gólszám, Szabálytalanságok száma, Lesszám, Kiállítás / Piros lap, 11-es / Büntető, Szögletek (6.5–14.5), Büntetőlapok (1.5–8.5), Félidők / Negyedek, Hendikepek stb.!
   - **TÉNYALAPÚ SPECIÁLIS PIAC ELEMZÉS**:
     * **Gólszerző / Touchdown / Játékos Yard & Lövés tippeknél:** Használd a lenti ESPN szezonbeli gól-, gólpassz- és kapura lövés vezetőket (Goals, Assists, Total Shots), az utolsó meccsek legaktívabb lövőit, illetve NFL-nél a játékosok szezonbeli CAR / REC / YDS / TD mutatóit összevetve az ellenfél védelmének engedett passzolt/futott yardjaival (Pass Yards Allowed / Rush Yards Allowed) és a TippmixPro játékos-határértékeivel!
     * **Büntetőlap / Sárga lap / Szabálytalanság / Játékos szabálytalanság tippeknél:** Használd a lenti hivatalos meccsjegyzőkönyvekből számított **valós sárga lap, piros lap és szabálytalanság átlagokat**, a **legtöbbet szabálytalankodó / lapveszélyes játékosok listáját**, a **játékvezető (bíró) szigorát** és a TippmixPro fő határértékét (Fő Büntetőlap-határ / Fő Szabálytalanság-határ)!
     * **Szöglet, Les és 11-es (Büntető) tippeknél:** Használd a két csapat utolsó meccseinek **valós szöglet- és les-átlagát**, a **kiharcolt és összehozott 11-esek számát**, valamint a bíró büntető-hajlamát!
2. **SÉRÜLTEK, ELTILTOTTAK ÉS KULCSJÁTÉKOSOK POSZT SZERINTI SÚLYOZÁSA (KIEMELTEN FONTOS!)**:
   - Vizsgáld meg a lenti **HIVATALOS ESPN SÉRÜLTJELENTÉS**, a **TIPPMIXPRO AKTÍV JÁTÉKOS PIACOK** és a **FRISS NEMZETKÖZI SZAKCIKKEK** alapján a **biztosan hiányzó (Injured Reserve / Out / eltiltott) vagy kérdéses (Questionable) kulcsjátékosokat** és várható kezdőcsapatokat:
   - **Gólerős támadó / Házi gólkirály / Kezdő QB / Irányító hiánya:** Ha egy csapat kezdő irányítója (QB, pl. Injured Reserve státuszban), legtöbb gólt szerző csatára vagy legmagasabb osztályzatú támadója nem lép pályára, SZIGORÚAN TILOS rá játékos-tippet adni, és csökkentsd a csapat pont-/gólvárakozását (kerüld a csapat merész Over vagy sima győzelem tippjét, helyette előnyben részesítendő a Kétesély, DNB, Under, a csereirányító/futójáték sajátosságai vagy az ellenfél hendikepje).
   - **Magas átlagosztályzatú vezérvédő vagy 1. számú kapus hiánya:** Ha a védelem legstabilabb belső védője/safety-je vagy a kezdőkapus hiányzik, jelentősen nő a kapott gól/pont esélye — ilyenkor felértékelődik a **Mindkét csapat szerez gólt (BTTS - Igen)**, a **Gólszám 2,5 felett**, vagy az ellenfél gólszerzési piaca!
   - **SZIGORÚ HALLUCINÁCIÓ-TILALOM A SÉRÜLTEKNÉL:** SOHA ne írj általános töltelékszöveget (pl. TILOS olyat írni, hogy "Nincsenek váratlan kulcs-sérülések" vagy "a megszokott kezdőcsapat lép pályára")! A "detailedReasoning.injuriesAndLineup" mezőben KIZÁRÓLAG konkrét, névvel és poszttal megnevezett sérült/hiányzó játékosokat (pl. "Lamar Jackson (QB - Injured Reserve), Jaylinn Hawkins (S - Out)...") és azok hatását írd le! Ha nincs konkrétan ismert sérült kulcsjátékos a megadott adatokban, a "detailedReasoning.injuriesAndLineup" mező KÖTELEZŐEN üres string "" legyen!
3. **RELEVANCIA-SZABÁLY**:
   - Nem kell külön kiemelni a játékvezetőt, sem a szögleteket vagy lapokat, KIVÉVE, HA AZ VALÓBAN RELEVÁNS a választott tipp szempontjából (pl. ha lap/szöglet/11-es/kiállítás piacon van a tipp, vagy a bíró személye közvetlenül befolyásolja az adott piacot)!
   - Minden információt CSAK AKKOR adj a részletes leírásba, ha azok közvetlenül relevánsak a tippek szempontjából.
4. **PONTOSAN ${expectedCustomTipsCount} DARAB LEGVALÓSZÍNŰBB TIPP (KÜLÖNBÖZŐ PIACI TÍPUSOKBÓL)**:
   - Válassz ki **KÖTELEZŐEN PONTOSAN ${expectedCustomTipsCount} darab különböző piacú és jellegű tippet** a mérkőzésre (\`rank: 1\`-től \`rank: ${expectedCustomTipsCount}\`-ig), amelyek szorzója **SZIGORÚAN ${minOdds.toFixed(2)} és ${maxOdds.toFixed(2)} közé esik**!
   - Ha a fenti TippmixPro adatokban szerepelnek opciók, KÖTELEZŐEN az ott lévő valós piacneveket és oddsokat válaszd ki!
5. **KOCKÁZATI ÉRTÉKELÉS (1-10)**:
   - Részletesen indokold meg a kockázat mértékét és a váratlan forgatókönyveket (beleértve a kulcshiányzók hatását is)!

TIPPMIXPRO ADATOK:
${tippmixContextText}

INTERNETES ELEMZŐ ÉS STATISZTIKAI TALÁLATOK (15–18 SZAKOLDAL – FORMA, SÉRÜLTEK, KEZDŐK, KULCSJÁTÉKOSOK):
${webResearch.researchText}

VÁLASZ FORMÁTUMA (Kizárólag érvényes JSON, magyarul):
{
  "analysisOverview": "2-3 mondatos professzionális összegzés a mérkőzésről.",
  "tips": [
    {
      "rank": 1,
      "sportName": "Labdarúgás | Tenisz | Amerikai futball",
      "competitionName": "Bajnokság pontos neve",
      "eventName": "Mérkőzés pontos neve",
      "eventDate": "Kezdési időpont",
      "marketName": "A kiválasztott piac pontos neve",
      "outcomeName": "A kiválasztott kimenetel pontos neve",
      "odds": 1.62,
      "estimatedProbability": 76,
      "shortSummary": "1-2 mondatos összegzés a kártyához.",
      "detailedReasoning": {
        "mainThesis": "Részletes fő indoklás: miért ez a legvalószínűbb tipp a mérkőzésre (kizárólag a tipp szempontjából releváns tényezőkkel!).",
        "injuriesAndLineup": "Ha van fontos sérült/eltiltott kulcsjátékos (pl. házi gólkirály vagy magas osztályzatú vezérvédő/kapus) és annak hatása a tippre, írd le itt; ha nincs releváns hiányzó, legyen üres string \"\".",
        "keyFactors": ["1. releváns kulcsérv", "2. releváns kulcsérv", "3. releváns kulcsérv"]
      },
      "riskAssessment": {
        "level": "Alacsony | Alacsony-Közepes | Közepes | Magas",
        "score": 3,
        "explanation": "Kockázati elemzés (1-10 skálán) és mi boríthatja a papírformát."
      }
    }
  ]
}`;

    const aiResult = await callGeminiWithSearch({
      apiKey,
      prompt,
      precollectedSources: webResearch.webSources
    });

    if (Array.isArray(aiResult.data?.tips)) {
      snapTipsToOfficialMarkets(aiResult.data.tips, enrichedEvents);
      enforceTipRiskFilter(aiResult.data.tips, riskFilter);
      const refEv = matchedEvents[0] || {};
      attachHistoricalAccuracyToTips(aiResult.data.tips, {
        sportId: refEv.sportId,
        sportName: refEv.sportName,
        competitionName: `${refEv.competitionGroupName || ''} - ${refEv.competitionName || ''}`.trim(),
        eventName: refEv.eventName || query
      });
    }

    const returnedTips = Array.isArray(aiResult.data?.tips) ? aiResult.data.tips : [];
    let fewerTipsReason = null;
    if (returnedTips.length > 0 && returnedTips.length < tipsCount) {
      fewerTipsReason = `A kért ${tipsCount} tipp helyett ${returnedTips.length} tipp jelenik meg, mert ezen a mérkőzésen a beállított feltételeknek (${minOdds.toFixed(2)}–${maxOdds.toFixed(2)} odds${riskFilter !== 'all' ? ` • ${riskConflictCheck.currentRiskLabel}` : ''} • ${totalAvailableTargetMarkets} elérhető piaci opció) csak ez a(z) ${returnedTips.length} különböző kimenetel felelt meg.`;
    }

    const responsePayload = {
      ok: true,
      mode: 'custom',
      query,
      minOdds,
      maxOdds,
      tipsCount,
      riskFilter,
      fewerTipsReason,
      riskOddsConflict: returnedTips.length === 0 && riskFilter !== 'all' ? {
        ...riskConflictCheck,
        hasConflict: true,
        conflictMessage: `Ezen a mérkőzésen a beállított ${minOdds.toFixed(2)} – ${maxOdds.toFixed(2)} szorzósávban és a kiválasztott ${riskConflictCheck.currentRiskLabel} szűrővel nem található megfelelő tipp.`
      } : null,
      matchedTippmixEventsCount: enrichedEvents.length,
      modelUsed: aiResult.modelUsed,
      result: aiResult.data,
      fromCache: false
    };

    // Automatikus tipp-mentés (egyedi meccs újraelemzésekor lecseréli a meccs korábbi függő tippjeit kizárólag az új elemzésre)
    if (Array.isArray(aiResult.data?.tips)) {
      if (matchedEvents.length === 1 && matchedEvents[0]?.eventName) {
        const officialEvent = matchedEvents[0];
        for (const t of aiResult.data.tips) {
          if (t) {
            t.eventName = officialEvent.eventName;
            if (!t.eventDate && officialEvent.eventDate) t.eventDate = officialEvent.eventDate;
            if (!t.eventId && officialEvent.eventId) t.eventId = officialEvent.eventId;
          }
        }
      }
      recordTipsBatch(aiResult.data.tips, 'homepage_custom', {
        targetEventNames: [query, ...matchedEvents.map(e => e.eventName)].filter(Boolean)
      });
    }

    if (Array.isArray(aiResult.data?.tips) && aiResult.data.tips.length > 0) {
      aiAnalysisCache.set(fingerprint, {
        timestamp: Date.now(),
        payload: responsePayload
      });
    }

    res.json(responsePayload);
  } catch (err) {
    console.error('Részletes meccs elemzési hiba:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ============================================================================
// 7.7 SZELVÉNY ELEMZÉS (VISION AI KÉPFELISMERÉS + FOGADÁSKÉSZÍTŐ + HELYETTESÍTÉS)
// ============================================================================

async function callGeminiMultimodal({ apiKey, prompt, images = [], temperature = 0.2 }) {
  const cleanKey = (apiKey || process.env.GEMINI_API_KEY || '').trim();
  if (!cleanKey) {
    throw new Error('Hiányzik a Gemini API kulcs! Kérlek add meg a .env fájlban (GEMINI_API_KEY).');
  }

  const modelsToTry = await discoverActiveGeminiModels(cleanKey);
  const errorsPerModel = [];

  const parts = [];
  for (const img of images) {
    if (!img || !img.data) continue;
    const rawBase64 = String(img.data).replace(/^data:[^;]+;base64,/, '');
    const mimeType = img.mimeType || 'image/jpeg';
    parts.push({
      inlineData: {
        mimeType,
        data: rawBase64
      }
    });
  }
  parts.push({ text: prompt });

  for (const model of modelsToTry) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(cleanKey)}`;
      const body = {
        contents: [
          {
            role: 'user',
            parts
          }
        ],
        generationConfig: {
          temperature,
          maxOutputTokens: 8192,
          responseMimeType: 'application/json'
        }
      };

      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });

      const data = await response.json();
      if (!response.ok) {
        const errMsg = data?.error?.message || `HTTP ${response.status}`;
        throw new Error(errMsg);
      }

      const candidate = data?.candidates?.[0];
      const textParts = candidate?.content?.parts?.map(p => p.text || '').join('\n') || '';
      const parsedJson = parseJsonFromAiResponse(textParts);

      return {
        modelUsed: model,
        data: parsedJson
      };
    } catch (err) {
      console.warn(`Multimodal modell (${model}) hiba, váltás a következőre:`, err.message);
      errorsPerModel.push(`${model}: ${err.message}`);
    }
  }

  throw new Error(errorsPerModel[0] || 'Nem sikerült feldolgozni a szelvény képét a Gemini Vision modellel.');
}

function matchCatalogEventForSlipItem(item, catalogEvents = []) {
  if (!item || !Array.isArray(catalogEvents) || catalogEvents.length === 0) return null;
  const rawMatch = String(item.eventName || '').trim();
  const rawOutcome = String(item.outcomeName || '').trim();
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9\u00C0-\u017F]/g, '');

  const normMatch = norm(rawMatch);
  if (normMatch) {
    const exact = catalogEvents.find(ev => norm(ev.eventName) === normMatch);
    if (exact) return exact;
  }

  // Keresés csapatnevek alapján (akár akkor is, ha a kép alján csak az egyik csapat neve látszott, pl. "Minnesota")
  const teamTokens = `${rawMatch} ${rawOutcome}`
    .toLowerCase()
    .replace(/fogadáskészítő|kevesebb|több|mint|hosszabbítással|rendes játékidő|ki nyeri|pontszám|gólszám|hendikep/gi, ' ')
    .split(/[\s,\-\/()]+/)
    .map(t => t.trim())
    .filter(t => t.length >= 3 && !/^[0-9.]+$/.test(t));

  if (teamTokens.length === 0) return null;

  let bestEv = null;
  let bestScore = 0;

  for (const ev of catalogEvents) {
    const evNameLower = String(ev.eventName || '').toLowerCase();
    let score = 0;
    if (rawMatch && evNameLower.includes(rawMatch.toLowerCase())) {
      score += 120;
    }
    for (const tok of teamTokens) {
      if (evNameLower.includes(tok)) {
        score += 35;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestEv = ev;
    }
  }

  return bestScore >= 35 ? bestEv : null;
}

// 1. Szelvény kép(ek) feltöltése, OCR + Fogadáskészítő felismerés + Mérkőzésenkénti mélyelemzés + Komplett szelvény-összesítő
app.post('/api/analyze/ticket', async (req, res) => {
  try {
    const apiKey = req.body.apiKey || process.env.GEMINI_API_KEY;
    const rawImages = Array.isArray(req.body.images)
      ? req.body.images
      : (req.body.image ? [req.body.image] : []);

    const validImages = rawImages
      .map(img => (typeof img === 'string' ? { mimeType: 'image/jpeg', data: img } : img))
      .filter(img => img && img.data);

    if (validImages.length === 0) {
      return res.status(400).json({
        ok: false,
        error: 'Kérlek tölts fel vagy illessz be legalább egy képet a szelvényről!'
      });
    }

    // 1. LÉPÉS: Gemini Vision – Szelvény tételeinek és Fogadáskészítő (Bet Builder) kombinációinak precíz kiolvasása
    const visionPrompt = `Te egy precíz magyar sportfogadási szelvény-felismerő (TippmixPro / Tippmix OCR & Vision) rendszer vagy.
A felhasználó feltöltött ${validImages.length} darab képet egy összeállított fogadási szelvényről.

FELADATOD:
Olvasd ki a képről az ÖSSZES fogadási tételt (mérkőzést és a rá tett fogadást) pontosan úgy, ahogy a szelvényen szerepel!

KÜLÖNÖSEN FIGYELJ A TIPPMIXPRO SZELVÉNY FELÉPÍTÉSÉRE:
1. **Fogadáskészítő (Bet Builder / Egy meccsen belüli kombináció)**:
   - A doboz tetején a **"Fogadáskészítő"** felirat és jobb oldalon az **együttes (kombinált) szorzó** (pl. \`2,31\` vagy \`2,05\`) áll.
   - Közvetlenül a "Fogadáskészítő" alatt szerepel a **mérkőzés neve** (pl. \`Cincinnati - New Orleans\` vagy \`Indianapolis - NY Giants\`).
   - Alatta sárga pipával és függőleges összekötő vonallal szerepel a **2 vagy több rész-fogadás (láb)** ugyanarra a mérkőzésre:
     * A vastag fehér szöveg a **választott kimenetel** (pl. \`Kevesebb, mint 52,5\`, \`Cincinnati / Cincinnati\`, \`NY Giants\`, \`Kevesebb, mint 47,5\`).
     * Alatta a kisebb szöveg a **fogadási piac neve** (pl. \`Pontszám 52,5 - Hosszabbítással\`, \`Félidő/végeredmény - Rendes játékidő\`, \`Ki nyeri? - Hosszabbítással\`).
   - Ezt a dobozt **EGYETLEN szelvény-tételként (\`isBetBuilder: true\`)** kezeld, a doboz jobb felső sarkában lévő kombinált szorzóval, a \`subSelections\` tömbbe pedig vedd fel az összes rész-feltételét!
2. **Sima (egyszeres) fogadási tétel a szelvényen**:
   - Felül vastag fehérrel a **választott kimenetel** (pl. \`Houston\`, \`Jacksonville (-7,5)\`, \`Minnesota\`), jobb oldalon a **szorzó** (pl. \`1,34\`, \`1,43\`).
   - Középen a **fogadási piac neve** (pl. \`Ki nyeri? - Hosszabbítással\`, \`Ázsiai hendikep -7,5 - Hosszabbítással\`).
   - Alul (gyakran sárga színnel) a **mérkőzés neve** (pl. \`Houston - Baltimore\`, \`Jacksonville - Tennessee\`).
   - Ha a kép legalsó szélén egy tételnek a sárga mérkőzésneve már lelóg a képről (pl. csak annyi látszik, hogy \`Minnesota\` | \`1,34\` | \`Ki nyeri? - Hosszabbítással\`), akkor is vedd fel tételként, és az \`eventName\` mezőbe írd be a látható csapatnevet (pl. \`Minnesota\`), mert a szerver a TippmixPro katalógusból automatikusan kiegészíti a teljes mérkőzésnévre!

KIZÁRÓLAG érvényes JSON formátumban válaszolj az alábbi sémával:
{
  "extractedItems": [
    {
      "itemIndex": 1,
      "isBetBuilder": true,
      "sportName": "Amerikai futball | Labdarúgás | Tenisz",
      "eventName": "Cincinnati - New Orleans",
      "marketName": "Fogadáskészítő (2-es kombináció)",
      "outcomeName": "Kevesebb, mint 52,5 + Cincinnati / Cincinnati",
      "odds": 2.31,
      "subSelections": [
        {
          "marketName": "Pontszám 52,5 - Hosszabbítással",
          "outcomeName": "Kevesebb, mint 52,5"
        },
        {
          "marketName": "Félidő/végeredmény - Rendes játékidő",
          "outcomeName": "Cincinnati / Cincinnati"
        }
      ]
    }
  ]
}`;

    console.log(`🧾 [SZELVÉNY ELEMZÉS] Vision képfeldolgozás indítása (${validImages.length} kép)...`);
    const visionResult = await callGeminiMultimodal({
      apiKey,
      prompt: visionPrompt,
      images: validImages,
      temperature: 0.1
    });

    const rawExtracted = Array.isArray(visionResult.data?.extractedItems)
      ? visionResult.data.extractedItems
      : [];

    if (rawExtracted.length === 0) {
      return res.status(422).json({
        ok: false,
        error: 'Nem sikerült fogadási tételeket kiolvasni a feltöltött képről. Kérlek ellenőrizd, hogy jól látszanak-e a mérkőzések és a szorzók!'
      });
    }

    // 2. LÉPÉS: Párosítás a valós idejű TippmixPro katalógussal + ESPN & Webes háttérkutatás minden meccshez
    let catalog = { events: [] };
    try {
      catalog = await fetchTippmixCatalog(false);
    } catch (_) {}

    const matchedCatalogEvents = [];
    const seenEventIds = new Set();

    const normalizedSlipItems = rawExtracted.map((item, idx) => {
      const matchedEv = matchCatalogEventForSlipItem(item, catalog.events);
      const parsedOdds = Number(String(item.odds || '1.5').replace(',', '.')) || 1.5;
      const isBB = Boolean(item.isBetBuilder || (Array.isArray(item.subSelections) && item.subSelections.length > 1));
      const subs = Array.isArray(item.subSelections) && item.subSelections.length > 0
        ? item.subSelections
        : [{ marketName: item.marketName || 'Alappiac', outcomeName: item.outcomeName || '' }];

      if (matchedEv && !seenEventIds.has(matchedEv.eventId)) {
        seenEventIds.add(matchedEv.eventId);
        matchedCatalogEvents.push(matchedEv);
      }

      const compFull = matchedEv
        ? (matchedEv.competitionGroupName ? `${matchedEv.competitionGroupName} - ${matchedEv.competitionName}` : matchedEv.competitionName)
        : (item.competitionName || '');

      return {
        itemIndex: idx + 1,
        isBetBuilder: isBB,
        eventId: matchedEv?.eventId || null,
        sportId: matchedEv?.sportId || (String(item.sportName || '').toLowerCase().includes('amerikai') || String(item.sportName || '').toLowerCase().includes('nfl') ? 16 : (String(item.sportName || '').toLowerCase().includes('tenisz') ? 5 : 1)),
        sportName: matchedEv?.sportName || item.sportName || 'Labdarúgás (Foci)',
        competitionName: compFull,
        eventName: matchedEv?.eventName || item.eventName || `Mérkőzés #${idx + 1}`,
        eventDate: matchedEv?.eventDate || null,
        marketName: isBB
          ? `Fogadáskészítő (${subs.length} feltétel egy meccsen)`
          : (item.marketName || subs[0]?.marketName || 'Fogadási piac'),
        outcomeName: isBB
          ? subs.map(s => s.outcomeName).join(' + ')
          : (item.outcomeName || subs[0]?.outcomeName || ''),
        odds: Number(parsedOdds.toFixed(2)),
        subSelections: subs
      };
    });

    // Lekérjük a szelvényen szereplő mérkőzések teljes TippmixPro piaci kínálatát és a mély ESPN/Webes kutatást
    const enrichedEvents = matchedCatalogEvents.length > 0
      ? await enrichCandidateEvents(matchedCatalogEvents, 1.15, 3.10, false, 45)
      : [];

    console.log(`🌐 [SZELVÉNY ELEMZÉS] Háttérkutatás ${normalizedSlipItems.length} szelvény-tételhez (${enrichedEvents.length} aktív TippmixPro meccs)...`);
    const webResearch = await gatherWebResearchForMatches(
      enrichedEvents.length > 0
        ? enrichedEvents
        : normalizedSlipItems.map(it => ({
            sportId: it.sportId,
            sportName: it.sportName,
            eventName: it.eventName,
            competitionName: it.competitionName
          }))
    );

    let tippmixContextText = 'A szelvényen szereplő mérkőzések valós TippmixPro piaci kínálata és referencia-határértékei:\n\n';
    if (enrichedEvents.length > 0) {
      tippmixContextText += enrichedEvents.map((ev, i) => {
        const benchmarks = extractSpecialMarketBenchmarks(ev.allMarketsList || ev.availableTargetMarkets || []);
        const sampleMarkets = (ev.availableTargetMarkets || []).slice(0, 30)
          .map(m => `   - Piac: "${m.marketName}" | Tipp: "${m.outcomeName}" | Odds: ${m.odds.toFixed(2)}`)
          .join('\n');
        return `[Meccs #${i + 1}] ${ev.sportName} | ${ev.competitionGroupName} - ${ev.competitionName} | ${ev.eventName} (${ev.eventDate})\n${benchmarks ? `${benchmarks}\n` : ''}Elérhető opciók:\n${sampleMarkets}`;
      }).join('\n\n');
    } else {
      tippmixContextText += 'A mérkőzésekhez a fenti nemzetközi statisztikai és ESPN adatokat használd.';
    }

    const rawCombinedOdds = normalizedSlipItems.reduce((acc, it) => acc * (Number(it.odds) || 1), 1);
    const combinedOdds = Number(rawCombinedOdds.toFixed(2));

    // 3. LÉPÉS: Mély szakmai elemzés tételenként + Fogadáskészítő rész-feltételenként + Komplett Szelvény Összesítő
    const analysisPrompt = `Te egy elit sportfogadási elemző és kockázatkezelő szakértő vagy (Labdarúgás, Tenisz, Amerikai futball / NFL).
A felhasználó feltöltötte az alábbi **${normalizedSlipItems.length} tételes fogadási szelvényét** (eredő szorzó: **${combinedOdds.toFixed(2)}x**):

SZELVÉNY TÉTELEI:
${JSON.stringify(normalizedSlipItems, null, 2)}

VALÓS TIPPMIXPRO PIACI KÍNÁLAT ÉS HATÁRÉRTÉKEK:
${tippmixContextText}

HIVATALOS ESPN STATISZTIKÁK, SÉRÜLTJELENTÉSEK, FORMA ÉS NEMZETKÖZI SZAKCIKKEK:
${webResearch.researchText}

FELADATOD:
1. **ELEMEZD EGYESÉVEL A SZELVÉNY MINDEN TÉTELÉT (\`analyzedItems\`, 1-től ${normalizedSlipItems.length}-ig)**:
   - Vizsgáld meg a csapatok formáját, a támadó/védő statisztikákat (pl. szerzett/kapott pontok vagy gólok, ESPN yardok, sérült kulcsjátékosok, kezdő irányítók/csatárok) és a választott szorzót!
   - **Ha a tétel \`isBetBuilder: true\` (Fogadáskészítő / meccsen belüli kombináció, pl. Győztes/Félidő + Pontszám Under/Over, vagy Hazai + Mindkét csapat szerez gólt)**:
     * A \`detailedReasoning.subLegsAnalysis\` tömbben **külön-külön is értékeld ki a kombináció minden egyes rész-feltételét** (melyik láb mennyire stabil, van-e köztük pozitív vagy negatív korreláció — pl. ha egy nagy favorit győzelmét kombinálja túl alacsony Under pontszámmal vagy félidei vezetéssel, melyik rész-feltétel a legsebezhetőbb)!
     * A kombinált tétel együttes kockázata (\`riskAssessment.score\`) tükrözze, hogy több feltételnek egyszerre kell teljesülnie!
   - Minden tételhez adj:
     * \`estimatedProbability\`: A tétel valós bejöveteli esélye %-ban (15–92%).
     * \`verdict\`: \`"Stabil / Erős választás"\` | \`"Reális, de közepes kockázat"\` | \`"Magas kockázat / Sebezhető"\` | \`"Kritikus kockázat – Cserére javasolt"\`
     * \`riskAssessment\`: \`{ "level": "Alacsony" | "Közepes" | "Magas", "score": 1..10, "explanation": "Részletes kockázati indoklás" }\` (1–3: Alacsony, 4–6: Közepes, 7–10: Magas).
     * \`detailedReasoning\`:
       - \`mainThesis\`: Részletes, 3-4 mondatos szakmai elemzés konkrét statisztikákkal és tényekkel a szelvényen lévő tippről.
       - \`subLegsAnalysis\`: A rész-feltételek külön értékelése (\`[{ "legText": "...", "riskScore": 1..10, "status": "Stabil" | "Kétes" | "Veszélyes", "comment": "..." }]\`).
       - \`injuriesAndLineup\`: Konkrét névvel és poszttal megnevezett hiányzók/sérültek hatása (ha nincs ismert kulcshiányzó, KÖTELEZŐEN üres string \`""\`, tilos töltelékszöveget írni!).
       - \`biggestDanger\`: Mi az a konkrét meccs-forgatókönyv, ami elbuktathatja ezt a fogadást?
     * \`saferAlternativePreview\`: Egyetlen mondatos előzetes javaslat, hogy ezen a mérkőzésen mi lenne a biztonságosabb fogadási opció.

2. **KÉSZÍTS KOMPLETT ÖSSZESÍTŐT AZ EGÉSZ SZELVÉNYRE (\`ticketSummary\`)**:
   - \`overallRiskLevel\`: \`"Alacsony"\` | \`"Közepes"\` | \`"Magas"\` | \`"Extrém magas"\`
   - \`overallRiskScore\`: \`1..10\`
   - \`overallVerdictTitle\`: Rövid, találó főcím a szelvényről.
   - \`executiveSummary\`: Részletes, 3-4 mondatos összegzés az egész szelvényről (mekkora a reális esélye, hogy mind a ${normalizedSlipItems.length} tétel egyszerre bejön, milyen a szelvény szerkezete, mely tételek húzzák le a biztonságot).
   - \`weakestLinks\`: A szelvény legkockázatosabb tételei kockázati sorrendben (a legveszélyesebbtől indulva), rövid magyarázattal, miért ez a szelvény gyenge láncszeme.

KIZÁRÓLAG érvényes JSON formátumban válaszolj az alábbi struktúrában:
{
  "ticketSummary": {
    "overallVerdictTitle": "Főcím a szelvényről",
    "overallRiskLevel": "Alacsony | Közepes | Magas | Extrém magas",
    "overallRiskScore": 7,
    "executiveSummary": "3-4 mondatos komplett szakmai értékelés a teljes szelvényről.",
    "weakestLinks": [
      {
        "itemIndex": 1,
        "eventName": "Mérkőzés neve",
        "tipText": "A szelvényen szereplő tipp",
        "odds": 2.31,
        "riskScore": 8,
        "reason": "Miért ez a szelvény legsebezhetőbb pontja"
      }
    ]
  },
  "analyzedItems": [
    {
      "itemIndex": 1,
      "estimatedProbability": 46,
      "verdict": "Stabil / Erős választás | Reális, de közepes kockázat | Magas kockázat / Sebezhető | Kritikus kockázat – Cserére javasolt",
      "riskAssessment": {
        "level": "Alacsony | Közepes | Magas",
        "score": 8,
        "explanation": "Kockázati szint részletes indoklása."
      },
      "detailedReasoning": {
        "mainThesis": "Részletes szakmai elemzés a mérkőzésről és a választott tippről.",
        "subLegsAnalysis": [
          {
            "legText": "Pontszám 52,5 - Kevesebb, mint 52,5",
            "riskScore": 5,
            "status": "Stabil | Kétes | Veszélyes",
            "comment": "Rész-feltétel szakmai értékelése"
          }
        ],
        "injuriesAndLineup": "Konkrét hiányzók vagy üres string",
        "biggestDanger": "A legnagyobb veszélyforrás erre a tippre."
      },
      "saferAlternativePreview": "Rövid utalás egy biztonságosabb opcióra ezen a meccsen."
    }
  ]
}`;

    const aiEval = await callGeminiWithSearch({
      apiKey,
      prompt: analysisPrompt,
      precollectedSources: webResearch.webSources
    });

    const aiItems = Array.isArray(aiEval.data?.analyzedItems) ? aiEval.data.analyzedItems : [];
    const mergedItems = normalizedSlipItems.map(baseItem => {
      const foundAi = aiItems.find(x => Number(x.itemIndex) === baseItem.itemIndex) || aiItems[baseItem.itemIndex - 1] || {};
      const riskScore = Math.min(10, Math.max(1, Number(foundAi.riskAssessment?.score) || (baseItem.odds >= 1.95 ? 7 : (baseItem.odds >= 1.50 ? 5 : 3))));
      const riskLevel = riskScore <= 3 ? 'Alacsony' : (riskScore <= 6 ? 'Közepes' : 'Magas');
      const prob = Math.min(94, Math.max(12, Number(foundAi.estimatedProbability) || Math.round((1 / Math.max(1.1, baseItem.odds)) * 92)));

      return {
        ...baseItem,
        estimatedProbability: prob,
        verdict: foundAi.verdict || (riskScore >= 7 ? 'Magas kockázat / Sebezhető' : (riskScore >= 4 ? 'Reális, de közepes kockázat' : 'Stabil / Erős választás')),
        riskAssessment: {
          level: riskLevel,
          score: riskScore,
          explanation: foundAi.riskAssessment?.explanation || ''
        },
        detailedReasoning: {
          mainThesis: foundAi.detailedReasoning?.mainThesis || '',
          subLegsAnalysis: Array.isArray(foundAi.detailedReasoning?.subLegsAnalysis) ? foundAi.detailedReasoning.subLegsAnalysis : [],
          injuriesAndLineup: foundAi.detailedReasoning?.injuriesAndLineup || '',
          biggestDanger: foundAi.detailedReasoning?.biggestDanger || ''
        },
        saferAlternativePreview: foundAi.saferAlternativePreview || ''
      };
    });

    attachHistoricalAccuracyToTips(mergedItems);

    // Kiszámoljuk az együttes matematikai/szakmai találati valószínűséget
    const combinedProbRaw = mergedItems.reduce((acc, it) => acc * ((Number(it.estimatedProbability) || 50) / 100), 1) * 100;
    const combinedEstimatedProbability = Number(Math.max(0.5, Math.min(95, combinedProbRaw)).toFixed(1));
    const maxItemRisk = Math.max(...mergedItems.map(i => i.riskAssessment?.score || 5));
    const avgItemRisk = mergedItems.reduce((acc, i) => acc + (i.riskAssessment?.score || 5), 0) / mergedItems.length;
    const computedOverallRiskScore = Math.min(10, Math.max(1, Math.round(Math.max(maxItemRisk, avgItemRisk + (mergedItems.length >= 4 ? 1.5 : 0.5)))));

    const sortedByRisk = [...mergedItems].sort((a, b) => {
      const diff = (b.riskAssessment?.score || 0) - (a.riskAssessment?.score || 0);
      if (diff !== 0) return diff;
      return (a.estimatedProbability || 50) - (b.estimatedProbability || 50);
    });

    const rawSummary = aiEval.data?.ticketSummary || {};
    const ticketSummary = {
      totalItemsCount: mergedItems.length,
      betBuilderCount: mergedItems.filter(i => i.isBetBuilder).length,
      combinedOdds,
      combinedEstimatedProbability,
      overallRiskScore: Number(rawSummary.overallRiskScore) || computedOverallRiskScore,
      overallRiskLevel: rawSummary.overallRiskLevel || (computedOverallRiskScore >= 8 ? 'Magas' : (computedOverallRiskScore >= 5 ? 'Közepes' : 'Alacsony')),
      overallVerdictTitle: rawSummary.overallVerdictTitle || `${mergedItems.length}es kötés elemzése (${combinedOdds.toFixed(2)}x eredő szorzó)`,
      executiveSummary: rawSummary.executiveSummary || '',
      weakestLinks: Array.isArray(rawSummary.weakestLinks) && rawSummary.weakestLinks.length > 0
        ? rawSummary.weakestLinks
        : sortedByRisk.slice(0, Math.min(3, sortedByRisk.length)).map(it => ({
            itemIndex: it.itemIndex,
            eventName: it.eventName,
            tipText: `${it.marketName}: ${it.outcomeName}`,
            odds: it.odds,
            riskScore: it.riskAssessment?.score || 5,
            reason: it.detailedReasoning?.biggestDanger || it.riskAssessment?.explanation || ''
          }))
    };

    // Elmentjük a szelvényt és tételeit a Szelvény Trackerbe (és ha már lezárult meccs van rajta, azonnal ki is értékeli!)
    const savedTicket = await recordAnalyzedTicket({
      ticketSummary,
      analyzedItems: mergedItems
    });

    res.json({
      ok: true,
      ticketId: savedTicket?.ticketId || null,
      modelUsed: aiEval.modelUsed || visionResult.modelUsed,
      ticketSummary,
      analyzedItems: mergedItems,
      ticketStats: getTicketStats()
    });
  } catch (err) {
    console.error('Szelvény elemzési hiba:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 1/B. Szelvény & Csere-hatékonyság statisztikák és korábbi szelvények lekérése
app.get('/api/ticket-stats', async (req, res) => {
  try {
    if (req.query.evaluate === '1') {
      await evaluatePendingTickets().catch(() => {});
    }
    res.json(getTicketStats());
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 2. A szelvényen lévő N darab legkockázatosabb fogadás helyettesítése hasonló szorzójú, de kisebb kockázatú tippel
app.post('/api/analyze/ticket/replace', async (req, res) => {
  try {
    const apiKey = req.body.apiKey || process.env.GEMINI_API_KEY;
    const analyzedItems = Array.isArray(req.body.analyzedItems) ? req.body.analyzedItems : [];
    if (analyzedItems.length === 0) {
      return res.status(400).json({
        ok: false,
        error: 'Nincs elemzett szelvény-tétel a helyettesítéshez!'
      });
    }

    const replaceCount = Math.min(
      analyzedItems.length,
      Math.max(1, Number(req.body.replaceCount) || 1)
    );

    // Kockázat szerint sorba rendezzük (legmagasabb kockázati pontszám -> legalacsonyabb találati esély -> legmagasabb szorzó)
    const rankedByRisk = [...analyzedItems].sort((a, b) => {
      const scoreA = Number(a.riskAssessment?.score) || 5;
      const scoreB = Number(b.riskAssessment?.score) || 5;
      if (scoreB !== scoreA) return scoreB - scoreA;
      const probA = Number(a.estimatedProbability) || 50;
      const probB = Number(b.estimatedProbability) || 50;
      if (probA !== probB) return probA - probB;
      return (Number(b.odds) || 1.5) - (Number(a.odds) || 1.5);
    });

    const itemsToReplace = rankedByRisk.slice(0, replaceCount);
    const replaceIndicesSet = new Set(itemsToReplace.map(i => Number(i.itemIndex)));

    // Lekérjük a TippmixPro katalógust, hogy a cserélendő meccsek (és szükség esetén azonos sportágbeli mai meccsek) valós piacait odaadjuk az AI-nak
    let catalog = { events: [] };
    try {
      catalog = await fetchTippmixCatalog(false);
    } catch (_) {}

    const candidateEvents = [];
    const seenIds = new Set();

    for (const item of itemsToReplace) {
      const matched = matchCatalogEventForSlipItem(item, catalog.events);
      if (matched && !seenIds.has(matched.eventId)) {
        seenIds.add(matched.eventId);
        candidateEvents.push(matched);
      }
    }

    // Kiegészítjük a szelvény sportágának legnépszerűbb következő 24 órás meccseivel is (ha egy meccs maga túl kockázatos és jobb másik meccsre vagy ugyanazon meccs biztonságosabb piacára cserélni)
    const targetSportIds = new Set(itemsToReplace.map(i => Number(i.sportId) || 1));
    const now = new Date();
    const next24h = new Date(now.getTime() + 24 * 3600 * 1000);
    const extraEvents = catalog.events
      .filter(ev => {
        if (seenIds.has(ev.eventId)) return false;
        if (!targetSportIds.has(Number(ev.sportId))) return false;
        const d = new Date(ev.eventDate);
        return d >= now && d <= next24h;
      })
      .sort((a, b) => (b.totalMarketCount || 0) - (a.totalMarketCount || 0))
      .slice(0, 6);

    for (const ev of extraEvents) {
      seenIds.add(ev.eventId);
      candidateEvents.push(ev);
    }

    const minTargetOdds = Math.max(1.20, Math.min(...itemsToReplace.map(i => Number(i.odds) || 1.5)) - 0.45);
    const maxTargetOdds = Math.min(3.20, Math.max(...itemsToReplace.map(i => Number(i.odds) || 1.8)) + 0.35);

    const enrichedCandidates = candidateEvents.length > 0
      ? await enrichCandidateEvents(candidateEvents, minTargetOdds, maxTargetOdds, false, 45)
      : [];

    const marketsContext = enrichedCandidates.map((ev, idx) => {
      const opts = (ev.availableTargetMarkets || []).slice(0, 35)
        .map(m => `   - Piac: "${m.marketName}" | Tipp: "${m.outcomeName}" | Odds: ${m.odds.toFixed(2)}`)
        .join('\n');
      return `[${idx + 1}] ${ev.sportName} | ${ev.competitionGroupName} - ${ev.competitionName} | ${ev.eventName} (${ev.eventDate})\n${opts}`;
    }).join('\n\n');

    const replacePrompt = `Te egy elit sportfogadási kockázatoptimalizáló AI vagy.
A felhasználó kérte, hogy a szelvényén szereplő **${replaceCount} darab LEGKOCKÁZATOSABB fogadást helyettesítsd hasonló szorzójú, de KISEBB KOCKÁZATÚ (magasabb találati valószínűségű)** tippel az elemzések és a valós TippmixPro kínálat alapján!

A SZELVÉNYEN LECSERÉLENDŐ ${replaceCount} DARAB LEGKOCKÁZATOSABB TÉTEL:
${JSON.stringify(itemsToReplace.map(it => ({
  itemIndex: it.itemIndex,
  eventName: it.eventName,
  sportName: it.sportName,
  competitionName: it.competitionName,
  isBetBuilder: it.isBetBuilder,
  marketName: it.marketName,
  outcomeName: it.outcomeName,
  odds: it.odds,
  riskScore: it.riskAssessment?.score,
  riskLevel: it.riskAssessment?.level,
  estimatedProbability: it.estimatedProbability,
  biggestDanger: it.detailedReasoning?.biggestDanger
})), null, 2)}

A SZELVÉNYEN MEGTARTOTT (BIZTONSÁGOSABB) TÉTELEK (Ezekkel ne ütközzön!):
${JSON.stringify(analyzedItems.filter(i => !replaceIndicesSet.has(Number(i.itemIndex))).map(it => ({
  itemIndex: it.itemIndex,
  eventName: it.eventName,
  marketName: it.marketName,
  outcomeName: it.outcomeName,
  odds: it.odds
})), null, 2)}

ELÉRHETŐ VALÓS TIPPMIXPRO FOGADÁSI OPCIÓK (Ugyanazokon a mérkőzéseken + a nap legjobb meccsein):
${marketsContext || 'Válassz ugyanazon a mérkőzésen lényegesen biztonságosabb piaci opciót (pl. Fogadáskészítő helyett egyetlen stabil főpiacot, vagy Kétesélyt / DNB-t / kedvezőbb hendikepet / biztonságosabb gól- vagy ponthatárt)!'}

SZIGORÚ HELYETTESÍTÉSI SZABÁLYOK:
1. Minden lecserélendő tételhez (\`itemIndex\`) adj pontosan 1 darab **új, biztonságosabb helyettesítő tippet (\`replacementTip\`)**!
2. **ELSŐDLEGESEN UGYANAZON A MÉRKŐZÉSEN** keress biztonságosabb, egyetlen piacból álló opciót (pl. ha egy 2.05–2.31-es kockázatos 2-es Fogadáskészítő kombináció volt a meccsen, cseréld le ugyanazon a meccsen a kombináció legstabilabb, 1.45–1.95 körüli önálló főpiacára, vagy kedvezőbb hendikepre / pontszám-határra / játékos-piacra)! Ha maga a mérkőzés túl kiszámíthatatlan, választhatsz a fenti TippmixPro listából egy másik, sokkal stabilabb mérkőzést is ugyanabból a sportágból!
3. **KOCKÁZATCSÖKKENTÉS ÉS HASONLÓ SZORZÓ**:
   - Az új tipp kockázati pontszáma (\`riskScore\`) KÖTELEZŐEN alacsonyabb legyen az eredeti tétel \`riskScore\` értékénél, a találati esélye (\`estimatedProbability\`) pedig magasabb!
   - A szorzó (\`odds\`) maradjon ésszerűen közel az eredetihez (vagy ha egy 2.20+ szorzójú, magas kockázatú Fogadáskészítő kombinációt bontasz le egyetlen biztonságos főpiacra, legyen stabil 1.45–1.95 közötti érték-szorzó).

KIZÁRÓLAG érvényes JSON formátumban válaszolj az alábbi sémával:
{
  "replacementOverview": "2-3 mondatos összefoglaló: hogyan és mennyivel csökkent a szelvény kockázata a(z) ${replaceCount} csere után.",
  "replacements": [
    {
      "itemIndex": 1,
      "sameMatch": true,
      "replacementTip": {
        "sportName": "Amerikai futball | Labdarúgás | Tenisz",
        "competitionName": "Bajnokság neve",
        "eventName": "Mérkőzés neve",
        "eventDate": "Kezdési időpont",
        "marketName": "Új, biztonságosabb piac pontos neve",
        "outcomeName": "Új kimenetel pontos neve",
        "odds": 1.68,
        "estimatedProbability": 68,
        "riskLevel": "Alacsony | Közepes",
        "riskScore": 4,
        "whySafer": "Részletes indoklás: miért sokkal biztonságosabb ez a választás az eredeti szelvény-tippnél (milyen kockázatot küszöböltünk ki vele).",
        "keyStats": ["1. statisztikai érv az új tipp mellett", "2. statisztikai érv az új tipp mellett"]
      }
    }
  ]
}`;

    const aiRep = await callGeminiWithSearch({
      apiKey,
      prompt: replacePrompt
    });

    const rawReplacements = Array.isArray(aiRep.data?.replacements) ? aiRep.data.replacements : [];

    // Пontosítjuk a helyettesítő tippeket a valós TippmixPro piacokhoz
    const repTipsList = rawReplacements.map(r => r?.replacementTip).filter(Boolean);
    if (enrichedCandidates.length > 0 && repTipsList.length > 0) {
      snapTipsToOfficialMarkets(repTipsList, enrichedCandidates);
    }
    attachHistoricalAccuracyToTips(repTipsList);

    const replacements = itemsToReplace.map((origItem, idx) => {
      const found = rawReplacements.find(r => Number(r.itemIndex) === Number(origItem.itemIndex)) || rawReplacements[idx] || {};
      const rTip = found.replacementTip || {};
      const origScore = Number(origItem.riskAssessment?.score) || 7;
      const newScore = Math.min(origScore - 1, Math.max(1, Number(rTip.riskScore) || Math.max(2, origScore - 3)));
      const newLevel = newScore <= 3 ? 'Alacsony' : (newScore <= 6 ? 'Közepes' : 'Magas');
      const origProb = Number(origItem.estimatedProbability) || 45;
      const newProb = Math.min(92, Math.max(origProb + 8, Number(rTip.estimatedProbability) || origProb + 15));
      const newOdds = Number(String(rTip.odds || origItem.odds || 1.6).replace(',', '.')) || 1.6;

      return {
        itemIndex: origItem.itemIndex,
        sameMatch: found.sameMatch !== false,
        originalItem: {
          itemIndex: origItem.itemIndex,
          eventName: origItem.eventName,
          sportName: origItem.sportName,
          competitionName: origItem.competitionName,
          isBetBuilder: origItem.isBetBuilder,
          marketName: origItem.marketName,
          outcomeName: origItem.outcomeName,
          odds: origItem.odds,
          estimatedProbability: origProb,
          riskLevel: origItem.riskAssessment?.level || 'Magas',
          riskScore: origScore
        },
        replacementTip: {
          sportId: origItem.sportId,
          sportName: rTip.sportName || origItem.sportName,
          competitionName: rTip.competitionName || origItem.competitionName,
          eventName: rTip.eventName || origItem.eventName,
          eventDate: rTip.eventDate || origItem.eventDate,
          marketName: rTip.marketName || 'Biztonságosabb főpiac',
          outcomeName: rTip.outcomeName || '',
          odds: Number(newOdds.toFixed(2)),
          estimatedProbability: newProb,
          riskLevel: newLevel,
          riskScore: newScore,
          whySafer: rTip.whySafer || 'Kiküszöböli az eredeti tipp legsebezhetőbb feltételét.',
          keyStats: Array.isArray(rTip.keyStats) ? rTip.keyStats : [],
          historicalAccuracy: rTip.historicalAccuracy || null
        }
      };
    });

    const repByIndex = new Map(replacements.map(r => [Number(r.itemIndex), r]));

    // Összeállítjuk a végleges, optimalizált szelvényt (Megtartott + Lecserélt tételek)
    const finalTicketItems = analyzedItems.map(item => {
      const rep = repByIndex.get(Number(item.itemIndex));
      if (!rep) {
        return {
          itemIndex: item.itemIndex,
          wasReplaced: false,
          eventName: item.eventName,
          sportName: item.sportName,
          competitionName: item.competitionName,
          isBetBuilder: item.isBetBuilder,
          marketName: item.marketName,
          outcomeName: item.outcomeName,
          odds: item.odds,
          estimatedProbability: item.estimatedProbability,
          riskLevel: item.riskAssessment?.level || 'Alacsony',
          riskScore: item.riskAssessment?.score || 3
        };
      }
      return {
        itemIndex: item.itemIndex,
        wasReplaced: true,
        originalEventName: item.eventName,
        originalMarketName: item.marketName,
        originalOutcomeName: item.outcomeName,
        originalOdds: item.odds,
        originalRiskScore: item.riskAssessment?.score || 7,
        eventName: rep.replacementTip.eventName,
        sportName: rep.replacementTip.sportName,
        competitionName: rep.replacementTip.competitionName,
        isBetBuilder: false,
        marketName: rep.replacementTip.marketName,
        outcomeName: rep.replacementTip.outcomeName,
        odds: rep.replacementTip.odds,
        estimatedProbability: rep.replacementTip.estimatedProbability,
        riskLevel: rep.replacementTip.riskLevel,
        riskScore: rep.replacementTip.riskScore,
        whySafer: rep.replacementTip.whySafer
      };
    });

    const oldCombinedOdds = Number(analyzedItems.reduce((acc, i) => acc * (Number(i.odds) || 1), 1).toFixed(2));
    const newCombinedOdds = Number(finalTicketItems.reduce((acc, i) => acc * (Number(i.odds) || 1), 1).toFixed(2));

    const oldCombinedProb = Number(Math.max(0.5, Math.min(95, analyzedItems.reduce((acc, i) => acc * ((Number(i.estimatedProbability) || 50) / 100), 1) * 100)).toFixed(1));
    const newCombinedProb = Number(Math.max(0.5, Math.min(95, finalTicketItems.reduce((acc, i) => acc * ((Number(i.estimatedProbability) || 50) / 100), 1) * 100)).toFixed(1));

    const oldAvgRisk = Number((analyzedItems.reduce((acc, i) => acc + (Number(i.riskAssessment?.score) || 5), 0) / analyzedItems.length).toFixed(1));
    const newAvgRisk = Number((finalTicketItems.reduce((acc, i) => acc + (Number(i.riskScore) || 3), 0) / finalTicketItems.length).toFixed(1));

    const updatedTicketSummary = {
      oldCombinedOdds,
      newCombinedOdds,
      oldCombinedProbability: oldCombinedProb,
      newCombinedProbability: newCombinedProb,
      oldAvgRiskScore: oldAvgRisk,
      newAvgRiskScore: newAvgRisk,
      finalTicketItems
    };

    // Elmentjük a cserélt párokat (Eredeti kockázatos tipp vs. AI Csere-tipp) a Szelvény Trackerbe
    await recordTicketReplacements({
      ticketId: req.body.ticketId || null,
      analyzedItems,
      replacements,
      updatedTicketSummary
    });

    res.json({
      ok: true,
      replaceCount,
      replacementOverview: aiRep.data?.replacementOverview || `A szelvény ${replaceCount} legkockázatosabb tételét biztonságosabb opcióra cseréltük, így a szelvény együttes nyerési esélye ${oldCombinedProb}%-ról ${newCombinedProb}%-ra emelkedett.`,
      replacements,
      updatedTicketSummary,
      ticketStats: getTicketStats()
    });
  } catch (err) {
    console.error('Szelvény csere hiba:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ============================================================================
// 9. SZELVÉNYKÉSZÍTŐ (TICKET BUILDER) VÉGPONTOK
// ============================================================================

function getRemainingTodayBudapestInfo() {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Budapest',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });
  const parts = fmt.formatToParts(now);
  const hour = Number(parts.find(p => p.type === 'hour')?.value || 0);
  const minute = Number(parts.find(p => p.type === 'minute')?.value || 0);
  const second = Number(parts.find(p => p.type === 'second')?.value || 0);

  const elapsedSecondsToday = hour * 3600 + minute * 60 + second;
  const remainingSeconds = Math.max(0, 24 * 3600 - elapsedSecondsToday);
  const remainingHours = Math.floor(remainingSeconds / 3600);
  const remainingMinutes = Math.floor((remainingSeconds % 3600) / 60);

  let label = 'Mai nap';
  if (remainingHours >= 1) {
    label = `Mai nap (még ${remainingHours} óra)`;
  } else if (remainingMinutes > 0) {
    label = `Mai nap (még ${remainingMinutes} perc)`;
  } else {
    label = 'Mai nap (<1 perc)';
  }

  return {
    hours: remainingHours,
    minutes: remainingMinutes,
    remainingMs: remainingSeconds * 1000,
    label
  };
}

function parseBuilderTimeframeHours(rawTimeframe) {
  if (rawTimeframe === 'today' || !rawTimeframe) {
    const rem = getRemainingTodayBudapestInfo();
    return Math.max(1, Math.min(24, Math.ceil((rem.hours * 60 + rem.minutes) / 60)));
  }
  const m = String(rawTimeframe).trim().match(/^(\d{1,2})h?$/i);
  if (m) {
    const h = parseInt(m[1], 10);
    if (h >= 1 && h <= 24) return h;
  }
  return 24;
}

function isWithinBuilderTimeframe(dateInput, timeframe = 'today') {
  if (!dateInput) return false;
  const t = new Date(dateInput).getTime();
  if (isNaN(t)) return false;
  const now = Date.now();
  if (t < now) return false;

  const maxHours = parseBuilderTimeframeHours(timeframe);
  return t <= now + maxHours * 60 * 60 * 1000;
}

function getBuilderCompetitionKey(ev) {
  const groupName = ev.competitionGroupName || '';
  const compName = ev.competitionName || '';
  return `${ev.sportId}:${groupName} - ${compName}`;
}

function computeBuilderTicketSummary(tips = [], ticketVerdict = '') {
  const safeTips = Array.isArray(tips) ? tips : [];
  const combinedOdds = safeTips.length > 0
    ? Number(safeTips.reduce((acc, t) => acc * (Number(t.odds) || 1), 1).toFixed(2))
    : 1.00;
  const combinedProbability = safeTips.length > 0
    ? Number(Math.max(0.5, Math.min(95, safeTips.reduce((acc, t) => acc * ((Number(t.estimatedProbability) || 60) / 100), 1) * 100)).toFixed(1))
    : 0;
  const avgRiskScore = safeTips.length > 0
    ? Number((safeTips.reduce((acc, t) => acc + (Number(t.riskScore) || 5), 0) / safeTips.length).toFixed(1))
    : 5;
  const overallRiskLevel = avgRiskScore <= 3.5 ? 'Alacsony' : (avgRiskScore <= 6.5 ? 'Közepes' : 'Magas');

  return {
    totalTips: safeTips.length,
    combinedOdds,
    combinedProbability,
    avgRiskScore,
    overallRiskLevel,
    ticketVerdict: ticketVerdict || `${safeTips.length} kötéses AI szelvény (${combinedOdds.toFixed(2)}x eredő odds, átlagos kockázat: ${avgRiskScore}/10).`
  };
}

// 9.1 SZELVÉNYKÉSZÍTŐ BAJNOKSÁGOK & ELÉRHETŐ MECCSSZÁMOK
app.get('/api/builder/competitions', async (req, res) => {
  try {
    const catalog = await fetchTippmixCatalog();
    const rawParam = req.query.sports || req.query.sportId || '1,5,16';
    const rawSports = rawParam.toString().split(',').map(s => Number(s.trim())).filter(id => ALLOWED_SPORT_IDS.has(id));
    const filterSports = rawSports.length > 0 ? rawSports : [1, 5, 16];
    const hours = parseBuilderTimeframeHours(req.query.timeframe);
    const timeframe = `${hours}h`;
    const remainingToday = getRemainingTodayBudapestInfo();

    const compMap = new Map();
    let totalMatchingMatches = 0;

    for (const ev of catalog.events) {
      if (!filterSports.includes(Number(ev.sportId))) continue;
      if (!isWithinBuilderTimeframe(ev.eventDate, timeframe)) continue;

      totalMatchingMatches++;
      const groupName = ev.competitionGroupName || '';
      const compName = ev.competitionName || '';
      const compKey = getBuilderCompetitionKey(ev);

      if (!compMap.has(compKey)) {
        const prestige = getCompetitionPrestigeScore(ev.sportId, groupName, compName);
        compMap.set(compKey, {
          key: compKey,
          sportId: Number(ev.sportId),
          sportName: ev.sportName,
          competitionGroupName: groupName,
          competitionName: compName,
          displayName: groupName ? `${groupName} - ${compName}` : compName,
          prestigeScore: prestige,
          matchingMatches: 0
        });
      }
      compMap.get(compKey).matchingMatches++;
    }

    const competitions = Array.from(compMap.values()).sort((a, b) => {
      if (b.prestigeScore !== a.prestigeScore) return b.prestigeScore - a.prestigeScore;
      if (b.matchingMatches !== a.matchingMatches) return b.matchingMatches - a.matchingMatches;
      return a.displayName.localeCompare(b.displayName, 'hu');
    });

    res.json({
      ok: true,
      timeframe,
      remainingToday,
      totalMatchingMatches,
      competitions
    });
  } catch (err) {
    console.error('Builder competitions hiba:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

function attachComboBuildingMarkets(enrichedEvents = [], maxOdds = 2.00) {
  const comboCeiling = Math.max(1.25, Math.min(maxOdds, 1.95));
  for (const ev of enrichedEvents) {
    const rawMarkets = Array.isArray(ev.allMarketsList) ? ev.allMarketsList : (Array.isArray(ev.markets) ? ev.markets : []);
    ev.comboBuildingMarkets = rawMarkets.length > 0
      ? extractTargetOddsMarkets(rawMarkets, 1.06, comboCeiling, 14)
      : [];
  }
  return enrichedEvents;
}

function findMatchingMarketInEvent(ev, rawMarketName = '', rawOutcomeName = '') {
  const pool = [
    ...(Array.isArray(ev.availableTargetMarkets) ? ev.availableTargetMarkets : []),
    ...(Array.isArray(ev.comboBuildingMarkets) ? ev.comboBuildingMarkets : [])
  ];
  if (pool.length === 0) return null;

  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9\u00C0-\u017F]/g, '');
  const mTarget = norm(rawMarketName);
  const oTarget = norm(rawOutcomeName);

  // 1. Pontos egyezés
  let match = pool.find(m => norm(m.marketName) === mTarget && norm(m.outcomeName) === oTarget);
  if (match) return match;

  // 2. Részleges egyezés
  match = pool.find(m =>
    (norm(m.marketName).includes(mTarget) || mTarget.includes(norm(m.marketName))) &&
    (norm(m.outcomeName).includes(oTarget) || oTarget.includes(norm(m.outcomeName)))
  );
  return match || null;
}

function validateAndSnapBuilderTip(rawTip, eventPool = [], minOdds = 1.30, maxOdds = 2.00) {
  if (!rawTip) return null;

  const evIdStr = String(rawTip.eventId || '');
  let ev = eventPool.find(e => String(e.eventId) === evIdStr);
  if (!ev && rawTip.eventName) {
    const k = normalizeMatchLookupKey(rawTip.eventName);
    ev = eventPool.find(e => normalizeMatchLookupKey(e.eventName) === k);
  }
  if (!ev) return null;

  // Ha az AI Fogadáskészítő (Kombi) tippet rakott össze ugyanarra a meccsre
  if (rawTip.isBetBuilder && Array.isArray(rawTip.subSelections) && rawTip.subSelections.length >= 2) {
    const snappedLegs = [];
    const seenMarkets = new Set();

    for (const sub of rawTip.subSelections.slice(0, 3)) {
      const matched = findMatchingMarketInEvent(ev, sub.marketName, sub.outcomeName);
      if (!matched) continue;
      const mKey = String(matched.marketName || '').toLowerCase().trim();
      if (seenMarkets.has(mKey)) continue;
      seenMarkets.add(mKey);
      snappedLegs.push({
        marketName: matched.marketName,
        outcomeName: matched.outcomeName,
        odds: Number(Number(matched.odds).toFixed(2))
      });
    }

    if (snappedLegs.length >= 2) {
      const rawProduct = snappedLegs.reduce((acc, l) => acc * (Number(l.odds) || 1), 1);
      // TippmixPro Fogadáskészítő korrelációs korrekció (~6% korrekció)
      const estCombined = Number((rawProduct * 0.94).toFixed(2));
      const aiOdds = Number(rawTip.odds);
      const finalOdds = (!isNaN(aiOdds) && aiOdds >= rawProduct * 0.78 && aiOdds <= rawProduct * 1.02)
        ? Number(aiOdds.toFixed(2))
        : estCombined;

      if (finalOdds >= minOdds - 0.03 && finalOdds <= maxOdds + 0.03) {
        const rScore = Math.max(1, Math.min(10, Math.round(Number(rawTip.riskScore) || 4)));
        return {
          eventId: String(ev.eventId),
          sportId: ev.sportId,
          sportName: ev.sportName,
          competitionName: ev.competitionGroupName ? `${ev.competitionGroupName} - ${ev.competitionName}` : ev.competitionName,
          eventName: ev.eventName,
          eventDate: ev.eventDate,
          isBetBuilder: true,
          marketName: 'Fogadáskészítő (Kombi)',
          outcomeName: snappedLegs.map(l => `${l.marketName}: ${l.outcomeName}`).join(' + '),
          subSelections: snappedLegs,
          odds: finalOdds,
          riskScore: rScore,
          riskLevel: rScore <= 3 ? 'Alacsony' : (rScore <= 6 ? 'Közepes' : 'Magas'),
          estimatedProbability: Math.max(20, Math.min(92, Math.round(Number(rawTip.estimatedProbability) || Math.round((1 / finalOdds) * 100)))),
          reasoning: rawTip.reasoning || 'Meccsen belüli Fogadáskészítő kombináció stabilabb szorzó-érték aránnyal.',
          riskExplanation: rawTip.riskExplanation || 'Mivel kombinált fogadásról van szó, a meccsen belüli mindkét feltételnek teljesülnie kell.',
          keyFactors: Array.isArray(rawTip.keyFactors) ? rawTip.keyFactors.slice(0, 4) : []
        };
      }
    }
  }

  // Ha az AI Fogadáskészítő (Kombi) tippet próbált összerakni, CSAK akkor fogadjuk el,
  // ha ténylegesen legalább 2 valós TippmixPro lábra illeszkedett (ne maradjon üres subSelections!)
  const looksLikeKombi = Boolean(
    rawTip.isBetBuilder ||
    /fogadáskészítő|kombi|bet\s*builder/i.test(String(rawTip.marketName || '')) ||
    (Array.isArray(rawTip.subSelections) && rawTip.subSelections.length > 0)
  );
  if (looksLikeKombi) {
    return null;
  }

  // Sima 1-piacos tipp hivatalos piacokra pattintása (helyben módosít!)
  const tipCopy = { ...rawTip };
  snapTipsToOfficialMarkets([tipCopy], [ev]);
  const t = tipCopy;
  if (!t || !t.marketName || !t.outcomeName) return null;
  const numOdds = Number(t.odds);
  if (isNaN(numOdds) || numOdds < minOdds - 0.02 || numOdds > maxOdds + 0.02) return null;

  const rScore = Math.max(1, Math.min(10, Math.round(Number(t.riskScore) || 4)));
  return {
    ...t,
    eventId: String(ev.eventId),
    isBetBuilder: false,
    subSelections: [],
    odds: Number(numOdds.toFixed(2)),
    riskScore: rScore,
    riskLevel: rScore <= 3 ? 'Alacsony' : (rScore <= 6 ? 'Közepes' : 'Magas'),
    estimatedProbability: Math.max(20, Math.min(92, Math.round(Number(t.estimatedProbability) || Math.round((1 / numOdds) * 100)))),
    reasoning: t.reasoning || 'Stabil statisztikai alapokon nyugvó TippmixPro választás.',
    riskExplanation: t.riskExplanation || 'A sportfogadás természetes varianciája és váratlan meccsesemények.',
    keyFactors: Array.isArray(t.keyFactors) ? t.keyFactors.slice(0, 4) : []
  };
}

// 9.2 SZELVÉNY GENERÁLÁSA
app.post('/api/builder/generate', async (req, res) => {
  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ ok: false, error: 'A szerveren nincs beállítva a GEMINI_API_KEY!' });
    }

    const sportIds = (Array.isArray(req.body.sportIds) ? req.body.sportIds : [1, 5, 16])
      .map(Number)
      .filter(id => ALLOWED_SPORT_IDS.has(id));
    if (sportIds.length === 0) {
      return res.status(400).json({ ok: false, error: 'Válassz ki legalább egy sportágat!' });
    }

    const competitionKeys = Array.isArray(req.body.competitionKeys) ? req.body.competitionKeys.filter(Boolean) : [];
    const hours = parseBuilderTimeframeHours(req.body.timeframe);
    const timeframe = `${hours}h`;
    const minOdds = Math.max(1.01, Number(req.body.minOdds) || 1.30);
    const maxOdds = Math.max(minOdds, Number(req.body.maxOdds) || 2.00);
    const tipCount = Math.max(1, Math.min(15, parseInt(req.body.tipCount, 10) || 4));
    const remainingToday = getRemainingTodayBudapestInfo();

    const catalog = await fetchTippmixCatalog();
    const compKeySet = new Set(competitionKeys);

    let candidateEvents = catalog.events.filter(ev => {
      if (!sportIds.includes(Number(ev.sportId))) return false;
      if (!isWithinBuilderTimeframe(ev.eventDate, timeframe)) return false;
      if (compKeySet.size > 0 && !compKeySet.has(getBuilderCompetitionKey(ev))) return false;
      return true;
    });

    if (candidateEvents.length < tipCount) {
      return res.json({
        ok: false,
        code: 'NOT_ENOUGH_MATCHES',
        availableMatches: candidateEvents.length,
        requestedCount: tipCount,
        timeframe,
        remainingToday,
        error: `A kiválasztott szűrőkkel jelenleg csak ${candidateEvents.length} mérkőzés érhető el (${timeframe === 'today' ? remainingToday.label : timeframe}), így nem tudunk ${tipCount} különböző tippet összeállítani.`
      });
    }

    // Presztízs és kezdési időpont szerinti sorrend
    candidateEvents.sort((a, b) => {
      const pA = getCompetitionPrestigeScore(a.sportId, a.competitionGroupName, a.competitionName);
      const pB = getCompetitionPrestigeScore(b.sportId, b.competitionGroupName, b.competitionName);
      if (pB !== pA) return pB - pA;
      return new Date(a.eventDate).getTime() - new Date(b.eventDate).getTime();
    });

    // Dúsítjuk a legígéretesebb meccseket valós TippmixPro piacokkal (+ alacsonyabb oddsú kombi építőelemekkel)
    const poolSize = Math.min(candidateEvents.length, Math.max(tipCount * 3, 18));
    const enriched = attachComboBuildingMarkets(
      await enrichCandidateEvents(candidateEvents.slice(0, poolSize), minOdds, maxOdds, false, 18),
      maxOdds
    );
    const validEvents = enriched.filter(ev =>
      (Array.isArray(ev.availableTargetMarkets) && ev.availableTargetMarkets.length > 0) ||
      (Array.isArray(ev.comboBuildingMarkets) && ev.comboBuildingMarkets.length >= 2)
    );

    if (validEvents.length < tipCount) {
      return res.json({
        ok: false,
        code: 'NOT_ENOUGH_MATCHES_IN_ODDS',
        availableMatches: validEvents.length,
        totalTimeframeMatches: candidateEvents.length,
        requestedCount: tipCount,
        timeframe,
        remainingToday,
        error: `A ${minOdds.toFixed(2)} – ${maxOdds.toFixed(2)} odds sávban csak ${validEvents.length} mérkőzéshez találtunk megfelelő piacot (a ${tipCount} kért tipp helyett). Tágítsd az odds tartományt vagy válassz több bajnokságot / hosszabb időablakot!`
      });
    }

    // ESPN + RSS háttérkutatás a legjobb jelöltekhez (N+2 Ördög Ügyvédje szűréshez bővebb keret)
    const stage1Target = Math.min(validEvents.length, tipCount + 2);
    const researchSlice = validEvents.slice(0, Math.min(validEvents.length, Math.max(stage1Target + 4, 12)));
    const { researchText, webSources } = await gatherWebResearchForMatches(researchSlice);
    const feedbackBlock = buildAiFeedbackSummaryForBuilder();

    const eventsPayload = researchSlice.map(ev => ({
      eventId: String(ev.eventId),
      sportId: ev.sportId,
      sportName: ev.sportName,
      competition: ev.competitionGroupName ? `${ev.competitionGroupName} - ${ev.competitionName}` : ev.competitionName,
      eventName: ev.eventName,
      eventDate: ev.eventDate,
      availableMarkets: (ev.availableTargetMarkets || []).slice(0, 14).map(m => ({
        marketName: m.marketName,
        outcomeName: m.outcomeName,
        odds: m.odds
      })),
      comboBuildingMarkets: (ev.comboBuildingMarkets || []).slice(0, 12).map(m => ({
        marketName: m.marketName,
        outcomeName: m.outcomeName,
        odds: m.odds
      }))
    }));

    const prompt = `Te egy profi sportfogadási szelvénykészítő és kockázatelemző AI vagy (SmartTippmixPro).
A feladatod ${stage1Target} darab jelölt tipp összeállítása (amelyekből egy 2. körös kockázati szűrő választja ki a végleges ${tipCount} legerősebb tippet), valódi TippmixPro piacokra építve.

SZIGORÚ SZABÁLYOK:
1. PONTOSAN ${stage1Target} darab jelölt tippet válassz ki, és MINDEN tipp KÜLÖNBÖZŐ mérkőzésről (különböző eventId) származzon! Egy meccsről legfeljebb 1 tipp lehet.
2. Sima 1-piacos tippnél KIZÁRÓLAG az "availableMarkets" listából válassz pontos eventId, marketName, outcomeName és odds értékekkel.
3. FOGADÁSKÉSZÍTŐ (KOMBI) OPCIÓ: Ha egy mérkőzésnél 2 biztonságosabb, egymással összeegyeztethető, NEM ellentmondó piac kombinálásával (a "comboBuildingMarkets" / "availableMarkets" listából, pl. 1X + 1.5 gól felett, vagy Hazai győzelem + 7.5 szöglet felett) JOBB és biztonságosabb odds érhető el a ${minOdds.toFixed(2)} – ${maxOdds.toFixed(2)} sávban, bátran rakj össze meccsen belüli Fogadáskészítő kombit!
   - A kombi is PONTOSAN 1 tippnek számít a szelvényen!
   - Ilyenkor állítsd "isBetBuilder": true-ra, a "subSelections" tömbbe tedd bele a 2 (vagy max 3) pontos TippmixPro piacot { "marketName", "outcomeName", "odds" } formában, és a becsült eredő kombi oddsot add meg az "odds" mezőben (kb. a lábak szorzata × 0.94).
4. Minden kiválasztott tipp (akár sima, akár kombi) oddsa legyen ${minOdds.toFixed(2)} és ${maxOdds.toFixed(2)} között.
5. Minden tippnél adj alapos, magyar nyelvű szakmai indoklást ("reasoning") ÉS külön emeld ki a lehetséges buktatókat / kockázatokat ("riskExplanation"), valamint 2-3 rövid kulcstényezőt ("keyFactors").
6. Adj valósághű becsült találati valószínűséget ("estimatedProbability", pl. 55-82%) és 1–10-es kockázati pontszámot ("riskScore": 1-3 Alacsony, 4-6 Közepes, 7-10 Magas).

${feedbackBlock ? `${feedbackBlock}\n` : ''}
FRISS HÁTTÉRKUTATÁS (ESPN STATISZTIKÁK, SÉRÜLTEK, HÍREK):
${researchText || 'Nincs extra háttéradat.'}

ELÉRHETŐ MÉRKŐZÉSEK ÉS PIACOK:
${JSON.stringify(eventsPayload, null, 2)}

Válaszolj KIZÁRÓLAG érvényes JSON formátumban:
{
  "ticketVerdict": "2-3 mondatos összefoglaló a szelvény erősségéről és kockázati profiljáról.",
  "tips": [
    {
      "eventId": "pontos eventId string",
      "sportId": 1,
      "sportName": "Labdarúgás (Foci)",
      "competitionName": "Bajnokság neve",
      "eventName": "Hazai - Vendég",
      "eventDate": "ISO dátum",
      "isBetBuilder": false,
      "marketName": "Pontos piac neve (vagy 'Fogadáskészítő (Kombi)')",
      "outcomeName": "Pontos kimenetel neve",
      "subSelections": [],
      "odds": 1.55,
      "estimatedProbability": 72,
      "riskScore": 3,
      "riskLevel": "Alacsony",
      "reasoning": "Részletes szakmai indoklás...",
      "riskExplanation": "Mi lehet a fő kockázat vagy buktató...",
      "keyFactors": ["Kulcstényező 1", "Kulcstényező 2"]
    }
  ]
}`;

    const aiRes = await callGeminiWithSearch({ apiKey, prompt, precollectedSources: webSources });
    const parsed = aiRes?.data || {};
    let rawTips = Array.isArray(parsed?.tips) ? parsed.tips : [];

    // Hivatalos TippmixPro piacokra pattintás (sima ÉS Fogadáskészítő kombi támogatással) + duplikátum-szűrés
    const seenEventIds = new Set();
    let candidateTips = [];

    for (const rawT of rawTips) {
      const validated = validateAndSnapBuilderTip(rawT, researchSlice, minOdds, maxOdds);
      if (!validated) continue;
      if (seenEventIds.has(validated.eventId)) continue;
      seenEventIds.add(validated.eventId);
      candidateTips.push(validated);
      if (candidateTips.length >= stage1Target) break;
    }

    // Ha az AI kevesebb érvényes egyedi meccset adott vissza, fallbackkel kiegészítjük legalább tipCount-ig
    if (candidateTips.length < tipCount) {
      for (const ev of validEvents) {
        const evId = String(ev.eventId);
        if (seenEventIds.has(evId)) continue;
        const bestM = (ev.availableTargetMarkets && ev.availableTargetMarkets[0]) || (ev.comboBuildingMarkets && ev.comboBuildingMarkets[0]);
        if (!bestM) continue;
        seenEventIds.add(evId);
        const implied = Math.max(25, Math.min(85, Math.round((1 / Number(bestM.odds)) * 96)));
        const rScore = bestM.odds <= 1.45 ? 3 : (bestM.odds <= 1.85 ? 5 : 7);
        candidateTips.push({
          eventId: evId,
          sportId: ev.sportId,
          sportName: ev.sportName,
          competitionName: ev.competitionGroupName ? `${ev.competitionGroupName} - ${ev.competitionName}` : ev.competitionName,
          eventName: ev.eventName,
          eventDate: ev.eventDate,
          isBetBuilder: false,
          subSelections: [],
          marketName: bestM.marketName,
          outcomeName: bestM.outcomeName,
          odds: Number(Number(bestM.odds).toFixed(2)),
          estimatedProbability: implied,
          riskScore: rScore,
          riskLevel: rScore <= 3 ? 'Alacsony' : (rScore <= 6 ? 'Közepes' : 'Magas'),
          reasoning: `Hivatalos TippmixPro kínálatból kiválasztott, a megadott ${minOdds.toFixed(2)}–${maxOdds.toFixed(2)} sávba eső prioritásos opció.`,
          riskExplanation: 'Kiegészítő piaci választás; javasolt ellenőrizni a kezdőcsapatokat és a friss híreket.',
          keyFactors: [`TippmixPro odds: ${Number(bestM.odds).toFixed(2)}`]
        });
        if (candidateTips.length >= tipCount) break;
      }
    }

    candidateTips = attachHistoricalAccuracyToTips(candidateTips);

    // 2. LÉPCSŐ: "ÖRDÖG ÜGYVÉDJE" KOCKÁZATI SZŰRŐ (N+2 jelöltből a leggyengébb láncszemek kidobása)
    let finalTips = candidateTips;
    let finalVerdict = parsed?.ticketVerdict || '';
    let riskGateSummary = null;

    if (candidateTips.length > tipCount) {
      const dropCount = candidateTips.length - tipCount;
      const auditPayload = candidateTips.map((t, idx) => ({
        idx,
        eventId: t.eventId,
        eventName: t.eventName,
        competitionName: t.competitionName,
        isBetBuilder: Boolean(t.isBetBuilder),
        marketName: t.marketName,
        outcomeName: t.outcomeName,
        odds: t.odds,
        riskScore: t.riskScore,
        estimatedProbability: t.estimatedProbability,
        historicalHitRate: t.historicalAccuracy?.hasData
          ? `${t.historicalAccuracy.winRate}% (${t.historicalAccuracy.won}/${t.historicalAccuracy.totalChecked})`
          : 'nincs adat',
        reasoning: t.reasoning,
        riskExplanation: t.riskExplanation
      }));

      const criticPrompt = `Te egy kíméletlen, szkeptikus sportfogadási kockázatelemző ("Ördög Ügyvédje") vagy.
Az alábbi ${candidateTips.length} jelölt tippből PONTOSAN ${dropCount} darab LEGGYENGÉBB / LEGKOCKÁZATOSABB láncszemet kell KIDOBNOD, hogy a végleges ${tipCount} tippes szelvény találati esélye a lehető legmagasabb legyen!

SZEMPONTJAID A KIDOBÁSHOZ:
1. Keresd a csapda-tippeket: idegenbeli/kupameccs sima 1X2-k magas döntetlen-veszéllyel, kulcsjátékos-sérülések, rotáció, vagy gyenge historikus találati arányú piactípusok.
2. Vegyed szigorúan figyelembe a saját múltbeli statisztikákat!

${feedbackBlock ? `${feedbackBlock}\n` : ''}
JELÖLT TIPPEK (${candidateTips.length} db):
${JSON.stringify(auditPayload, null, 2)}

Válaszolj KIZÁRÓLAG érvényes JSON formátumban:
{
  "keepEventIds": ["eventId1", "eventId2"],
  "droppedTips": [
    { "eventId": "kidobott_eventId", "eventName": "Meccs neve", "reason": "1 rövid mondat, miért ez volt a gyenge láncszem" }
  ],
  "finalTicketVerdict": "2 mondatos összefoglaló a megszűrt, végleges ${tipCount} kötéses szelvényről."
}`;

      try {
        const criticRes = await callGeminiWithSearch({ apiKey, prompt: criticPrompt, precollectedSources: [] });
        const criticData = criticRes?.data || {};
        const keepIds = Array.isArray(criticData.keepEventIds) ? criticData.keepEventIds.map(String) : [];
        const kept = [];
        const keptSet = new Set();

        for (const kid of keepIds) {
          const match = candidateTips.find(t => String(t.eventId) === kid);
          if (match && !keptSet.has(kid)) {
            keptSet.add(kid);
            kept.push(match);
          }
          if (kept.length >= tipCount) break;
        }

        // Ha a kritikus kevesebb ID-t adott vissza, a legalacsonyabb kockázatú maradékból kiegészítjük
        if (kept.length < tipCount) {
          const remaining = candidateTips
            .filter(t => !keptSet.has(String(t.eventId)))
            .sort((a, b) => (a.riskScore - b.riskScore) || ((b.historicalAccuracy?.winRate || 50) - (a.historicalAccuracy?.winRate || 50)));
          for (const r of remaining) {
            keptSet.add(String(r.eventId));
            kept.push(r);
            if (kept.length >= tipCount) break;
          }
        }

        finalTips = kept;
        if (criticData.finalTicketVerdict) finalVerdict = criticData.finalTicketVerdict;

        const droppedFromCritic = Array.isArray(criticData.droppedTips) ? criticData.droppedTips : [];
        const actualDropped = candidateTips
          .filter(t => !keptSet.has(String(t.eventId)))
          .map(t => {
            const cInfo = droppedFromCritic.find(d => String(d.eventId) === String(t.eventId) || d.eventName === t.eventName);
            return {
              eventName: t.eventName,
              marketName: t.marketName,
              outcomeName: t.outcomeName,
              odds: t.odds,
              reason: cInfo?.reason || t.riskExplanation || 'Magasabb relatív kockázat a többi jelölthöz képest.'
            };
          });

        riskGateSummary = {
          evaluatedCount: candidateTips.length,
          keptCount: finalTips.length,
          droppedTips: actualDropped
        };
      } catch (criticErr) {
        console.warn('Ördög Ügyvédje szűrő fallback:', criticErr.message);
        const sorted = [...candidateTips].sort((a, b) =>
          (a.riskScore - b.riskScore) ||
          ((b.historicalAccuracy?.winRate || 55) - (a.historicalAccuracy?.winRate || 55)) ||
          (b.estimatedProbability - a.estimatedProbability)
        );
        finalTips = sorted.slice(0, tipCount);
        const dropped = sorted.slice(tipCount).map(t => ({
          eventName: t.eventName,
          marketName: t.marketName,
          outcomeName: t.outcomeName,
          odds: t.odds,
          reason: `Kockázati pontszám (${t.riskScore}/10) alapján kiszűrve.`
        }));
        riskGateSummary = {
          evaluatedCount: candidateTips.length,
          keptCount: finalTips.length,
          droppedTips: dropped
        };
      }
    }

    const summary = computeBuilderTicketSummary(finalTips, finalVerdict);

    res.json({
      ok: true,
      tips: finalTips,
      summary,
      riskGateSummary,
      availableMatchesCount: validEvents.length,
      totalTimeframeMatches: candidateEvents.length,
      remainingToday
    });
  } catch (err) {
    console.error('Builder generate hiba:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 9.3 EGYETLEN TIPP CSERÉJE A SZELVÉNYKÉSZÍTŐBEN
app.post('/api/builder/replace', async (req, res) => {
  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ ok: false, error: 'A szerveren nincs beállítva a GEMINI_API_KEY!' });
    }

    const sportIds = (Array.isArray(req.body.sportIds) ? req.body.sportIds : [1, 5, 16])
      .map(Number)
      .filter(id => ALLOWED_SPORT_IDS.has(id));
    const competitionKeys = Array.isArray(req.body.competitionKeys) ? req.body.competitionKeys.filter(Boolean) : [];
    const hours = parseBuilderTimeframeHours(req.body.timeframe);
    const timeframe = `${hours}h`;
    const minOdds = Math.max(1.01, Number(req.body.minOdds) || 1.30);
    const maxOdds = Math.max(minOdds, Number(req.body.maxOdds) || 2.00);
    const replaceItem = req.body.replaceItem || {};
    const currentItems = Array.isArray(req.body.currentItems) ? req.body.currentItems : [];
    const excludedEventIds = new Set(
      [
        ...(Array.isArray(req.body.excludedEventIds) ? req.body.excludedEventIds : []),
        ...currentItems.map(i => i?.eventId),
        replaceItem?.eventId
      ].filter(Boolean).map(String)
    );
    const excludedEventNames = new Set(
      [
        ...(Array.isArray(req.body.excludedEventNames) ? req.body.excludedEventNames : []),
        ...currentItems.map(i => i?.eventName),
        replaceItem?.eventName
      ].filter(Boolean).map(n => normalizeMatchLookupKey(n)).filter(Boolean)
    );

    const catalog = await fetchTippmixCatalog();
    const compKeySet = new Set(competitionKeys);

    let remainingCandidates = catalog.events.filter(ev => {
      if (!sportIds.includes(Number(ev.sportId))) return false;
      if (!isWithinBuilderTimeframe(ev.eventDate, timeframe)) return false;
      if (compKeySet.size > 0 && !compKeySet.has(getBuilderCompetitionKey(ev))) return false;
      if (excludedEventIds.has(String(ev.eventId))) return false;
      const evNameKey = normalizeMatchLookupKey(ev.eventName);
      if (evNameKey && excludedEventNames.has(evNameKey)) return false;
      return true;
    });

    if (remainingCandidates.length === 0) {
      return res.json({
        ok: false,
        code: 'NO_MORE_ALTERNATIVES',
        error: 'Nincs több szabad, még nem használt mérkőzés a kiválasztott szűrőkkel. Tágítsd a bajnokságokat vagy az időablakot!'
      });
    }

    remainingCandidates.sort((a, b) => {
      const pA = getCompetitionPrestigeScore(a.sportId, a.competitionGroupName, a.competitionName);
      const pB = getCompetitionPrestigeScore(b.sportId, b.competitionGroupName, b.competitionName);
      if (pB !== pA) return pB - pA;
      return new Date(a.eventDate).getTime() - new Date(b.eventDate).getTime();
    });

    const enriched = attachComboBuildingMarkets(
      await enrichCandidateEvents(remainingCandidates.slice(0, 6), minOdds, maxOdds, false, 12),
      maxOdds
    );
    const validEvents = enriched.filter(ev =>
      (Array.isArray(ev.availableTargetMarkets) && ev.availableTargetMarkets.length > 0) ||
      (Array.isArray(ev.comboBuildingMarkets) && ev.comboBuildingMarkets.length >= 2)
    );

    if (validEvents.length === 0) {
      return res.json({
        ok: false,
        code: 'NO_MORE_ALTERNATIVES',
        error: `A fennmaradó szabad meccsek között nem találtunk piacot a ${minOdds.toFixed(2)} – ${maxOdds.toFixed(2)} odds sávban.`
      });
    }

    const topPool = validEvents.slice(0, 4);
    let researchText = '';
    let webSources = [];
    try {
      const resData = await gatherWebResearchForMatches(topPool);
      researchText = resData.researchText || '';
      webSources = resData.webSources || [];
    } catch (rErr) {
      console.warn('Builder replace research figyelmeztetés:', rErr.message);
    }

    const eventsPayload = topPool.map(ev => ({
      eventId: String(ev.eventId),
      sportId: ev.sportId,
      sportName: ev.sportName,
      competition: ev.competitionGroupName ? `${ev.competitionGroupName} - ${ev.competitionName}` : ev.competitionName,
      eventName: ev.eventName,
      eventDate: ev.eventDate,
      availableMarkets: (ev.availableTargetMarkets || []).slice(0, 12).map(m => ({
        marketName: m.marketName,
        outcomeName: m.outcomeName,
        odds: m.odds
      })),
      comboBuildingMarkets: (ev.comboBuildingMarkets || []).slice(0, 10).map(m => ({
        marketName: m.marketName,
        outcomeName: m.outcomeName,
        odds: m.odds
      }))
    }));

    const feedbackBlock = buildAiFeedbackSummaryForBuilder();
    const prompt = `Te egy profi sportfogadási szelvénykészítő AI vagy (SmartTippmixPro).
A felhasználó lecseréli az alábbi tippet egy ÚJ, megbízhatóbb alternatívára:
LECSERÉLENDŐ TIPP: ${replaceItem.eventName || ''} | ${replaceItem.marketName || ''} -> ${replaceItem.outcomeName || ''} (${replaceItem.odds || ''}x)

FELADAT:
Válassz ki PONTOSAN 1 darab új tippet az alábbi szabad mérkőzések közül, amelynek oddsa ${minOdds.toFixed(2)} és ${maxOdds.toFixed(2)} között van, a lehető legjobb biztonság/érték aránnyal!
- Használhatsz sima 1-piacos tippet ("availableMarkets") VAGY meccsen belüli Fogadáskészítő kombit ("isBetBuilder": true, 2 összeegyeztethető piac a "comboBuildingMarkets"-ből a "subSelections" tömbben), ha úgy jobb/biztonságosabb az odds a megadott sávban. Ez is 1 tippnek számít!

${feedbackBlock ? `${feedbackBlock}\n` : ''}
FRISS HÁTTÉRKUTATÁS:
${researchText || 'Nincs extra háttéradat.'}

SZABAD MÉRKŐZÉSEK:
${JSON.stringify(eventsPayload, null, 2)}

Válaszolj KIZÁRÓLAG érvényes JSON formátumban:
{
  "replacementTip": {
    "eventId": "pontos eventId string",
    "sportId": 1,
    "sportName": "Labdarúgás (Foci)",
    "competitionName": "Bajnokság neve",
    "eventName": "Hazai - Vendég",
    "eventDate": "ISO dátum",
    "isBetBuilder": false,
    "marketName": "Pontos piac neve (vagy 'Fogadáskészítő (Kombi)')",
    "outcomeName": "Pontos kimenetel neve",
    "subSelections": [],
    "odds": 1.55,
    "estimatedProbability": 72,
    "riskScore": 3,
    "riskLevel": "Alacsony",
    "reasoning": "Részletes magyar szakmai indoklás...",
    "riskExplanation": "Mi lehet a fő kockázat vagy buktató...",
    "keyFactors": ["Kulcstényező 1", "Kulcstényező 2"]
  }
}`;

    let newTip = null;
    try {
      const aiRes = await callGeminiWithSearch({ apiKey, prompt, precollectedSources: webSources });
      const parsed = aiRes?.data || {};
      if (parsed?.replacementTip) {
        newTip = validateAndSnapBuilderTip(parsed.replacementTip, topPool, minOdds, maxOdds);
      }
    } catch (aiErr) {
      console.warn('Builder replace AI fallback:', aiErr.message);
    }

    const isInvalidOrDuplicate = !newTip
      || excludedEventIds.has(String(newTip.eventId || ''))
      || excludedEventNames.has(normalizeMatchLookupKey(newTip.eventName || ''));

    if (isInvalidOrDuplicate) {
      const fbEv = topPool.find(e => Array.isArray(e.availableTargetMarkets) && e.availableTargetMarkets.some(m => m.odds >= minOdds && m.odds <= maxOdds))
        || topPool.find(e => Array.isArray(e.availableTargetMarkets) && e.availableTargetMarkets.length > 0)
        || topPool[0];
      const fbM = (fbEv.availableTargetMarkets || []).find(m => m.odds >= minOdds && m.odds <= maxOdds)
        || (fbEv.availableTargetMarkets && fbEv.availableTargetMarkets[0])
        || (fbEv.comboBuildingMarkets && fbEv.comboBuildingMarkets[0]);
      const implied = Math.max(25, Math.min(85, Math.round((1 / Number(fbM.odds)) * 96)));
      const rScore = fbM.odds <= 1.45 ? 3 : (fbM.odds <= 1.85 ? 5 : 7);
      newTip = {
        eventId: String(fbEv.eventId),
        sportId: fbEv.sportId,
        sportName: fbEv.sportName,
        competitionName: fbEv.competitionGroupName ? `${fbEv.competitionGroupName} - ${fbEv.competitionName}` : fbEv.competitionName,
        eventName: fbEv.eventName,
        eventDate: fbEv.eventDate,
        isBetBuilder: false,
        subSelections: [],
        marketName: fbM.marketName,
        outcomeName: fbM.outcomeName,
        odds: Number(Number(fbM.odds).toFixed(2)),
        estimatedProbability: implied,
        riskScore: rScore,
        riskLevel: rScore <= 3 ? 'Alacsony' : (rScore <= 6 ? 'Közepes' : 'Magas'),
        reasoning: 'Alternatív TippmixPro választás a megadott odds sávon belül.',
        riskExplanation: 'Ellenőrizd a kezdőcsapatokat és a friss sérülésjelentéseket.',
        keyFactors: [`TippmixPro odds: ${Number(fbM.odds).toFixed(2)}`]
      };
    }

    const enrichedArr = attachHistoricalAccuracyToTips([newTip]);
    res.json({
      ok: true,
      replacementTip: enrichedArr[0],
      remainingAlternativesCount: Math.max(0, validEvents.length - 1)
    });
  } catch (err) {
    console.error('Builder replace hiba:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 9.4 SZELVÉNY MENTÉSE & STATISZTIKA
app.post('/api/builder/save', async (req, res) => {
  try {
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (items.length === 0) {
      return res.status(400).json({ ok: false, error: 'Nincs menthető tipp a szelvényen!' });
    }
    const summary = computeBuilderTicketSummary(items, req.body.summary?.ticketVerdict || '');
    const saved = await recordBuilderTicket({
      items,
      summary,
      settings: req.body.settings || {}
    });
    res.json({
      ok: true,
      ticket: saved,
      builderStats: getBuilderTicketStats()
    });
  } catch (err) {
    console.error('Builder save hiba:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/builder/stats', async (req, res) => {
  try {
    if (req.query.refresh === '1') {
      await evaluatePendingTickets().catch(() => {});
    }
    res.json(getBuilderTicketStats());
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`✅ SmartTippmixPro AI Szerver fut: http://0.0.0.0:${PORT}`);
  console.log(`⚽ Fókusz sportágak: Labdarúgás, Tenisz, NFL`);

  // Tracker inicializálás és háttérellenőrzés indítása
  initTracker().catch(err => console.warn('⚠️ initTracker hiba:', err.message));
  setInterval(() => {
    evaluatePendingTips(fetchEventDetails, callGeminiWithSearch).catch(() => {});
  }, 10 * 60 * 1000);

  // Óránkénti intelligens katalógus frissítés (hogy a gördülő 24 órás ablak mindig friss legyen)
  setInterval(() => {
    fetchTippmixCatalog(true).catch(err => console.warn('⚠️ Óránkénti katalógus frissítési hiba:', err.message));
  }, 60 * 60 * 1000);
});
