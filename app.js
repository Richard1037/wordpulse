(() => {
  const STORAGE_KEY = "la4_vocab_state_v1";
  const GIST_FILENAME = "vocab_progress_la4.json";

  const DEFAULT_GROUPS = [];

  const DEFAULT_SETTINGS = {
    examDate: "2026-12-29",
    reviewBufferDays: 3,
    batchSize: 10,
    autoPlayAudio: true,
    autoSync: true,
    gistToken: "",
    gistId: "",
    theme: "editorial",
  };

  const THEME_META = {
    editorial: { label: "纸感编辑", metaColor: "#F5F2EB", statusBar: "default" },
    atelier: { label: "暗夜书房", metaColor: "#0E0F11", statusBar: "black-translucent" },
    porcelain: { label: "素瓷极简", metaColor: "#F6F6F4", statusBar: "default" },
  };

  function normalizeTheme(t) {
    if (t === "light") return "editorial";
    if (t === "dark") return "atelier";
    return THEME_META[t] ? t : "editorial";
  }

  function applyTheme(theme, persist = false) {
    const t = normalizeTheme(theme);
    const meta = THEME_META[t];
    document.documentElement.setAttribute("data-theme", t);
    try { localStorage.setItem("wordpulse_theme_fast", t); } catch (_) {}
    if ($("metaThemeColor")) $("metaThemeColor").setAttribute("content", meta.metaColor);
    if ($("metaAppleStatus")) $("metaAppleStatus").setAttribute("content", meta.statusBar);
    $$("[data-theme-pick]").forEach((el) => {
      el.classList.toggle("active", el.dataset.themePick === t);
    });
    if (persist) {
      USER_STATE.settings.theme = t;
      USER_STATE.settingsUpdatedAt = Date.now();
      saveState(true);
    }
  }

  let BASE_VOCAB = [];
  let USER_STATE = loadState();
  let SESSION = null;
  let libLimit = 60;
  let syncTimer = null;
  let syncInFlight = false;
  let syncPendingAfter = false;
  let cloudDirty = false;
  let syncCooldownUntil = 0;
  let activeAudio = null;

  const $ = (id) => document.getElementById(id);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  /* ========== Date & Math Helpers (5:00 AM daily rollover) ========== */
  const DAY_RESET_HOUR = 5;

  function todayStr(offsetDays = 0) {
    const d = new Date();
    d.setHours(d.getHours() - DAY_RESET_HOUR);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + offsetDays);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function diffDays(dateA, dateB) {
    const a = new Date(dateA + "T00:00:00");
    const b = new Date(dateB + "T00:00:00");
    return Math.round((b - a) / 86400000);
  }

  function addDays(dateStr, days) {
    const d = new Date(dateStr + "T00:00:00");
    d.setDate(d.getDate() + days);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove("show"), 2300);
  }

  /* ========== FSRS Stability (τ) + Exam-Day Retrievability (S) Model ========== */
  function retrievability(elapsedDays, stability) {
    return 1 / (1 + Math.max(0, elapsedDays) / (9 * Math.max(0.25, stability)));
  }

  function getRecordStability(rec) {
    if (!rec) return 0;
    if (typeof rec.stability === "number" && rec.stability > 0) return rec.stability;
    if (rec.S >= 100 && Number(rec.interval || 0) >= 300) return 365;
    return Math.max(0.6, Number(rec.interval || 1));
  }

  function getEffectiveS(rec, today = todayStr(), examDate = null) {
    if (!isFullyLearned(rec)) return 0;
    if (rec.S >= 100 && Number(rec.interval || 0) >= 300) return 100;
    const deck = getActiveDeck();
    const targetDate = examDate || deck.examDate || USER_STATE.settings.examDate || "2026-12-29";
    const tau = getRecordStability(rec);
    const daysSinceLast = rec.lastDate ? Math.max(0, diffDays(rec.lastDate, today)) : 0;
    const daysLeft = Math.max(1, diffDays(today, targetDate));
    const spanToExam = Math.max(1, daysSinceLast + daysLeft);
    return Number(clamp(retrievability(spanToExam, tau) * 100, 1, 99.9).toFixed(1));
  }

  function initialStability(meaningForgets, meaningFuzzies, spellErrors, usedHint, hasSpelling = true) {
    const baseTau = hasSpelling ? 3.2 : 2.3;
    const pen = 0.42 * Math.min(meaningForgets, 3) + 0.20 * Math.min(meaningFuzzies, 3) +
      0.34 * Math.min(spellErrors, 3) + (usedHint ? 0.25 : 0);
    return Number(clamp(baseTau * Math.exp(-pen), 0.6, 4.0).toFixed(2));
  }

  function calcIntervalFromStability(tau, daysToExam = 30, examS = 0) {
    const base = Math.max(1, Math.round(tau));
    if (examS >= 85 || !daysToExam || daysToExam > 30) return base;
    const cap = Math.max(1, Math.floor(daysToExam * 0.45));
    return clamp(base, 1, cap);
  }

  function updateReviewScore(rec, outcome, daysToExam = 30, examDate = null) {
    const prevTau = Math.max(0.6, getRecordStability(rec));
    const prevStreak = Number(rec.streak ?? 0);
    const prevLapses = Number(rec.lapses ?? 0);
    const today = todayStr();
    const scheduled = Math.max(1, Number(rec.interval || Math.round(prevTau) || 1));
    const lastDate = rec.lastDate || (rec.due ? addDays(rec.due, -scheduled) : today);
    const actualGap = Math.max(0, diffDays(lastDate, today));
    const gapRatio = actualGap / prevTau;
    const spacingFactor = clamp(0.42 + 0.58 * Math.min(gapRatio, 1.4), 0.42, 1.25);
    const leechDamp = 1 / (1 + 0.2 * Math.min(prevLapses, 5));

    let lapses = prevLapses;
    let tau = prevTau;
    let streak = prevStreak;

    if (outcome.passed && !outcome.fuzzy && outcome.spellErrors === 0 && !outcome.usedHint) {
      streak = prevStreak + 1;
      const mult = 1 + (1.25 + 0.25 * Math.min(streak, 4)) * spacingFactor * leechDamp;
      tau = Math.min(180, prevTau * mult);
    } else if (outcome.fuzzy || (outcome.passed && outcome.usedHint && outcome.spellErrors === 0)) {
      streak = 0;
      const softFactor = outcome.usedHint ? 0.84 : 0.92;
      tau = Math.max(0.8, prevTau * softFactor);
    } else {
      streak = 0;
      lapses += 1;
      const effErr = Math.min(outcome.spellErrors, 2) + 0.35 * Math.max(0, outcome.spellErrors - 2);
      if (prevTau >= 7 && prevLapses <= 1 && effErr <= 1) {
        tau = Math.max(2.0, prevTau * 0.45);
      } else {
        tau = Math.max(0.6, prevTau * Math.pow(0.32, Math.max(1, effErr)));
      }
    }

    tau = Number(tau.toFixed(2));
    const targetDate = examDate || addDays(today, Math.max(1, daysToExam));
    const spanToExam = Math.max(1, diffDays(today, targetDate));
    const S = Number(clamp(retrievability(spanToExam, tau) * 100, 1, 99.9).toFixed(1));
    const interval = calcIntervalFromStability(tau, daysToExam, S);
    return {
      status: S >= 85 ? "mastered" : "learning",
      stability: tau,
      S,
      streak,
      lapses,
      reps: Number(rec.reps ?? 0) + 1,
      interval,
      lastDate: today,
      due: addDays(today, interval),
      updatedAt: Date.now(),
    };
  }

  function sClass(S) {
    if (S >= 75) return "s-high";
    if (S >= 45) return "s-mid";
    return "s-low";
  }

  /* ========== State Persistence & Merge ========== */
  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          settings: { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) },
          settingsUpdatedAt: parsed.settingsUpdatedAt || 0,
          decks: Array.isArray(parsed.decks) ? parsed.decks : [],
          activeDeckId: parsed.activeDeckId || "",
          decksUpdatedAt: parsed.decksUpdatedAt || 0,
          groups: Array.isArray(parsed.groups) ? parsed.groups : [],
          groupsUpdatedAt: parsed.groupsUpdatedAt || 0,
          customWords: Array.isArray(parsed.customWords) ? parsed.customWords : [],
          deletedCustomIds: parsed.deletedCustomIds || {},
          progress: parsed.progress || {},
          dailyLog: parsed.dailyLog || {},
          dailyLogByDeck: parsed.dailyLogByDeck || {},
          dailyReviewLogByDeck: parsed.dailyReviewLogByDeck || {},
          dailyTargetByDeck: parsed.dailyTargetByDeck || {},
          resumeSpelling: Boolean(parsed.resumeSpelling),
          lastSyncAt: parsed.lastSyncAt || 0,
        };
      }
    } catch (_) {}
    return {
      settings: structuredClone(DEFAULT_SETTINGS),
      settingsUpdatedAt: 0,
      decks: [],
      activeDeckId: "",
      decksUpdatedAt: 0,
      groups: [],
      groupsUpdatedAt: 0,
      customWords: [],
      deletedCustomIds: {},
      progress: {},
      dailyLog: {},
      dailyLogByDeck: {},
      dailyReviewLogByDeck: {},
      dailyTargetByDeck: {},
      resumeSpelling: false,
      lastSyncAt: 0,
    };
  }

  function flushCloudSync() {
    if (!cloudDirty || !USER_STATE.settings.autoSync || !USER_STATE.settings.gistToken) return;
    const wait = Math.max(0, syncCooldownUntil - Date.now());
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      syncTimer = null;
      syncWithGist(true);
    }, wait);
  }

  function saveState(triggerCloud = true, immediateCloud = false) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(USER_STATE));
    if (triggerCloud) {
      cloudDirty = true;
      if (immediateCloud) flushCloudSync();
    }
  }

  function getActiveDeck() {
    if (!USER_STATE.decks.length) {
      return {
        id: "default_deck",
        name: "我的词库",
        examDate: USER_STATE.settings.examDate || "2026-12-29",
        reviewBufferDays: Number(USER_STATE.settings.reviewBufferDays ?? 3),
        batchSize: Number(USER_STATE.settings.batchSize || 10),
        builtin: false,
      };
    }
    return USER_STATE.decks.find((d) => d.id === USER_STATE.activeDeckId) || USER_STATE.decks[0];
  }

  function getDeckGroups(deckId = getActiveDeck().id) {
    return USER_STATE.groups.filter((g) => !g.deckId || g.deckId === deckId);
  }

  function getAllWords(deckId = getActiveDeck().id) {
    const deleted = USER_STATE.deletedCustomIds || {};
    const customs = USER_STATE.customWords.filter((w) => !deleted[w.id]);
    const combined = [...BASE_VOCAB, ...customs].filter((w) => !w.deckId || w.deckId === deckId);
    const dGroups = getDeckGroups(deckId);
    const groupOrder = new Map(dGroups.map((g, idx) => [g.id, idx]));
    return combined.sort((a, b) => {
      const ga = groupOrder.has(a.group) ? groupOrder.get(a.group) : 999;
      const gb = groupOrder.has(b.group) ? groupOrder.get(b.group) : 999;
      if (ga !== gb) return ga - gb;
      return 0;
    });
  }

  function getGroupMap(deckId = getActiveDeck().id) {
    return new Map(getDeckGroups(deckId).map((g) => [g.id, g]));
  }

  function isFullyLearned(rec) {
    return Boolean(rec && (rec.status === "learning" || rec.status === "mastered"));
  }

  /* ========== Dynamic Effort & Rolling-Horizon Balanced Scheduler ========== */
  function estimateDeckEffortParams(allWords, gMap, today, examDate) {
    let learnedCount = 0;
    let totalLapses = 0;
    let repCount = 0;
    let sumInitTau = 0;
    let initCount = 0;

    allWords.forEach((w) => {
      const rec = USER_STATE.progress[w.id];
      if (!isFullyLearned(rec)) return;
      learnedCount += 1;
      totalLapses += Number(rec.lapses || 0);
      repCount += Math.max(1, Number(rec.reps || 1));
      if (rec.reps === 1 && rec.S < 100) {
        sumInitTau += getRecordStability(rec);
        initCount += 1;
      }
    });

    const obsLapseRate = repCount > 0 ? totalLapses / repCount : 0.25;
    const blend = clamp(learnedCount / 25, 0, 1);
    const avgNewRetry = 0.55 * (1 - blend) + clamp(obsLapseRate * 2.1, 0.15, 1.8) * blend;
    const revPenaltyAlpha = 1.2 * (1 - blend) + clamp(0.7 + obsLapseRate * 2.2, 0.65, 2.3) * blend;
    const avgInitTau = initCount >= 5 ? clamp(sumInitTau / initCount, 1.2, 3.8) : 2.6;
    const daysLeft = Math.max(1, diffDays(today, examDate));
    const avgInitS = Number(clamp(retrievability(daysLeft, avgInitTau) * 100, 15, 85).toFixed(1));
    return { avgNewRetry, revPenaltyAlpha, avgInitTau, avgInitS };
  }

  function wordNewEffort(w, gMap, params) {
    const hasSpelling = gMap.get(w?.group)?.spelling !== false;
    return hasSpelling ? (2.0 + params.avgNewRetry) : (1.0 + 0.5 * params.avgNewRetry);
  }

  function wordReviewEffort(S, w, gMap, params) {
    const hasSpelling = gMap.get(w?.group)?.spelling !== false;
    const base = hasSpelling ? 1.15 : 0.75;
    const diffFactor = Math.pow(clamp(1 - Number(S || 0) / 100, 0, 1), 1.4);
    return base * (1 + params.revPenaltyAlpha * diffFactor);
  }

  function solveBalancedSchedule(ctx) {
    const {
      today, examDate, daysToExam, daysLeftForNew,
      allWords, unlearned, todayLearned, gMap, params,
    } = ctx;

    const horizon = Math.max(1, daysToExam);
    const newWindow = Math.max(0, Math.min(daysLeftForNew, horizon));
    const avgNewCost = unlearned.length
      ? unlearned.reduce((acc, w) => acc + wordNewEffort(w, gMap, params), 0) / unlearned.length
      : (1.8 + params.avgNewRetry);
    const avgRevCostInit = 1.05 * (1 + params.revPenaltyAlpha * Math.pow(1 - params.avgInitS / 100, 1.4));

    const knownRevEffort = new Array(horizon).fill(0);
    const knownRevCount = new Array(horizon).fill(0);
    const bufferEarlyPool = [];

    allWords.forEach((w) => {
      const rec = USER_STATE.progress[w.id];
      if (!isFullyLearned(rec) || (rec.S >= 100 && Number(rec.interval || 0) >= 300)) return;
      const effS = getEffectiveS(rec, today, examDate);
      const eff = wordReviewEffort(effS, w, gMap, params);
      const reviewedToday = rec.lastDate === today && Number(rec.reps || 0) >= 2;
      if (reviewedToday) {
        // Count already-completed reviews today so finishing reviews never inflates today's new-word target
        knownRevEffort[0] += eff;
        knownRevCount[0] += 1;
      }
      const offset = diffDays(today, rec.due || today);
      if (offset <= 0) {
        if (!reviewedToday) {
          knownRevEffort[0] += eff;
          knownRevCount[0] += 1;
        }
      } else if (offset < horizon) {
        knownRevEffort[offset] += eff;
        knownRevCount[offset] += 1;
      } else if (effS < 85 && daysToExam > 0) {
        bufferEarlyPool.push({ eff, S: effS });
      }
    });

    // Smoothly spread S < 85 early pulls across the buffer days instead of dumping all on day 1 of buffer
    const bufferDaysCount = Math.max(1, horizon - newWindow);
    if (bufferEarlyPool.length > 0 && horizon > 0) {
      bufferEarlyPool.forEach((item, idx) => {
        const d = newWindow + (idx % bufferDaysCount);
        if (d < horizon) {
          knownRevEffort[d] += item.eff;
          knownRevCount[d] += 1;
        }
      });
    }

    const totalNewToPlan = unlearned.length + todayLearned;
    let nPlan = new Array(newWindow).fill(0);
    const tau1 = params.avgInitTau;
    const i1 = calcIntervalFromStability(tau1, daysToExam, params.avgInitS);
    const tau2 = tau1 * 2.3;
    const s2 = clamp(retrievability(Math.max(1, daysToExam - i1), tau2) * 100, 30, 95);
    const i2 = i1 + calcIntervalFromStability(tau2, Math.max(1, daysToExam - i1), s2);

    if (newWindow > 0 && totalNewToPlan > 0) {
      let cur = new Array(newWindow).fill(totalNewToPlan / newWindow);

      for (let iter = 0; iter < 8; iter++) {
        const projRevEffort = [...knownRevEffort];
        for (let d = 0; d < newWindow; d++) {
          const qty = cur[d];
          if (qty <= 0) continue;
          const spread = (center, weight) => {
            [[center - 1, 0.22], [center, 0.56], [center + 1, 0.22]].forEach(([dayIdx, w]) => {
              if (dayIdx >= 0 && dayIdx < horizon) projRevEffort[dayIdx] += qty * weight * w;
            });
          };
          spread(d + i1, avgRevCostInit);
          spread(d + i2, avgRevCostInit * 0.85);
        }

        const sumRevInWindow = projRevEffort.slice(0, newWindow).reduce((a, b) => a + b, 0);
        const targetE = (sumRevInWindow + totalNewToPlan * avgNewCost) / newWindow;
        const rawNext = new Array(newWindow).fill(0);
        let rawSum = 0;
        for (let d = 0; d < newWindow; d++) {
          const rem = Math.max(0, targetE - projRevEffort[d]);
          rawNext[d] = rem / avgNewCost;
          rawSum += rawNext[d];
        }
        if (rawSum > 0) {
          const scale = totalNewToPlan / rawSum;
          const blended = cur.map((v, d) => v * 0.5 + rawNext[d] * scale * 0.5);
          cur = blended.map((v, d) => {
            const prev = blended[Math.max(0, d - 1)];
            const next = blended[Math.min(newWindow - 1, d + 1)];
            return 0.2 * prev + 0.6 * v + 0.2 * next;
          });
          const cSum = cur.reduce((a, b) => a + b, 0) || 1;
          cur = cur.map((v) => (v * totalNewToPlan) / cSum);
        }
      }

      // Integer rounding preserving sum == totalNewToPlan, clamped >= todayLearned on day 0
      nPlan = cur.map((v) => Math.floor(v));
      let diff = totalNewToPlan - nPlan.reduce((a, b) => a + b, 0);
      const order = cur.map((v, i) => ({ i, frac: v - Math.floor(v) })).sort((a, b) => b.frac - a.frac);
      for (let k = 0; k < order.length && diff > 0; k++) {
        nPlan[order[k].i] += 1;
        diff -= 1;
      }
      if (nPlan[0] < todayLearned) {
        let deficit = todayLearned - nPlan[0];
        nPlan[0] = todayLearned;
        for (let d = 1; d < newWindow && deficit > 0; d++) {
          const take = Math.min(deficit, nPlan[d]);
          nPlan[d] -= take;
          deficit -= take;
        }
      }
    }

    // Build 7-day forecast combining planned new words + projected reviews
    const projEffort = [...knownRevEffort];
    const projRevCnt = [...knownRevCount];
    for (let d = 0; d < newWindow; d++) {
      const qty = nPlan[d];
      if (qty <= 0) continue;
      if (d + i1 < horizon) {
        projEffort[d + i1] += qty * avgRevCostInit;
        projRevCnt[d + i1] += qty;
      }
      if (d + i2 < horizon) {
        projEffort[d + i2] += qty * avgRevCostInit * 0.85;
        projRevCnt[d + i2] += Math.round(qty * 0.85);
      }
    }

    const daysToShow = Math.min(7, horizon);
    const forecast7 = [];
    for (let d = 0; d < daysToShow; d++) {
      const dateStr = addDays(today, d);
      const newCount = d < newWindow ? nPlan[d] : 0;
      const newEffort = Number((newCount * avgNewCost).toFixed(1));
      const revEffort = Number((projEffort[d] || 0).toFixed(1));
      forecast7.push({
        dayOffset: d,
        date: dateStr,
        label: d === 0 ? "今天" : d === 1 ? "明天" : dateStr.slice(5),
        newCount,
        revCount: Math.round(projRevCnt[d] || 0),
        newEffort,
        revEffort,
        totalEffort: Number((newEffort + revEffort).toFixed(1)),
      });
    }

    const todayTarget = newWindow > 0 ? nPlan[0] : 0;
    const todayEffort = forecast7[0]?.totalEffort || 0;
    const avgDailyEffort = forecast7.length
      ? Number((forecast7.reduce((s, x) => s + x.totalEffort, 0) / forecast7.length).toFixed(1))
      : 0;

    return { todayTarget, todayEffort, forecast7, avgDailyEffort, bufferEarlyCount: bufferEarlyPool.length };
  }

  function computePlan() {
    const deck = getActiveDeck();
    const today = todayStr();
    const examDate = deck.examDate || USER_STATE.settings.examDate || "2026-12-29";
    const reviewBufferDays = Number(deck.reviewBufferDays ?? USER_STATE.settings.reviewBufferDays ?? 3);
    const batchSize = Number(deck.batchSize || USER_STATE.settings.batchSize || 10);

    const daysToExam = Math.max(0, diffDays(today, examDate));
    const newDeadline = addDays(examDate, -Math.max(0, reviewBufferDays));
    const daysLeftForNew = Math.max(0, diffDays(today, newDeadline));

    const gMap = getGroupMap(deck.id);
    const allWords = getAllWords(deck.id);
    const inPlanWords = allWords.filter((w) => gMap.get(w.group)?.inPlan !== false);
    const unlearned = inPlanWords.filter((w) => !isFullyLearned(USER_STATE.progress[w.id]));
    const meaningDoneCount = inPlanWords.filter((w) => USER_STATE.progress[w.id]?.status === "meaning_done").length;

    const deckLog = USER_STATE.dailyLogByDeck[deck.id] || {};
    const todayLearned = Number(deckLog[today] ?? (USER_STATE.decks[0]?.id === deck.id ? USER_STATE.dailyLog[today] : 0) ?? 0);

    const params = estimateDeckEffortParams(allWords, gMap, today, examDate);
    const sched = solveBalancedSchedule({
      today, examDate, daysToExam, daysLeftForNew,
      allWords, unlearned, todayLearned, gMap, params,
    });

    // Anchor today's new-word target so completing reviews or mid-session progress never shifts today's quota
    const planSig = `${examDate}|${reviewBufferDays}|${daysLeftForNew}|${inPlanWords.length}`;
    USER_STATE.dailyTargetByDeck = USER_STATE.dailyTargetByDeck || {};
    USER_STATE.dailyTargetByDeck[deck.id] = USER_STATE.dailyTargetByDeck[deck.id] || {};
    const cachedTarget = USER_STATE.dailyTargetByDeck[deck.id][today];
    let stableTodayTarget = sched.todayTarget;
    if (cachedTarget && cachedTarget.sig === planSig && typeof cachedTarget.target === "number") {
      stableTodayTarget = cachedTarget.target;
    } else if (daysLeftForNew > 0) {
      USER_STATE.dailyTargetByDeck[deck.id][today] = { sig: planSig, target: sched.todayTarget };
      saveState(false);
    }

    // Due words for review (smooth early-pull in buffer phase across remaining days)
    const inBufferPhase = daysLeftForNew === 0;
    const naturalDue = [];
    const earlyPullPool = [];
    allWords.forEach((w) => {
      const rec = USER_STATE.progress[w.id];
      if (!isFullyLearned(rec) || (rec.S >= 100 && Number(rec.interval || 0) >= 300)) return;
      const effS = getEffectiveS(rec, today, examDate);
      if (rec.due <= today) {
        naturalDue.push(w);
      } else if (inBufferPhase && effS < 85 && rec.due >= examDate) {
        earlyPullPool.push(w);
      }
    });

    naturalDue.sort((a, b) => getEffectiveS(USER_STATE.progress[a.id], today, examDate) - getEffectiveS(USER_STATE.progress[b.id], today, examDate));
    earlyPullPool.sort((a, b) => getEffectiveS(USER_STATE.progress[a.id], today, examDate) - getEffectiveS(USER_STATE.progress[b.id], today, examDate));
    const bufferQuota = inBufferPhase && earlyPullPool.length
      ? Math.ceil(earlyPullPool.length / Math.max(1, daysToExam))
      : 0;
    const dueWords = [...naturalDue, ...earlyPullPool.slice(0, bufferQuota)];

    const extraReviewPool = allWords
      .filter((w) => {
        const rec = USER_STATE.progress[w.id];
        return isFullyLearned(rec) && !(rec.S >= 100 && Number(rec.interval || 0) >= 300) && rec.due > today;
      })
      .sort((a, b) => {
        const ra = USER_STATE.progress[a.id];
        const rb = USER_STATE.progress[b.id];
        const ta = ra.lastDate === today ? 1 : 0;
        const tb = rb.lastDate === today ? 1 : 0;
        if (ta !== tb) return ta - tb;
        const sa = getEffectiveS(ra, today, examDate);
        const sb = getEffectiveS(rb, today, examDate);
        if (sa !== sb) return sa - sb;
        return String(ra.due || "").localeCompare(String(rb.due || ""));
      });

    const learnedTotal = allWords.filter((w) => isFullyLearned(USER_STATE.progress[w.id])).length;
    const masteredHigh = allWords.filter((w) => isFullyLearned(USER_STATE.progress[w.id]) && getEffectiveS(USER_STATE.progress[w.id], today, examDate) >= 85).length;

    const revLog = (USER_STATE.dailyReviewLogByDeck || {})[deck.id] || {};
    const loggedRev = Number(revLog[today] || 0);
    const fallbackRevCount = allWords.filter((w) => {
      const rec = USER_STATE.progress[w.id];
      return isFullyLearned(rec) && rec.lastDate === today && Number(rec.reps || 0) >= 2;
    }).length;
    const todayReviewed = Math.max(loggedRev, fallbackRevCount);

    return {
      deck,
      today,
      daysToExam,
      daysLeftForNew,
      inBufferPhase,
      todayLearned,
      todayReviewed,
      todayTarget: stableTodayTarget,
      todayEffort: sched.todayEffort,
      avgDailyEffort: sched.avgDailyEffort,
      forecast7: sched.forecast7,
      meaningDoneCount,
      remainingUnlearned: unlearned.length,
      unlearnedQueue: unlearned,
      dueWords,
      extraReviewPool,
      allWords,
      learnedTotal,
      masteredHigh,
      batchSize,
    };
  }

  /* ========== Audio Engine ========== */
  function cleanTtsText(word) {
    return word
      .replace(/\([^)]*\)/g, "")
      .replace(/([A-Za-z'-]+)\/[A-Za-z'-]+/g, "$1")
      .replace(/sb\./g, "somebody")
      .replace(/sth\./g, "something")
      .replace(/\s+/g, " ")
      .trim();
  }

  const BLOB_CACHE = new Map();
  const INFLIGHT_AUDIO = new Map();

  function getAudioSrc(wordObj) {
    return wordObj.audio
      ? wordObj.audio
      : `https://dict.youdao.com/dictvoice?audio=${encodeURIComponent(cleanTtsText(wordObj.word))}&type=2`;
  }

  function preloadWordAudio(wordObj) {
    if (!wordObj || !wordObj.audio) return Promise.resolve(null);
    const src = wordObj.audio;
    if (BLOB_CACHE.has(src)) return Promise.resolve(BLOB_CACHE.get(src));
    if (INFLIGHT_AUDIO.has(src)) return INFLIGHT_AUDIO.get(src);

    const p = fetch(src)
      .then((r) => (r.ok ? r.blob() : null))
      .then((blob) => {
        INFLIGHT_AUDIO.delete(src);
        if (!blob) return null;
        if (BLOB_CACHE.size >= 100) {
          const oldestKey = BLOB_CACHE.keys().next().value;
          const oldestUrl = BLOB_CACHE.get(oldestKey);
          BLOB_CACHE.delete(oldestKey);
          try { URL.revokeObjectURL(oldestUrl); } catch (_) {}
        }
        const blobUrl = URL.createObjectURL(blob);
        BLOB_CACHE.set(src, blobUrl);
        return blobUrl;
      })
      .catch(() => {
        INFLIGHT_AUDIO.delete(src);
        return null;
      });
    INFLIGHT_AUDIO.set(src, p);
    return p;
  }

  function preloadUpcoming(queueIds, wordMap, count = 10) {
    if (!Array.isArray(queueIds) || !wordMap) return;
    queueIds.slice(0, count).forEach((id) => preloadWordAudio(wordMap.get(id)));
  }

  function playWordAudio(wordObj) {
    if (!wordObj) return;
    if (activeAudio) {
      try { activeAudio.pause(); } catch (_) {}
      activeAudio = null;
    }

    const fallbackSpeak = () => {
      if ("speechSynthesis" in window) {
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(cleanTtsText(wordObj.word));
        u.lang = "en-US";
        u.rate = 0.92;
        window.speechSynthesis.speak(u);
      }
    };

    const src = getAudioSrc(wordObj);
    const playUrl = BLOB_CACHE.get(src) || src;
    if (!BLOB_CACHE.has(src) && wordObj.audio) {
      preloadWordAudio(wordObj);
    }

    // Play synchronously inside user gesture so iOS Safari never blocks playback
    const audio = new Audio(playUrl);
    activeAudio = audio;
    audio.play().catch(() => {
      if (wordObj.audio) {
        const online = new Audio(`https://dict.youdao.com/dictvoice?audio=${encodeURIComponent(cleanTtsText(wordObj.word))}&type=2`);
        activeAudio = online;
        online.play().catch(fallbackSpeak);
      } else {
        fallbackSpeak();
      }
    });
  }

  /* ========== Letter-by-Letter Diff & Tolerant Matching ========== */
  function normalizeInput(s) {
    return String(s || "")
      .replace(/[’‘]/g, "'")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function normalizeLoose(s) {
    return String(s || "")
      .replace(/[’‘]/g, "'")
      .replace(/\u2026|\.\.\./g, " ")
      .replace(/\./g, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function expandTargetVariants(targetRaw) {
    const out = new Set();
    const raw = String(targetRaw || "").trim();
    out.add(normalizeLoose(raw));

    // Step 1: expand optional (...) segments
    let parenList = [raw];
    let guard = 0;
    while (guard < 8) {
      let changed = false;
      const next = [];
      for (const item of parenList) {
        const m = item.match(/\(([^)]*)\)/);
        if (m) {
          changed = true;
          next.push(item.slice(0, m.index) + m[1] + item.slice(m.index + m[0].length));
          next.push(item.slice(0, m.index) + item.slice(m.index + m[0].length));
        } else {
          next.push(item);
        }
      }
      parenList = next.slice(0, 32);
      if (!changed) break;
      guard++;
    }

    // Step 2: expand slash alternatives tokenA/tokenB(/tokenC)
    for (const pItem of parenList) {
      let slashList = [pItem];
      let sGuard = 0;
      while (sGuard < 8) {
        let changed = false;
        const next = [];
        for (const item of slashList) {
          const m = item.match(/([^\s]+\/[^\s]+)/);
          if (m) {
            changed = true;
            const opts = m[1].split("/").filter(Boolean);
            for (const opt of opts) {
              next.push(item.slice(0, m.index) + opt + item.slice(m.index + m[0].length));
            }
          } else {
            next.push(item);
          }
        }
        slashList = next.slice(0, 64);
        if (!changed) break;
        sGuard++;
      }
      slashList.forEach((v) => {
        const n = normalizeLoose(v);
        if (n) out.add(n);
      });
    }
    return out;
  }

  function isSpellingMatch(typedRaw, targetRaw) {
    const typed = normalizeLoose(typedRaw);
    if (!typed) return false;
    return expandTargetVariants(targetRaw).has(typed);
  }

  function buildCharDiff(typedRaw, targetRaw) {
    const a = normalizeInput(typedRaw);
    const b = normalizeInput(targetRaw);
    const m = a.length;
    const n = b.length;
    const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
      }
    }
    const out = [];
    let i = m;
    let j = n;
    while (i > 0 || j > 0) {
      if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) {
        out.push(`<span class="diff-ok">${escapeHtml(b[j - 1])}</span>`);
        i--;
        j--;
      } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
        out.push(`<span class="diff-ins">${escapeHtml(b[j - 1])}</span>`);
        j--;
      } else {
        out.push(`<span class="diff-del">${escapeHtml(a[i - 1])}</span>`);
        i--;
      }
    }
    return out.reverse().join("");
  }

  /* ========== Closed-Loop Study Engine ========== */
  function startNewBatch() {
    const plan = computePlan();
    if (!plan.unlearnedQueue.length) {
      showToast("所有纳入规划的词已全部学完！");
      return;
    }
    const gMap = getGroupMap();
    const meaningDone = plan.unlearnedQueue.filter((w) => {
      const rec = USER_STATE.progress[w.id];
      return rec?.status === "meaning_done" && gMap.get(w.group)?.spelling !== false;
    });
    const brandNew = plan.unlearnedQueue.filter((w) => !meaningDone.includes(w));

    const remainToday = Math.max(0, plan.todayTarget - plan.todayLearned);
    const targetSize = (plan.todayTarget > 0 && remainToday > 0)
      ? Math.min(remainToday, plan.unlearnedQueue.length)
      : Math.min(plan.batchSize, plan.unlearnedQueue.length);

    const resumed = meaningDone.slice(0, targetSize);
    const forceSpellOnly = Boolean(USER_STATE.resumeSpelling && resumed.length > 0);
    const needMore = forceSpellOnly ? 0 : Math.max(0, targetSize - resumed.length);
    const fresh = forceSpellOnly ? [] : brandNew.slice(0, needMore);
    const batch = [...resumed, ...fresh];

    const stats = {};
    batch.forEach((w) => {
      const rec = USER_STATE.progress[w.id];
      stats[w.id] = {
        meaningForgets: rec?.status === "meaning_done" ? (rec.meaningForgets || 0) : 0,
        meaningFuzzies: rec?.status === "meaning_done" ? (rec.meaningFuzzies || 0) : 0,
        spellErrors: 0,
        usedHint: false,
        killed: false,
      };
    });

    if (fresh.length > 0) {
      SESSION = {
        kind: "new",
        phase: "meaning",
        batch,
        meaningQueue: fresh.map((w) => w.id),
        spellingQueue: [],
        stats,
        completed: [],
        wordMap: new Map(batch.map((w) => [w.id, w])),
        revealed: false,
        spellChecked: false,
      };
      if (resumed.length > 0) {
        showToast(`已无缝续接上次进度（${resumed.length} 词已过词义）`);
      }
    } else {
      SESSION = {
        kind: "new",
        phase: "spelling",
        batch,
        meaningQueue: [],
        spellingQueue: resumed.map((w) => w.id),
        stats,
        completed: [],
        wordMap: new Map(batch.map((w) => [w.id, w])),
        revealed: false,
        spellChecked: false,
      };
      showToast(`上次词义已全部通过，直接进入拼写闭环 (${resumed.length} 词)`);
    }
    preloadUpcoming(SESSION.phase === "meaning" ? SESSION.meaningQueue : SESSION.spellingQueue, SESSION.wordMap, 10);
    switchTab("study");
    renderStudy();
  }

  function startReviewSession(customList = null, label = null) {
    const plan = computePlan();
    let list;
    let sessionLabel = label;
    if (customList) {
      list = customList;
      sessionLabel = sessionLabel || "专项复习";
    } else if (plan.dueWords.length > 0) {
      list = [...plan.dueWords];
      sessionLabel = sessionLabel || "今日到期复习";
    } else if (plan.extraReviewPool.length > 0) {
      list = plan.extraReviewPool.slice(0, plan.batchSize);
      sessionLabel = sessionLabel || "复习加练";
    } else {
      showToast("当前还没有可复习的已学单词！");
      return;
    }
    if (!list.length) {
      showToast("当前没有需要复习的单词！");
      return;
    }
    const gMap = getGroupMap();
    const stats = {};
    list.forEach((w) => {
      stats[w.id] = { meaningForgets: 0, meaningFuzzies: 0, spellErrors: 0, usedHint: false, killed: false };
    });
    SESSION = {
      kind: "review",
      label: sessionLabel,
      phase: "review",
      batch: list,
      reviewQueue: list.map((w) => w.id),
      stats,
      completed: [],
      wordMap: new Map(list.map((w) => [w.id, w])),
      gMap,
      revealed: false,
      spellChecked: false,
    };
    preloadUpcoming(SESSION.reviewQueue, SESSION.wordMap, 10);
    switchTab("study");
    renderStudy();
  }

  function currentWordId() {
    if (!SESSION) return null;
    if (SESSION.phase === "meaning") return SESSION.meaningQueue[0] || null;
    if (SESSION.phase === "spelling") return SESSION.spellingQueue[0] || null;
    if (SESSION.phase === "review") return SESSION.reviewQueue[0] || null;
    return null;
  }

  function saveUndoSnapshot(wid) {
    if (!SESSION || !wid) return;
    const w = SESSION.wordMap.get(wid);
    const deckId = w?.deckId || getActiveDeck().id;
    const today = todayStr();
    const prevRec = USER_STATE.progress[wid];
    SESSION.undoSnapshot = {
      wid,
      phase: SESSION.phase,
      meaningQueue: [...(SESSION.meaningQueue || [])],
      spellingQueue: [...(SESSION.spellingQueue || [])],
      reviewQueue: [...(SESSION.reviewQueue || [])],
      statsWid: structuredClone(SESSION.stats[wid]),
      completedLen: SESSION.completed.length,
      prevProgress: prevRec ? structuredClone(prevRec) : null,
      prevDailyLog: USER_STATE.dailyLog[today],
      prevDeckDailyLog: USER_STATE.dailyLogByDeck[deckId]?.[today],
      prevDeckReviewLog: USER_STATE.dailyReviewLogByDeck?.[deckId]?.[today],
      deckId,
      today,
      prevResumeSpelling: Boolean(USER_STATE.resumeSpelling),
    };
  }

  function undoLastWord() {
    const snap = SESSION?.undoSnapshot;
    if (!snap) return;
    SESSION.phase = snap.phase;
    if (SESSION.meaningQueue) SESSION.meaningQueue = [...snap.meaningQueue];
    if (SESSION.spellingQueue) SESSION.spellingQueue = [...snap.spellingQueue];
    if (SESSION.reviewQueue) SESSION.reviewQueue = [...snap.reviewQueue];
    SESSION.stats[snap.wid] = structuredClone(snap.statsWid);
    SESSION.completed.length = snap.completedLen;

    if (snap.prevProgress) {
      USER_STATE.progress[snap.wid] = structuredClone(snap.prevProgress);
    } else {
      delete USER_STATE.progress[snap.wid];
    }

    if (snap.prevDailyLog === undefined) delete USER_STATE.dailyLog[snap.today];
    else USER_STATE.dailyLog[snap.today] = snap.prevDailyLog;

    if (USER_STATE.dailyLogByDeck[snap.deckId]) {
      if (snap.prevDeckDailyLog === undefined) delete USER_STATE.dailyLogByDeck[snap.deckId][snap.today];
      else USER_STATE.dailyLogByDeck[snap.deckId][snap.today] = snap.prevDeckDailyLog;
    }

    if (USER_STATE.dailyReviewLogByDeck?.[snap.deckId]) {
      if (snap.prevDeckReviewLog === undefined) delete USER_STATE.dailyReviewLogByDeck[snap.deckId][snap.today];
      else USER_STATE.dailyReviewLogByDeck[snap.deckId][snap.today] = snap.prevDeckReviewLog;
    }

    USER_STATE.resumeSpelling = snap.prevResumeSpelling;
    SESSION.revealed = false;
    SESSION.spellChecked = false;
    SESSION.lastSpellCorrect = false;
    SESSION.undoSnapshot = null;

    saveState(true);
    renderStudy();
    renderHome();
    showToast("已回滚到上一个单词");
  }

  function finalizeWord(wid, mode) {
    const w = SESSION.wordMap.get(wid);
    const st = SESSION.stats[wid];
    const today = todayStr();
    const deck = getActiveDeck();
    const examDate = deck.examDate || USER_STATE.settings.examDate || "2026-12-29";
    const daysToExam = Math.max(0, diffDays(today, examDate));
    const gMap = getGroupMap(deck.id);
    const hasSpelling = gMap.get(w?.group)?.spelling !== false;
    let rec = USER_STATE.progress[wid];
    const wasLearned = isFullyLearned(rec);
    const alreadyCountedThisSession = Boolean(
      SESSION.completed.length && SESSION.completed[SESSION.completed.length - 1].word?.id === wid
    );
    let prevS = rec ? getEffectiveS(rec, today, examDate) : 0;

    if (st.killed) {
      rec = {
        status: "mastered",
        stability: 365,
        S: 100,
        streak: alreadyCountedThisSession ? (rec?.streak || 1) : (rec?.streak || 0) + 1,
        lapses: rec?.lapses || 0,
        reps: alreadyCountedThisSession ? Math.max(1, rec?.reps || 1) : (rec?.reps || 0) + 1,
        interval: 365,
        lastDate: today,
        due: "2099-12-31",
        updatedAt: Date.now(),
      };
      if (!alreadyCountedThisSession) {
        if (mode === "new" && !wasLearned) {
          const deckId = w?.deckId || deck.id;
          USER_STATE.dailyLog[today] = (USER_STATE.dailyLog[today] || 0) + 1;
          USER_STATE.dailyLogByDeck[deckId] = USER_STATE.dailyLogByDeck[deckId] || {};
          USER_STATE.dailyLogByDeck[deckId][today] = (USER_STATE.dailyLogByDeck[deckId][today] || 0) + 1;
        } else if (mode === "review") {
          const deckId = w?.deckId || deck.id;
          USER_STATE.dailyReviewLogByDeck = USER_STATE.dailyReviewLogByDeck || {};
          USER_STATE.dailyReviewLogByDeck[deckId] = USER_STATE.dailyReviewLogByDeck[deckId] || {};
          USER_STATE.dailyReviewLogByDeck[deckId][today] = (USER_STATE.dailyReviewLogByDeck[deckId][today] || 0) + 1;
        }
      }
    } else if (mode === "new") {
      const tau = initialStability(st.meaningForgets, st.meaningFuzzies, st.spellErrors, st.usedHint, hasSpelling);
      const spanToExam = Math.max(1, daysToExam);
      const S = Number(clamp(retrievability(spanToExam, tau) * 100, 1, 99.9).toFixed(1));
      const interval = calcIntervalFromStability(tau, daysToExam, S);
      rec = {
        status: S >= 85 ? "mastered" : "learning",
        stability: tau,
        S,
        streak: st.meaningForgets === 0 && st.spellErrors === 0 && !st.usedHint ? 1 : 0,
        lapses: st.meaningForgets + st.spellErrors,
        reps: 1,
        interval,
        lastDate: today,
        due: addDays(today, interval),
        updatedAt: Date.now(),
      };
      if (!wasLearned) {
        const deckId = w?.deckId || deck.id;
        USER_STATE.dailyLog[today] = (USER_STATE.dailyLog[today] || 0) + 1;
        USER_STATE.dailyLogByDeck[deckId] = USER_STATE.dailyLogByDeck[deckId] || {};
        USER_STATE.dailyLogByDeck[deckId][today] = (USER_STATE.dailyLogByDeck[deckId][today] || 0) + 1;
      }
    } else {
      const passed = st.spellErrors === 0 && st.meaningForgets === 0;
      rec = updateReviewScore(rec || { stability: 2.5, S: 35, streak: 0, lapses: 0, reps: 0 }, {
        passed,
        fuzzy: st.meaningFuzzies > 0,
        spellErrors: st.spellErrors,
        usedHint: st.usedHint,
      }, daysToExam, examDate);
      const deckId = w?.deckId || deck.id;
      USER_STATE.dailyReviewLogByDeck = USER_STATE.dailyReviewLogByDeck || {};
      USER_STATE.dailyReviewLogByDeck[deckId] = USER_STATE.dailyReviewLogByDeck[deckId] || {};
      USER_STATE.dailyReviewLogByDeck[deckId][today] = (USER_STATE.dailyReviewLogByDeck[deckId][today] || 0) + 1;
    }

    USER_STATE.progress[wid] = rec;
    if (alreadyCountedThisSession) {
      SESSION.completed[SESSION.completed.length - 1] = { word: w, prevS, newS: rec.S, interval: rec.interval, killed: st.killed };
    } else {
      SESSION.completed.push({ word: w, prevS, newS: rec.S, interval: rec.interval, killed: st.killed });
    }
    saveState(true);
    return rec;
  }

  function reinsertQueue(queue, wid, offset) {
    queue.splice(Math.min(offset, queue.length), 0, wid);
  }

  function advanceAfterMeaning(rate) {
    const wid = currentWordId();
    if (!wid) return;
    saveUndoSnapshot(wid);
    const st = SESSION.stats[wid];

    if (SESSION.phase === "meaning") {
      SESSION.meaningQueue.shift();
      if (rate === "forget") {
        st.meaningForgets += 1;
        reinsertQueue(SESSION.meaningQueue, wid, 2);
      } else if (rate === "fuzzy") {
        st.meaningFuzzies += 1;
        reinsertQueue(SESSION.meaningQueue, wid, 6);
      } else {
        // Passed meaning: persist immediately per word for cross-device resume
        const gMap = getGroupMap();
        const w = SESSION.wordMap.get(wid);
        if (gMap.get(w.group)?.spelling === false) {
          finalizeWord(wid, "new");
        } else {
          USER_STATE.progress[wid] = {
            status: "meaning_done",
            meaningForgets: st.meaningForgets,
            meaningFuzzies: st.meaningFuzzies,
            updatedAt: Date.now(),
          };
          saveState(true);
        }

        if (SESSION.meaningQueue.length === 0) {
          const needSpell = SESSION.batch
            .filter((item) => !SESSION.stats[item.id].killed && gMap.get(item.group)?.spelling !== false && USER_STATE.progress[item.id]?.status === "meaning_done")
            .map((item) => item.id);

          if (needSpell.length > 0) {
            SESSION.phase = "spelling";
            SESSION.spellingQueue = needSpell;
            USER_STATE.resumeSpelling = true;
            saveState(false);
            showToast(`词义全部通过！解锁拼写闭环 (${needSpell.length} 词)`);
          } else {
            USER_STATE.resumeSpelling = false;
            SESSION.phase = "done";
            saveState(true, true);
          }
        }
      }
    } else if (SESSION.phase === "review") {
      SESSION.reviewQueue.shift();
      if (rate === "forget") {
        st.meaningForgets += 1;
        reinsertQueue(SESSION.reviewQueue, wid, 2);
      } else if (rate === "fuzzy") {
        st.meaningFuzzies += 1;
        finalizeWord(wid, "review");
      } else {
        finalizeWord(wid, "review");
      }
      if (SESSION.reviewQueue.length === 0) {
        SESSION.phase = "done";
        saveState(true, true);
      }
    }

    SESSION.revealed = false;
    SESSION.spellChecked = false;
    renderStudy();
    renderHome();
  }

  function killCurrentWord() {
    const wid = currentWordId();
    if (!wid) return;
    saveUndoSnapshot(wid);
    SESSION.stats[wid].killed = true;
    if (SESSION.phase === "meaning") {
      SESSION.meaningQueue.shift();
      finalizeWord(wid, "new");
      if (SESSION.meaningQueue.length === 0) {
        const gMap = getGroupMap();
        const needSpell = SESSION.batch
          .filter((w) => !SESSION.stats[w.id].killed && gMap.get(w.group)?.spelling !== false && USER_STATE.progress[w.id]?.status === "meaning_done")
          .map((w) => w.id);
        if (needSpell.length > 0) {
          SESSION.phase = "spelling";
          SESSION.spellingQueue = needSpell;
          USER_STATE.resumeSpelling = true;
          saveState(false);
        } else {
          USER_STATE.resumeSpelling = false;
          SESSION.phase = "done";
          saveState(true, true);
        }
      }
    } else if (SESSION.phase === "spelling") {
      SESSION.spellingQueue.shift();
      finalizeWord(wid, SESSION.kind);
      if (SESSION.spellingQueue.length === 0) {
        USER_STATE.resumeSpelling = false;
        SESSION.phase = "done";
        saveState(true, true);
      }
    } else if (SESSION.phase === "review") {
      SESSION.reviewQueue.shift();
      finalizeWord(wid, "review");
      if (SESSION.reviewQueue.length === 0) {
        SESSION.phase = "done";
        saveState(true, true);
      }
    }
    SESSION.revealed = false;
    SESSION.spellChecked = false;
    showToast("已斩词 (S = 100)");
    renderStudy();
    renderHome();
  }

  function submitSpelling() {
    const wid = currentWordId();
    if (!wid || SESSION.spellChecked) return;
    saveUndoSnapshot(wid);
    const w = SESSION.wordMap.get(wid);
    const typed = $("spellInput").value;
    const isCorrect = isSpellingMatch(typed, w.word);
    const st = SESSION.stats[wid];

    if (!isCorrect) {
      st.spellErrors += 1;
    }

    SESSION.spellChecked = true;
    SESSION.lastSpellCorrect = isCorrect;

    $("sDiffBox").innerHTML = isCorrect
      ? `<span class="diff-ok">✓ 拼写正确：${escapeHtml(w.word)}</span>`
      : buildCharDiff(typed, w.word);
    $("btnOverrideCorrect").classList.toggle("hidden", isCorrect);
    $("sCorrectWord").textContent = w.word;
    $("sPhonetic").textContent = w.phonetic || "";
    if (w.example_en) {
      $("sExBox").classList.remove("hidden");
      $("sExEn").innerHTML = w.example_en;
      $("sExZh").textContent = w.example_zh || "";
    } else {
      $("sExBox").classList.add("hidden");
    }

    if (isCorrect) {
      const rec = finalizeWord(wid, SESSION.kind);
      $("sScoreDelta").textContent = `熟悉度 S = ${rec.S} · 下次复习：${rec.interval} 天后 (${rec.due})`;
    } else {
      $("sScoreDelta").textContent = "拼写有误，本轮稍后将再考一次";
    }

    $("sFeedbackArea").classList.remove("hidden");
    $("btnSpellSubmit").classList.add("hidden");
    $("btnSpellGiveUp")?.classList.add("hidden");
    playWordAudio(w);
    $("btnSpellNext").focus();
  }

  function giveUpSpelling() {
    const wid = currentWordId();
    if (!wid || SESSION.spellChecked) return;
    saveUndoSnapshot(wid);
    const w = SESSION.wordMap.get(wid);
    const st = SESSION.stats[wid];
    st.spellErrors += 1;

    SESSION.spellChecked = true;
    SESSION.lastSpellCorrect = false;

    $("sDiffBox").innerHTML = `<span class="diff-ins">答案：${escapeHtml(w.word)}</span>`;
    $("btnOverrideCorrect").classList.add("hidden");
    $("sCorrectWord").textContent = w.word;
    $("sPhonetic").textContent = w.phonetic || "";
    if (w.example_en) {
      $("sExBox").classList.remove("hidden");
      $("sExEn").innerHTML = w.example_en;
      $("sExZh").textContent = w.example_zh || "";
    } else {
      $("sExBox").classList.add("hidden");
    }
    $("sScoreDelta").textContent = "已记为本轮拼写生词，稍后将再考一次";
    $("sFeedbackArea").classList.remove("hidden");
    $("btnSpellSubmit").classList.add("hidden");
    $("btnSpellGiveUp")?.classList.add("hidden");
    playWordAudio(w);
    $("btnSpellNext").focus();
  }

  function overrideSpellAsCorrect() {
    const wid = currentWordId();
    if (!wid || !SESSION?.spellChecked || SESSION.lastSpellCorrect) return;
    SESSION.stats[wid].spellErrors = Math.max(0, SESSION.stats[wid].spellErrors - 1);
    SESSION.lastSpellCorrect = true;
    finalizeWord(wid, SESSION.kind);
    showToast("✓ 已纠正为拼对并结算");
    nextAfterSpelling();
  }

  function nextAfterSpelling() {
    const wid = currentWordId();
    if (!wid) return;
    if (SESSION.phase === "spelling") {
      SESSION.spellingQueue.shift();
      if (!SESSION.lastSpellCorrect) {
        reinsertQueue(SESSION.spellingQueue, wid, 3);
      }
      if (SESSION.spellingQueue.length === 0) {
        USER_STATE.resumeSpelling = false;
        SESSION.phase = "done";
        saveState(true, true);
      }
    } else if (SESSION.phase === "review") {
      SESSION.reviewQueue.shift();
      if (!SESSION.lastSpellCorrect) {
        reinsertQueue(SESSION.reviewQueue, wid, 3);
      }
      if (SESSION.reviewQueue.length === 0) {
        SESSION.phase = "done";
        saveState(true, true);
      }
    }
    SESSION.spellChecked = false;
    renderStudy();
    renderHome();
  }

  /* ========== Rendering ========== */
  function switchTab(tab) {
    $$(".nav-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    $$(".mnav-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    $$(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${tab}`));
    if (tab === "home") renderHome();
    if (tab === "study") renderStudy();
    if (tab === "library") renderLibrary();
    if (tab === "settings") renderSettings();
  }

  function renderHome() {
    const plan = computePlan();
    const deck = plan.deck;
    const deckGroups = getDeckGroups(deck.id);

    $("topDeckLabel").textContent = `${deck.name} ▾`;
    $("cdDays").textContent = plan.daysToExam;
    $("phasePill").textContent = plan.inBufferPhase ? "考前纯复习冲刺期" : "新词推进期";
    $("phasePill").className = plan.inBufferPhase ? "pill warn" : "pill";
    $("homeDateTitle").textContent = `${plan.today} · 今日任务`;

    $("homeTodayDone").textContent = plan.todayLearned;
    $("homeTodayTarget").textContent = plan.todayTarget > 0 && plan.todayLearned > plan.todayTarget
      ? `${plan.todayTarget} · 超额 +${plan.todayLearned - plan.todayTarget}`
      : plan.todayTarget;
    $("homePlanHint").textContent = plan.inBufferPhase
      ? "纯复习期不再排新词"
      : `距纯复习期 ${plan.daysLeftForNew} 天 · 尚余 ${plan.remainingUnlearned} 新词` + (plan.meaningDoneCount > 0 ? ` · ${plan.meaningDoneCount} 词待拼写` : "");

    // Render 7-day effort-balanced forecast
    const fcCard = $("homeForecastCard");
    if (fcCard) {
      const fc = plan.forecast7 || [];
      fcCard.classList.toggle("hidden", fc.length === 0);
      if (fc.length > 0) {
        const maxE = Math.max(1, ...fc.map((d) => d.totalEffort));
        const todayPasses = Math.round(plan.todayEffort || 0);
        const avgPasses = Math.round(plan.avgDailyEffort || 0);
        const remainNew = Math.max(0, plan.todayTarget - plan.todayLearned);
        $("homeForecastMeta").textContent = plan.inBufferPhase
          ? `考前冲刺均摊 · 未来 ${fc.length} 天日均约 ${avgPasses} 次过卡`
          : remainNew === 0 && plan.todayTarget > 0
            ? `今日目标已达成 ✓ · 未来 ${fc.length} 天日均负载约 ${avgPasses} 次过卡`
            : `今日预计过卡约 ${todayPasses} 次 · 未来 ${fc.length} 天日均约 ${avgPasses} 次（新词+复习总负载已均衡）`;

        $("homeForecastChart").innerHTML = fc.map((d) => {
          const newH = Math.round((d.newEffort / maxE) * 100);
          const revH = Math.round((d.revEffort / maxE) * 100);
          const totalItems = d.newCount + d.revCount;
          return `
            <div class="fc-col ${d.dayOffset === 0 ? "is-today" : ""}" title="${d.date}：新词 ${d.newCount} + 复习 ${d.revCount}（预计过卡 ${Math.round(d.totalEffort)} 次）">
              <div class="fc-cnt">${totalItems}</div>
              <div class="fc-bar-wrap">
                <div class="fc-seg-rev" style="height:${revH}%"></div>
                <div class="fc-seg-new" style="height:${newH}%"></div>
              </div>
              <div class="fc-day">${escapeHtml(d.label)}</div>
            </div>
          `;
        }).join("");
      }
    }

    $("homeDueCount").textContent = plan.dueWords.length;
    if ($("homeTodayRevDone")) $("homeTodayRevDone").textContent = plan.todayReviewed;
    $("homeDueHint").textContent = plan.inBufferPhase ? "优先消灭 S < 85 薄弱词" : "按熟悉度 S 从低到高";

    const pctMastery = plan.allWords.length ? Math.round((plan.learnedTotal / plan.allWords.length) * 100) : 0;
    $("homeMasteryRate").textContent = `${pctMastery}%`;
    $("homeMasteredDetail").textContent = `${plan.learnedTotal} / ${plan.allWords.length} 已学 · ${plan.masteredHigh} 极熟`;

    const pctToday = plan.todayTarget > 0 ? Math.min(100, Math.round((plan.todayLearned / plan.todayTarget) * 100)) : 100;
    $("homeTodayBar").style.width = `${pctToday}%`;

    const revBtn = $("btnStartReview");
    if (plan.dueWords.length > 0) {
      revBtn.textContent = `开始复习 (${plan.dueWords.length} 词)`;
      revBtn.disabled = false;
    } else if (plan.extraReviewPool.length > 0) {
      const extraCnt = Math.min(plan.batchSize, plan.extraReviewPool.length);
      revBtn.textContent = `今日复习已清零 ✓ · 加练 (+${extraCnt} 词)`;
      revBtn.disabled = false;
    } else {
      revBtn.textContent = "开始复习 (0)";
      revBtn.disabled = true;
    }

    const newBtn = $("btnStartNew");
    if (plan.remainingUnlearned === 0) {
      newBtn.className = "btn btn-ok btn-lg";
      newBtn.textContent = "新词已全部学完 ✓";
      newBtn.disabled = true;
    } else if (plan.todayTarget > 0 && plan.todayLearned < plan.todayTarget) {
      const remainToday = plan.todayTarget - plan.todayLearned;
      newBtn.className = "btn btn-accent btn-lg";
      newBtn.textContent = plan.todayLearned === 0
        ? `开始学习（今日目标 ${plan.todayTarget} 词）`
        : `继续学习（今日还差 ${remainToday} 词）`;
      newBtn.disabled = false;
    } else {
      newBtn.className = "btn btn-ok btn-lg";
      const nextCount = Math.min(plan.batchSize, plan.remainingUnlearned);
      newBtn.textContent = plan.todayTarget > 0
        ? `今日已达标 ✓ · 再来一组 (+${nextCount} 词)`
        : `再来一组 (+${nextCount} 词)`;
      newBtn.disabled = false;
    }

    // Group progress
    $("homeGroupList").innerHTML = deckGroups.map((g) => {
      const words = plan.allWords.filter((w) => w.group === g.id);
      const learned = words.filter((w) => isFullyLearned(USER_STATE.progress[w.id]));
      const avgS = learned.length
        ? (learned.reduce((acc, w) => acc + getEffectiveS(USER_STATE.progress[w.id], plan.today, deck.examDate), 0) / learned.length).toFixed(1)
        : "0.0";
      const pct = words.length ? Math.round((learned.length / words.length) * 100) : 0;
      return `
        <div class="gp-item">
          <div class="gp-top">
            <div class="gp-name">
              <span>${escapeHtml(g.name)}</span>
              <span class="badge-tag">${g.spelling ? "词义+拼写" : "仅背词义"}</span>
              ${g.inPlan ? "" : `<span class="badge-tag">不计入规划</span>`}
            </div>
            <div class="gp-meta">${learned.length} / ${words.length} 词 (${pct}%) · 均分 S=${avgS}</div>
          </div>
          <div class="mini-bar"><div style="width:${pct}%"></div></div>
        </div>
      `;
    }).join("");
  }

  function renderSummaryList() {
    if (!SESSION) return;
    const mode = SESSION.summarySort || "default";
    $$("[data-sumsort]").forEach((b) => b.classList.toggle("active", b.dataset.sumsort === mode));
    const list = [...SESSION.completed];
    if (mode === "asc") list.sort((a, b) => (a.newS ?? 0) - (b.newS ?? 0));
    else if (mode === "desc") list.sort((a, b) => (b.newS ?? 0) - (a.newS ?? 0));
    $("sumList").innerHTML = list.map((item) => `
      <div class="sum-row">
        <span><strong>${escapeHtml(item.word.word)}</strong> <small style="color:var(--text-muted)">${escapeHtml(item.word.zh)}</small></span>
        <span class="badge-tag ${sClass(item.newS)}">${item.killed ? "已斩 S=100" : `S=${item.newS} · ${item.interval}天后`}</span>
      </div>
    `).join("");
  }

  function getPhraseBadgeText(wordStr) {
    const raw = String(wordStr || "").trim();
    const countTokens = (s) =>
      s
        .replace(/\.{2,}|…/g, " ")
        .trim()
        .split(/\s+/)
        .filter((t) => /[A-Za-z0-9]/.test(t)).length;
    const minCnt = countTokens(raw.replace(/\([^)]*\)/g, " "));
    const maxCnt = countTokens(raw.replace(/[()]/g, ""));
    if (maxCnt <= 1) return "";
    if (minCnt > 0 && minCnt !== maxCnt) return `词组 · ${minCnt}~${maxCnt} 词`;
    return `词组 · ${Math.max(minCnt, maxCnt)} 词`;
  }

  function renderStudy() {
    if (!SESSION) {
      $("studyEmptyState").classList.remove("hidden");
      $("studyActiveArea").classList.add("hidden");
      const plan = computePlan();
      if (plan.dueWords.length > 0) {
        $("btnEmptyReview").textContent = `开始复习 (${plan.dueWords.length} 词)`;
        $("btnEmptyReview").disabled = false;
      } else if (plan.extraReviewPool.length > 0) {
        $("btnEmptyReview").textContent = `复习加练 (+${Math.min(plan.batchSize, plan.extraReviewPool.length)} 词)`;
        $("btnEmptyReview").disabled = false;
      } else {
        $("btnEmptyReview").textContent = "开始复习 (0)";
        $("btnEmptyReview").disabled = true;
      }
      $("btnEmptyNew").disabled = plan.remainingUnlearned === 0;
      return;
    }

    $("studyEmptyState").classList.add("hidden");
    $("studyActiveArea").classList.remove("hidden");
    if ($("btnUndoWord")) $("btnUndoWord").classList.toggle("hidden", !SESSION.undoSnapshot);

    if (SESSION.phase === "done") {
      $("meaningCard").classList.add("hidden");
      $("spellingCard").classList.add("hidden");
      $("summaryCard").classList.remove("hidden");
      $("studyModeBadge").textContent = "本组完成";
      $("studyCounter").textContent = `${SESSION.completed.length} 词`;
      $("studyProgressBar").style.width = "100%";

      const plan = computePlan();
      const remainToday = Math.max(0, plan.todayTarget - plan.todayLearned);
      const nextBtn = $("btnNextBatch");

      $("sumSub").textContent = `共巩固 ${SESSION.completed.length} 个词，动态规划与记忆熟悉度已实时更新`;
      renderSummaryList();

      if (SESSION.kind === "new" && plan.todayTarget > 0 && remainToday > 0) {
        $("sumTitle").textContent = `本轮完成，今日还差 ${remainToday} 词`;
        nextBtn.textContent = `继续学习（今日还差 ${remainToday} 词）`;
        nextBtn.className = "btn btn-accent";
      } else if (SESSION.kind === "new" && plan.todayTarget > 0 && remainToday === 0) {
        $("sumTitle").textContent = "今日任务已达标！";
        nextBtn.textContent = `超量加练：再来一组 (+${Math.min(plan.batchSize, plan.remainingUnlearned)} 词)`;
        nextBtn.className = "btn btn-ok";
      } else {
        $("sumTitle").textContent = SESSION.kind === "new" ? "本组加练完成！" : "本轮复习完成！";
        nextBtn.textContent = `再来一组 (+${Math.min(plan.batchSize, plan.remainingUnlearned)} 词)`;
        nextBtn.className = "btn btn-accent";
      }

      nextBtn.classList.toggle("hidden", plan.remainingUnlearned === 0);
      const revAfterBtn = $("btnGoReviewAfter");
      if (plan.dueWords.length > 0) {
        revAfterBtn.classList.remove("hidden");
        revAfterBtn.textContent = `去复习到期词 (${plan.dueWords.length} 词)`;
      } else if (plan.extraReviewPool.length > 0) {
        revAfterBtn.classList.remove("hidden");
        revAfterBtn.textContent = `复习加练 (+${Math.min(plan.batchSize, plan.extraReviewPool.length)} 词)`;
      } else {
        revAfterBtn.classList.add("hidden");
      }
      return;
    }

    $("summaryCard").classList.add("hidden");
    const wid = currentWordId();
    const w = SESSION.wordMap.get(wid);
    const rec = USER_STATE.progress[wid];
    const gMap = getGroupMap();
    const grp = gMap.get(w.group);

    let showSpelling = false;
    let remaining = 0;
    let total = SESSION.batch.length;

    if (SESSION.phase === "meaning") {
      showSpelling = false;
      remaining = SESSION.meaningQueue.length;
      $("studyModeBadge").textContent = "新词 · 1. 词义过关";
      preloadUpcoming(SESSION.meaningQueue, SESSION.wordMap, 10);
    } else if (SESSION.phase === "spelling") {
      showSpelling = true;
      remaining = SESSION.spellingQueue.length;
      $("studyModeBadge").textContent = "新词 · 2. 拼写闭环";
      preloadUpcoming(SESSION.spellingQueue, SESSION.wordMap, 10);
    } else {
      remaining = SESSION.reviewQueue.length;
      showSpelling = grp?.spelling !== false;
      $("studyModeBadge").textContent = `${SESSION.label || "到期复习"} · ${showSpelling ? "拼写" : "词义"}`;
      preloadUpcoming(SESSION.reviewQueue, SESSION.wordMap, 10);
    }

    $("studyCounter").textContent = `本轮剩余 ${remaining} 词`;
    const pct = total ? Math.max(5, Math.round(((total - remaining) / total) * 100)) : 0;
    $("studyProgressBar").style.width = `${pct}%`;

    const effS = isFullyLearned(rec) ? getEffectiveS(rec) : 0;
    const phraseTag = getPhraseBadgeText(w.word);
    const badgesHtml = `
      <span class="badge-tag">${escapeHtml(grp?.name || w.group)}</span>
      ${w.unit ? `<span class="badge-tag">${escapeHtml(w.unit)}</span>` : ""}
      ${w.cet6 ? `<span class="badge-tag">★六级</span>` : ""}
      ${phraseTag ? `<span class="badge-tag badge-phrase">${phraseTag}</span>` : ""}
      ${isFullyLearned(rec) ? `<span class="badge-tag ${sClass(effS)}">S=${effS}</span>` : `<span class="badge-tag">新词</span>`}
    `;

    if (!showSpelling) {
      $("spellingCard").classList.add("hidden");
      $("meaningCard").classList.remove("hidden");
      $("mBadges").innerHTML = badgesHtml;
      $("mWord").textContent = w.word;
      $("mPhonetic").textContent = w.phonetic || "";
      $("mPos").textContent = w.pos || "";
      $("mZh").textContent = w.zh;
      if (w.example_en) {
        $("mExBox").classList.remove("hidden");
        $("mExEn").innerHTML = w.example_en;
        $("mExZh").textContent = w.example_zh || "";
      } else {
        $("mExBox").classList.add("hidden");
      }

      $("mRevealArea").classList.toggle("hidden", !SESSION.revealed);
      $("mPreRevealActions").classList.toggle("hidden", SESSION.revealed);
      $("mPostRevealActions").classList.toggle("hidden", !SESSION.revealed);

      if (!SESSION.revealed && USER_STATE.settings.autoPlayAudio) {
        playWordAudio(w);
      }
    } else {
      $("meaningCard").classList.add("hidden");
      $("spellingCard").classList.remove("hidden");
      $("sBadges").innerHTML = badgesHtml;
      $("sZh").textContent = w.zh;
      $("sPos").textContent = w.pos || "";
      $("sHintText").classList.add("hidden");
      $("sHintText").textContent = "";

      if (!SESSION.spellChecked) {
        $("sFeedbackArea").classList.add("hidden");
        $("btnSpellSubmit").classList.remove("hidden");
        $("btnSpellGiveUp")?.classList.remove("hidden");
        $("spellInput").placeholder = phraseTag ? `输入英文${phraseTag}（空格分隔）…` : "输入英文单词…";
        $("spellInput").value = "";
        setTimeout(() => $("spellInput").focus(), 40);
      }
    }
  }

  function renderLibrary() {
    const deck = getActiveDeck();
    const allWords = getAllWords(deck.id);
    const deckGroups = getDeckGroups(deck.id);
    const gMap = getGroupMap(deck.id);
    const q = $("libSearch").value.trim().toLowerCase();
    const gf = $("libGroupFilter").value || "all";
    const sf = $("libStatusFilter").value || "all";

    // Sync group filter options
    const prevGf = $("libGroupFilter").value || "all";
    $("libGroupFilter").innerHTML = `<option value="all">全部分组</option>` +
      deckGroups.map((g) => `<option value="${g.id}">${escapeHtml(g.name)}</option>`).join("");
    $("libGroupFilter").value = [...$("libGroupFilter").options].some((o) => o.value === prevGf) ? prevGf : "all";

    const filtered = allWords.filter((w) => {
      if (gf !== "all" && w.group !== gf) return false;
      const rec = USER_STATE.progress[w.id];
      const effS = isFullyLearned(rec) ? getEffectiveS(rec) : 0;
      if (sf === "new" && isFullyLearned(rec)) return false;
      if (sf === "learning" && (!isFullyLearned(rec) || effS >= 85)) return false;
      if (sf === "weak" && (!isFullyLearned(rec) || effS >= 50)) return false;
      if (sf === "mastered" && (!isFullyLearned(rec) || effS < 85)) return false;
      if (sf === "lapsed" && (!rec || !rec.lapses)) return false;
      if (q && !w.word.toLowerCase().includes(q) && !w.zh.toLowerCase().includes(q)) return false;
      return true;
    });

    $("libSummary").textContent = `显示 ${filtered.length} / 共 ${allWords.length} 词（含自定义 ${USER_STATE.customWords.filter((x) => !USER_STATE.deletedCustomIds[x.id]).length} 词）`;

    const slice = filtered.slice(0, libLimit);
    $("wordList").innerHTML = slice.map((w) => {
      const rec = USER_STATE.progress[w.id];
      const grpName = gMap.get(w.group)?.name || w.group;
      const effS = isFullyLearned(rec) ? getEffectiveS(rec) : 0;
      const sBadge = isFullyLearned(rec)
        ? `<span class="badge-tag ${sClass(effS)}">S=${effS}</span>`
        : rec?.status === "meaning_done"
          ? `<span class="badge-tag s-mid">待拼写</span>`
          : `<span class="badge-tag">未学</span>`;
      return `
        <div class="word-row">
          <div class="wr-main">
            <div class="wr-top">
              <span class="wr-word">${escapeHtml(w.word)}</span>
              ${w.phonetic ? `<span class="phonetic" style="font-size:13px">${escapeHtml(w.phonetic)}</span>` : ""}
              ${w.pos ? `<span class="pos-tag" style="font-size:12px">${escapeHtml(w.pos)}</span>` : ""}
              <span class="badge-tag">${escapeHtml(grpName)}</span>
              ${sBadge}
            </div>
            <div class="wr-zh">${escapeHtml(w.zh)}</div>
          </div>
          <div class="wr-right">
            <button class="audio-btn" data-playid="${w.id}">美音</button>
            ${w.custom ? `<button class="btn btn-ghost btn-xs" data-delid="${w.id}">删</button>` : ""}
          </div>
        </div>
      `;
    }).join("") || `<div class="card-sub">没有找到匹配的单词。</div>`;

    $("libMoreWrap").classList.toggle("hidden", filtered.length <= libLimit);

    $$("[data-playid]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const w = allWords.find((x) => x.id === btn.dataset.playid);
        playWordAudio(w);
      });
    });

    $$("[data-delid]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.delid;
        USER_STATE.deletedCustomIds[id] = Date.now();
        USER_STATE.customWords = USER_STATE.customWords.filter((x) => x.id !== id);
        delete USER_STATE.progress[id];
        saveState(true);
        renderLibrary();
        renderHome();
        showToast("已删除自定义词条");
      });
    });
  }

  function renderSettings() {
    const s = USER_STATE.settings;
    const deck = getActiveDeck();
    const deckGroups = getDeckGroups(deck.id);

    $("setDeckName").value = deck.name;
    $("btnDeleteDeck").classList.toggle("hidden", Boolean(deck.builtin) || USER_STATE.decks.length <= 1);
    $("setPlannerDeckSub").textContent = `当前作用于：${deck.name}`;
    if (!$("newDeckExamDate").value) $("newDeckExamDate").value = addDays(todayStr(), 30);

    $("setExamDate").value = deck.examDate || s.examDate;
    $("setBufferDays").value = deck.reviewBufferDays ?? s.reviewBufferDays;
    $("setBatchSize").value = String(deck.batchSize || s.batchSize);
    $("setAutoPlay").checked = Boolean(s.autoPlayAudio);
    $("setAutoSync").checked = Boolean(s.autoSync);
    $("setGistToken").value = s.gistToken || "";

    $("setGroupSwitches").innerHTML = deckGroups.map((g) => `
      <div class="gm-item">
        <strong>${escapeHtml(g.name)}</strong>
        <div class="gm-controls">
          <label><input type="checkbox" data-gspell="${g.id}" ${g.spelling ? "checked" : ""}> 拼写</label>
          <label><input type="checkbox" data-gplan="${g.id}" ${g.inPlan ? "checked" : ""}> 纳入规划</label>
        </div>
      </div>
    `).join("");

    $$("[data-gspell]").forEach((cb) => {
      cb.addEventListener("change", () => {
        const grp = USER_STATE.groups.find((x) => x.id === cb.dataset.gspell);
        if (grp) {
          grp.spelling = cb.checked;
          USER_STATE.groupsUpdatedAt = Date.now();
          saveState(true);
          renderHome();
        }
      });
    });

    $$("[data-gplan]").forEach((cb) => {
      cb.addEventListener("change", () => {
        const grp = USER_STATE.groups.find((x) => x.id === cb.dataset.gplan);
        if (grp) {
          grp.inPlan = cb.checked;
          USER_STATE.groupsUpdatedAt = Date.now();
          saveState(true);
          renderHome();
        }
      });
    });

    updateSyncUI(USER_STATE.lastSyncAt ? `上次同步：${new Date(USER_STATE.lastSyncAt).toLocaleString()}` : "未绑定云同步（仅保存在本设备浏览器）");
  }

  /* ========== GitHub Gist Bidirectional Cloud Sync ========== */
  function updateSyncUI(statusLine, stateClass = "") {
    if ($("setSyncStatus") && statusLine) $("setSyncStatus").textContent = statusLine;
    const ring = $("logoSyncRing");
    const btn = $("btnSwitchDeck");
    let cls = "ring-local";
    let tip = "当前仅本地保存 · 点击切换或管理词库";
    if (!USER_STATE.settings.gistToken) {
      cls = "ring-local";
    } else if (stateClass === "busy") {
      cls = "ring-busy";
      tip = "正在云同步… · 点击切换或管理词库";
    } else if (stateClass === "err") {
      cls = "ring-err";
      tip = "云同步失败 · 点击切换或管理词库";
    } else {
      cls = "ring-ok";
      tip = "已与云端同步 ✓ · 点击切换或管理词库";
    }
    if (ring) ring.className = "logo-ring " + cls;
    if (btn) btn.title = tip;
  }

  function mergeStates(local, remote) {
    if (!remote || typeof remote !== "object") return local;
    const merged = structuredClone(local);

    // Merge progress per word by latest updatedAt
    const rProg = remote.progress || {};
    for (const [wid, rRec] of Object.entries(rProg)) {
      const lRec = merged.progress[wid];
      if (!lRec || (rRec.updatedAt || 0) > (lRec.updatedAt || 0)) {
        merged.progress[wid] = rRec;
      }
    }

    // Merge deleted tombstones & customWords
    const rDel = remote.deletedCustomIds || {};
    for (const [id, ts] of Object.entries(rDel)) {
      merged.deletedCustomIds[id] = Math.max(merged.deletedCustomIds[id] || 0, ts);
    }
    const cwMap = new Map();
    [...(merged.customWords || []), ...(remote.customWords || [])].forEach((w) => {
      if (merged.deletedCustomIds[w.id]) return;
      const prev = cwMap.get(w.id);
      if (!prev || (w.updatedAt || 0) > (prev.updatedAt || 0)) cwMap.set(w.id, w);
    });
    merged.customWords = Array.from(cwMap.values());

    // Merge decks, groups & settings by timestamp (preserving local token/gistId)
    if ((remote.decksUpdatedAt || 0) > (merged.decksUpdatedAt || 0) && Array.isArray(remote.decks) && remote.decks.length) {
      merged.decks = remote.decks;
      merged.decksUpdatedAt = remote.decksUpdatedAt;
    }
    if ((remote.groupsUpdatedAt || 0) > (merged.groupsUpdatedAt || 0) && Array.isArray(remote.groups)) {
      merged.groups = remote.groups;
      merged.groupsUpdatedAt = remote.groupsUpdatedAt;
    }
    if ((remote.settingsUpdatedAt || 0) > (merged.settingsUpdatedAt || 0) && remote.settings) {
      merged.settings = {
        ...merged.settings,
        ...remote.settings,
        gistToken: merged.settings.gistToken,
        gistId: merged.settings.gistId || remote.settings.gistId || "",
      };
      merged.settingsUpdatedAt = remote.settingsUpdatedAt;
    }

    // Merge dailyLog & dailyLogByDeck max per date
    const rLog = remote.dailyLog || {};
    for (const [dt, cnt] of Object.entries(rLog)) {
      merged.dailyLog[dt] = Math.max(merged.dailyLog[dt] || 0, cnt);
    }
    const rLogByDeck = remote.dailyLogByDeck || {};
    for (const [did, dMap] of Object.entries(rLogByDeck)) {
      merged.dailyLogByDeck[did] = merged.dailyLogByDeck[did] || {};
      for (const [dt, cnt] of Object.entries(dMap || {})) {
        merged.dailyLogByDeck[did][dt] = Math.max(merged.dailyLogByDeck[did][dt] || 0, cnt);
      }
    }
    merged.dailyReviewLogByDeck = merged.dailyReviewLogByDeck || {};
    const rRevByDeck = remote.dailyReviewLogByDeck || {};
    for (const [did, dMap] of Object.entries(rRevByDeck)) {
      merged.dailyReviewLogByDeck[did] = merged.dailyReviewLogByDeck[did] || {};
      for (const [dt, cnt] of Object.entries(dMap || {})) {
        merged.dailyReviewLogByDeck[did][dt] = Math.max(merged.dailyReviewLogByDeck[did][dt] || 0, cnt);
      }
    }
    merged.dailyTargetByDeck = merged.dailyTargetByDeck || {};
    const rTgtByDeck = remote.dailyTargetByDeck || {};
    for (const [did, dMap] of Object.entries(rTgtByDeck)) {
      merged.dailyTargetByDeck[did] = merged.dailyTargetByDeck[did] || {};
      for (const [dt, obj] of Object.entries(dMap || {})) {
        if (!merged.dailyTargetByDeck[did][dt] && obj) {
          merged.dailyTargetByDeck[did][dt] = obj;
        }
      }
    }
    return merged;
  }

  function canonicalSyncJson(stateObj) {
    if (!stateObj) return "";
    const copy = structuredClone(stateObj);
    if (copy.settings) delete copy.settings.gistToken;
    delete copy.lastSyncAt;
    return JSON.stringify(copy);
  }

  async function syncWithGist(silent = false) {
    const token = USER_STATE.settings.gistToken?.trim();
    if (!token) {
      if (!silent) showToast("请先在设置中填写 GitHub Token");
      return;
    }
    if (syncInFlight) {
      syncPendingAfter = true;
      return;
    }
    const now = Date.now();
    if (silent && now < syncCooldownUntil) {
      clearTimeout(syncTimer);
      syncTimer = setTimeout(() => {
        syncTimer = null;
        syncWithGist(true);
      }, syncCooldownUntil - now);
      return;
    }

    syncInFlight = true;
    updateSyncUI("正在连接 GitHub Gist…", "busy");
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
    };

    try {
      let gistId = USER_STATE.settings.gistId;
      let remoteObj = null;

      if (!gistId) {
        const listResp = await fetch("https://api.github.com/gists?per_page=50", { headers });
        if (!listResp.ok) throw new Error(`HTTP ${listResp.status}`);
        const gists = await listResp.json();
        const found = gists.find((g) => g.files && g.files[GIST_FILENAME]);
        if (found) gistId = found.id;
      }

      if (gistId) {
        const gResp = await fetch(`https://api.github.com/gists/${gistId}`, { headers });
        if (gResp.ok) {
          const gData = await gResp.json();
          const fileObj = gData.files?.[GIST_FILENAME];
          if (fileObj && fileObj.content) {
            remoteObj = JSON.parse(fileObj.content);
          }
        } else if (gResp.status === 404) {
          gistId = "";
        } else if (gResp.status === 403 || gResp.status === 429) {
          const retryAfter = Number(gResp.headers.get("retry-after") || 0);
          const err = new Error(`GET ${gResp.status}`);
          err.status = gResp.status;
          err.retryAfter = retryAfter;
          throw err;
        }
      }

      USER_STATE = mergeStates(USER_STATE, remoteObj);
      if (gistId) USER_STATE.settings.gistId = gistId;

      const localCanon = canonicalSyncJson(USER_STATE);
      const remoteCanon = canonicalSyncJson(remoteObj);

      if (gistId && remoteObj && localCanon === remoteCanon) {
        cloudDirty = false;
        USER_STATE.lastSyncAt = Date.now();
        saveState(false);
        updateSyncUI(`云端已是最新 · ${new Date().toLocaleTimeString()}`, "ok");
        renderHome();
        if (!silent) showToast("云端已是最新 ✓");
        return;
      }

      // Strip sensitive token before uploading to Gist
      const payload = structuredClone(USER_STATE);
      delete payload.settings.gistToken;
      const body = JSON.stringify({
        description: "LA4 Vocab Progress Sync",
        public: false,
        files: {
          [GIST_FILENAME]: { content: JSON.stringify(payload) },
        },
      });

      if (gistId) {
        const upd = await fetch(`https://api.github.com/gists/${gistId}`, { method: "PATCH", headers, body });
        if (!upd.ok) {
          const retryAfter = Number(upd.headers.get("retry-after") || 0);
          const err = new Error(`PATCH ${upd.status}`);
          err.status = upd.status;
          err.retryAfter = retryAfter;
          throw err;
        }
      } else {
        const crt = await fetch("https://api.github.com/gists", { method: "POST", headers, body });
        if (!crt.ok) {
          const retryAfter = Number(crt.headers.get("retry-after") || 0);
          const err = new Error(`POST ${crt.status}`);
          err.status = crt.status;
          err.retryAfter = retryAfter;
          throw err;
        }
        const created = await crt.json();
        USER_STATE.settings.gistId = created.id;
      }

      cloudDirty = false;
      USER_STATE.lastSyncAt = Date.now();
      saveState(false);
      updateSyncUI(`云同步成功 · ${new Date().toLocaleTimeString()}`, "ok");
      renderHome();
      if (!silent) showToast("双向云同步成功 ✓");
    } catch (err) {
      if (err.status === 403 || err.status === 429) {
        const waitSec = clamp(err.retryAfter || 180, 60, 600);
        syncCooldownUntil = Date.now() + waitSec * 1000;
        clearTimeout(syncTimer);
        syncTimer = setTimeout(() => {
          syncTimer = null;
          syncWithGist(true);
        }, waitSec * 1000);
        const msg = `GitHub 每小时写入额度冷却中，${Math.ceil(waitSec / 60)} 分钟后自动重试（本地进度已安全保存）`;
        updateSyncUI(msg, "busy");
        if (!silent) showToast(msg);
      } else {
        updateSyncUI(`同步失败：${err.message}`, "err");
        if (!silent) showToast(`同步失败：${err.message}`);
      }
    } finally {
      syncInFlight = false;
      if (syncPendingAfter) {
        syncPendingAfter = false;
        if (cloudDirty && Date.now() >= syncCooldownUntil) flushCloudSync();
      }
    }
  }

  /* ========== Modals: Add Word & Manage Groups ========== */
  function openAddWordModal() {
    const deckGroups = getDeckGroups();
    if (!deckGroups.length) {
      USER_STATE.groups.push({
        id: `g_${Date.now()}`,
        name: "默认分组",
        spelling: true,
        inPlan: true,
        deckId: getActiveDeck().id,
        builtin: false,
      });
      USER_STATE.groupsUpdatedAt = Date.now();
      saveState(true);
    }
    const opts = getDeckGroups().map((g) => `<option value="${g.id}">${escapeHtml(g.name)}</option>`).join("");
    $("addWordGroup").innerHTML = opts;
    $("addBatchGroup").innerHTML = opts;
    $("addWordModal").classList.remove("hidden");
  }

  function openGroupsModal() {
    renderGroupsManager();
    $("groupsModal").classList.remove("hidden");
  }

  function renderGroupsManager() {
    const deckGroups = getDeckGroups();
    $("groupsManagerList").innerHTML = deckGroups.map((g, idx) => `
      <div class="gm-item">
        <div><strong>${escapeHtml(g.name)}</strong></div>
        <div class="gm-controls">
          <button class="btn btn-ghost btn-xs" data-gup="${g.id}" ${idx === 0 ? "disabled" : ""}>↑</button>
          <button class="btn btn-ghost btn-xs" data-gdn="${g.id}" ${idx === deckGroups.length - 1 ? "disabled" : ""}>↓</button>
          <label><input type="checkbox" data-gmspell="${g.id}" ${g.spelling ? "checked" : ""}> 拼写</label>
          <label><input type="checkbox" data-gmplan="${g.id}" ${g.inPlan ? "checked" : ""}> 规划</label>
          ${g.builtin ? "" : `<button class="btn btn-ghost btn-xs" data-gmdel="${g.id}">删</button>`}
        </div>
      </div>
    `).join("");

    $$("[data-gup]").forEach((b) => b.addEventListener("click", () => {
      const idx = USER_STATE.groups.findIndex((x) => x.id === b.dataset.gup);
      const dGroups = getDeckGroups();
      const dIdx = dGroups.findIndex((x) => x.id === b.dataset.gup);
      if (dIdx > 0) {
        const prevIdx = USER_STATE.groups.findIndex((x) => x.id === dGroups[dIdx - 1].id);
        [USER_STATE.groups[prevIdx], USER_STATE.groups[idx]] = [USER_STATE.groups[idx], USER_STATE.groups[prevIdx]];
        USER_STATE.groupsUpdatedAt = Date.now();
        saveState(true);
        renderGroupsManager();
        renderHome();
      }
    }));
    $$("[data-gdn]").forEach((b) => b.addEventListener("click", () => {
      const idx = USER_STATE.groups.findIndex((x) => x.id === b.dataset.gdn);
      const dGroups = getDeckGroups();
      const dIdx = dGroups.findIndex((x) => x.id === b.dataset.gdn);
      if (dIdx >= 0 && dIdx < dGroups.length - 1) {
        const nextIdx = USER_STATE.groups.findIndex((x) => x.id === dGroups[dIdx + 1].id);
        [USER_STATE.groups[nextIdx], USER_STATE.groups[idx]] = [USER_STATE.groups[idx], USER_STATE.groups[nextIdx]];
        USER_STATE.groupsUpdatedAt = Date.now();
        saveState(true);
        renderGroupsManager();
        renderHome();
      }
    }));
    $$("[data-gmspell]").forEach((cb) => cb.addEventListener("change", () => {
      const grp = USER_STATE.groups.find((x) => x.id === cb.dataset.gmspell);
      if (grp) { grp.spelling = cb.checked; USER_STATE.groupsUpdatedAt = Date.now(); saveState(true); renderHome(); }
    }));
    $$("[data-gmplan]").forEach((cb) => cb.addEventListener("change", () => {
      const grp = USER_STATE.groups.find((x) => x.id === cb.dataset.gmplan);
      if (grp) { grp.inPlan = cb.checked; USER_STATE.groupsUpdatedAt = Date.now(); saveState(true); renderHome(); }
    }));
    $$("[data-gmdel]").forEach((b) => b.addEventListener("click", () => {
      const gid = b.dataset.gmdel;
      USER_STATE.groups = USER_STATE.groups.filter((x) => x.id !== gid);
      USER_STATE.groupsUpdatedAt = Date.now();
      saveState(true);
      renderGroupsManager();
      renderHome();
    }));
  }

  /* ========== Event Bindings ========== */
  function bindEvents() {
    $$(".nav-btn, .mnav-btn").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));

    $("btnThemeToggle").addEventListener("click", (e) => {
      e.stopPropagation();
      const pop = $("themePopover");
      if (!pop) return;
      const open = pop.classList.toggle("hidden");
      $("btnThemeToggle").setAttribute("aria-expanded", String(!open));
    });
    $$("[data-theme-pick]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const picked = btn.dataset.themePick;
        applyTheme(picked, true);
        $("themePopover")?.classList.add("hidden");
        $("btnThemeToggle")?.setAttribute("aria-expanded", "false");
        showToast(`已切换至：${THEME_META[normalizeTheme(picked)].label}`);
      });
    });
    document.addEventListener("click", (e) => {
      const pop = $("themePopover");
      if (!pop || pop.classList.contains("hidden")) return;
      if (!e.target.closest(".theme-switcher-wrap")) {
        pop.classList.add("hidden");
        $("btnThemeToggle")?.setAttribute("aria-expanded", "false");
      }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        $("themePopover")?.classList.add("hidden");
        $("btnThemeToggle")?.setAttribute("aria-expanded", "false");
      }
    });

    $("btnQuickSync").addEventListener("click", () => syncWithGist(false));
    $("btnStartReview").addEventListener("click", () => startReviewSession());
    $("btnStartNew").addEventListener("click", () => startNewBatch());
    $("btnEmptyReview").addEventListener("click", () => startReviewSession());
    $("btnEmptyNew").addEventListener("click", () => startNewBatch());
    $("btnExitStudy").addEventListener("click", () => {
      flushCloudSync();
      switchTab("home");
    });
    $("btnUndoWord").addEventListener("click", undoLastWord);
    $("btnBackHome").addEventListener("click", () => { SESSION = null; switchTab("home"); });
    $("btnNextBatch").addEventListener("click", () => startNewBatch());
    $$("[data-sumsort]").forEach((b) => b.addEventListener("click", () => {
      if (!SESSION) return;
      SESSION.summarySort = b.dataset.sumsort;
      renderSummaryList();
    }));
    $("btnGoReviewAfter").addEventListener("click", () => startReviewSession());

    $("btnMeaningAudio").addEventListener("click", () => playWordAudio(SESSION?.wordMap.get(currentWordId())));
    $("btnRevealMeaning").addEventListener("click", () => { SESSION.revealed = true; renderStudy(); });
    $$("[data-rate]").forEach((b) => b.addEventListener("click", () => advanceAfterMeaning(b.dataset.rate)));
    $("btnKillMeaning").addEventListener("click", killCurrentWord);
    $("btnKillMeaning2").addEventListener("click", killCurrentWord);
    $("btnKillSpell").addEventListener("click", killCurrentWord);

    $("btnSpellHint").addEventListener("click", () => {
      const wid = currentWordId();
      if (!wid) return;
      const w = SESSION.wordMap.get(wid);
      SESSION.stats[wid].usedHint = true;
      const masked = w.word.split(" ").map((p) => p[0] + "_".repeat(Math.max(1, p.length - 1))).join(" ");
      $("sHintText").textContent = masked;
      $("sHintText").classList.remove("hidden");
      $("spellInput").focus();
    });
    $("btnSpellAudioHint").addEventListener("click", () => {
      const wid = currentWordId();
      if (!wid) return;
      SESSION.stats[wid].usedHint = true;
      playWordAudio(SESSION.wordMap.get(wid));
      $("spellInput").focus();
    });
    $("btnSpellReplay").addEventListener("click", () => playWordAudio(SESSION?.wordMap.get(currentWordId())));
    $("spellForm").addEventListener("submit", (e) => { e.preventDefault(); submitSpelling(); });
    $("btnSpellGiveUp")?.addEventListener("click", giveUpSpelling);
    $("btnSpellNext").addEventListener("click", nextAfterSpelling);
    $("btnOverrideCorrect").addEventListener("click", overrideSpellAsCorrect);

    // Keyboard shortcuts on desktop
    document.addEventListener("keydown", (e) => {
      if (!$("tab-study").classList.contains("active") || !SESSION) return;
      if (document.activeElement && ["INPUT", "TEXTAREA"].includes(document.activeElement.tagName)) return;
      if (e.code === "Space" && !$("meaningCard").classList.contains("hidden") && !SESSION.revealed) {
        e.preventDefault();
        SESSION.revealed = true;
        renderStudy();
      } else if ($("meaningCard").classList.contains("hidden") === false && SESSION.revealed) {
        if (e.key === "1") advanceAfterMeaning("forget");
        if (e.key === "2") advanceAfterMeaning("fuzzy");
        if (e.key === "3") advanceAfterMeaning("know");
      } else if (e.code === "Tab") {
        e.preventDefault();
        playWordAudio(SESSION.wordMap.get(currentWordId()));
      } else if (e.key === "Enter" && !$("spellingCard").classList.contains("hidden") && SESSION.spellChecked) {
        e.preventDefault();
        nextAfterSpelling();
      }
    });

    // Library filters & modals
    $("libSearch").addEventListener("input", () => { libLimit = 60; renderLibrary(); });
    $("libGroupFilter").addEventListener("change", () => { libLimit = 60; renderLibrary(); });
    $("libStatusFilter").addEventListener("change", () => { libLimit = 60; renderLibrary(); });
    $("btnLibMore").addEventListener("click", () => { libLimit += 60; renderLibrary(); });
    $("btnPracticeWeak").addEventListener("click", () => {
      const weaks = getAllWords().filter((w) => {
        const rec = USER_STATE.progress[w.id];
        return isFullyLearned(rec) && (getEffectiveS(rec) < 55 || rec.lapses > 0);
      }).sort((a, b) => getEffectiveS(USER_STATE.progress[a.id]) - getEffectiveS(USER_STATE.progress[b.id]));
      startReviewSession(weaks.slice(0, 25), "薄弱/错词专项");
    });

    $("btnOpenAddWord").addEventListener("click", openAddWordModal);
    $("btnCloseAddWord").addEventListener("click", () => $("addWordModal").classList.add("hidden"));
    $$("[data-addtab]").forEach((b) => b.addEventListener("click", () => {
      $$("[data-addtab]").forEach((x) => x.classList.toggle("active", x === b));
      $("addSinglePane").classList.toggle("hidden", b.dataset.addtab !== "single");
      $("addBatchPane").classList.toggle("hidden", b.dataset.addtab !== "batch");
    }));

    $("btnSubmitSingleWord").addEventListener("click", () => {
      const word = $("addWordEn").value.trim();
      const zh = $("addWordZh").value.trim();
      if (!word || !zh) return showToast("请填写英文单词和中文释义");
      USER_STATE.customWords.push({
        id: `c_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        word,
        deckId: getActiveDeck().id,
        group: $("addWordGroup").value,
        unit: "自定义",
        cet6: false,
        phonetic: $("addWordPho").value.trim(),
        pos: $("addWordPos").value.trim(),
        zh,
        audio: "",
        example_en: $("addWordExEn").value.trim(),
        example_zh: $("addWordExZh").value.trim(),
        custom: true,
        updatedAt: Date.now(),
      });
      $("addWordEn").value = ""; $("addWordZh").value = ""; $("addWordPho").value = "";
      $("addWordPos").value = ""; $("addWordExEn").value = ""; $("addWordExZh").value = "";
      $("addWordModal").classList.add("hidden");
      saveState(true);
      renderLibrary();
      renderHome();
      showToast("已添加单词 ✓");
    });

    $("btnSubmitBatchWords").addEventListener("click", () => {
      const lines = $("addBatchText").value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const grp = $("addBatchGroup").value;
      let added = 0;
      lines.forEach((line, idx) => {
        const parts = line.split(/\s*\|\s*|\t|,/).map((p) => p.trim());
        if (parts.length >= 2 && parts[0] && parts[parts.length - 1]) {
          const word = parts[0];
          const phonetic = parts.length >= 4 ? parts[1] : "";
          const pos = parts.length >= 4 ? parts[2] : (parts.length === 3 ? parts[1] : "");
          const zh = parts[parts.length - 1];
          USER_STATE.customWords.push({
            id: `c_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 5)}`,
            word, deckId: getActiveDeck().id, group: grp, unit: "自定义", cet6: false, phonetic, pos, zh,
            audio: "", example_en: "", example_zh: "", custom: true, updatedAt: Date.now(),
          });
          added++;
        }
      });
      $("addBatchText").value = "";
      $("addWordModal").classList.add("hidden");
      saveState(true);
      renderLibrary();
      renderHome();
      showToast(`批量导入 ${added} 个词条 ✓`);
    });

    $("btnOpenGroups").addEventListener("click", openGroupsModal);
    $("btnCloseGroups").addEventListener("click", () => $("groupsModal").classList.add("hidden"));

    // Beginner guide modal
    const copyPrompt = async (elId) => {
      const txt = $(elId).textContent.trim();
      try {
        await navigator.clipboard.writeText(txt);
        showToast("已复制提示词，直接发给你的 AI 助手即可 ✓");
      } catch (_) {
        prompt("请手动复制下方提示词：", txt);
      }
    };
    $("btnOpenGuide").addEventListener("click", () => $("guideModal").classList.remove("hidden"));
    $("btnCloseGuide").addEventListener("click", () => $("guideModal").classList.add("hidden"));
    $$("[data-guidetab]").forEach((b) => b.addEventListener("click", () => {
      $$("[data-guidetab]").forEach((x) => x.classList.toggle("active", x === b));
      $("guideDeployPane").classList.toggle("hidden", b.dataset.guidetab !== "deploy");
      $("guideCustomPane").classList.toggle("hidden", b.dataset.guidetab !== "custom");
      $("guideManualPane").classList.toggle("hidden", b.dataset.guidetab !== "manual");
    }));
    $("btnCopyPromptDeploy").addEventListener("click", () => copyPrompt("promptDeployText"));
    $("btnCopyPromptCustom").addEventListener("click", () => copyPrompt("promptCustomText"));
    $("btnCreateGroup").addEventListener("click", () => {
      const name = $("newGroupName").value.trim();
      if (!name) return;
      USER_STATE.groups.push({
        id: `g_${Date.now()}`,
        name,
        deckId: getActiveDeck().id,
        spelling: true,
        inPlan: true,
        builtin: false,
      });
      $("newGroupName").value = "";
      USER_STATE.groupsUpdatedAt = Date.now();
      saveState(true);
      renderGroupsManager();
      renderHome();
    });

    // Deck switcher modal
    const openDeckSwitchModal = () => {
      const curId = getActiveDeck().id;
      const today = todayStr();
      $("deckSwitchList").innerHTML = USER_STATE.decks.map((d) => {
        const dDays = Math.max(0, diffDays(today, d.examDate || USER_STATE.settings.examDate));
        const isActive = d.id === curId;
        return `
          <button type="button" class="deck-opt ${isActive ? "active" : ""}" data-pickdeck="${d.id}">
            <div>
              <strong>${escapeHtml(d.name)}</strong>
              <div style="font-size:12px;color:var(--text-muted)">考期 ${d.examDate} · 剩余 ${dDays} 天</div>
            </div>
            <span>${isActive ? "✓ 当前" : "切换 →"}</span>
          </button>
        `;
      }).join("");
      $$("[data-pickdeck]").forEach((b) => b.addEventListener("click", () => {
        USER_STATE.activeDeckId = b.dataset.pickdeck;
        SESSION = null;
        $("deckSwitchModal").classList.add("hidden");
        saveState(true);
        renderHome();
        showToast(`已切换到「${getActiveDeck().name}」`);
      }));
      $("deckSwitchModal").classList.remove("hidden");
    };
    $("btnSwitchDeck").addEventListener("click", openDeckSwitchModal);
    $("btnCloseDeckSwitch").addEventListener("click", () => $("deckSwitchModal").classList.add("hidden"));
    $("btnManageDecksFromModal").addEventListener("click", () => {
      $("deckSwitchModal").classList.add("hidden");
      switchTab("settings");
    });

    // Per-deck independent plan settings
    $("setDeckName").addEventListener("change", () => {
      const deck = getActiveDeck();
      const val = $("setDeckName").value.trim();
      if (!val) {
        $("setDeckName").value = deck.name;
        return;
      }
      deck.name = val;
      USER_STATE.decksUpdatedAt = Date.now();
      saveState(true);
      renderHome();
      renderSettings();
      showToast("词库名称已更新 ✓");
    });
    $("btnCreateDeck").addEventListener("click", () => {
      const name = $("newDeckName").value.trim();
      if (!name) return showToast("请输入新词库名称");
      const examDate = $("newDeckExamDate").value || addDays(todayStr(), 30);
      const newDeck = {
        id: `deck_${Date.now()}`,
        name,
        examDate,
        reviewBufferDays: 3,
        batchSize: 10,
        builtin: false,
      };
      USER_STATE.decks.push(newDeck);
      USER_STATE.groups.push({
        id: `g_${Date.now()}`,
        name: "默认分组",
        deckId: newDeck.id,
        spelling: true,
        inPlan: true,
        builtin: false,
      });
      USER_STATE.activeDeckId = newDeck.id;
      USER_STATE.decksUpdatedAt = Date.now();
      USER_STATE.groupsUpdatedAt = Date.now();
      $("newDeckName").value = "";
      SESSION = null;
      saveState(true);
      renderHome();
      renderSettings();
      showToast(`已创建并切换到「${name}」✓`);
    });
    $("btnDeleteDeck").addEventListener("click", () => {
      const deck = getActiveDeck();
      if (deck.builtin || USER_STATE.decks.length <= 1) return;
      if (!confirm(`确定删除词库「${deck.name}」及其自定义词条吗？`)) return;
      USER_STATE.decks = USER_STATE.decks.filter((d) => d.id !== deck.id);
      USER_STATE.groups = USER_STATE.groups.filter((g) => g.deckId !== deck.id);
      USER_STATE.customWords = USER_STATE.customWords.filter((w) => w.deckId !== deck.id);
      USER_STATE.activeDeckId = USER_STATE.decks[0]?.id || "";
      USER_STATE.decksUpdatedAt = Date.now();
      USER_STATE.groupsUpdatedAt = Date.now();
      SESSION = null;
      saveState(true);
      renderHome();
      renderSettings();
      showToast("已删除词库");
    });

    // Settings (applied to active deck independently)
    $("setExamDate").addEventListener("change", () => {
      const deck = getActiveDeck();
      deck.examDate = $("setExamDate").value || "2026-12-29";
      USER_STATE.decksUpdatedAt = Date.now();
      saveState(true);
      renderHome();
    });
    $("setBufferDays").addEventListener("change", () => {
      const deck = getActiveDeck();
      deck.reviewBufferDays = clamp(Number($("setBufferDays").value || 0), 0, 14);
      USER_STATE.decksUpdatedAt = Date.now();
      saveState(true);
      renderHome();
    });
    $("setBatchSize").addEventListener("change", () => {
      const deck = getActiveDeck();
      deck.batchSize = Number($("setBatchSize").value || 10);
      USER_STATE.decksUpdatedAt = Date.now();
      saveState(true);
      renderHome();
    });
    $("setAutoPlay").addEventListener("change", () => {
      USER_STATE.settings.autoPlayAudio = $("setAutoPlay").checked;
      USER_STATE.settingsUpdatedAt = Date.now();
      saveState(true);
    });
    $("setAutoSync").addEventListener("change", () => {
      USER_STATE.settings.autoSync = $("setAutoSync").checked;
      saveState(false);
    });

    $("btnSaveAndSync").addEventListener("click", async () => {
      USER_STATE.settings.gistToken = $("setGistToken").value.trim();
      saveState(false);
      await syncWithGist(false);
    });

    $("btnMakePairCode").addEventListener("click", async () => {
      if (!USER_STATE.settings.gistToken) return showToast("请先填写 Token 并同步一次");
      const code = btoa(JSON.stringify({ t: USER_STATE.settings.gistToken, g: USER_STATE.settings.gistId || "" }));
      try {
        await navigator.clipboard.writeText(code);
        showToast("手机配对码已复制，到手机「设置」粘贴绑定即可");
      } catch (_) {
        prompt("请复制下面这串手机配对码：", code);
      }
    });

    $("btnUsePairCode").addEventListener("click", async () => {
      const code = prompt("请粘贴电脑端生成的手机配对码：");
      if (!code) return;
      try {
        const obj = JSON.parse(atob(code.trim()));
        if (!obj.t) throw new Error("无效配对码");
        USER_STATE.settings.gistToken = obj.t;
        USER_STATE.settings.gistId = obj.g || "";
        $("setGistToken").value = obj.t;
        saveState(false);
        await syncWithGist(false);
      } catch (_) {
        showToast("配对码格式无效");
      }
    });

    $("btnExportJson").addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(USER_STATE, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `la4_vocab_backup_${todayStr()}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });

    $("btnImportJson").addEventListener("click", () => $("importFileInput").click());
    $("importFileInput").addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(String(reader.result));
          USER_STATE = mergeStates(USER_STATE, parsed);
          saveState(true);
          renderHome();
          showToast("备份导入成功 ✓");
        } catch (_) {
          showToast("JSON 文件格式错误");
        }
      };
      reader.readAsText(file);
    });

    $("btnResetProgress").addEventListener("click", () => {
      if (!confirm("确定清空全部背诵进度吗？（建议先导出备份）")) return;
      USER_STATE.progress = {};
      USER_STATE.dailyLog = {};
      saveState(true);
      renderHome();
      showToast("进度已清空");
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushCloudSync();
    });
    window.addEventListener("pagehide", () => flushCloudSync());
  }

  /* ========== Init ========== */
  async function init() {
    const previewTheme = new URLSearchParams(window.location.search).get("theme");
    applyTheme(previewTheme || USER_STATE.settings.theme || "editorial", false);

    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const isStandalone = window.navigator.standalone === true || window.matchMedia("(display-mode: standalone)").matches;
    if (isIOS && !isStandalone && !localStorage.getItem("wp_ios_banner_dismissed")) {
      $("iosInstallBanner")?.classList.remove("hidden");
    }
    $("btnDismissIosBanner")?.addEventListener("click", () => {
      $("iosInstallBanner")?.classList.add("hidden");
      localStorage.setItem("wp_ios_banner_dismissed", "1");
    });

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("sw.js").catch(() => {});
    }

    try {
      const resp = await fetch("data/vocab.json");
      if (resp.ok) {
        const bundle = await resp.json();
        if (Array.isArray(bundle)) {
          BASE_VOCAB = bundle;
        } else if (bundle && Array.isArray(bundle.words)) {
          BASE_VOCAB = bundle.words;
          if (bundle.deck && !USER_STATE.decks.some((d) => d.id === bundle.deck.id)) {
            USER_STATE.decks.unshift({
              id: bundle.deck.id,
              name: bundle.deck.name || "我的词库",
              examDate: USER_STATE.settings.examDate || bundle.deck.examDate || "2026-12-29",
              reviewBufferDays: Number(USER_STATE.settings.reviewBufferDays ?? bundle.deck.reviewBufferDays ?? 3),
              batchSize: Number(USER_STATE.settings.batchSize || bundle.deck.batchSize || 10),
              builtin: true,
            });
            if (!USER_STATE.activeDeckId) USER_STATE.activeDeckId = bundle.deck.id;
            // Migrate legacy dailyLog into this deck
            if (Object.keys(USER_STATE.dailyLog || {}).length && !USER_STATE.dailyLogByDeck[bundle.deck.id]) {
              USER_STATE.dailyLogByDeck[bundle.deck.id] = { ...USER_STATE.dailyLog };
            }
          }
          if (Array.isArray(bundle.groups)) {
            bundle.groups.forEach((bg) => {
              const existing = USER_STATE.groups.find((g) => g.id === bg.id);
              if (!existing) {
                USER_STATE.groups.push(bg);
              } else if (!existing.deckId && bg.deckId) {
                existing.deckId = bg.deckId;
              }
            });
          }
        }
      }
    } catch (_) {
      BASE_VOCAB = [];
    }

    if (!USER_STATE.decks.length) {
      const fallbackDeck = {
        id: "my_vocab",
        name: "我的词库",
        examDate: USER_STATE.settings.examDate || addDays(todayStr(), 30),
        reviewBufferDays: 3,
        batchSize: 10,
        builtin: false,
      };
      USER_STATE.decks.push(fallbackDeck);
      USER_STATE.activeDeckId = fallbackDeck.id;
      if (!USER_STATE.groups.length) {
        USER_STATE.groups.push({ id: "default", name: "默认分组", deckId: fallbackDeck.id, spelling: true, inPlan: true, builtin: false });
      }
    }
    if (!USER_STATE.activeDeckId || !USER_STATE.decks.some((d) => d.id === USER_STATE.activeDeckId)) {
      USER_STATE.activeDeckId = USER_STATE.decks[0].id;
    }

    bindEvents();
    renderHome();
    updateSyncUI();

    if (USER_STATE.settings.autoSync && USER_STATE.settings.gistToken) {
      syncWithGist(true);
    }
  }

  init();
})();
