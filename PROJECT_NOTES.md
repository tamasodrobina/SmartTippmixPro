# SmartTippmixPro AI – Projekt Összefoglaló & Fejlesztési Jegyzetek

Ez a fájl összefoglalja a **SmartTippmixPro AI** projekt jelenlegi állapotát, felépítését és a közelmúltban elkészült főbb funkciókat, hogy bármelyik gépről (asztali gép / laptop) azonnal átlátható és folytatható legyen a fejlesztés.

- **GitHub repó:** `https://github.com/tamasodrobina/SmartTippmixPro`
- **Éles Render deploy:** `https://aitippshungary.onrender.com/` *(automatikusan frissül a `main` ágra történő push után)*

---

## 1. Fő architektúra és fájlok

- **`server.js`** – Express backend, TippmixPro WAMP v2 WebSocket kliens, ESPN & RSS háttérkutatás, Gemini AI elemző és Vision OCR végpontok.
- **`tracker.js`** – Tipp-követő, hivatalos TippmixPro / Tippmix eredmény-kiértékelő, liga/piac/kockázat statisztikák, szelvény- és csere-tracker, GitHub `data/betting_stats.json` szinkronizáció.
- **`data/betting_stats.json`** – Tartós tároló a függő tippekhez (`pendingTips`), kiértékelt előzményekhez (`history`), és a szelvény-elemző naplójához (`ticketHistory`).
- **`public/index.html`** – Fő felület (Főoldal, Sportág/Bajnokság nézet, Szelvény elemzés nézet, Modalok).
- **`public/app.js`** – Frontend belépési pont és modulok összekötése.
- **`public/js/` modulok:**
  - `state.js` – Központi kliens állapot és DOM hivatkozások.
  - `utils.js` – Segédfüggvények, dátumformázás, történelmi találati arány jelvények.
  - `filters.js` – Globális odds, tippszám és kockázati szint szűrőpult.
  - `homeAnalysis.js` – Időintervallumos (1–24 óra) és egyedi meccskeresős AI elemzés.
  - `leagueView.js` – Sportágankénti bajnokság-választó, meccslista és részletes meccs-elemző modal.
  - `statsPanel.js` – Főoldali találati arány kártyák, 3 szintű bajnokság-akkordion és Extra Statok panel.
  - `ticketAnalysis.js` – Szelvény elemzés UI (képfeltöltés, Fogadáskészítő nézet, csere-optimalizáló, csere-mérleg statisztika).
  - `historyModal.js` – Felugró tippnapló és előzmények szűrőablak.

---

## 2. Elkészült fő funkciók és javítások

1. **TippmixPro WAMP v2 WebSocket + Hivatalos Eredmény-kiértékelő:**
   - Elsődleges adatforrás: `wss://sportsapi.tippmixpro.hu/v2` (`operatorId: 2901`), automatikus `api.tippmix.hu` fallbackkel.
   - Teljes piaci kínálat elérése (NFL ~240+ piac játékos-statisztikákkal; Foci 190–1250+ piac lapokkal, szögletekkel, szabálytalanságokkal, gólszerzőkkel).
   - Automatikus eredmény-kiértékelés a TippmixPro Historical Results API-n keresztül (`0` AI token felhasználással), 12 órás védelmi idővel a Gemini fallback előtt.
   - 18 jegyű TippmixPro meccsazonosítók `String`-ként kezelve.

2. **Mély speciális-piaci, játékos- és játékvezető-kutatás (`server.js`):**
   - **NFL:** ESPN csapat támadó/védő statisztikák, szezonális játékos-mutatók (`CAR`, `REC`, `YDS`, `TD`), hivatalos sérültjelentés (IR/Out/Questionable).
   - **Foci:** ESPN utolsó 3 meccs jegyzőkönyveiből számított sárga/piros lap, szöglet, szabálytalanság, les és 11-es statisztikák, hivatalos játékvezető-keresés és célzott RSS-hírek.

3. **Szeparált statisztikák és Kockázat-alapú Találati Jelvények:**
   - Sportágak és Foci ligacsoportok szétválasztva: **Top 5 Liga / BL / EL / KL**, **Többi foci liga**, **NFL**, **Tenisz**.
   - Virtuális profit / egyenleg / ROI % eltávolítva a felületről; tiszta találati arány (`%`, `nyert/összes`) és átlagos nyertes szorzó látszik.
   - A tippkártyákon a kezdési időpont előtt megjelenő találati arány jelvény **kockázati szintre (`Alacsony` / `Közepes` / `Magas`)** és piactípusra lebontva mutatja a múltbeli teljesítményt.
   - Sportág-felismerési sorrend javítva (`Amerikai foci` / `NFL` megelőzi a `foci` egyezést).

4. **🧾 Szelvény Elemzés & AI Kockázatoptimalizáló (`ticketAnalysis.js` + `server.js` + `tracker.js`):**
   - Képfeltöltés / Drag & Drop / `Ctrl+V` vágólapos beillesztés (akár több kép egyszerre).
   - Gemini Vision OCR felismeri a sima kötéseket és a TippmixPro **Fogadáskészítő (`Bet Builder`)** meccsen belüli kombinációit is.
   - Tételenkénti (és kombinációs lábankénti) mélyelemzés, 1–10 kockázati pontszám, komplett szelvény-összesítő és gyenge láncszemek rangsora.
   - **`N` darab legkockázatosabb tipp helyettesítése (`POST /api/analyze/ticket/replace`):** hasonló szorzójú, de alacsonyabb kockázatú TippmixPro alternatívát javasol, és összeveti a régi vs. optimalizált szelvényt.
   - **Szelvény & Csere-Mérleg Tracker (`ticketHistory`, `GET /api/ticket-stats`):** elmenti az eredeti szelvényeket (a Fogadáskészítő lábakkal együtt) és az AI cseréket, automatikusan kiértékeli őket, és 3 kártyán mutatja a mérleget (`AI Csere-Mérleg`, `AI Kockázat-Kalibráció`, `Komplett Szelvény Mérleg`) + lenyitható naplót.

---

## 3. Új gépen (laptopon) történő elindítás

```powershell
git clone https://github.com/tamasodrobina/SmartTippmixPro.git
cd SmartTippmixPro
npm install
```

1. Másold át az asztali gépről a `.env` fájlt (`GEMINI_API_KEY=...`, opcionálisan `GITHUB_TOKEN=...`), mert biztonsági okból nincs a repóban.
2. Indítás: `npm start` (vagy `node server.js`).
3. Munka előtt `git pull`, fejlesztés után `git add` + `git commit` + `git push` -> így mindkét gép és a Render is naprakész marad.
