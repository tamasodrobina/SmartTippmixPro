// ============================================================================
// SmartTippmixPro - Szelvénykészítő (Ticket Builder) Modul
// ============================================================================

import { state, dom } from './state.js';
import { escapeHtml, formatHungarianDate, getSportIcon, parseJsonResponse, renderTipHistoricalBadgeHtml } from './utils.js';

const SPORT_LABELS = {
  '1': '⚽ Foci',
  '5': '🎾 Tenisz',
  '16': '🏈 NFL'
};

let competitionsLoadedOnce = false;
let isGenerating = false;

function getSelectedMatchesCount() {
  if (!Array.isArray(state.builderCompetitions) || state.builderCompetitions.length === 0) return 0;
  let sum = 0;
  for (const c of state.builderCompetitions) {
    if (state.builderSelectedCompKeys.has(c.key)) {
      sum += Number(c.matchingMatches) || 0;
    }
  }
  return sum;
}

function computeSlipSignature(tips = []) {
  return tips.map(t => `${t.eventId}|${t.marketName}|${t.outcomeName}|${t.odds}`).join('||');
}

function computeSummaryFromTips(tips = [], verdict = '') {
  const combinedOdds = tips.length > 0
    ? Number(tips.reduce((acc, t) => acc * (Number(t.odds) || 1), 1).toFixed(2))
    : 1.00;
  const combinedProbability = tips.length > 0
    ? Number(Math.max(0.5, Math.min(95, tips.reduce((acc, t) => acc * ((Number(t.estimatedProbability) || 60) / 100), 1) * 100)).toFixed(1))
    : 0;
  const avgRiskScore = tips.length > 0
    ? Number((tips.reduce((acc, t) => acc + (Number(t.riskScore) || 5), 0) / tips.length).toFixed(1))
    : 5;
  const overallRiskLevel = avgRiskScore <= 3.5 ? 'Alacsony' : (avgRiskScore <= 6.5 ? 'Közepes' : 'Magas');
  return {
    totalTips: tips.length,
    combinedOdds,
    combinedProbability,
    avgRiskScore,
    overallRiskLevel,
    ticketVerdict: verdict || `${tips.length} kötéses AI szelvény (${combinedOdds.toFixed(2)}x eredő odds, átlagos kockázat: ${avgRiskScore}/10).`
  };
}

function updateTodayOptionLabel() {
  if (!dom.builderTimeframeTodayOpt) return;
  if (state.builderRemainingToday?.label) {
    dom.builderTimeframeTodayOpt.textContent = state.builderRemainingToday.label;
    return;
  }
  // Helyi becslés Budapest idő szerint, mielőtt a szerver válaszol
  try {
    const now = new Date();
    const fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Budapest',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });
    const parts = fmt.formatToParts(now);
    const h = Number(parts.find(p => p.type === 'hour')?.value || 0);
    const m = Number(parts.find(p => p.type === 'minute')?.value || 0);
    const remMin = Math.max(0, 24 * 60 - (h * 60 + m));
    const remH = Math.floor(remMin / 60);
    dom.builderTimeframeTodayOpt.textContent = remH >= 1
      ? `Mai nap (még ${remH} óra)`
      : `Mai nap (még ${remMin} perc)`;
  } catch (_) {
    dom.builderTimeframeTodayOpt.textContent = 'Mai nap';
  }
}

function updateSportDropdownLabel() {
  if (!dom.builderSportDropdownLabel) return;
  const selected = Array.from(state.builderSelectedSports);
  if (selected.length === 0) {
    dom.builderSportDropdownLabel.textContent = 'Válassz sportágat (Foci, Tenisz, NFL)...';
    dom.builderSportDropdownLabel.classList.add('text-slate-400');
    dom.builderSportDropdownLabel.classList.remove('text-white');
  } else {
    dom.builderSportDropdownLabel.textContent = selected.map(id => SPORT_LABELS[id] || id).join(', ');
    dom.builderSportDropdownLabel.classList.remove('text-slate-400');
    dom.builderSportDropdownLabel.classList.add('text-white');
  }
}

function updateAvailableMatchesBadge() {
  if (!dom.builderAvailableMatchesBadge) return;
  if (state.builderSelectedSports.size === 0) {
    dom.builderAvailableMatchesBadge.className = 'px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs font-bold text-slate-400';
    dom.builderAvailableMatchesBadge.textContent = 'Válassz sportágat a kínálathoz';
    return;
  }
  const count = getSelectedMatchesCount();
  const tfText = state.builderTimeframe === 'today'
    ? (state.builderRemainingToday?.label || 'Mai nap')
    : (state.builderTimeframe === '24h' ? 'Következő 24 óra' : (state.builderTimeframe === '48h' ? 'Következő 48 óra' : 'Teljes kínálat'));

  if (count > 0) {
    dom.builderAvailableMatchesBadge.className = 'px-3 py-1.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-xs font-bold text-emerald-300';
    dom.builderAvailableMatchesBadge.textContent = `📅 ${count} elérhető meccs (${tfText})`;
  } else {
    dom.builderAvailableMatchesBadge.className = 'px-3 py-1.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs font-bold text-amber-300';
    dom.builderAvailableMatchesBadge.textContent = `⚠️ 0 meccs (${tfText})`;
  }
}

function updateCompDropdownLabelAndMasterCb() {
  const total = state.builderCompetitions.length;
  const selected = state.builderSelectedCompKeys.size;

  if (dom.builderSelectAllCompCb) {
    dom.builderSelectAllCompCb.checked = total > 0 && selected === total;
    dom.builderSelectAllCompCb.indeterminate = selected > 0 && selected < total;
  }

  if (dom.builderCompSelectedCount) {
    dom.builderCompSelectedCount.textContent = total > 0 ? `${selected} / ${total} kijelölve` : '0 sorozat';
  }

  if (dom.builderCompDropdownLabel) {
    if (total === 0) {
      dom.builderCompDropdownLabel.textContent = 'Nincs elérhető sorozat ebben az időablakban';
    } else if (selected === 0) {
      dom.builderCompDropdownLabel.textContent = 'Nincs kijelölt bajnokság';
    } else if (selected === total) {
      dom.builderCompDropdownLabel.textContent = `Összes kijelölve (${total} sorozat)`;
    } else if (selected === 1) {
      const onlyKey = Array.from(state.builderSelectedCompKeys)[0];
      const found = state.builderCompetitions.find(c => c.key === onlyKey);
      dom.builderCompDropdownLabel.textContent = found ? found.displayName : '1 sorozat kijelölve';
    } else {
      dom.builderCompDropdownLabel.textContent = `${selected} sorozat kijelölve`;
    }
  }

  updateAvailableMatchesBadge();
}

function renderCompetitionList() {
  if (!dom.builderCompListContainer) return;

  const multiSport = state.builderSelectedSports.size > 1;
  if (dom.builderCompSearchWrapper) {
    dom.builderCompSearchWrapper.classList.toggle('hidden', !multiSport);
    if (!multiSport && dom.builderCompSearchInput) {
      dom.builderCompSearchInput.value = '';
    }
  }

  const query = multiSport && dom.builderCompSearchInput
    ? dom.builderCompSearchInput.value.trim().toLowerCase()
    : '';

  const filtered = state.builderCompetitions.filter(c => {
    if (!query) return true;
    return (c.displayName || '').toLowerCase().includes(query)
      || (c.sportName || '').toLowerCase().includes(query);
  });

  if (filtered.length === 0) {
    dom.builderCompListContainer.innerHTML = `
      <div class="text-xs text-slate-400 px-3 py-4 text-center">
        Nincs a szűrésnek megfelelő aktív sorozat ebben az időablakban.
      </div>
    `;
    return;
  }

  let html = '';
  if (multiSport) {
    const sportOrder = [1, 5, 16];
    for (const sId of sportOrder) {
      const group = filtered.filter(c => Number(c.sportId) === sId);
      if (group.length === 0) continue;
      html += `
        <div class="px-2 pt-2 pb-1 text-[10px] font-black uppercase tracking-wider text-cyan-400 border-b border-slate-800/80">
          ${SPORT_LABELS[String(sId)] || sId} (${group.length} sorozat)
        </div>
      `;
      for (const c of group) {
        const checked = state.builderSelectedCompKeys.has(c.key) ? 'checked' : '';
        html += `
          <label class="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg hover:bg-slate-800 cursor-pointer text-xs text-slate-200">
            <span class="flex items-center gap-2 min-w-0">
              <input type="checkbox" class="builder-comp-cb w-3.5 h-3.5 rounded accent-emerald-500 shrink-0" value="${escapeHtml(c.key)}" ${checked}>
              <span class="truncate">${escapeHtml(c.displayName)}</span>
            </span>
            <span class="shrink-0 px-1.5 py-0.5 rounded bg-slate-800 text-[10px] font-bold text-emerald-400">${c.matchingMatches}</span>
          </label>
        `;
      }
    }
  } else {
    for (const c of filtered) {
      const checked = state.builderSelectedCompKeys.has(c.key) ? 'checked' : '';
      html += `
        <label class="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg hover:bg-slate-800 cursor-pointer text-xs text-slate-200">
          <span class="flex items-center gap-2 min-w-0">
            <input type="checkbox" class="builder-comp-cb w-3.5 h-3.5 rounded accent-emerald-500 shrink-0" value="${escapeHtml(c.key)}" ${checked}>
            <span class="truncate">${escapeHtml(c.displayName)}</span>
          </span>
          <span class="shrink-0 px-1.5 py-0.5 rounded bg-slate-800 text-[10px] font-bold text-emerald-400">${c.matchingMatches} meccs</span>
        </label>
      `;
    }
  }

  dom.builderCompListContainer.innerHTML = html;

  dom.builderCompListContainer.querySelectorAll('.builder-comp-cb').forEach(cb => {
    cb.addEventListener('change', () => {
      if (cb.checked) {
        state.builderSelectedCompKeys.add(cb.value);
      } else {
        state.builderSelectedCompKeys.delete(cb.value);
      }
      updateCompDropdownLabelAndMasterCb();
    });
  });
}

async function fetchBuilderCompetitions() {
  const selectedSports = Array.from(state.builderSelectedSports);
  if (selectedSports.length === 0) {
    state.builderCompetitions = [];
    state.builderSelectedCompKeys.clear();
    if (dom.builderCompetitionWrapper) dom.builderCompetitionWrapper.classList.add('hidden');
    updateAvailableMatchesBadge();
    return;
  }

  if (dom.builderCompetitionWrapper) dom.builderCompetitionWrapper.classList.remove('hidden');
  if (dom.builderCompDropdownLabel) dom.builderCompDropdownLabel.textContent = 'Bajnokságok betöltése...';

  try {
    const url = `/api/builder/competitions?sports=${encodeURIComponent(selectedSports.join(','))}&timeframe=${encodeURIComponent(state.builderTimeframe)}`;
    const res = await fetch(url);
    const data = await parseJsonResponse(res);
    if (!data.ok) throw new Error(data.error || 'Nem sikerült betölteni a bajnokságokat.');

    state.builderRemainingToday = data.remainingToday || null;
    updateTodayOptionLabel();

    state.builderCompetitions = Array.isArray(data.competitions) ? data.competitions : [];
    // Alapértelmezetten mindent kijelölünk, amikor frissül a lista
    state.builderSelectedCompKeys = new Set(state.builderCompetitions.map(c => c.key));
    competitionsLoadedOnce = true;

    renderCompetitionList();
    updateCompDropdownLabelAndMasterCb();
  } catch (err) {
    console.error('Builder competitions betöltési hiba:', err);
    if (dom.builderCompDropdownLabel) dom.builderCompDropdownLabel.textContent = 'Hiba a betöltéskor';
  }
}

// ============================================================================
// POPUP FIGYELMEZTETÉS (TÚL MAGAS TIPPSZÁM)
// ============================================================================

function closeBuilderAlertModal() {
  if (dom.builderAlertModal) dom.builderAlertModal.classList.add('hidden');
}

function showBuilderAlertModal({ title, message, availableMatches = 0, allowTimeframeSwitch = true }) {
  if (!dom.builderAlertModal) {
    alert(message);
    return;
  }
  if (dom.builderAlertTitle) dom.builderAlertTitle.textContent = title || 'Nincs ennyi meccs a kínálatban';
  if (dom.builderAlertMessage) dom.builderAlertMessage.textContent = message;

  if (dom.builderAlertActions) {
    let btnsHtml = '';
    if (availableMatches > 0) {
      btnsHtml += `
        <button type="button" id="builderAlertSetMaxBtn"
          class="h-9 px-3.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-black text-xs transition cursor-pointer">
          Beállítás ${availableMatches} tippre
        </button>
      `;
    }
    if (allowTimeframeSwitch && state.builderTimeframe === 'today') {
      btnsHtml += `
        <button type="button" id="builderAlertSwitch24hBtn"
          class="h-9 px-3.5 rounded-xl bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-300 font-bold text-xs transition cursor-pointer">
          Váltás 24 órára
        </button>
        <button type="button" id="builderAlertSwitch48hBtn"
          class="h-9 px-3.5 rounded-xl bg-indigo-500/20 hover:bg-indigo-500/30 border border-indigo-500/40 text-indigo-300 font-bold text-xs transition cursor-pointer">
          Váltás 48 órára
        </button>
      `;
    }
    btnsHtml += `
      <button type="button" id="builderAlertOkBtn"
        class="h-9 px-3.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-bold text-xs transition cursor-pointer">
        Rendben
      </button>
    `;
    dom.builderAlertActions.innerHTML = btnsHtml;

    const setMaxBtn = document.getElementById('builderAlertSetMaxBtn');
    if (setMaxBtn) {
      setMaxBtn.addEventListener('click', () => {
        if (dom.builderTipCountInput) dom.builderTipCountInput.value = String(availableMatches);
        closeBuilderAlertModal();
      });
    }
    const switch24Btn = document.getElementById('builderAlertSwitch24hBtn');
    if (switch24Btn) {
      switch24Btn.addEventListener('click', async () => {
        state.builderTimeframe = '24h';
        if (dom.builderTimeframeSelect) dom.builderTimeframeSelect.value = '24h';
        closeBuilderAlertModal();
        await fetchBuilderCompetitions();
      });
    }
    const switch48Btn = document.getElementById('builderAlertSwitch48hBtn');
    if (switch48Btn) {
      switch48Btn.addEventListener('click', async () => {
        state.builderTimeframe = '48h';
        if (dom.builderTimeframeSelect) dom.builderTimeframeSelect.value = '48h';
        closeBuilderAlertModal();
        await fetchBuilderCompetitions();
      });
    }
    const okBtn = document.getElementById('builderAlertOkBtn');
    if (okBtn) okBtn.addEventListener('click', closeBuilderAlertModal);
  }

  dom.builderAlertModal.classList.remove('hidden');
}

function validateTipCountAgainstAvailable(showPopup = true) {
  if (state.builderSelectedSports.size === 0 || !competitionsLoadedOnce) return true;
  const requested = parseInt(dom.builderTipCountInput?.value, 10) || 1;
  const available = getSelectedMatchesCount();

  if (requested > available) {
    if (showPopup) {
      const tfLabel = state.builderTimeframe === 'today'
        ? (state.builderRemainingToday?.label || 'a mai napra')
        : (state.builderTimeframe === '24h' ? 'a következő 24 órára' : (state.builderTimeframe === '48h' ? 'a következő 48 órára' : 'a teljes kínálatban'));
      showBuilderAlertModal({
        title: 'Nincs ennyi meccs a kínálatban',
        message: available === 0
          ? `A kiválasztott sportágakban és bajnokságokban jelenleg nincs elérhető mérkőzés (${tfLabel}). Válassz hosszabb időablakot vagy több bajnokságot!`
          : `Jelenleg csak ${available} elérhető mérkőzés van (${tfLabel}) a kijelölt bajnokságokban, így nem tudunk ${requested} különböző tippet rakni a szelvényre.`,
        availableMatches: available,
        allowTimeframeSwitch: true
      });
    }
    return false;
  }
  return true;
}

// ============================================================================
// GENERÁLT SZELVÉNY MEGJELENÍTÉS & TIPP CSERE
// ============================================================================

function getRiskBadgeClasses(score) {
  const s = Number(score) || 5;
  if (s <= 3) return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40';
  if (s <= 6) return 'bg-amber-500/15 text-amber-300 border-amber-500/40';
  return 'bg-rose-500/15 text-rose-300 border-rose-500/40';
}

function renderBuilderResults() {
  if (!dom.builderResultsSection || !dom.builderSummaryContainer || !dom.builderItemsContainer) return;
  const tips = state.builderGeneratedTips || [];
  if (tips.length === 0) {
    dom.builderResultsSection.classList.add('hidden');
    return;
  }

  state.builderSummary = computeSummaryFromTips(tips, state.builderSummary?.ticketVerdict || '');
  const s = state.builderSummary;
  const currentSig = computeSlipSignature(tips);
  const isSaved = state.builderLastSavedSignature === currentSig;

  dom.builderResultsSection.classList.remove('hidden');
  if (dom.builderItemsCountBadge) {
    dom.builderItemsCountBadge.textContent = `${tips.length} tipp a szelvényen`;
  }

  dom.builderSummaryContainer.innerHTML = `
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h3 class="text-sm sm:text-base font-black text-white flex items-center gap-2">
          <span>🎫</span>
          <span>Szelvény Összesítő</span>
        </h3>
        <p class="text-xs text-slate-300 mt-1">${escapeHtml(s.ticketVerdict)}</p>
      </div>
      <div class="flex items-center gap-2">
        <button type="button" id="builderSaveTicketBtn" ${isSaved ? 'disabled' : ''}
          class="h-10 px-4 rounded-xl font-black text-xs uppercase tracking-wider flex items-center gap-2 transition cursor-pointer ${
            isSaved
              ? 'bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 cursor-default'
              : 'bg-emerald-500 hover:bg-emerald-400 text-slate-950 shadow-lg shadow-emerald-500/20'
          }">
          <span>${isSaved ? '✅' : '💾'}</span>
          <span>${isSaved ? 'Elmentve követésre' : 'Szelvény mentése'}</span>
        </button>
      </div>
    </div>

    <div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
      <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800">
        <div class="text-[10px] font-bold uppercase text-slate-400">Eredő Odds</div>
        <div class="text-xl sm:text-2xl font-black text-emerald-400 mt-0.5">${Number(s.combinedOdds).toFixed(2)}x</div>
      </div>
      <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800">
        <div class="text-[10px] font-bold uppercase text-slate-400">Kötések száma</div>
        <div class="text-xl sm:text-2xl font-black text-white mt-0.5">${s.totalTips} db</div>
      </div>
      <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800">
        <div class="text-[10px] font-bold uppercase text-slate-400">Becsült Szelvény Esély</div>
        <div class="text-xl sm:text-2xl font-black text-cyan-400 mt-0.5">${s.combinedProbability}%</div>
      </div>
      <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800">
        <div class="text-[10px] font-bold uppercase text-slate-400">Átlagos Kockázat</div>
        <div class="text-xl sm:text-2xl font-black mt-0.5 ${s.avgRiskScore <= 3.5 ? 'text-emerald-400' : (s.avgRiskScore <= 6.5 ? 'text-amber-400' : 'text-rose-400')}">
          ${s.avgRiskScore}/10 <span class="text-xs font-bold">(${escapeHtml(s.overallRiskLevel)})</span>
        </div>
      </div>
    </div>
  `;

  const saveBtn = document.getElementById('builderSaveTicketBtn');
  if (saveBtn && !isSaved) {
    saveBtn.addEventListener('click', handleSaveBuilderTicket);
  }

  dom.builderItemsContainer.innerHTML = tips.map((tip, idx) => {
    const icon = getSportIcon(tip.sportId || 1);
    const dateText = tip.eventDate ? formatHungarianDate(tip.eventDate) : '';
    const riskCls = getRiskBadgeClasses(tip.riskScore);
    const histBadge = renderTipHistoricalBadgeHtml(tip);
    const factors = Array.isArray(tip.keyFactors) ? tip.keyFactors : [];

    return `
      <div class="glass-card rounded-2xl p-4 border border-slate-800 hover:border-cyan-500/30 transition space-y-3" data-builder-idx="${idx}">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="space-y-1 min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
              <span class="px-1.5 py-0.5 rounded bg-slate-800 text-white font-black">#${idx + 1}</span>
              <span>${icon}</span>
              <span class="font-semibold text-slate-300">${escapeHtml(tip.competitionName || tip.sportName || '')}</span>
              ${histBadge}
              ${dateText ? `<span class="text-slate-500">• ${escapeHtml(dateText)}</span>` : ''}
            </div>
            <h4 class="text-sm sm:text-base font-black text-white">${escapeHtml(tip.eventName || '')}</h4>
            <div class="flex flex-wrap items-center gap-2 pt-0.5">
              <span class="px-2.5 py-1 rounded-lg bg-cyan-500/15 border border-cyan-500/30 text-xs font-black text-cyan-300">
                ${escapeHtml(tip.marketName || '')}: <span class="text-white">${escapeHtml(tip.outcomeName || '')}</span>
              </span>
              <span class="px-2.5 py-1 rounded-lg bg-emerald-500/20 border border-emerald-500/40 text-xs font-black text-emerald-300">
                ${Number(tip.odds).toFixed(2)}x
              </span>
              <span class="px-2 py-1 rounded-lg border text-[11px] font-bold ${riskCls}">
                Kockázat: ${tip.riskScore}/10 (${escapeHtml(tip.riskLevel)})
              </span>
              <span class="px-2 py-1 rounded-lg bg-slate-800 border border-slate-700 text-[11px] font-bold text-slate-300">
                Esély: ~${tip.estimatedProbability}%
              </span>
            </div>
          </div>

          <!-- SOR VÉGI CSERE GOMB -->
          <div class="shrink-0 flex items-center">
            <button type="button" class="builder-replace-btn h-9 px-3.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-amber-300 hover:text-amber-200 font-bold text-xs flex items-center gap-1.5 transition cursor-pointer"
              data-idx="${idx}">
              <span>🔄</span>
              <span>Csere</span>
            </button>
          </div>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-2 gap-2.5 pt-1">
          <div class="p-3 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-1">
            <div class="text-[10px] font-black uppercase tracking-wider text-emerald-400">✅ Miért ez a tipp?</div>
            <p class="text-xs text-slate-300 leading-relaxed">${escapeHtml(tip.reasoning || '')}</p>
          </div>
          <div class="p-3 rounded-xl bg-slate-950/60 border border-slate-800/80 space-y-1">
            <div class="text-[10px] font-black uppercase tracking-wider text-amber-400">⚠️ Kockázat / Buktató</div>
            <p class="text-xs text-slate-300 leading-relaxed">${escapeHtml(tip.riskExplanation || '')}</p>
          </div>
        </div>

        ${factors.length > 0 ? `
          <div class="flex flex-wrap gap-1.5">
            ${factors.map(f => `<span class="px-2 py-0.5 rounded-md bg-slate-800/80 border border-slate-700/70 text-[11px] text-slate-300">• ${escapeHtml(f)}</span>`).join('')}
          </div>
        ` : ''}
      </div>
    `;
  }).join('');

  dom.builderItemsContainer.querySelectorAll('.builder-replace-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const idx = parseInt(btn.dataset.idx, 10);
      if (!isNaN(idx)) handleReplaceSingleTip(idx, btn);
    });
  });
}

async function handleGenerateTicket() {
  if (isGenerating) return;
  if (dom.builderErrorSection) dom.builderErrorSection.classList.add('hidden');

  if (state.builderSelectedSports.size === 0) {
    showBuilderError('Kérlek válassz ki legalább egy sportágat (Foci, Tenisz vagy NFL)!');
    return;
  }
  if (state.builderSelectedCompKeys.size === 0) {
    showBuilderError('Kérlek jelölj ki legalább egy bajnokságot / sorozatot!');
    return;
  }

  const minOdds = Math.max(1.01, parseFloat(dom.builderMinOddsInput?.value) || 1.30);
  const maxOdds = Math.max(minOdds, parseFloat(dom.builderMaxOddsInput?.value) || 2.00);
  const tipCount = Math.max(1, Math.min(15, parseInt(dom.builderTipCountInput?.value, 10) || 4));

  if (!validateTipCountAgainstAvailable(true)) {
    return;
  }

  isGenerating = true;
  if (dom.builderGenerateBtn) dom.builderGenerateBtn.disabled = true;
  if (dom.builderLoadingSection) dom.builderLoadingSection.classList.remove('hidden');
  if (dom.builderResultsSection) dom.builderResultsSection.classList.add('hidden');

  try {
    const res = await fetch('/api/builder/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sportIds: Array.from(state.builderSelectedSports).map(Number),
        competitionKeys: Array.from(state.builderSelectedCompKeys),
        timeframe: state.builderTimeframe,
        minOdds,
        maxOdds,
        tipCount
      })
    });
    const data = await parseJsonResponse(res);

    if (!data.ok) {
      if (data.code === 'NOT_ENOUGH_MATCHES' || data.code === 'NOT_ENOUGH_MATCHES_IN_ODDS') {
        showBuilderAlertModal({
          title: 'Nincs ennyi megfelelő meccs a kínálatban',
          message: data.error,
          availableMatches: Number(data.availableMatches) || 0,
          allowTimeframeSwitch: true
        });
        return;
      }
      throw new Error(data.error || 'Ismeretlen hiba történt a szelvény generálásakor.');
    }

    state.builderGeneratedTips = Array.isArray(data.tips) ? data.tips : [];
    state.builderSummary = data.summary || null;
    state.builderExcludedEventIds = new Set(state.builderGeneratedTips.map(t => String(t.eventId)));
    state.builderLastSavedSignature = null;

    renderBuilderResults();
  } catch (err) {
    showBuilderError(err.message || 'Hiba történt a szelvény generálásakor.');
  } finally {
    isGenerating = false;
    if (dom.builderGenerateBtn) dom.builderGenerateBtn.disabled = false;
    if (dom.builderLoadingSection) dom.builderLoadingSection.classList.add('hidden');
  }
}

async function handleReplaceSingleTip(index, btnEl) {
  const currentTips = state.builderGeneratedTips || [];
  const target = currentTips[index];
  if (!target) return;

  if (dom.builderErrorSection) dom.builderErrorSection.classList.add('hidden');
  const originalHtml = btnEl.innerHTML;
  btnEl.disabled = true;
  btnEl.innerHTML = `<span class="inline-block w-3.5 h-3.5 border-2 border-amber-300 border-t-transparent rounded-full animate-spin"></span><span>Csere...</span>`;

  try {
    const minOdds = Math.max(1.01, parseFloat(dom.builderMinOddsInput?.value) || 1.30);
    const maxOdds = Math.max(minOdds, parseFloat(dom.builderMaxOddsInput?.value) || 2.00);

    // Hozzáadjuk a lecserélt meccset a kizártakhoz, hogy ne jöjjön vissza
    if (target.eventId) state.builderExcludedEventIds.add(String(target.eventId));

    const res = await fetch('/api/builder/replace', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sportIds: Array.from(state.builderSelectedSports).map(Number),
        competitionKeys: Array.from(state.builderSelectedCompKeys),
        timeframe: state.builderTimeframe,
        minOdds,
        maxOdds,
        replaceItem: target,
        currentItems: currentTips,
        excludedEventIds: Array.from(state.builderExcludedEventIds)
      })
    });
    const data = await parseJsonResponse(res);

    if (!data.ok) {
      if (data.code === 'NO_MORE_ALTERNATIVES') {
        showBuilderAlertModal({
          title: 'Nincs több szabad mérkőzés',
          message: data.error,
          availableMatches: 0,
          allowTimeframeSwitch: true
        });
        return;
      }
      throw new Error(data.error || 'Nem sikerült lecserélni a tippet.');
    }

    if (data.replacementTip) {
      state.builderGeneratedTips[index] = data.replacementTip;
      if (data.replacementTip.eventId) {
        state.builderExcludedEventIds.add(String(data.replacementTip.eventId));
      }
      state.builderLastSavedSignature = null;
      // Újrakalkulálja az eredő oddsot, esélyt, kockázatot és újrarendereli a kártyákat
      renderBuilderResults();
    }
  } catch (err) {
    showBuilderError(err.message || 'Hiba a tipp cseréjekor.');
  } finally {
    if (btnEl && btnEl.isConnected) {
      btnEl.disabled = false;
      btnEl.innerHTML = originalHtml;
    }
  }
}

async function handleSaveBuilderTicket() {
  const tips = state.builderGeneratedTips || [];
  if (tips.length === 0) return;

  const saveBtn = document.getElementById('builderSaveTicketBtn');
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.innerHTML = `<span>⏳</span><span>Mentés...</span>`;
  }

  try {
    const res = await fetch('/api/builder/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: tips,
        summary: state.builderSummary,
        settings: {
          timeframe: state.builderTimeframe,
          minOdds: parseFloat(dom.builderMinOddsInput?.value) || 1.30,
          maxOdds: parseFloat(dom.builderMaxOddsInput?.value) || 2.00,
          sportIds: Array.from(state.builderSelectedSports).map(Number)
        }
      })
    });
    const data = await parseJsonResponse(res);
    if (!data.ok) throw new Error(data.error || 'Nem sikerült elmenteni a szelvényt.');

    state.builderLastSavedSignature = computeSlipSignature(tips);
    renderBuilderResults();
    if (data.builderStats) {
      renderBuilderStats(data.builderStats);
    }
  } catch (err) {
    showBuilderError(err.message || 'Mentési hiba.');
    renderBuilderResults();
  }
}

function showBuilderError(msg) {
  if (!dom.builderErrorSection || !dom.builderErrorText) return;
  dom.builderErrorText.textContent = msg;
  dom.builderErrorSection.classList.remove('hidden');
}

// ============================================================================
// MENTETT SZELVÉNYEK STATISZTIKA & NAPLÓ
// ============================================================================

export async function loadBuilderStats(forceRefresh = false) {
  try {
    const url = forceRefresh ? '/api/builder/stats?refresh=1' : '/api/builder/stats';
    const res = await fetch(url);
    const data = await parseJsonResponse(res);
    if (data.ok) {
      renderBuilderStats(data);
    }
  } catch (err) {
    console.warn('Builder stats hiba:', err);
  }
}

function renderBuilderStats(data) {
  if (!dom.builderStatsCardsContainer) return;
  const s = data.summary || {};
  const tickets = Array.isArray(data.tickets) ? data.tickets : [];

  dom.builderStatsCardsContainer.innerHTML = `
    <div class="p-3.5 rounded-xl bg-slate-950/75 border border-slate-800 space-y-1">
      <div class="text-[10px] font-black uppercase tracking-wider text-cyan-400">🎫 Teljes Szelvény Mérleg</div>
      <div class="flex items-baseline justify-between">
        <span class="text-2xl font-black text-white">${s.evaluatedTickets > 0 ? `${s.ticketWinRate}%` : '–'}</span>
        <span class="text-xs font-bold text-slate-400">${s.wonTickets || 0} nyert / ${s.lostTickets || 0} vesztett</span>
      </div>
      <div class="text-[11px] text-slate-400">Összes mentett: <strong class="text-white">${s.totalTickets || 0}</strong> • Függőben: <strong class="text-amber-300">${s.pendingTickets || 0}</strong></div>
    </div>

    <div class="p-3.5 rounded-xl bg-slate-950/75 border border-slate-800 space-y-1">
      <div class="text-[10px] font-black uppercase tracking-wider text-emerald-400">🎯 Egyes Tippek Találati Aránya</div>
      <div class="flex items-baseline justify-between">
        <span class="text-2xl font-black text-emerald-400">${s.evaluatedLegs > 0 ? `${s.legWinRate}%` : '–'}</span>
        <span class="text-xs font-bold text-slate-400">${s.wonLegs || 0} / ${s.evaluatedLegs || 0} kiértékelt</span>
      </div>
      <div class="text-[11px] text-slate-400">Összes kötés: <strong class="text-white">${s.totalLegs || 0}</strong> • Függőben: <strong class="text-amber-300">${s.pendingLegs || 0}</strong></div>
    </div>

    <div class="p-3.5 rounded-xl bg-slate-950/75 border border-slate-800 space-y-1">
      <div class="text-[10px] font-black uppercase tracking-wider text-amber-400">💰 Átlagos Nyertes Eredő Odds</div>
      <div class="flex items-baseline justify-between">
        <span class="text-2xl font-black text-amber-300">${s.avgWinningCombinedOdds > 0 ? `${Number(s.avgWinningCombinedOdds).toFixed(2)}x` : '–'}</span>
        <span class="text-xs font-bold text-slate-400">Automatikus kiértékelés</span>
      </div>
      <div class="text-[11px] text-slate-400">Hivatalos TippmixPro eredmények alapján</div>
    </div>
  `;

  if (dom.builderHistoryBtnLabel) {
    dom.builderHistoryBtnLabel.textContent = `Mentett szelvények (${tickets.length})`;
  }

  if (dom.builderHistoryLogPanel) {
    if (tickets.length === 0) {
      dom.builderHistoryLogPanel.innerHTML = `
        <div class="text-xs text-slate-400 text-center py-4">
          Még nincs elmentett szelvényed. Generálj egy szelvényt, és kattints a <strong>Szelvény mentése</strong> gombra!
        </div>
      `;
    } else {
      dom.builderHistoryLogPanel.innerHTML = tickets.map(t => {
        const statusBadge = t.ticketStatus === 'won'
          ? '<span class="px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 text-[10px] font-black">✅ NYERT</span>'
          : (t.ticketStatus === 'lost'
            ? '<span class="px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 text-[10px] font-black">❌ VESZTETT</span>'
            : '<span class="px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 text-[10px] font-black">⏳ FÜGGŐBEN</span>');

        const itemsHtml = (t.items || []).map(it => {
          const stIcon = (it.status === 'won' || it.won === true) ? '✅' : ((it.status === 'lost' || it.won === false) ? '❌' : '⏳');
          return `
            <div class="flex flex-wrap items-center justify-between gap-2 text-[11px] py-1 border-t border-slate-800/60">
              <span class="text-slate-200 font-semibold">${stIcon} ${escapeHtml(it.eventName)} — <span class="text-cyan-300">${escapeHtml(it.marketName)}: ${escapeHtml(it.outcomeName)}</span></span>
              <span class="text-emerald-400 font-bold">${Number(it.odds).toFixed(2)}x ${it.finalScore ? `<span class="text-slate-400">(${escapeHtml(it.finalScore)})</span>` : ''}</span>
            </div>
          `;
        }).join('');

        return `
          <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800 space-y-2">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex items-center gap-2">
                ${statusBadge}
                <span class="text-xs font-black text-white">${t.totalItemsCount} kötés • ${Number(t.combinedOdds).toFixed(2)}x eredő</span>
                <span class="text-[11px] text-slate-400">(${t.wonLegs || 0}✅ / ${t.lostLegs || 0}❌ / ${t.pendingLegs || 0}⏳)</span>
              </div>
              <span class="text-[10px] text-slate-500">${t.createdAt ? formatHungarianDate(t.createdAt) : ''}</span>
            </div>
            <div>${itemsHtml}</div>
          </div>
        `;
      }).join('');
    }
  }
}

// ============================================================================
// INICIALIZÁLÁS & ESEMÉNYKEZELŐK
// ============================================================================

export function onBuilderViewActivated() {
  updateTodayOptionLabel();
  loadBuilderStats(false);
}

export function initTicketBuilderControls() {
  updateTodayOptionLabel();

  // Sportág dropdown nyitás / zárás
  if (dom.builderSportDropdownBtn && dom.builderSportDropdownMenu) {
    dom.builderSportDropdownBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      dom.builderSportDropdownMenu.classList.toggle('hidden');
      if (dom.builderCompDropdownMenu) dom.builderCompDropdownMenu.classList.add('hidden');
    });
    dom.builderSportDropdownMenu.addEventListener('click', (e) => e.stopPropagation());
  }

  // Bajnokság dropdown nyitás / zárás
  if (dom.builderCompDropdownBtn && dom.builderCompDropdownMenu) {
    dom.builderCompDropdownBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      dom.builderCompDropdownMenu.classList.toggle('hidden');
      if (dom.builderSportDropdownMenu) dom.builderSportDropdownMenu.classList.add('hidden');
    });
    dom.builderCompDropdownMenu.addEventListener('click', (e) => e.stopPropagation());
  }

  // Kívülre kattintás bezárja a dropdownokat
  document.addEventListener('click', () => {
    if (dom.builderSportDropdownMenu) dom.builderSportDropdownMenu.classList.add('hidden');
    if (dom.builderCompDropdownMenu) dom.builderCompDropdownMenu.classList.add('hidden');
  });

  // Sportág checkboxok
  document.querySelectorAll('.builder-sport-cb').forEach(cb => {
    cb.addEventListener('change', async () => {
      if (cb.checked) {
        state.builderSelectedSports.add(cb.value);
      } else {
        state.builderSelectedSports.delete(cb.value);
      }
      updateSportDropdownLabel();
      await fetchBuilderCompetitions();
    });
  });

  // Mindent kijelöl / töröl checkbox
  if (dom.builderSelectAllCompCb) {
    dom.builderSelectAllCompCb.addEventListener('change', () => {
      if (dom.builderSelectAllCompCb.checked) {
        state.builderSelectedCompKeys = new Set(state.builderCompetitions.map(c => c.key));
      } else {
        state.builderSelectedCompKeys.clear();
      }
      renderCompetitionList();
      updateCompDropdownLabelAndMasterCb();
    });
  }

  // Bajnokság kereső (csak több sportágnál látszik)
  if (dom.builderCompSearchInput) {
    dom.builderCompSearchInput.addEventListener('input', () => {
      renderCompetitionList();
    });
  }

  // Időablak váltás
  if (dom.builderTimeframeSelect) {
    dom.builderTimeframeSelect.addEventListener('change', async () => {
      state.builderTimeframe = dom.builderTimeframeSelect.value;
      if (state.builderSelectedSports.size > 0) {
        await fetchBuilderCompetitions();
      }
    });
  }

  // Tippszám ellenőrzés változáskor (popup, ha többet ír be, mint amennyi meccs van)
  if (dom.builderTipCountInput) {
    dom.builderTipCountInput.addEventListener('change', () => {
      validateTipCountAgainstAvailable(true);
    });
  }

  // Generálás gomb
  if (dom.builderGenerateBtn) {
    dom.builderGenerateBtn.addEventListener('click', handleGenerateTicket);
  }

  // Popup bezárás
  if (dom.builderAlertCloseBtn) {
    dom.builderAlertCloseBtn.addEventListener('click', closeBuilderAlertModal);
  }
  if (dom.builderAlertModal) {
    dom.builderAlertModal.addEventListener('click', (e) => {
      if (e.target === dom.builderAlertModal) closeBuilderAlertModal();
    });
  }

  // Statisztika frissítés & napló lenyitás
  if (dom.refreshBuilderStatsBtn) {
    dom.refreshBuilderStatsBtn.addEventListener('click', async () => {
      dom.refreshBuilderStatsBtn.disabled = true;
      await loadBuilderStats(true);
      dom.refreshBuilderStatsBtn.disabled = false;
    });
  }
  if (dom.toggleBuilderHistoryBtn && dom.builderHistoryLogPanel) {
    dom.toggleBuilderHistoryBtn.addEventListener('click', () => {
      state.builderHistoryOpen = !state.builderHistoryOpen;
      dom.builderHistoryLogPanel.classList.toggle('hidden', !state.builderHistoryOpen);
      if (dom.builderHistoryChevron) {
        dom.builderHistoryChevron.textContent = state.builderHistoryOpen ? '▲' : '▼';
      }
    });
  }
}
