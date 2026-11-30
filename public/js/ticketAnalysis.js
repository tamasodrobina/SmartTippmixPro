// ============================================================================
// SmartTippmixPro - Szelvény Elemzés (Képfelismerés, Fogadáskészítő & Csere)
// ============================================================================

import { state, dom } from './state.js';
import { escapeHtml, formatHungarianDate, getSportIcon, getRiskVisuals, parseJsonResponse, renderTipHistoricalBadgeHtml } from './utils.js';

function compressImageToDataUrl(file, maxDimension = 1600, quality = 0.86) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        let width = img.width;
        let height = img.height;
        if (width > maxDimension || height > maxDimension) {
          if (width >= height) {
            height = Math.round((height * maxDimension) / width);
            width = maxDimension;
          } else {
            width = Math.round((width * maxDimension) / height);
            height = maxDimension;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        resolve({
          name: file.name || 'szelveny.jpg',
          mimeType: 'image/jpeg',
          data: dataUrl
        });
      };
      img.onerror = () => reject(new Error('Nem sikerült betölteni a képfájlt.'));
      img.src = e.target.result;
    };
    reader.onerror = () => reject(new Error('Hiba a fájl olvasásakor.'));
    reader.readAsDataURL(file);
  });
}

async function handleIncomingFiles(fileList) {
  const files = Array.from(fileList || []).filter(f => f && f.type && f.type.startsWith('image/'));
  if (files.length === 0) return;

  for (const file of files.slice(0, 4)) {
    try {
      const compressed = await compressImageToDataUrl(file);
      if (state.ticketImages.length < 4) {
        state.ticketImages.push(compressed);
      }
    } catch (err) {
      console.warn('Kép tömörítési hiba:', err);
    }
  }
  renderTicketImagePreviews();
}

function renderTicketImagePreviews() {
  const imgs = state.ticketImages || [];
  if (!dom.ticketPreviewWrapper || !dom.ticketImagesPreviewGrid) return;

  if (imgs.length === 0) {
    dom.ticketPreviewWrapper.classList.add('hidden');
    dom.ticketImagesPreviewGrid.innerHTML = '';
    if (dom.analyzeTicketBtn) dom.analyzeTicketBtn.disabled = true;
    return;
  }

  dom.ticketPreviewWrapper.classList.remove('hidden');
  if (dom.analyzeTicketBtn) dom.analyzeTicketBtn.disabled = false;
  if (dom.ticketImageCountBadge) {
    dom.ticketImageCountBadge.textContent = `${imgs.length} szelvénykép kiválasztva (max. 4)`;
  }

  dom.ticketImagesPreviewGrid.innerHTML = imgs.map((img, idx) => `
    <div class="relative group rounded-xl overflow-hidden border border-amber-500/40 bg-slate-950 shadow-md">
      <img src="${img.data}" alt="Szelvény #${idx + 1}" class="w-full h-36 sm:h-44 object-cover object-top" />
      <div class="absolute inset-x-0 bottom-0 bg-gradient-to-t from-slate-950 via-slate-950/80 to-transparent p-2 flex items-center justify-between">
        <span class="text-[11px] font-bold text-amber-300 truncate">#${idx + 1}. kép</span>
        <button type="button" data-remove-ticket-img="${idx}"
          class="w-6 h-6 rounded-lg bg-rose-600/90 hover:bg-rose-500 text-white text-xs font-black flex items-center justify-center transition cursor-pointer"
          title="Kép eltávolítása">
          ✕
        </button>
      </div>
    </div>
  `).join('');

  dom.ticketImagesPreviewGrid.querySelectorAll('[data-remove-ticket-img]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = Number(btn.getAttribute('data-remove-ticket-img'));
      state.ticketImages.splice(idx, 1);
      renderTicketImagePreviews();
    });
  });
}

export function initTicketAnalysisControls() {
  if (!dom.ticketDropZone) return;

  dom.ticketDropZone.addEventListener('click', () => {
    if (dom.ticketFileInput) dom.ticketFileInput.click();
  });

  if (dom.ticketFileInput) {
    dom.ticketFileInput.addEventListener('change', (e) => {
      handleIncomingFiles(e.target.files);
      dom.ticketFileInput.value = '';
    });
  }

  dom.ticketDropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dom.ticketDropZone.classList.add('border-amber-400', 'bg-slate-900');
  });

  dom.ticketDropZone.addEventListener('dragleave', () => {
    dom.ticketDropZone.classList.remove('border-amber-400', 'bg-slate-900');
  });

  dom.ticketDropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dom.ticketDropZone.classList.remove('border-amber-400', 'bg-slate-900');
    if (e.dataTransfer?.files?.length) {
      handleIncomingFiles(e.dataTransfer.files);
    }
  });

  // Ctrl+V vágólapról történő képbeillesztés
  window.addEventListener('paste', (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const pastedFiles = [];
    for (const item of items) {
      if (item.type && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) pastedFiles.push(file);
      }
    }
    if (pastedFiles.length > 0) {
      handleIncomingFiles(pastedFiles);
    }
  });

  if (dom.clearTicketImagesBtn) {
    dom.clearTicketImagesBtn.addEventListener('click', () => {
      state.ticketImages = [];
      renderTicketImagePreviews();
    });
  }

  if (dom.analyzeTicketBtn) {
    dom.analyzeTicketBtn.addEventListener('click', () => {
      runTicketAnalysis();
    });
  }

  if (dom.runTicketReplaceBtn) {
    dom.runTicketReplaceBtn.addEventListener('click', () => {
      runTicketReplacement();
    });
  }
}

export async function runTicketAnalysis() {
  if (!state.ticketImages || state.ticketImages.length === 0) return;

  dom.ticketErrorSection.classList.add('hidden');
  dom.ticketResultsSection.classList.add('hidden');
  dom.ticketReplacementResults.classList.add('hidden');
  dom.ticketLoadingSection.classList.remove('hidden');
  dom.analyzeTicketBtn.disabled = true;

  try {
    const res = await fetch('/api/analyze/ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        images: state.ticketImages.map(img => ({
          mimeType: img.mimeType,
          data: img.data
        }))
      })
    });

    const data = await parseJsonResponse(res);
    state.lastTicketAnalysis = data;

    renderTicketAnalysisResults(data);
    dom.ticketLoadingSection.classList.add('hidden');
    dom.ticketResultsSection.classList.remove('hidden');
    dom.ticketResultsSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    console.error('Szelvény elemzési hiba:', err);
    dom.ticketLoadingSection.classList.add('hidden');
    dom.ticketErrorText.textContent = err.message || 'Ismeretlen hiba történt a szelvény feldolgozásakor.';
    dom.ticketErrorSection.classList.remove('hidden');
  } finally {
    if (dom.analyzeTicketBtn) {
      dom.analyzeTicketBtn.disabled = state.ticketImages.length === 0;
    }
  }
}

function renderTicketAnalysisResults(data) {
  const items = Array.isArray(data.analyzedItems) ? data.analyzedItems : [];
  const summary = data.ticketSummary || {};

  if (dom.ticketItemsCountBadge) {
    const bbCount = items.filter(i => i.isBetBuilder).length;
    dom.ticketItemsCountBadge.textContent = `${items.length} mérkőzés / tétel${bbCount > 0 ? ` (${bbCount} Fogadáskészítő)` : ''}`;
  }

  // Beállítjuk a cserélendő tippek számának maximumát és alapértelmezett értékét (a magas kockázatú tételek száma, de min. 1)
  if (dom.ticketReplaceCountInput) {
    dom.ticketReplaceCountInput.max = String(Math.max(1, items.length));
    const highRiskCount = items.filter(i => (Number(i.riskAssessment?.score) || 5) >= 7).length;
    const defaultReplace = highRiskCount > 0 ? Math.min(items.length, highRiskCount) : Math.min(items.length, 1);
    dom.ticketReplaceCountInput.value = String(defaultReplace);
  }

  // 1. Mérkőzésenkénti kártyák renderelése
  dom.ticketItemsContainer.innerHTML = items.map((item, idx) => {
    const rank = item.itemIndex || idx + 1;
    const sportIcon = getSportIcon(item.sportId || item.sportName);
    const timeFormatted = item.eventDate ? formatHungarianDate(item.eventDate) : 'Szelvény tétel';
    const risk = item.riskAssessment || {};
    const riskInfo = getRiskVisuals(risk.level, risk.score);
    const prob = Number(item.estimatedProbability) || 50;
    const reasoning = item.detailedReasoning || {};
    const subs = Array.isArray(item.subSelections) ? item.subSelections : [];
    const subLegsEval = Array.isArray(reasoning.subLegsAnalysis) ? reasoning.subLegsAnalysis : [];

    // Fogadáskészítő (meccsen belüli kombináció) rész-feltételeinek megjelenítése
    let betBuilderHtml = '';
    if (item.isBetBuilder || subs.length > 1) {
      const legsRows = subs.map((s, sIdx) => {
        const legEval = subLegsEval[sIdx] || {};
        const legScore = Number(legEval.riskScore) || riskInfo.score;
        const legBadgeCls = legScore <= 3
          ? 'bg-emerald-950/70 border-emerald-500/40 text-emerald-300'
          : (legScore <= 6 ? 'bg-amber-950/70 border-amber-500/40 text-amber-300' : 'bg-rose-950/70 border-rose-500/40 text-rose-300');
        const legStatus = legEval.status || (legScore <= 3 ? 'Stabil' : (legScore <= 6 ? 'Közepes' : 'Veszélyes'));

        return `
          <div class="p-2.5 rounded-xl bg-slate-950/90 border border-amber-500/25 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div class="flex items-start gap-2.5 min-w-0">
              <span class="w-5 h-5 rounded-md bg-amber-400 text-slate-950 font-black text-xs flex items-center justify-center shrink-0 mt-0.5">✓</span>
              <div class="min-w-0">
                <div class="text-xs sm:text-sm font-black text-white">${escapeHtml(s.outcomeName)}</div>
                <div class="text-[11px] text-slate-400">${escapeHtml(s.marketName)}</div>
                ${legEval.comment ? `<p class="text-[11px] text-slate-300 mt-1 leading-relaxed">${escapeHtml(legEval.comment)}</p>` : ''}
              </div>
            </div>
            <div class="shrink-0 self-end sm:self-center">
              <span class="px-2 py-0.5 rounded-md border text-[10px] font-bold ${legBadgeCls}">
                ${escapeHtml(legStatus)} (${legScore}/10)
              </span>
            </div>
          </div>
        `;
      }).join('');

      betBuilderHtml = `
        <div class="rounded-xl bg-amber-950/20 border border-amber-500/40 p-3 space-y-2">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-black uppercase tracking-wider text-amber-300 flex items-center gap-1.5">
              <span>🔗</span>
              <span>Fogadáskészítő (Meccsen belüli ${subs.length}-es kombináció)</span>
            </span>
            <span class="text-[11px] text-amber-200/80 font-semibold">Minden feltételnek teljesülnie kell</span>
          </div>
          <div class="space-y-1.5">
            ${legsRows}
          </div>
        </div>
      `;
    }

    const injuriesText = String(reasoning.injuriesAndLineup || '').trim();
    const hasInjuries = injuriesText.length > 0 && !/^(nincs|üres|none|null)/i.test(injuriesText);

    return `
      <article class="glass-card rounded-2xl p-4 sm:p-5 border ${riskInfo.score >= 7 ? 'border-rose-500/45' : (riskInfo.score >= 4 ? 'border-amber-500/35' : 'border-emerald-500/35')} shadow-xl space-y-3.5">
        <!-- Felső fejléc -->
        <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-2.5">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="px-2.5 py-1 rounded-lg text-xs font-black uppercase bg-slate-800 text-amber-300 border border-amber-500/30">
              #${rank}. Szelvény tétel
            </span>
            ${item.isBetBuilder ? `
              <span class="px-2 py-0.5 rounded-lg text-[11px] font-black bg-amber-500/20 text-amber-300 border border-amber-500/40 flex items-center gap-1">
                <span>🔗</span><span>Fogadáskészítő</span>
              </span>
            ` : ''}
            <span class="text-xs font-semibold text-slate-300 flex items-center gap-1">
              <span>${sportIcon}</span>
              <span>${escapeHtml(item.competitionName || item.sportName || '')}</span>
            </span>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            ${renderTipHistoricalBadgeHtml(item, { sportId: item.sportId, sportName: item.sportName, competitionName: item.competitionName, eventName: item.eventName }, false)}
            <span class="text-xs text-slate-400 bg-slate-900 px-2 py-0.5 rounded-lg border border-slate-800">
              🕒 ${escapeHtml(timeFormatted)}
            </span>
          </div>
        </div>

        <!-- Fő sor: Mérkőzés + Választott tipp & Odds + Kockázati szint -->
        <div class="grid grid-cols-1 lg:grid-cols-12 gap-3 items-center">
          <div class="lg:col-span-7 min-w-0 space-y-1">
            <h4 class="text-base sm:text-lg font-black text-white leading-snug">
              ${escapeHtml(item.eventName)}
            </h4>
            <div class="flex flex-wrap items-center gap-2 pt-0.5">
              <span class="px-2.5 py-0.5 rounded-full text-xs font-bold border ${riskInfo.badgeClass}">
                Kockázat: ${escapeHtml(riskInfo.label)} (${riskInfo.score}/10)
              </span>
              <span class="text-xs font-bold text-slate-300 bg-slate-900 px-2.5 py-0.5 rounded-full border border-slate-800">
                ${escapeHtml(item.verdict || '')}
              </span>
            </div>
          </div>

          <div class="lg:col-span-5 rounded-xl bg-slate-900 border ${item.isBetBuilder ? 'border-amber-500/40' : 'border-emerald-500/35'} p-3 flex items-center justify-between gap-3">
            <div class="min-w-0 flex-1">
              <span class="text-[10px] uppercase font-bold text-slate-400 block truncate">${escapeHtml(item.marketName)}</span>
              <span class="text-sm font-black ${item.isBetBuilder ? 'text-amber-300' : 'text-emerald-400'} block truncate mt-0.5">${escapeHtml(item.outcomeName)}</span>
              <span class="text-[11px] text-slate-400 mt-0.5 block">Becsült találati esély: <strong class="text-white">${prob}%</strong></span>
            </div>
            <div class="shrink-0 px-3 py-1.5 rounded-xl ${item.isBetBuilder ? 'bg-amber-400' : 'bg-emerald-500'} text-slate-950 font-black text-lg leading-none">
              ${Number(item.odds).toFixed(2)}
            </div>
          </div>
        </div>

        <!-- Ha Fogadáskészítő, a rész-feltételek külön bontása -->
        ${betBuilderHtml}

        <!-- Részletes szakmai elemzés és kockázati indoklás -->
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
          <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800/90 space-y-1.5">
            <div class="text-[11px] font-black uppercase tracking-wider text-emerald-400">📊 Szakmai Elemzés &amp; Statisztikák</div>
            <p class="text-slate-200 leading-relaxed">${escapeHtml(reasoning.mainThesis || risk.explanation || '')}</p>
            ${hasInjuries ? `
              <div class="pt-1.5 mt-1.5 border-t border-slate-800 text-amber-200">
                <strong class="text-amber-400">🏥 Hiányzók / Sérültek hatása:</strong> ${escapeHtml(injuriesText)}
              </div>
            ` : ''}
          </div>

          <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800/90 space-y-2 flex flex-col justify-between">
            <div class="space-y-1">
              <div class="text-[11px] font-black uppercase tracking-wider text-rose-400">⚠️ Kockázati Elemzés &amp; Legnagyobb Buktató</div>
              <p class="text-slate-300 leading-relaxed">${escapeHtml(reasoning.biggestDanger || risk.explanation || '')}</p>
            </div>
            ${item.saferAlternativePreview ? `
              <div class="p-2 rounded-lg bg-emerald-950/35 border border-emerald-500/30 text-[11px] text-emerald-200">
                <strong class="text-emerald-400">💡 Biztonságosabb irány ezen a meccsen:</strong> ${escapeHtml(item.saferAlternativePreview)}
              </div>
            ` : ''}
          </div>
        </div>
      </article>
    `;
  }).join('');

  // 2. Komplett Szelvény Összesítő renderelése
  const ovRisk = getRiskVisuals(summary.overallRiskLevel, summary.overallRiskScore || 7);
  const weakLinks = Array.isArray(summary.weakestLinks) ? summary.weakestLinks : [];

  const weakLinksHtml = weakLinks.map((w, i) => `
    <div class="p-3 rounded-xl bg-slate-900/90 border border-rose-500/30 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
      <div class="min-w-0">
        <div class="flex items-center gap-2 flex-wrap">
          <span class="px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/40 text-[10px] font-black uppercase">
            #${i + 1}. Legkockázatosabb (#${w.itemIndex}. tétel)
          </span>
          <span class="text-xs font-black text-white">${escapeHtml(w.eventName || '')}</span>
          <span class="text-xs font-bold text-amber-300">(${escapeHtml(w.tipText || '')} @ ${Number(w.odds || 0).toFixed(2)})</span>
        </div>
        <p class="text-xs text-slate-300 mt-1 leading-relaxed">${escapeHtml(w.reason || '')}</p>
      </div>
      <div class="shrink-0 self-end sm:self-center">
        <span class="px-2.5 py-1 rounded-lg bg-rose-950 border border-rose-500/50 text-rose-300 text-xs font-black">
          Kockázat: ${w.riskScore || 7}/10
        </span>
      </div>
    </div>
  `).join('');

  dom.ticketSummaryContainer.innerHTML = `
    <div class="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
      <div class="flex items-center gap-2.5">
        <span class="text-xl">🧾</span>
        <div>
          <h3 class="text-sm sm:text-base font-black uppercase tracking-wider text-amber-300">
            2. Komplett Szelvény Összesítő &amp; Kockázati Mérleg
          </h3>
          <p class="text-xs text-slate-300 font-semibold mt-0.5">${escapeHtml(summary.overallVerdictTitle || '')}</p>
        </div>
      </div>
      <span class="px-3 py-1 rounded-full text-xs font-black border ${ovRisk.badgeClass}">
        Szelvény összkockázat: ${escapeHtml(summary.overallRiskLevel || ovRisk.label)} (${summary.overallRiskScore || ovRisk.score}/10)
      </span>
    </div>

    <!-- 4 Fő Szelvény Mutató -->
    <div class="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
      <div class="p-3 rounded-xl bg-slate-900/90 border border-slate-800">
        <span class="text-[10px] text-slate-400 uppercase font-bold block">Tételek Száma</span>
        <span class="text-base sm:text-lg font-black text-white mt-0.5 block">
          ${summary.totalItemsCount || items.length} db ${summary.betBuilderCount > 0 ? `<span class="text-xs text-amber-300 font-bold">(${summary.betBuilderCount} kombinált)</span>` : ''}
        </span>
      </div>
      <div class="p-3 rounded-xl bg-slate-900/90 border border-amber-500/35">
        <span class="text-[10px] text-amber-300 uppercase font-bold block">Eredő Szorzó</span>
        <span class="text-base sm:text-lg font-black text-amber-400 mt-0.5 block">${Number(summary.combinedOdds || 1).toFixed(2)}x</span>
      </div>
      <div class="p-3 rounded-xl bg-slate-900/90 border border-emerald-500/35">
        <span class="text-[10px] text-emerald-300 uppercase font-bold block">Szelvény Bejöveteli Esélye</span>
        <span class="text-base sm:text-lg font-black text-emerald-400 mt-0.5 block">~${summary.combinedEstimatedProbability || 10}%</span>
      </div>
      <div class="p-3 rounded-xl bg-slate-900/90 border border-rose-500/35">
        <span class="text-[10px] text-rose-300 uppercase font-bold block">Kockázati Pontszám</span>
        <span class="text-base sm:text-lg font-black text-rose-400 mt-0.5 block">${summary.overallRiskScore || ovRisk.score} / 10</span>
      </div>
    </div>

    <!-- Átfogó szöveges értékelés -->
    <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800 text-xs sm:text-sm text-slate-200 leading-relaxed">
      ${escapeHtml(summary.executiveSummary || '')}
    </div>

    <!-- Leggyengébb láncszemek -->
    ${weakLinks.length > 0 ? `
      <div class="space-y-2">
        <span class="text-xs font-black uppercase tracking-wider text-rose-400 block">
          ⚠️ A Szelvény Leggyengébb Láncszemei (Cserére leginkább javasolt tételek):
        </span>
        <div class="space-y-2">
          ${weakLinksHtml}
        </div>
      </div>
    ` : ''}
  `;
}

export async function runTicketReplacement() {
  const analysis = state.lastTicketAnalysis;
  if (!analysis || !Array.isArray(analysis.analyzedItems) || analysis.analyzedItems.length === 0) return;

  const maxCount = analysis.analyzedItems.length;
  const replaceCount = Math.min(maxCount, Math.max(1, Number(dom.ticketReplaceCountInput?.value) || 1));
  if (dom.ticketReplaceCountInput) {
    dom.ticketReplaceCountInput.value = String(replaceCount);
  }

  dom.ticketReplaceLoading.classList.remove('hidden');
  dom.ticketReplacementResults.classList.add('hidden');
  if (dom.runTicketReplaceBtn) dom.runTicketReplaceBtn.disabled = true;

  try {
    const res = await fetch('/api/analyze/ticket/replace', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        analyzedItems: analysis.analyzedItems,
        replaceCount
      })
    });

    const data = await parseJsonResponse(res);
    renderTicketReplacementResults(data);
    dom.ticketReplaceLoading.classList.add('hidden');
    dom.ticketReplacementResults.classList.remove('hidden');
    dom.ticketReplacementResults.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (err) {
    console.error('Szelvény helyettesítési hiba:', err);
    dom.ticketReplaceLoading.classList.add('hidden');
    dom.ticketReplacementResults.innerHTML = `
      <div class="p-3.5 rounded-xl bg-rose-950/40 border border-rose-500/40 text-xs text-rose-200">
        ⚠️ Hiba a helyettesítő tippek generálásakor: ${escapeHtml(err.message)}
      </div>
    `;
    dom.ticketReplacementResults.classList.remove('hidden');
  } finally {
    if (dom.runTicketReplaceBtn) dom.runTicketReplaceBtn.disabled = false;
  }
}

function renderTicketReplacementResults(data) {
  const reps = Array.isArray(data.replacements) ? data.replacements : [];
  const upd = data.updatedTicketSummary || {};
  const finalItems = Array.isArray(upd.finalTicketItems) ? upd.finalTicketItems : [];

  const cardsHtml = reps.map((rep) => {
    const orig = rep.originalItem || {};
    const nTip = rep.replacementTip || {};
    const newRiskInfo = getRiskVisuals(nTip.riskLevel, nTip.riskScore);
    const keyStats = Array.isArray(nTip.keyStats) ? nTip.keyStats : [];

    return `
      <div class="rounded-2xl bg-slate-950/90 border border-emerald-500/40 p-4 space-y-3 shadow-lg">
        <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2.5">
          <span class="px-2.5 py-0.5 rounded-lg bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 text-xs font-black uppercase">
            🔄 #${orig.itemIndex}. Szelvény tétel cseréje
          </span>
          <div class="flex items-center gap-2 text-xs font-bold">
            <span class="text-rose-400">Kockázat: ${orig.riskScore}/10</span>
            <span class="text-slate-400">&rarr;</span>
            <span class="text-emerald-400 font-black">${nTip.riskScore}/10 (${escapeHtml(nTip.riskLevel)})</span>
            <span class="text-slate-600">|</span>
            <span class="text-slate-300">Esély: ${orig.estimatedProbability}% &rarr; <strong class="text-emerald-400">${nTip.estimatedProbability}%</strong></span>
          </div>
        </div>

        <div class="grid grid-cols-1 lg:grid-cols-12 gap-3 items-stretch">
          <!-- Bal oldal: Eredeti, túl kockázatos tipp -->
          <div class="lg:col-span-5 rounded-xl bg-rose-950/20 border border-rose-500/35 p-3 flex flex-col justify-between gap-2">
            <div>
              <span class="text-[10px] font-black uppercase tracking-wider text-rose-400 block">❌ Lecserélt kockázatos tétel</span>
              <div class="text-sm font-black text-white mt-0.5">${escapeHtml(orig.eventName)}</div>
              <div class="text-xs text-slate-300 mt-1">${escapeHtml(orig.marketName)}</div>
              <div class="text-xs font-bold text-rose-300 mt-0.5">${escapeHtml(orig.outcomeName)}</div>
            </div>
            <div class="flex items-center justify-between pt-2 border-t border-rose-500/20 text-xs">
              <span class="text-rose-300">Kockázat: <strong>${orig.riskScore}/10</strong> (${orig.estimatedProbability}%)</span>
              <span class="px-2 py-0.5 rounded bg-rose-500/20 text-rose-200 font-black">${Number(orig.odds).toFixed(2)}</span>
            </div>
          </div>

          <!-- Nyíl -->
          <div class="lg:col-span-1 flex items-center justify-center text-emerald-400 font-black text-xl">
            &rarr;
          </div>

          <!-- Jobb oldal: Új, biztonságosabb TippmixPro helyettesítő tipp -->
          <div class="lg:col-span-6 rounded-xl bg-emerald-950/25 border border-emerald-500/45 p-3 flex flex-col justify-between gap-2">
            <div>
              <div class="flex items-center justify-between gap-2 flex-wrap">
                <span class="text-[10px] font-black uppercase tracking-wider text-emerald-400">✅ Javasolt biztonságosabb tipp</span>
                ${renderTipHistoricalBadgeHtml(nTip, { sportId: nTip.sportId, sportName: nTip.sportName, competitionName: nTip.competitionName, eventName: nTip.eventName }, true)}
              </div>
              <div class="text-sm font-black text-white mt-0.5">${escapeHtml(nTip.eventName)}</div>
              <div class="text-xs text-slate-300 mt-1">${escapeHtml(nTip.marketName)}</div>
              <div class="text-sm font-black text-emerald-400 mt-0.5">${escapeHtml(nTip.outcomeName)}</div>
            </div>
            <div class="flex items-center justify-between pt-2 border-t border-emerald-500/25 text-xs">
              <span class="px-2 py-0.5 rounded-full border text-[11px] font-bold ${newRiskInfo.badgeClass}">
                ${escapeHtml(newRiskInfo.label)} (${nTip.riskScore}/10) • Esély: ${nTip.estimatedProbability}%
              </span>
              <span class="px-2.5 py-1 rounded-lg bg-emerald-500 text-slate-950 font-black text-sm leading-none">
                ${Number(nTip.odds).toFixed(2)}
              </span>
            </div>
          </div>
        </div>

        <div class="p-3 rounded-xl bg-slate-900/80 border border-slate-800 text-xs space-y-1.5">
          <p class="text-slate-200 leading-relaxed">
            <strong class="text-emerald-400">🛡️ Miért biztonságosabb:</strong> ${escapeHtml(nTip.whySafer || '')}
          </p>
          ${keyStats.length > 0 ? `
            <ul class="list-disc list-inside text-slate-300 space-y-0.5 pt-1">
              ${keyStats.map(s => `<li>${escapeHtml(s)}</li>`).join('')}
            </ul>
          ` : ''}
        </div>
      </div>
    `;
  }).join('');

  const finalSlipRowsHtml = finalItems.map(fi => `
    <div class="p-2.5 sm:px-3.5 rounded-xl ${fi.wasReplaced ? 'bg-emerald-950/30 border border-emerald-500/45' : 'bg-slate-900/90 border border-slate-800'} flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
      <div class="flex items-center gap-2.5 min-w-0">
        <span class="px-2 py-0.5 rounded text-[10px] font-black uppercase shrink-0 ${fi.wasReplaced ? 'bg-emerald-500 text-slate-950' : 'bg-slate-800 text-slate-300'}">
          ${fi.wasReplaced ? '🔄 Cserélve' : '✓ Megtartva'}
        </span>
        <div class="min-w-0">
          <span class="font-black text-white">${escapeHtml(fi.eventName)}</span>
          <span class="text-slate-400 mx-1">&bull;</span>
          <span class="text-slate-300">${escapeHtml(fi.marketName)}:</span>
          <strong class="text-emerald-400 ml-1">${escapeHtml(fi.outcomeName)}</strong>
        </div>
      </div>
      <div class="flex items-center gap-2 shrink-0 self-end sm:self-center">
        <span class="text-[11px] text-slate-400">Kockázat: <strong class="text-white">${fi.riskScore}/10</strong> (${fi.estimatedProbability}%)</span>
        <span class="px-2.5 py-1 rounded-lg bg-emerald-500 text-slate-950 font-black text-xs leading-none">
          ${Number(fi.odds).toFixed(2)}
        </span>
      </div>
    </div>
  `).join('');

  dom.ticketReplacementResults.innerHTML = `
    <div class="p-3.5 rounded-xl bg-emerald-950/30 border border-emerald-500/40 text-xs sm:text-sm text-emerald-200 leading-relaxed">
      <strong class="text-emerald-400">✅ AI Optimalizálás kész:</strong> ${escapeHtml(data.replacementOverview || '')}
    </div>

    <div class="space-y-3">
      ${cardsHtml}
    </div>

    <!-- VÉGLEGESÍTETT, OPTIMALIZÁLT SZELVÉNY ÖSSZEVETÉS -->
    <div class="rounded-2xl bg-slate-950 border-2 border-emerald-500/50 p-4 sm:p-5 space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
        <h4 class="text-sm sm:text-base font-black uppercase tracking-wider text-emerald-400 flex items-center gap-2">
          <span>🏆</span>
          <span>Optimalizált Új Szelvény (${finalItems.length} tétel)</span>
        </h4>
        <div class="flex flex-wrap items-center gap-3 text-xs">
          <span class="text-slate-300">
            Eredő szorzó: <span class="line-through text-slate-500">${Number(upd.oldCombinedOdds || 1).toFixed(2)}x</span> &rarr; <strong class="text-amber-300 text-sm">${Number(upd.newCombinedOdds || 1).toFixed(2)}x</strong>
          </span>
          <span class="text-slate-300">
            Nyerési esély: <span class="line-through text-rose-400">${upd.oldCombinedProbability}%</span> &rarr; <strong class="text-emerald-400 text-sm">${upd.newCombinedProbability}%</strong>
          </span>
          <span class="text-slate-300">
            Átlag kockázat: <span class="line-through text-rose-400">${upd.oldAvgRiskScore}/10</span> &rarr; <strong class="text-emerald-400 text-sm">${upd.newAvgRiskScore}/10</strong>
          </span>
        </div>
      </div>

      <div class="space-y-2">
        ${finalSlipRowsHtml}
      </div>
    </div>
  `;
}
