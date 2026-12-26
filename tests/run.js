/* Train & Fuel automated checks.
   Run before every update:  node tests/run.js
   Needs Node 18+ and Playwright (npm i -D playwright && npx playwright install chromium).
   Uses made-up data and a fake GitHub, so nothing real is read or written. */
const http = require("http"), fs = require("fs"), path = require("path");
const { chromium, devices } = require("playwright");
const ROOT = path.resolve(__dirname, "..");
const NOW = "2026-11-25T10:30:00-07:00";            // a Wednesday, after the 10 AM sleep cut-off
const results = [];
const check = (name, ok, info) => { results.push({ name, ok: !!ok, info }); };

/* ---------- made-up data ---------- */
function fixture({ withSleepToday = true, seenWorkoutsHoursAgo = 3 } = {}) {
  const files = {};
  const weights = {};
  const wk = [["2026-09-21", 190.2], ["2026-10-05", 189.1], ["2026-10-19", 188.0], ["2026-11-02", 187.4], ["2026-11-09", 186.9], ["2026-11-16", 186.1], ["2026-11-23", 185.6]];
  wk.forEach(([d, lb], i) => weights["w" + i] = { date: d, lb });
  const seenW = new Date(Date.parse(NOW) - seenWorkoutsHoursAgo * 36e5).toISOString();
  files["profile.json"] = { settings: { main: { kcal: 2400, proteinMin: 130, proteinMax: 160, fatMin: 55, fatMax: 90, waterMl: 3000, weightLo: 180, weightHi: 186, open: "07:00", close: "20:00", maxHr: 170, restHr: 56, weighDays: [1, 5],
      syncSeen: { workouts: seenW } } }, saved: {}, history: {}, weights };
  const meals = {}, workouts = {}, health = {}, water = {};
  for (const d of ["2026-11-22", "2026-11-23", "2026-11-24"]) {
    meals["b" + d] = { name: "Eggs and toast", kcal: 600, protein: 40, carbs: 50, fat: 25, date: d, time: "08:00" };
    meals["l" + d] = { name: "Chicken salad", kcal: 750, protein: 55, carbs: 40, fat: 35, date: d, time: "13:00", ingredients: "Chicken (1 portion) · Kale (1 cup)" };
    meals["d" + d] = { name: "Salmon and rice", kcal: 900, protein: 50, carbs: 90, fat: 30, date: d, time: "18:30" };
    health[d] = { sleepMin: 360, bed: "22:00", wake: "04:00" };
  }
  workouts.s1 = { type: "strength", name: "Upper body", minutes: 45, kcal: 250, date: "2026-11-23", time: "06:00", volumeKg: 9000 };
  // Already-synced Peloton yoga sessions (for the "Peloton rewrote it under a new id" checks)
  workouts.y1 = { type: "yoga", name: "20 min Yoga (Peloton)", minutes: 20.19, avgHr: 78, date: "2026-11-25", time: "05:22", hk: "Y1", source: "Apple Watch sync" };
  workouts.y0 = { type: "yoga", name: "17 min Yoga (Peloton)", minutes: 16.5, date: "2026-11-24", time: "06:28", hk: "Y0", source: "Apple Watch sync" };
  files["log/2026-11.json"] = { meals, workouts, water, health };
  files["chat.json"] = { chat: {} };
  files["reports/2026-10.md"] = "<!-- date: 2026-11-24 -->\n# October 2026\n\nTest headline for the month.\n\n- **First tip.** Because numbers.\n- **Second tip.** More numbers.\n";
  // Inbox: one weight, one workouts export (walks to merge, a strength session with a comma duration), one two-source sleep export
  files["inbox/weight-20261125-070000.json"] = JSON.stringify({ date: "Nov 25, 2026 at 7:00 AM", lb: "185.2" });
  files["inbox/workouts-20261125-070100.json"] =
    "W1~Traditional Strength Training~Nov 25, 2026 at 6:04 AM~2,394.248 secs.~182~~103~Strength+~Yes;" +
    "W2~Walking~Nov 24, 2026 at 7:01 AM~788 secs.~95~1,047 m~99~Watch~No;" +
    "W3~Walking~Nov 24, 2026 at 2:59 PM~865 secs.~72~1,043 m~85~Watch~No;" +
    "Y2~Yoga~Nov 25, 2026 at 5:19 AM~1,035 secs.~67~~~Peloton~Yes;" +      // same session rewritten: 3 min earlier, 17 min instead of 20
    "Y3~Yoga~Nov 24, 2026 at 5:28 AM~990 secs.~71~~~Peloton~Yes;" +        // same session after a time-zone change: exactly 1 h off
    "S1~Swimming~Nov 23, 2026 at 12:00 PM~1,200 secs.~150~1,000 m~128~Watch~Yes";
  if (withSleepToday) files["inbox/health-20261125-070200.json"] = JSON.stringify({ date: "Nov 25, 2026 at 7:02 AM", sleep:
    "Core~Nov 24, 2026 at 10:00 PM~Nov 25, 2026 at 12:00 AM;Deep~Nov 25, 2026 at 12:00 AM~Nov 25, 2026 at 1:00 AM;REM~Nov 25, 2026 at 1:00 AM~Nov 25, 2026 at 2:00 AM;" +
    "Awake~Nov 25, 2026 at 2:00 AM~Nov 25, 2026 at 2:10 AM;Asleep~Nov 25, 2026 at 3:00 AM~Nov 25, 2026 at 6:00 AM;Awake~Nov 25, 2026 at 4:00 AM~Nov 25, 2026 at 4:10 AM" });
  // A later, shorter sync of the same night (only the last part) must not shrink it
  if (withSleepToday) files["inbox/health-20261125-210000.json"] = JSON.stringify({ date: "Nov 25, 2026 at 9:00 PM", sleep:
    "Asleep~Nov 25, 2026 at 3:00 AM~Nov 25, 2026 at 6:00 AM;Awake~Nov 25, 2026 at 4:00 AM~Nov 25, 2026 at 4:10 AM" });
  return files;
}

/* ---------- tiny static server + fake GitHub ---------- */
function serve() {
  return new Promise(res => {
    const srv = http.createServer((q, r) => {
      const u = decodeURIComponent(new URL(q.url, "http://x").pathname);
      const f = path.join(ROOT, u === "/" ? "index.html" : u);
      if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.writeHead(404); return r.end(); }
      const ext = path.extname(f);
      r.writeHead(200, { "Content-Type": { ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".png": "image/png" }[ext] || "application/octet-stream" });
      fs.createReadStream(f).pipe(r);
    }).listen(0, () => res(srv));
  });
}
async function open(browser, port, files, hash = "#today") {
  const ctx = await browser.newContext({ ...devices["iPhone 13"], timezoneId: "America/Vancouver" });
  await ctx.clock.install({ time: new Date(NOW) });
  await ctx.addInitScript(() => { localStorage.setItem("tf-github", JSON.stringify({ repo: "test/data", token: "test" })); });
  const p = await ctx.newPage(); const errs = []; const gh = { deleted: [], put: [] };
  p.on("pageerror", e => errs.push(e.message));
  await p.route("https://api.github.com/**", async r => {
    const u = new URL(r.request().url()); const m = u.pathname.match(/contents\/(.*)$/); const meth = r.request().method();
    const key = m ? decodeURIComponent(m[1]).replace(/\/$/, "") : "";
    if (meth === "DELETE") { gh.deleted.push(key); delete files[key]; return r.fulfill({ json: {} }); }
    if (meth === "PUT") { gh.put.push(key); return r.fulfill({ json: { content: { sha: "n" + gh.put.length } } }); }
    if (!m) return r.fulfill({ json: { private: true, permissions: { push: true } } });
    if (key === "inbox") return r.fulfill({ json: Object.keys(files).filter(k => k.startsWith("inbox/")).map(k => ({ type: "file", name: k.slice(6), sha: "s", path: k })) });
    const f = files[key]; if (f == null) return r.fulfill({ status: 404, json: {} });
    const text = typeof f === "string" ? f : JSON.stringify(f);
    return r.fulfill({ json: { sha: "s", content: Buffer.from(text).toString("base64") } });
  });
  await p.route(/openfoodfacts|elevenlabs/, r => r.fulfill({ json: {} }));
  await p.goto(`http://localhost:${port}/index.html${hash}`);
  await p.waitForFunction(() => typeof lastLoad !== "undefined" && lastLoad > 0, null, { timeout: 15000 });
  await p.waitForTimeout(1500);
  return { p, ctx, errs, gh };
}

(async () => {
  const srv = await serve(); const port = srv.address().port;
  const browser = await chromium.launch();
  try {
    /* ===== Scenario A: normal morning, everything synced ===== */
    const files = fixture();
    const { p, ctx, errs, gh } = await open(browser, port, files);

    // Every tab renders
    for (const v of ["today", "food", "train", "trends", "coach"]) {
      await p.evaluate(v => { location.hash = "#" + v; }, v); await p.waitForTimeout(400);
      check(`Tab "${v}" renders`, await p.evaluate(() => document.querySelector("#main").innerText.length > 50));
    }
    await p.evaluate(() => { location.hash = "#today"; }); await p.waitForTimeout(300);

    // New monthly report pinned on Today
    const mr = await p.evaluate(() => { const c = document.querySelector(".mrep"); return c ? { t: c.innerText, li: c.querySelectorAll("li").length } : null; });
    check("Monthly report: shown on Today within 2 days, with headline and tips", mr && /Test headline/.test(mr.t) && mr.li === 2 && /Open report/.test(mr.t), mr);
    await p.click('[data-act="mrepSeen"]', { timeout: 2000 }).catch(() => {}); await p.waitForTimeout(200);
    check("Monthly report: 'Got it' removes it from Today", !(await p.$(".mrep")));
    // Inbox processing
    check("Inbox files processed and deleted", gh.deleted.length >= 3, gh.deleted);
    check("Weight from Siri file saved", await p.evaluate(() => weights().some(w => w.date === "2026-11-25" && Math.abs(w.lb - 185.2) < .01)));
    const ws = await p.evaluate(() => allWorkouts().filter(w => w.source === "Apple Watch sync").map(w => ({ n: w.name, m: w.minutes, d: w.date, walk: !!w.walkDay, note: w.note })));
    const walks = ws.filter(w => w.walk);
    check("Walks merged into one 'Walks with Drake' entry", walks.length === 1 && /2 walks/.test(walks[0].note || ""), walks);
    const yog = await p.evaluate(() => allWorkouts().filter(w => w.type === "yoga").map(w => w.date + " " + w.time + " " + w.minutes));
    check("Peloton rewrites of the same session don't create duplicates", yog.filter(x => x.startsWith("2026-11-25")).length === 1 && yog.filter(x => x.startsWith("2026-11-24")).length === 1, yog);
    const str = ws.find(w => /strength/i.test(w.n));
    check("Strength duration with thousands comma parsed (≈39.9 min)", str && Math.abs(str.m - 39.9) < .2, str);
    const sl = await p.evaluate(() => healthOn("2026-11-25"));
    check("Sleep: Watch stages + other-source 'Asleep' combined (410 min)", sl && sl.sleepMin === 410, sl && sl.sleepMin);
    check("Sleep: a later partial sync does not shrink the night", sl && sl.sleepMin === 410 && sl.bed === "22:00", sl && [sl.sleepMin, sl.bed]);
    check("Sleep: stages kept from the Watch", sl && sl.stages && sl.stages.deep === 60 && sl.stages.rem === 60);

    // Sync health
    const seen = await p.evaluate(() => S().syncSeen || {});
    check("Sync health records sleep, workouts and weight arrivals", seen.sleep && seen.workouts && seen.weight, seen);
    check("No sync warning when everything arrived", !(await p.$(".syncnote")));
    await p.click("#settingsBtn", { timeout: 2000 }).catch(() => {}); await p.waitForTimeout(300);
    const rows = await p.$$eval(".sh-row", r => r.map(x => x.innerText.replace(/\s+/g, " ")));
    check("Settings shows 4 sync rows with Run buttons", rows.length === 4 && rows.every(r => /Run/.test(r)), rows);
    check("Run buttons open the right shortcut", await p.$eval('.sh-row a[href*="Log%20Sleep"]', a => a.href.startsWith("shortcuts://run-shortcut")).catch(() => false));
    await p.evaluate(() => closeSheet());

    // Food log rows stay compact
    await p.evaluate(() => { date = "2026-11-24"; location.hash = "#food"; render(); }); await p.waitForTimeout(400);
    check("Food log rows don't list ingredients", !(await p.evaluate(() => document.querySelector("#main").innerText.includes("Kale (1 cup)"))));
    await p.evaluate(() => { date = todayStr(); render(); });

    // Meal builder
    await p.evaluate(() => mealBuilder({ name: "Test salad" })); await p.waitForTimeout(200);
    for (const w of ["kale", "olive oil"]) { await p.fill("#bQ", w); await p.waitForTimeout(150); await (await p.$('.bres[data-k="loc"]')).click(); await p.waitForTimeout(250); }
    check("Builder: newest ingredient opens with big amount controls", await p.$$eval(".bitem.open .bi-stp", x => x.length === 2).catch(() => false));
    check("Builder: older ingredients collapse to one line", await p.$$eval(".bitem.mini", x => x.length === 1).catch(() => false));
    check("Builder: 'type it in yourself' still available after adding", await p.isVisible("#bCustom") || await p.evaluate(() => !!document.querySelector("#bCustom") && getComputedStyle(document.querySelector("#bCustom")).display !== "none"));
    await p.click('[data-st="1"][data-d="1"]', { timeout: 2000 }).catch(() => {}); await p.waitForTimeout(100);
    const tot = await p.evaluate(() => Math.round(bldTotal().k));
    await p.click("[data-done]", { timeout: 2000 }).catch(() => {}); await p.waitForTimeout(100);
    check("Builder: Done collapses the open ingredient", await p.$$eval(".bitem.open", x => x.length === 0).catch(() => false));
    await p.click("#bLog", { timeout: 2000 }).catch(() => {}); await p.waitForTimeout(400);
    const logged = await p.evaluate(() => Object.values(col.meals).find(m => m.name === "Test salad"));
    check("Builder: meal logged with both parts and the right total", logged && logged.parts?.length === 2 && logged.kcal === tot, logged && [logged.kcal, tot]);

    // Coach tab
    check("Coach: time chips detect 'when did you eat' questions", await p.evaluate(() => askedWhen("What time did you eat that?") && !askedWhen("Nice work today.")));
    await p.evaluate(() => { location.hash = "#coach"; }); await p.waitForTimeout(500);
    check("Coach: 'Photos, screenshots' hint is plain text, not a floating bubble", await p.$eval(".composer .chint", e => getComputedStyle(e).position !== "fixed").catch(() => false));
    await p.focus("#chatIn").catch(() => {}); await p.waitForTimeout(500);
    check("Coach: message box pins above the keyboard", await p.$eval("#composer", e => e.classList.contains("pin") && getComputedStyle(e).position === "fixed").catch(() => false));
    await p.evaluate(() => document.activeElement.blur()); await p.waitForTimeout(200);

    // Trends
    await p.evaluate(() => { location.hash = "#trends"; }); await p.waitForTimeout(500);
    const tr = await p.evaluate(() => {
      const top = [...document.querySelectorAll("#main > .view > section.card")].map(s => (s.querySelector(".eyebrow")?.innerText || "").trim());
      return { top, more: document.querySelectorAll("details.more").length, open: document.querySelectorAll("details.more[open]").length,
        flags: document.querySelectorAll(".flags > .flag").length, seg: !!document.querySelector('[data-act="wRange"]'), txt: document.querySelector("#main").innerText };
    });
    check("Trends: short top section (≤5 cards)", tr.top.length <= 5, tr.top);
    check("Trends: extra charts folded under 'More', closed by default", tr.more >= 4 && tr.open === 0, [tr.more, tr.open]);
    check("Trends: at most 3 flags shown", tr.flags <= 3, tr.flags);
    check("Trends: no confusing 'last week has only' flag", !/Last week has only/.test(tr.txt));
    check("Weight card: fixed 6 weeks, no range buttons", !tr.seg);
    check("Weight card: shows the starting weigh-in", /Started at 190\.2 lb on Sep 21/.test(tr.txt));
    await p.click('details.more[data-more="cal"] > summary', { timeout: 2000 }).catch(() => {}); await p.waitForTimeout(200);
    await p.evaluate(() => render()); await p.waitForTimeout(200);
    check("Trends: an opened 'More' section stays open after refresh", await p.$('details.more[data-more="cal"][open]') != null);

    // Title link
    await p.evaluate(() => scrollTo(0, 600)); await p.click("#brandHome", { timeout: 2000 }).catch(() => {}); await p.waitForTimeout(700);
    check("Tapping the title goes to Today, top of page", await p.evaluate(() => location.hash === "#today" && date === todayStr() && scrollY < 5));

    // Weekend swap (Sat Nov 28 <-> Sun Nov 29)
    await p.evaluate(() => { date = "2026-11-28"; location.hash = "#today"; render(); }); await p.waitForTimeout(300);
    const before = await p.evaluate(() => [sessionState("2026-11-28").p.title, sessionState("2026-11-29").p.title, dayFuel("2026-11-28").tier, dayFuel("2026-11-29").tier]);
    await p.click('[data-act="weekendSwap"]', { timeout: 2000 }).catch(() => {}); await p.waitForTimeout(400);
    const after = await p.evaluate(() => [sessionState("2026-11-28").p.title, sessionState("2026-11-29").p.title, dayFuel("2026-11-28").tier, dayFuel("2026-11-29").tier]);
    check("Weekend swap: Saturday and Sunday sessions trade places", before[0] === after[1] && before[1] === after[0] && before[0] !== before[1], [before, after]);
    check("Weekend swap: big-day fuel moves with the session", before[2] === after[3] && before[3] === after[2], [before, after]);
    check("Weekend swap: other weekends unaffected", await p.evaluate(() => sessionState("2026-12-05").p.title === S().plan[5].title));
    await p.click('[data-act="weekendSwap"][data-on="0"]', { timeout: 2000 }).catch(() => {}); await p.waitForTimeout(400);
    check("Weekend swap: Undo restores the plan", await p.evaluate(() => sessionState("2026-11-28").p.title === S().plan[5].title));
    await p.evaluate(() => { date = todayStr(); render(); });

    // Recovery week (Mon Nov 30 - Sat Dec 5)
    await p.evaluate(async () => { await store.set("settings", "main", { ...(col.settings.main || {}), recovery: { from: "2026-11-30", to: "2026-12-05", note: "travel; shoulder rest" } }); });
    const rec = await p.evaluate(() => ({ mon: sessionState("2026-11-30").p.title, kind: sessionState("2026-12-01").st, sun: sessionState("2026-11-29").p.title,
      sunPlan: S().plan[0] && sessionState("2026-11-29").p.kind, fuel: dayFuel("2026-12-03").tier, ctx: recoveryLine(), after: sessionState("2026-12-07").p.title, mon7: S().plan[0].title }));
    check("Recovery week: days show 'Recovery day', not a planned session", rec.mon === "Recovery day" && rec.kind === "rest", rec);
    check("Recovery week: days outside it keep the normal plan", rec.after === rec.mon7, rec);
    check("Recovery week: rest-day fuel target", rec.fuel === "light", rec.fuel);
    check("Recovery week: the Coach is told", /RECOVERY WEEK 2026-11-30 to 2026-12-05/.test(rec.ctx));
    check("Recovery week: no missed sessions in the weekly score", await p.evaluate(() => { const w = weekScore("2026-11-29"); return w.planned <= 1; }));
    await p.evaluate(async () => { const st = { ...(col.settings.main || {}) }; delete st.recovery; await store.set("settings", "main", st); });

    // Not-counted days (a write-off week)
    const nc = await p.evaluate(async () => {
      await store.set("settings", "main", { ...(col.settings.main || {}), notCounted: [{ from: "2026-11-15", to: "2026-11-21", label: "Test trip" }, { from: "2026-11-22", to: "2026-11-24", label: "Test trip" }] });
      const r = { off: isOff("2026-11-23"), offWeek: offWeek("2026-11-15"), prev: lastCountedWeek("2026-11-15"), sc: weekScore("2026-11-22").counted,
        month: monthStats("2026-11").days, avg: weekStats("2026-11-22").logged, streakOk: typeof streak().n === "number" };
      date = "2026-11-23"; location.hash = "#today"; render(); r.pill = /Not counted · Test trip/.test(document.querySelector("#main").innerText);
      reportWeek = "2026-11-15"; location.hash = "#trends"; render(); await new Promise(z => setTimeout(z, 200)); r.card = /isn't scored or compared/.test(document.querySelector("#main").innerText);
      reportWeek = null; date = todayStr(); return r; });
    check("Not counted: days are flagged and shown with a tag", nc.off && nc.pill, nc);
    check("Not counted: left out of the weekly score and averages", nc.sc === 0 && nc.avg === 0, nc);
    check("Not counted: comparisons skip back to the last counted week", nc.offWeek && nc.prev === "2026-11-08", nc);
    check("Not counted: Trends shows the week as not counted", nc.card, nc);
    check("Not counted: month averages leave them out", nc.month <= 25 - 10, nc.month);
    await p.evaluate(async () => { const st = { ...(col.settings.main || {}) }; delete st.notCounted; await store.set("settings", "main", st); render(); });

    // Swimming and alternatives
    const zn = await p.evaluate(() => ({ swim: wIntensity({ type: "swim", avgHr: 118 }), run: wIntensity({ type: "run", avgHr: 118 }), z: hrZones("swim")[0], zr: hrZones()[0] }));
    check("Swim heart-rate zones sit 10 bpm lower than running", zn.swim === 1.5 && zn.run === 1 && zn.zr - zn.z === 10, zn);
    const sw = await p.evaluate(() => { const w = allWorkouts().find(x => /swim/i.test(x.name)); return w ? { type: w.type, line: wItem(w) } : null; });
    check("Swim from the Watch: saved as Swimming, shown in metres with pace per 100 m", sw && sw.type === "swim" && /1,000 m · 2:00\/100 m/.test(sw.line), sw);
    const ed = await p.evaluate(async () => { const w = allWorkouts().find(x => x.type === "swim"); workoutSheet({ ...w }); await new Promise(z => setTimeout(z, 150));
      const r = { opt: !!document.querySelector('#wType option[value="swim"]'), lab: document.querySelector("#wKmL").innerText, val: document.querySelector("#wKm").value,
        done: sessionState(w.date).st }; closeSheet(); return r; });
    check("Swimming is in the workout type list, with distance in metres", ed.opt && /m$/.test(ed.lab) && ed.val === "1000", ed);
    const alt = await p.evaluate(async () => {
      const d = "2026-11-24";                                   // a Tuesday: Zone 2 in the default plan? find the first easy cardio day this week instead
      const ws = weekStart(todayStr()); let easy = null, hard = null;
      for (let i = 0; i < 7; i++) { const x = addDays(ws, 7 + i), k = altKind(S().plan[planIdx(x)]); if (k === "easy" && !easy) easy = x; if (k === "hard" && !hard) hard = x; }
      const r = { easy, hard, fuel0: easy && dayFuel(easy).tier };
      date = easy; location.hash = "#today"; render(); await new Promise(z => setTimeout(z, 300)); r.dbg = [date, altHTML(easy).length, document.querySelector("#main h2")?.innerText]; r.opts = document.querySelectorAll('[data-act="sessionPick"]').length;
      await store.set("settings", "main", { ...(col.settings.main || {}), sessionPick: { [easy]: "swim" } });
      r.title = sessionState(easy).p.title; r.fuel1 = dayFuel(easy).tier; r.hardTitle = hard && planOn(hard).title;
      const st = { ...(col.settings.main || {}) }; delete st.sessionPick; await store.set("settings", "main", st); date = todayStr(); render();
      r.back = sessionState(easy).p.title; return r; });
    check("Alternatives: cardio days offer run, ride, swim and row", alt.easy && alt.opts >= 4, alt);
    check("Alternatives: picking swim renames the session and keeps the fuel target", /· Swim$/.test(alt.title) && alt.fuel0 === alt.fuel1, alt);
    check("Alternatives: only that day changes, and it can be undone", alt.hardTitle && !/Swim/.test(alt.hardTitle) && !/Swim/.test(alt.back), alt);

    // Pure functions
    check("Liquids detected for ml (750 ml bottle)", await p.evaluate(() => liquidInfo({ quantity: "750 ml", product_name: "Olive oil" }).liq));
    const lab = await p.evaluate(() => parseLabel("Nutrition Facts\nServing size 2 tbsp (30 g)\nCalories 140\nTotal Fat 14g\nTotal Carbohydrate 1g\nProtein 0g"));
    check("Label photo text parsed (140 kcal, 14 g fat)", lab && JSON.stringify(lab).includes("140") && JSON.stringify(lab).includes("14"), lab);
    check("Big training day raises calories", await p.evaluate(() => { const f = dayFuel("2026-11-25"); return f.kcal >= S().kcal; }));

    check("No script errors (scenario A)", errs.length === 0, errs);
    await ctx.close();

    /* ===== Scenario B: sleep never arrived, Watch silent for 2 days ===== */
    const fb = fixture({ withSleepToday: false, seenWorkoutsHoursAgo: 50 });
    delete fb["inbox/workouts-20261125-070100.json"];
    const B = await open(browser, port, fb);
    const note = await B.p.$eval(".syncnote", e => e.innerText).catch(() => "");
    check("Sync warning appears on Today when sleep and workouts are overdue", /Sleep/.test(note) && /Workouts/.test(note), note);
    check("Sync warning offers Run buttons", await B.p.$$eval(".syncnote a[href^='shortcuts://']", a => a.length === 2).catch(() => false));
    check("No script errors (scenario B)", B.errs.length === 0, B.errs);
    await B.ctx.close();

    /* ===== Scenario C: iPhone Duo inner screen, landscape ===== */
    {
      const ctx = await browser.newContext({ ...devices["iPhone 13"], viewport: { width: 920, height: 650 }, screen: { width: 920, height: 650 }, timezoneId: "America/Vancouver" });
      await ctx.clock.install({ time: new Date(NOW) });
      await ctx.addInitScript(() => { localStorage.setItem("tf-github", JSON.stringify({ repo: "test/data", token: "test" })); });
      const p2 = await ctx.newPage(); const e2 = []; p2.on("pageerror", e => e2.push(e.message));
      const fc = fixture();
      await p2.route("https://api.github.com/**", r => { const m = new URL(r.request().url()).pathname.match(/contents\/(.*)$/); const key = m ? decodeURIComponent(m[1]).replace(/\/$/, "") : "";
        if (r.request().method() !== "GET") return r.fulfill({ json: { content: { sha: "n" } } });
        if (!m) return r.fulfill({ json: { private: true, permissions: { push: true } } });
        if (key === "inbox") return r.fulfill({ json: [] });
        const f = fc[key]; if (f == null) return r.fulfill({ status: 404, json: {} });
        return r.fulfill({ json: { sha: "s", content: Buffer.from(typeof f === "string" ? f : JSON.stringify(f)).toString("base64") } }); });
      await p2.goto(`http://localhost:${port}/index.html#today`);
      await p2.waitForFunction(() => typeof lastLoad !== "undefined" && lastLoad > 0, null, { timeout: 15000 }); await p2.waitForTimeout(800);
      const lay = await p2.evaluate(() => { const t = document.querySelector(".tabs").getBoundingClientRect(); const v = getComputedStyle(document.querySelector("#main > .view"));
        return { rail: t.width < 120 && t.height > 500, cols: v.columnCount, wide: document.body.classList.contains("wide") }; });
      check("Duo landscape: tabs move to a side rail", lay.rail, lay);
      check("Duo landscape: Today shows two columns of cards", String(lay.cols) === "2", lay);
      await p2.evaluate(() => { location.hash = "#coach"; }); await p2.waitForTimeout(500);
      await p2.focus("#chatIn").catch(() => {}); await p2.waitForTimeout(500);
      const al = await p2.evaluate(() => { const c = document.querySelector("#composer").getBoundingClientRect(), l = document.querySelector("#chatLog").getBoundingClientRect(); return { pin: document.querySelector("#composer").classList.contains("pin"), dl: Math.round(Math.abs(c.left + 18 - l.left)), w: Math.round(c.width), cl: Math.round(c.left), ll: Math.round(l.left) }; });
      check("Duo landscape: pinned message box lines up with the chat", al.pin && al.dl < 30, al);
      { await p2.setViewportSize({ width: 1150, height: 790 }); await p2.evaluate(() => { location.hash = "#today"; }); await p2.waitForTimeout(600);
        const wl = await p2.evaluate(() => ({ wide: document.body.classList.contains("wide"), land: document.body.classList.contains("land"), chatPane: !!document.querySelector(".wide-chat, #sideChat, aside.chat") && getComputedStyle(document.querySelector(".wide-chat, #sideChat, aside.chat")).display !== "none", rail: getComputedStyle(document.querySelector(".tabs")).width }));
        check("Wider Duo landscape (touch): no chat-on-every-screen, tab rail kept", !wl.wide && wl.land && !wl.chatPane, wl);
        await p2.setViewportSize({ width: 920, height: 650 }); await p2.waitForTimeout(300); }
      check("No script errors (Duo landscape)", e2.length === 0, e2);
      await ctx.close();
    }
    { // padding shorthand is top RIGHT bottom LEFT: the right value must use the right inset (it was swapped, pushing pop-ups away from the Duo's side camera)
      const src = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
      const split = b => { const v = []; let d = 0, cur = ""; for (const ch of b) { if (ch === "(") d++; if (ch === ")") d--; if (ch === " " && d === 0) { if (cur) v.push(cur); cur = ""; } else cur += ch; } if (cur) v.push(cur); return v; };
      const bad = [...src.matchAll(/padding:[^;{}]*/g)].map(m => m[0]).filter(p => { const v = split(p.replace(/^padding:\s*/, "")); return v.length === 4 && (/inset-left/.test(v[1]) || /inset-right/.test(v[3])); });
      check("Screen-edge insets sit on the correct sides", bad.length === 0, bad); }
    /* ===== Scenario C2: iPhone Duo inner screen, portrait (and with the keyboard up, which shrinks the visible area) ===== */
    {
      const ctx = await browser.newContext({ ...devices["iPhone 13"], viewport: { width: 678, height: 936 }, screen: { width: 440, height: 956 }, timezoneId: "America/Vancouver" });
      await ctx.clock.install({ time: new Date(NOW) });
      await ctx.addInitScript(() => { localStorage.setItem("tf-github", JSON.stringify({ repo: "test/data", token: "test" })); });
      const p2 = await ctx.newPage(); const e2 = []; p2.on("pageerror", e => e2.push(e.message)); p2.on("console", m => { if (m.text().startsWith("DBG")) console.log(m.text()) });
      const fc = fixture();
      await p2.route("https://api.github.com/**", r => { const m = new URL(r.request().url()).pathname.match(/contents\/(.*)$/); const key = m ? decodeURIComponent(m[1]).replace(/\/$/, "") : "";
        if (r.request().method() !== "GET") return r.fulfill({ json: { content: { sha: "n" } } });
        if (!m) return r.fulfill({ json: { private: true, permissions: { push: true } } });
        if (key === "inbox") return r.fulfill({ json: [] });
        const f = fc[key]; if (f == null) return r.fulfill({ status: 404, json: {} });
        return r.fulfill({ json: { sha: "s", content: Buffer.from(typeof f === "string" ? f : JSON.stringify(f)).toString("base64") } }); });
      await p2.goto(`http://localhost:${port}/index.html#today`);
      await p2.waitForFunction(() => typeof lastLoad !== "undefined" && lastLoad > 0, null, { timeout: 15000 }); await p2.waitForTimeout(800);
      const pw = await p2.evaluate(() => { const c = document.querySelector("#main .card").getBoundingClientRect(); return { w: Math.round(c.width), vw: innerWidth }; });
      check("Duo portrait: cards use the full width", pw.w >= pw.vw - 60, pw);
      await p2.evaluate(() => { location.hash = "#coach"; }); await p2.waitForTimeout(400);
      // On a real iPhone the screen and its orientation don't change when the keyboard opens; pin them, then shrink the visible area like the keyboard does.
      await p2.evaluate(() => { Object.defineProperty(screen, "width", { get: () => 440 }); Object.defineProperty(screen, "height", { get: () => 956 });
        try { Object.defineProperty(screen.orientation, "type", { get: () => "portrait-primary" }); } catch {} Object.defineProperty(window, "orientation", { get: () => 0 }); });
      await p2.focus("#chatIn"); await p2.waitForTimeout(100);   // tap the box first...
      await p2.setViewportSize({ width: 678, height: 420 });   // ...then the keyboard opens: the visible area becomes wider than tall
      await p2.waitForTimeout(500);
      const kb = await p2.evaluate(() => { const c = document.querySelector("#composer").getBoundingClientRect(); return { land: document.body.classList.contains("land"), left: Math.round(c.left), right: Math.round(c.right), vw: innerWidth }; });
      check("Duo portrait with keyboard: layout stays portrait, message box fits the screen", !kb.land && kb.left >= 0 && kb.right <= kb.vw + 1, kb);
      // Closed Duo (narrower), keyboard opening before the tap registers: still portrait, box on screen
      await p2.evaluate(() => document.activeElement?.blur()); await p2.setViewportSize({ width: 466, height: 900 }); await p2.waitForTimeout(500);
      await p2.setViewportSize({ width: 466, height: 330 }); await p2.waitForTimeout(200); await p2.focus("#chatIn"); await p2.waitForTimeout(500);
      const kb2 = await p2.evaluate(() => { const c = document.querySelector("#composer").getBoundingClientRect(); return { land: document.body.classList.contains("land"), left: Math.round(c.left), right: Math.round(c.right), vw: innerWidth }; });
      check("Closed Duo, keyboard opens first: stays portrait, message box fits", !kb2.land && kb2.left >= 0 && kb2.right <= kb2.vw + 1 && kb2.left < 30, kb2);
      // Even if the layout is landscape while typing, the hidden rail's space isn't kept: box spans the screen
      { const r = await p2.evaluate(() => { document.body.classList.add("land"); const c = document.querySelector("#composer").getBoundingClientRect(); const out = { left: Math.round(c.left), right: Math.round(c.right), vw: innerWidth }; document.body.classList.remove("land"); return out; });
        check("Keyboard up in any layout: message box isn't pushed right", r.left < 30 && r.right <= r.vw + 1, r); }
      // Camera-side inset (closed Duo): the pinned box still lines up with the chat, not pushed in
      { await p2.addStyleTag({ content: ".composer.pin{padding-left:60px!important;padding-right:60px!important}" });
        await p2.evaluate(() => document.activeElement?.blur()); await p2.waitForTimeout(200); await p2.focus("#chatIn"); await p2.waitForTimeout(500);
        const r = await p2.evaluate(() => { const c = document.querySelector("#composer"), l = document.getElementById("chatLog").getBoundingClientRect(); const f = (c.querySelector("textarea,#chatIn")).getBoundingClientRect(); return { boxL: Math.round(c.getBoundingClientRect().left), logL: Math.round(l.left), fieldL: Math.round(f.left), pinned: c.classList.contains("pin") }; });
        check("Pinned box lines up with the chat even with a wide screen-edge inset", r.pinned && Math.abs(r.boxL - r.logL) <= 2 && r.fieldL - r.logL < 40, r); }
      { const li = await p2.evaluate(() => { const W = o => ({ source: "Apple Watch sync", date: "2026-12-25", ...o });
          return [looksIncomplete(W({ type: "strength", minutes: 4.7, kcal: 2, avgHr: 70 })), looksIncomplete(W({ type: "strength", minutes: 45, kcal: 200, avgHr: 95 })),
            looksIncomplete(W({ type: "yoga", minutes: 16, kcal: 50, avgHr: 70 })), looksIncomplete(W({ type: "strength", minutes: 4.7, kcal: 2, avgHr: 70, confirmed: true })),
            looksIncomplete(W({ type: "run", minutes: 30, kcal: 10, avgHr: 130 })), isTrain(W({ type: "strength", minutes: 4.7, kcal: 2, avgHr: 70 }))]; });
        check("Incomplete watch workouts are flagged and left out of training stats", JSON.stringify(li) === "[true,false,false,false,true,false]", li); }
      // A newer version appears while you're typing: a tap-to-refresh bar shows instead of reloading under you
      await p2.route(/index\.html\?check=/, r => r.fulfill({ contentType: "text/html", body: 'const BUILD="2099-01-01a"' }));
      const ub = await p2.evaluate(async () => { lastBuildCheck = 0; document.querySelector("#chatIn").focus(); await checkBuild(); const b = document.getElementById("updBar"); return { bar: !!b, txt: b?.textContent || "", url: location.search }; });
      check("Update while typing: shows a tap-to-refresh bar, doesn't reload", ub.bar && /Update ready/.test(ub.txt) && !/v=/.test(ub.url), ub);
      check("No script errors (Duo portrait)", e2.length === 0, e2);
      await ctx.close();
    }

    /* ===== Scenario D: travelling (phone in Los Angeles time, an hour behind home) ===== */
    {
      const ctx = await browser.newContext({ ...devices["iPhone 13"], timezoneId: "America/Los_Angeles" });
      await ctx.clock.install({ time: new Date(NOW) });
      await ctx.addInitScript(() => { localStorage.setItem("tf-github", JSON.stringify({ repo: "test/data", token: "test" })); });
      const p3 = await ctx.newPage(); const e3 = []; p3.on("pageerror", e => e3.push(e.message));
      const fd = fixture();
      await p3.route("https://api.github.com/**", r => { const m = new URL(r.request().url()).pathname.match(/contents\/(.*)$/); const key = m ? decodeURIComponent(m[1]).replace(/\/$/, "") : "";
        if (r.request().method() !== "GET") return r.fulfill({ json: { content: { sha: "n" } } });
        if (!m) return r.fulfill({ json: { private: true, permissions: { push: true } } });
        if (key === "inbox") return r.fulfill({ json: [] });
        const f = fd[key]; if (f == null) return r.fulfill({ status: 404, json: {} });
        return r.fulfill({ json: { sha: "s", content: Buffer.from(typeof f === "string" ? f : JSON.stringify(f)).toString("base64") } }); });
      await p3.goto(`http://localhost:${port}/index.html#today`);
      await p3.waitForFunction(() => typeof lastLoad !== "undefined" && lastLoad > 0, null, { timeout: 15000 }); await p3.waitForTimeout(800);
      const tz = await p3.evaluate(() => ({ now: nowHM(), day: todayStr(), tz: HOME_TZ, away: awayFromHome(), txt: document.querySelector("#main").innerText }));
      check("Travel: the app's clock follows the phone's time zone", tz.tz === "America/Los_Angeles" && tz.now === "09:30" && tz.day === "2026-11-25", tz.now + " " + tz.tz);
      check("Travel: the app still notices you're away from home", tz.away && /Los Angeles time/.test(tz.txt), tz.away);
      check("No script errors (travelling)", e3.length === 0, e3);
      await ctx.close();
    }
  } catch (e) {
    check("Test run finished without crashing", false, e.message);
  } finally {
    await browser.close(); srv.close();
  }
  const bad = results.filter(r => !r.ok);
  for (const r of results) console.log(`${r.ok ? "✓" : "✗"} ${r.name}${r.ok ? "" : "  → " + JSON.stringify(r.info)}`);
  console.log(`\n${results.length - bad.length}/${results.length} checks passed`);
  process.exit(bad.length ? 1 : 0);
})();
