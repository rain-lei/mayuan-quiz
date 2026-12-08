(function () {
  "use strict";

  const STORAGE_KEY = "mayuan_quiz_state_v1";
  const STATS_API_BASE = window.location.protocol === "file:" ? null : "./api/stats";
  const QUESTIONS = Array.isArray(window.QUESTION_BANK) ? window.QUESTION_BANK : [];
  const QUESTION_MAP = new Map(QUESTIONS.map((q) => [q.id, q]));

  const SECTION_META = {
    single: { label: "单选题", tagClass: "tag-single", desc: "单选客观题，附教材页码解析" },
    multiple: { label: "多选题", tagClass: "tag-multiple", desc: "含四选与五选，错选漏选均有提示" },
    judge: { label: "判断题", tagClass: "tag-judge", desc: "判断正误题，附教材依据" },
    short: { label: "知识卡片", tagClass: "tag-short", desc: "高频考点整理，含结论要点、教材解析与关联客观题" },
  };

  const CHAPTERS = [
    { key: "导论", title: "导论", sub: "马克思主义概述与基本特征" },
    { key: "第一章", title: "第一章", sub: "世界的物质性及发展规律" },
    { key: "第二章", title: "第二章", sub: "实践与认识及其发展规律" },
    { key: "第三章", title: "第三章", sub: "人类社会及其发展规律" },
    { key: "第四章", title: "第四章", sub: "资本主义的本质及规律" },
    { key: "第五章", title: "第五章", sub: "资本主义的发展及其趋势" },
    { key: "第六章", title: "第六章", sub: "社会主义的发展及其规律" },
    { key: "第七章", title: "第七章", sub: "共产主义崇高理想及其最终实现" },
  ];

  const LETTERS = ["A", "B", "C", "D", "E", "F"];

  function todayStr() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function defaultPersistedState() {
    return {
      theme: "light",
      records: {}, // { [id]: { status: 'mastered'|'wrong'|'fuzzy', attempts: n, correctCount: n, lastAt: ts } }
      wrongBook: {}, // { [id]: { count: n, lastWrong: ts } }
      favorites: {}, // { [id]: ts }
      doubts: {}, // { [id]: ts }
      notes: {}, // { [id]: string }
      daily: { date: todayStr(), count: 0 },
      settings: {
        reciteMode: false,
        shuffleOptions: false,
        autoNext: false,
        autoRemoveWrong: true,
        showSidebar: typeof window !== "undefined" ? window.innerWidth > 680 : true,
        examShuffleOptions: true,
        enabledSections: {
          single: true,
          multiple: true,
          judge: true,
          short: true,
        },
      },
      lastSession: null, // { title, mode, ids: [], index: 0 }
      examHistory: [], // [{ date, title, score, totalScore, accuracy, durationSec }]
      syncId: null, // 4-letter uppercase code, e.g. 'KMPQ'
      syncPin: "", // local cached PIN for auto-sync on this device
      syncHasPin: false,
      syncToken: "", // 30-day HMAC device token issued after passing human CAPTCHA
      kfToken: "", // 30-day HMAC actor token for 2026 开发区真题 imports & per-person exam quotas
      localKf2026: { existing: {}, cards: [], myVotes: {} }, // offline fallback store
      autoSync: true,
      lastSyncedAt: 0,
    };
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultPersistedState();
      const parsed = JSON.parse(raw);
      const base = defaultPersistedState();
      const merged = {
        ...base,
        ...parsed,
        settings: {
          ...base.settings,
          ...(parsed.settings || {}),
          enabledSections: {
            ...base.settings.enabledSections,
            ...((parsed.settings && parsed.settings.enabledSections) || {}),
          },
        },
        daily: parsed.daily && parsed.daily.date === todayStr() ? parsed.daily : { date: todayStr(), count: 0 },
      };
      if (!Object.values(merged.settings.enabledSections).some(Boolean)) {
        merged.settings.enabledSections = { ...base.settings.enabledSections };
      }
      return merged;
    } catch {
      return defaultPersistedState();
    }
  }

  const store = loadState();

  // Prune any persisted IDs that were removed during deduplication (preserve dynamic kf26-* cards)
  function pruneStaleIds() {
    let changed = false;
    for (const mapKey of ["records", "wrongBook", "favorites", "doubts", "notes"]) {
      for (const id of Object.keys(store[mapKey] || {})) {
        if (!QUESTION_MAP.has(id) && !id.startsWith("kf26-")) {
          delete store[mapKey][id];
          changed = true;
        }
      }
    }
    if (store.lastSession && Array.isArray(store.lastSession.ids)) {
      const valid = store.lastSession.ids.filter((id) => QUESTION_MAP.has(id) || id.startsWith("kf26-"));
      if (valid.length !== store.lastSession.ids.length) {
        store.lastSession = valid.length
          ? { ...store.lastSession, ids: valid, index: Math.min(store.lastSession.index || 0, valid.length - 1) }
          : null;
        changed = true;
      }
    }
    if (changed) saveState();
  }
  pruneStaleIds();

  // ================= 2026 KAIFAQU EXAM DATA & QUOTA =================
  const KF2026_CACHE_KEY = "mayuan_kf2026_cache_v1";
  const KF2026_LIMITS = { single: 20, multiple: 10, judge: 10, total: 40 };
  const KF2026_OPEN_AT_DEFAULT = 1796688600; // 2026-12-08 08:10:00 CST (UTC+8)
  const KF2026_CONCEPT_TAGS = [
    { key: "marx", label: "马克思主义特征", chapter: "导论", kws: ["马克思主义", "鲜明特征", "人民性", "实践性", "科学性", "发展性", "共产党宣言", "反杜林论"] },
    { key: "two-comb", label: "两个结合", chapter: "导论", kws: ["两个结合", "中国化时代化", "中华优秀传统文化", "具体实际"] },
    { key: "matter", label: "物质与意识", chapter: "第一章", kws: ["物质", "意识", "客观实在", "唯物主义", "唯心主义", "时空", "运动", "静止", "人工智能"] },
    { key: "link-dev", label: "联系与发展", chapter: "第一章", kws: ["联系", "发展", "新事物", "旧事物", "系统", "整体", "部分"] },
    { key: "contradiction", label: "矛盾与对立统一", chapter: "第一章", kws: ["矛盾", "对立统一", "同一性", "斗争性", "普遍性", "特殊性", "主要矛盾", "具体问题具体分析"] },
    { key: "qual-neg", label: "量变质变/否定之否定", chapter: "第一章", kws: ["量变", "质变", "度", "否定之否定", "扬弃", "辩证否定", "前进性", "曲折性"] },
    { key: "law-subj", label: "规律与主观能动性", chapter: "第一章", kws: ["客观规律", "主观能动性", "因果", "必然", "偶然", "现象", "本质", "内容", "形式"] },
    { key: "practice", label: "实践与认识", chapter: "第二章", kws: ["实践", "主体", "客体", "中介", "感性认识", "理性认识", "两次飞跃", "反映论"] },
    { key: "truth-val", label: "真理与价值", chapter: "第二章", kws: ["真理", "谬误", "绝对性", "相对性", "唯一标准", "价值评价", "价值", "实事求是", "自由"] },
    { key: "soc-exist", label: "社会存在与意识", chapter: "第三章", kws: ["社会存在", "社会意识", "地理环境", "人口", "生产方式", "唯物史观", "历史唯物"] },
    { key: "prod-rel", label: "生产力与生产关系", chapter: "第三章", kws: ["生产力", "生产关系", "劳动者", "劳动资料", "劳动对象", "生产工具", "科学技术", "所有制"] },
    { key: "base-super", label: "经济基础与上层建筑", chapter: "第三章", kws: ["经济基础", "上层建筑", "社会形态", "国家", "意识形态"] },
    { key: "rev-ref", label: "社会革命与改革", chapter: "第三章", kws: ["社会基本矛盾", "阶级斗争", "社会革命", "社会改革", "科技革命", "国家政权"] },
    { key: "masses", label: "人民群众与历史人物", chapter: "第三章", kws: ["人民群众", "历史人物", "杰出人物", "群众路线", "群众观点", "创造历史"] },
    { key: "commodity", label: "商品与劳动二重性", chapter: "第四章", kws: ["商品", "使用价值", "价值量", "具体劳动", "抽象劳动", "社会必要劳动时间", "简单劳动", "复杂劳动", "私人劳动", "社会劳动"] },
    { key: "value-law", label: "货币与价值规律", chapter: "第四章", kws: ["货币", "价值尺度", "流通手段", "价值规律", "价格", "拜物教", "市场经济"] },
    { key: "surplus", label: "剩余价值与资本", chapter: "第四章", kws: ["剩余价值", "劳动力", "不变资本", "可变资本", "绝对剩余", "相对剩余", "超额剩余", "资本积累", "有机构成", "工资", "平均利润"] },
    { key: "crisis", label: "资本循环与经济危机", chapter: "第四章", kws: ["资本循环", "资本周转", "固定资本", "流动资本", "社会再生产", "经济危机", "相对过剩", "周期"] },
    { key: "cap-pol", label: "资本主义政治与文化", chapter: "第四章", kws: ["资本主义国家", "三权分立", "民主制度", "资产阶级", "政治制度", "意识形态"] },
    { key: "monopoly", label: "垄断与金融资本", chapter: "第五章", kws: ["垄断", "金融资本", "金融寡头", "垄断利润", "垄断价格", "资本输出", "国际垄断"] },
    { key: "state-mono", label: "国家垄断与新变化", chapter: "第五章", kws: ["国家垄断", "法人资本", "当代资本主义", "新变化", "全球化", "危机", "过渡性"] },
    { key: "socialism", label: "社会主义发展规律", chapter: "第六章", kws: ["空想社会主义", "科学社会主义", "十月革命", "新经济政策", "苏联模式", "中国特色社会主义", "一国胜利", "巴黎公社"] },
    { key: "communism", label: "共产主义与人的发展", chapter: "第七章", kws: ["共产主义", "各尽所能", "按需分配", "自由全面发展", "共同理想", "远大理想", "两个必然", "两个决不会"] },
  ];

  const kf2026State = {
    loaded: false,
    existing: {}, // { [qId]: { freq, lastAt } }
    cards: [],    // [{ id, cardTitle, stem, answerText, explanation, chapter, qType, freq, createdAt, lastAt }]
    totalItems: 0,
    totalReports: 0,
    commitCount: 0,
    commits: [],
    bannedCount: 0,
    limits: { ...KF2026_LIMITS },
    openAt: KF2026_OPEN_AT_DEFAULT,
    serverOffsetSec: 0,
    myQuota: { single: 0, multiple: 0, judge: 0, total: 0, myIds: [] },
  };

  function getKf2026OpenStatus() {
    const nowSec = Math.floor(Date.now() / 1000) + (kf2026State.serverOffsetSec || 0);
    const openAt = kf2026State.openAt || KF2026_OPEN_AT_DEFAULT;
    const remSec = Math.max(0, openAt - nowSec);
    return { isOpen: remSec <= 0, remSec, openAt };
  }

  function formatCountdown(sec) {
    const s = Math.max(0, Math.floor(sec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return h > 0 ? `${pad(h)}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
  }

  function matchQuestionConceptTag(q, tagKey) {
    if (!tagKey) return true;
    const tag = KF2026_CONCEPT_TAGS.find((t) => t.key === tagKey);
    if (!tag) return true;
    const hay = [
      q.stem || "",
      q.cardTitle || "",
      q.options ? q.options.map((o) => o.text).join(" ") : "",
      q.explanation || "",
      q.source || "",
    ].join(" ");
    return tag.kws.some((kw) => hay.includes(kw));
  }

  function getQuestionQuotaSec(q) {
    if (!q) return "single";
    if (q.isKf2026 && q.kfQType) return q.kfQType;
    if (q.section === "multiple" || q.multiSelect || q.multiInSingle) return "multiple";
    if (q.section === "judge") return "judge";
    return "single";
  }

  function getQuotaSecLabel(sec) {
    return sec === "multiple" ? "多选题" : sec === "judge" ? "判断题" : "单选题";
  }

  function syncKf2026IntoBank() {
    for (const k of Array.from(QUESTION_MAP.keys())) {
      if (k.startsWith("kf26-")) QUESTION_MAP.delete(k);
    }
    kf2026State.cards.forEach((c, idx) => {
      const qType = c.qType === "multiple" || c.qType === "judge" ? c.qType : "single";
      const obj = {
        id: c.id,
        section: "short",
        number: idx + 1,
        cardTitle: c.cardTitle || c.stem.slice(0, 24),
        stem: c.stem,
        answerText: c.answerText,
        explanation: c.explanation || "",
        chapter: c.chapter || "",
        source: `2026 开发区真题回忆（原题型：${getQuotaSecLabel(qType)}）`,
        is2026: true,
        isKf2026: true,
        kfQType: qType,
        kfFreq: c.freq || 1,
      };
      QUESTION_MAP.set(c.id, obj);
    });
  }

  function applyKf2026Summary(summary, myQuota = null) {
    if (!summary || typeof summary !== "object") return;
    kf2026State.loaded = true;
    kf2026State.existing = summary.existing && typeof summary.existing === "object" ? summary.existing : {};
    kf2026State.cards = Array.isArray(summary.cards) ? summary.cards : [];
    kf2026State.totalItems = Number(summary.totalItems) || Object.keys(kf2026State.existing).length + kf2026State.cards.length;
    kf2026State.totalReports = Number(summary.totalReports) || 0;
    if (typeof summary.commitCount === "number") kf2026State.commitCount = summary.commitCount;
    if (summary.limits) kf2026State.limits = { ...KF2026_LIMITS, ...summary.limits };
    if (typeof summary.openAt === "number" && summary.openAt > 0) kf2026State.openAt = summary.openAt;
    if (typeof summary.serverNow === "number" && summary.serverNow > 0) {
      kf2026State.serverOffsetSec = summary.serverNow - Math.floor(Date.now() / 1000);
    }
    const qObj = myQuota || summary.myQuota;
    if (qObj && typeof qObj === "object") {
      kf2026State.myQuota = {
        single: Number(qObj.single) || 0,
        multiple: Number(qObj.multiple) || 0,
        judge: Number(qObj.judge) || 0,
        total: Number(qObj.total) || 0,
        myIds: Array.isArray(qObj.myIds) ? qObj.myIds : [],
      };
    }
    syncKf2026IntoBank();
    try {
      localStorage.setItem(
        KF2026_CACHE_KEY,
        JSON.stringify({
          existing: kf2026State.existing,
          cards: kf2026State.cards,
          totalItems: kf2026State.totalItems,
          totalReports: kf2026State.totalReports,
          myQuota: kf2026State.myQuota,
        })
      );
    } catch {
      // ignore
    }
  }

  function loadLocalOfflineKf2026() {
    const loc = store.localKf2026 && typeof store.localKf2026 === "object" ? store.localKf2026 : { existing: {}, cards: [], myVotes: {} };
    const votes = loc.myVotes || {};
    const used = { single: 0, multiple: 0, judge: 0 };
    const myIds = Object.keys(votes);
    for (const sec of Object.values(votes)) {
      if (sec in used) used[sec] += 1;
    }
    const totalReports =
      Object.values(loc.existing || {}).reduce((s, v) => s + (v.freq || 0), 0) +
      (loc.cards || []).reduce((s, c) => s + (c.freq || 0), 0);
    applyKf2026Summary(
      {
        existing: loc.existing || {},
        cards: loc.cards || [],
        totalItems: Object.keys(loc.existing || {}).length + (loc.cards || []).length,
        totalReports,
      },
      { ...used, total: used.single + used.multiple + used.judge, myIds }
    );
  }

  try {
    const cachedRaw = localStorage.getItem(KF2026_CACHE_KEY);
    if (cachedRaw) {
      const parsed = JSON.parse(cachedRaw);
      if (parsed && typeof parsed === "object") applyKf2026Summary(parsed, parsed.myQuota);
    }
  } catch {
    // ignore
  }
  if (!STATS_API_BASE) {
    loadLocalOfflineKf2026();
  }

  function getKf2026Freq(qId) {
    if (!qId) return 0;
    if (kf2026State.existing[qId]) return kf2026State.existing[qId].freq || 0;
    const card = kf2026State.cards.find((c) => c.id === qId);
    return card ? card.freq || 0 : 0;
  }

  function getKf2026Questions(enabledMap = null) {
    const list = [];
    for (const [qid, meta] of Object.entries(kf2026State.existing)) {
      const q = QUESTION_MAP.get(qid);
      if (!q) continue;
      if (enabledMap && !isQuestionAllowedByMap(q, enabledMap)) continue;
      list.push({ q, freq: meta.freq || 1, lastAt: meta.lastAt || 0 });
    }
    for (const c of kf2026State.cards) {
      const q = QUESTION_MAP.get(c.id);
      if (!q) continue;
      if (enabledMap && !isQuestionAllowedByMap(q, enabledMap)) continue;
      list.push({ q, freq: c.freq || 1, lastAt: c.lastAt || 0 });
    }
    list.sort((a, b) => b.freq - a.freq || b.lastAt - a.lastAt);
    return list.map((x) => x.q);
  }

  function getAllSearchableQuestions() {
    const dynamicCards = kf2026State.cards.map((c) => QUESTION_MAP.get(c.id)).filter(Boolean);
    return dynamicCards.length ? [...QUESTIONS, ...dynamicCards] : QUESTIONS;
  }

  async function fetchKf2026(silent = true) {
    if (!STATS_API_BASE) {
      loadLocalOfflineKf2026();
      return;
    }
    try {
      const headers = {};
      if (store.kfToken) headers["X-KF-Token"] = store.kfToken;
      const resp = await fetch(`${STATS_API_BASE}/kf2026?_=${Date.now()}`, { cache: "no-store", headers });
      if (!resp.ok) return;
      const res = await resp.json();
      if (res && res.ok) {
        applyKf2026Summary(res, res.myQuota || null);
        if (runtime.view === "home") renderHome();
        else if (runtime.view === "browse") renderBrowse();
        else if (runtime.view === "kf2026") renderKf2026View();
      }
    } catch {
      if (!silent) showToast("暂时无法获取 2026 开发区真题数据");
    }
  }

  async function fetchKf2026Commits(silent = true) {
    if (!STATS_API_BASE) return;
    try {
      const resp = await fetch(`${STATS_API_BASE}/kf2026/commits?_=${Date.now()}`, { cache: "no-store" });
      if (!resp.ok) return;
      const res = await resp.json();
      if (res && res.ok) {
        kf2026State.commits = Array.isArray(res.commits) ? res.commits : [];
        kf2026State.commitCount = Number(res.totalCommits) || kf2026State.commits.length;
        kf2026State.bannedCount = Number(res.bannedCount) || 0;
        if (runtime.view === "kf2026" && runtime.kf2026.tab === "commits") {
          renderKf2026View();
        }
      }
    } catch {
      if (!silent) showToast("无法加载提交记录");
    }
  }

  let _suppressAutoSync = false;
  let _autoSyncTimer = null;

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
    } catch {
      // ignore quota errors
    }
    if (!_suppressAutoSync && store.syncId && store.autoSync && store.syncToken && STATS_API_BASE) {
      clearTimeout(_autoSyncTimer);
      _autoSyncTimer = setTimeout(() => {
        pushCloudSync({ silent: true });
      }, 2500);
    }
  }

  // Runtime state (non-persisted)
  const runtime = {
    view: "home",
    mobileToolsOpen: false,
    mobileNoteExpandedId: null,
    mobileExamSheetOpen: false,
    practice: {
      title: "顺序刷题 · 全部题目",
      mode: "normal", // normal | wrong | favorite | custom
      rawIds: [],
      ids: [],
      index: 0,
      sectionFilter: null, // null | { single, multiple, judge, short }
      reportedIds: new Set(),
      answers: {}, // { [id]: { submitted: bool, selected: string[]|bool|string, isCorrect: bool|null, revealed: bool, selfRate: string|null, draft: string } }
      optionOrder: {}, // { [id]: [{ origKey, displayKey, text }] }
      autoNextTimer: null,
    },
    wrongFilter: {
      section: "all",
      chapter: "all",
      sort: "count", // count | recent
    },
    browse: {
      query: "",
      section: "all",
      chapter: "all",
      status: "all",
      sort: "default",
      showAllAnswers: false,
      limit: 40,
      revealedIds: new Set(),
    },
    exam: {
      phase: "setup", // setup | running | result
      title: "",
      questions: [], // [{ q, points }]
      index: 0,
      answers: {}, // { [id]: string[] | bool | string }
      optionOrder: {}, // { [id]: [{ origKey, displayKey, text }] }
      shuffleOptions: true,
      flagged: new Set(),
      startTime: 0,
      durationSec: 0,
      remainingSec: 0,
      timerId: null,
      result: null,
      reviewOnlyWrong: false,
    },
    kf2026: {
      tab: "existing", // existing | card | rank
      query: "",
      searchScope: "all", // all | options | stem
      secFilter: "all",
      chapterFilter: "all",
      conceptTag: "",
      hideReported: false,
      showOptions: true,
      limit: 40,
      selectedIds: new Set(),
      rankFilter: "all",
      rankQuery: "",
      cardType: "single",
      cardChapter: "",
      cardConceptTag: "",
      cardTitle: "",
      cardStem: "",
      cardAnswer: "",
      cardExplain: "",
      captcha: { token: "" },
      countdownTimer: null,
    },
  };

  function getEnabledSections() {
    const es = store.settings.enabledSections || {};
    return {
      single: es.single !== false,
      multiple: es.multiple !== false,
      judge: es.judge !== false,
      short: es.short !== false,
    };
  }

  function isQuestionAllowedByMap(q, secMap) {
    if (!q || !secMap) return true;
    if (q.multiInSingle && !secMap.multiple) return false;
    return Boolean(secMap[q.section]);
  }

  function isQuestionEnabledByFilter(q) {
    return isQuestionAllowedByMap(q, getEnabledSections());
  }

  function getActiveFilterLabel(secMap = getEnabledSections()) {
    const allKeys = ["single", "multiple", "judge", "short"];
    const on = allKeys.filter((k) => secMap[k]);
    if (on.length === 4) return "";
    if (on.length === 3 && !secMap.multiple) return "（不含多选）";
    if (on.length === 3 && !secMap.short) return "（仅客观题）";
    const shortNames = { single: "单选", multiple: "多选", judge: "判断", short: "知识卡片" };
    return `（${on.map((k) => shortNames[k]).join("+")}）`;
  }

  function bindCardSwipe(cardEl, onPrev, onNext) {
    if (!cardEl) return;
    let startX = 0;
    let startY = 0;
    let tracking = false;
    cardEl.addEventListener(
      "touchstart",
      (e) => {
        if (!e.touches || e.touches.length !== 1) return;
        const tag = (e.target && e.target.tagName) || "";
        if (tag === "TEXTAREA" || tag === "INPUT" || tag === "SELECT") return;
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
        tracking = true;
      },
      { passive: true }
    );
    cardEl.addEventListener(
      "touchend",
      (e) => {
        if (!tracking || !e.changedTouches || !e.changedTouches.length) return;
        tracking = false;
        const sel = window.getSelection && window.getSelection().toString();
        if (sel) return;
        const dx = e.changedTouches[0].clientX - startX;
        const dy = e.changedTouches[0].clientY - startY;
        if (Math.abs(dx) >= 65 && Math.abs(dx) > Math.abs(dy) * 1.6) {
          if (dx < 0) onNext();
          else onPrev();
        }
      },
      { passive: true }
    );
  }

  // ================= ONLINE COMMUNITY STATS =================
  // STATS_API_BASE defined at top of IIFE
  const remoteStats = {
    available: false,
    loaded: false,
    totalAttempts: 0,
    totalCorrect: 0,
    totalDoubts: 0,
    activeQuestions: 0,
    questions: {}, // { [id]: { a: attempts, c: correct, d?: doubts, o: { [key]: count } } }
    byBucket: {}, // { single|multiple4|multiple5|judge|short: { a, c } }
  };

  const MIN_RANK_ATTEMPTS = 5;
  const BAYES_PRIOR_M = 5;
  const BUCKET_DEFAULT_PRIOR = {
    single: 0.72,
    multiple4: 0.65,
    multiple5: 0.48,
    judge: 0.8,
    short: 0.6,
  };

  function getStatBucket(q) {
    if (!q) return "single";
    if (q.section === "multiple" || q.multiInSingle) {
      return q.options && q.options.length >= 5 ? "multiple5" : "multiple4";
    }
    return q.section || "single";
  }

  function rebuildRemoteBuckets() {
    const map = {
      single: { a: 0, c: 0 },
      multiple4: { a: 0, c: 0 },
      multiple5: { a: 0, c: 0 },
      judge: { a: 0, c: 0 },
      short: { a: 0, c: 0 },
    };
    for (const [qid, st] of Object.entries(remoteStats.questions || {})) {
      if (!st || !st.a) continue;
      const q = QUESTION_MAP.get(qid);
      if (!q) continue;
      const b = getStatBucket(q);
      if (map[b]) {
        map[b].a += st.a;
        map[b].c += st.c;
      }
    }
    remoteStats.byBucket = map;
  }

  function getBucketPriorRate(bucket) {
    const defP = BUCKET_DEFAULT_PRIOR[bucket] || 0.7;
    const b = remoteStats.byBucket[bucket];
    if (!b || !b.a) return defP;
    return (b.c + 10 * defP) / (b.a + 10);
  }

  function getRateTone(pct, q = null) {
    if (q) {
      const basePct = getBucketPriorRate(getStatBucket(q)) * 100;
      if (pct >= Math.min(82, basePct + 6)) return "rate-high";
      if (pct >= basePct - 14) return "rate-mid";
      return "rate-low";
    }
    if (pct >= 80) return "rate-high";
    if (pct >= 55) return "rate-mid";
    return "rate-low";
  }

  function getRemoteStat(qId) {
    const st = remoteStats.questions[qId];
    return st && st.a > 0 ? st : null;
  }

  function getDoubtInfo(qId) {
    const st = remoteStats.questions[qId];
    const count = (st && st.d) || 0;
    if (count <= 0) return null;
    const attempts = (st && st.a) || 0;
    const denom = Math.max(attempts, count);
    const pct = Math.min(100, Math.round((count / denom) * 100));
    return {
      count,
      attempts,
      denom,
      pct,
      ratio: count / denom,
      high: pct >= 20 && count >= 3,
    };
  }

  function toggleDoubt(qId) {
    if (!store.doubts) store.doubts = {};
    const already = Boolean(store.doubts[qId]);
    const action = already ? "remove" : "add";
    if (already) {
      delete store.doubts[qId];
      showToast("已取消该题答案存疑标记");
    } else {
      store.doubts[qId] = Date.now();
      showToast("已标记该题答案存疑");
    }
    saveState();

    // Optimistic local update for instant live ratio feedback
    if (remoteStats.available) {
      const prev = remoteStats.questions[qId] || { a: 0, c: 0, d: 0, o: {} };
      const nextD = Math.max(0, (prev.d || 0) + (action === "add" ? 1 : -1));
      remoteStats.questions[qId] = { ...prev, d: nextD };
      remoteStats.totalDoubts = Math.max(0, (remoteStats.totalDoubts || 0) + (action === "add" ? 1 : -1));
    }

    if (STATS_API_BASE) {
      fetch(`${STATS_API_BASE}/doubt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: qId, action }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((res) => {
          if (!res || !res.ok || !res.stat) return;
          remoteStats.available = true;
          remoteStats.questions[qId] = res.stat;
          if (typeof res.totalDoubts === "number") remoteStats.totalDoubts = res.totalDoubts;
          if (runtime.view === "practice" && runtime.practice.ids[runtime.practice.index] === qId) {
            renderPractice();
          } else if (runtime.view === "exam" && runtime.exam.phase === "result") {
            renderExamResult();
          } else if (runtime.view === "browse") {
            renderBrowse();
          }
        })
        .catch(() => {});
    }
  }

  function getBayesianRate(q, st) {
    const pBase = getBucketPriorRate(getStatBucket(q));
    return (st.c + BAYES_PRIOR_M * pBase) / (st.a + BAYES_PRIOR_M);
  }

  function getCalibratedDifficultyIndex(q, st) {
    const pBase = Math.max(0.05, getBucketPriorRate(getStatBucket(q)));
    return getBayesianRate(q, st) / pBase;
  }

  function compareByCalibratedRate(qa, sa, qb, sb, ascending = true) {
    const ia = getCalibratedDifficultyIndex(qa, sa);
    const ib = getCalibratedDifficultyIndex(qb, sb);
    if (Math.abs(ia - ib) > 1e-9) return ascending ? ia - ib : ib - ia;
    if (sb.a !== sa.a) return sb.a - sa.a;
    const ra = sa.c / sa.a;
    const rb = sb.c / sb.a;
    return ascending ? ra - rb : rb - ra;
  }

  function getHardestQuestionsResult(respectTypeFilter = false) {
    const thresholds = [MIN_RANK_ATTEMPTS, 3, 1];
    let chosenMin = MIN_RANK_ATTEMPTS;
    let pool = [];
    const baseQs = respectTypeFilter ? QUESTIONS.filter(isQuestionEnabledByFilter) : QUESTIONS;
    for (const th of thresholds) {
      const cand = baseQs.filter((q) => {
        const st = getRemoteStat(q.id);
        return st && st.a >= th;
      });
      if (cand.length >= 5 || th === 1) {
        chosenMin = th;
        pool = cand;
        break;
      }
    }
    pool.sort((a, b) => compareByCalibratedRate(a, remoteStats.questions[a.id], b, remoteStats.questions[b.id], true));
    return { list: pool, minAttempts: chosenMin, qualifiedCount: pool.length };
  }

  async function fetchRemoteStats(reRender = true) {
    if (!STATS_API_BASE) {
      remoteStats.loaded = true;
      remoteStats.available = false;
      return;
    }
    try {
      const resp = await fetch(`${STATS_API_BASE}/summary`, { cache: "no-store" });
      if (!resp.ok) throw new Error("stats unavailable");
      const data = await resp.json();
      if (!data || !data.ok) throw new Error("bad payload");
      remoteStats.available = true;
      remoteStats.loaded = true;
      remoteStats.totalAttempts = data.totalAttempts || 0;
      remoteStats.totalCorrect = data.totalCorrect || 0;
      remoteStats.totalDoubts = data.totalDoubts || 0;
      remoteStats.activeQuestions = data.activeQuestions || 0;
      remoteStats.questions = data.questions || {};
      rebuildRemoteBuckets();
      if (reRender) {
        const activeTag = document.activeElement && document.activeElement.tagName;
        if (runtime.view === "home") renderHome();
        else if (runtime.view === "practice" && activeTag !== "TEXTAREA" && activeTag !== "INPUT") renderPractice();
        else if (runtime.view === "browse" && activeTag !== "INPUT") renderBrowse();
        else if (runtime.view === "exam" && runtime.exam.phase === "result") renderExamResult();
      }
    } catch {
      remoteStats.loaded = true;
      remoteStats.available = false;
    }
  }

  function reportRemoteAnswer(q, isCorrect, selectedKeys) {
    if (!STATS_API_BASE) return;
    fetch(`${STATS_API_BASE}/record`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: q.id, correct: Boolean(isCorrect), selected: selectedKeys }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((res) => {
        if (!res || !res.ok || !res.stat) return;
        remoteStats.available = true;
        remoteStats.loaded = true;
        if (!remoteStats.questions[q.id]) remoteStats.activeQuestions += 1;
        remoteStats.questions[q.id] = res.stat;
        rebuildRemoteBuckets();
        if (typeof res.totalAttempts === "number") remoteStats.totalAttempts = res.totalAttempts;
        if (typeof res.totalCorrect === "number") remoteStats.totalCorrect = res.totalCorrect;
        if (
          runtime.view === "practice" &&
          runtime.practice.ids[runtime.practice.index] === q.id &&
          (!document.activeElement || (document.activeElement.tagName !== "TEXTAREA" && document.activeElement.tagName !== "INPUT"))
        ) {
          renderPractice();
        }
      })
      .catch(() => {});
  }

  function reportRemoteBatch(items) {
    if (!STATS_API_BASE || !items.length) return;
    fetch(`${STATS_API_BASE}/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((res) => {
        if (res && res.ok) fetchRemoteStats(true);
      })
      .catch(() => {});
  }

  function buildQuestionStatsStripHtml(q, displayedOpts) {
    const pills = [];
    const st = remoteStats.available ? getRemoteStat(q.id) : null;
    if (st) {
      const pct = Math.round((st.c / st.a) * 100);
      const isLowSample = st.a < MIN_RANK_ATTEMPTS;
      const tone = isLowSample ? "" : getRateTone(pct, q);
      const peerPct = Math.round(getBucketPriorRate(getStatBucket(q)) * 100);
      pills.push(
        `<span class="stat-pill ${tone}" title="${isLowSample ? "作答不足 5 次，统计存在偶然波动" : `实测答对 ${st.c}/${st.a} · 同题型均值 ${peerPct}%`}">全站正确率 ${pct}%（${st.a} 次作答${isLowSample ? " · 样本较少" : ""}）</span>`
      );

      if ((q.section === "single" || q.section === "multiple") && st.o && st.a >= 3) {
        let topWrongKey = null;
        let topWrongCnt = 0;
        for (const [k, cnt] of Object.entries(st.o)) {
          if (!q.answers.includes(k) && cnt > topWrongCnt) {
            topWrongCnt = cnt;
            topWrongKey = k;
          }
        }
        if (topWrongKey && topWrongCnt >= 2) {
          const found = Array.isArray(displayedOpts) ? displayedOpts.find((o) => o.origKey === topWrongKey) : null;
          const dispKey = found ? found.displayKey : topWrongKey;
          const trapPct = Math.min(100, Math.round((topWrongCnt / st.a) * 100));
          pills.push(`<span class="stat-pill rate-trap">⚠ 常见错选：${escHtml(dispKey)}（${trapPct}%）</span>`);
        }
      } else if (q.section === "short" && st.o) {
        const mCnt = st.o.mastered || 0;
        const fCnt = st.o.fuzzy || 0;
        const wCnt = st.o.wrong || 0;
        const sum = mCnt + fCnt + wCnt;
        if (sum > 0) {
          pills.push(
            `<span class="stat-pill">全站自评：掌握 ${Math.round((mCnt / sum) * 100)}% · 模糊 ${Math.round((fCnt / sum) * 100)}% · 未掌握 ${Math.round((wCnt / sum) * 100)}%</span>`
          );
        }
      }
    }

    const rec = store.records[q.id];
    if (rec && rec.attempts > 0) {
      const selfPct = Math.round((rec.correctCount / rec.attempts) * 100);
      pills.push(`<span class="stat-pill rate-self">个人命中 ${rec.correctCount}/${rec.attempts}（${selfPct}%）</span>`);
    }

    const di = remoteStats.available ? getDoubtInfo(q.id) : null;
    if (di) {
      pills.push(
        `<span class="stat-pill ${di.high ? "rate-doubt-high" : "rate-doubt"}" title="已有 ${di.count} 人次标记本题答案存疑（作答 ${di.attempts} 次）">存疑比例 ${di.pct}%（${di.count}/${di.denom}）</span>`
      );
    }

    return pills.length ? `<div class="q-stats-strip">${pills.join("")}</div>` : "";
  }

  // ================= UTILS =================
  function escHtml(str) {
    if (str == null) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function highlightText(str, query) {
    const safe = escHtml(str);
    if (!query || !query.trim()) return safe;
    const tokens = query
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    if (!tokens.length) return safe;
    const re = new RegExp(`(${tokens.join("|")})`, "gi");
    return safe.replace(re, "<mark>$1</mark>");
  }

  function shuffleArray(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function arraysEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function isChoiceCorrect(q, selectedOrigKeys) {
    const sorted = Array.from(new Set(selectedOrigKeys)).sort();
    if (Array.isArray(q.acceptedSets) && q.acceptedSets.length) {
      return q.acceptedSets.some((set) => arraysEqual(sorted, set.slice().sort()));
    }
    return arraysEqual(sorted, q.answers.slice().sort());
  }

  function formatDuration(sec) {
    const s = Math.max(0, Math.floor(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2200);
  }

  function openModal(title, bodyHtml, footerButtons = []) {
    document.getElementById("modalTitle").textContent = title;
    document.getElementById("modalBody").innerHTML = bodyHtml;
    const footer = document.getElementById("modalFooter");
    footer.innerHTML = "";
    footerButtons.forEach((btn) => {
      const b = document.createElement("button");
      b.className = `btn ${btn.cls || ""}`;
      b.textContent = btn.text;
      b.addEventListener("click", () => {
        if (btn.onClick) btn.onClick();
        if (btn.close !== false) closeModal();
      });
      footer.appendChild(b);
    });
    document.getElementById("modalOverlay").classList.remove("hidden");
  }

  function closeModal() {
    document.getElementById("modalOverlay").classList.add("hidden");
  }

  function bumpDaily() {
    const t = todayStr();
    if (store.daily.date !== t) {
      store.daily = { date: t, count: 1 };
    } else {
      store.daily.count += 1;
    }
  }

  function recordResult(qId, isCorrect, statusOverride = null) {
    const now = Date.now();
    const prev = store.records[qId] || { status: "unseen", attempts: 0, correctCount: 0, lastAt: 0 };
    const status = statusOverride || (isCorrect ? "mastered" : "wrong");
    store.records[qId] = {
      status,
      attempts: prev.attempts + 1,
      correctCount: prev.correctCount + (isCorrect ? 1 : 0),
      lastAt: now,
    };
    bumpDaily();

    let removedFromWrong = false;
    if (!isCorrect || status === "fuzzy") {
      const wb = store.wrongBook[qId] || { count: 0, lastWrong: 0 };
      store.wrongBook[qId] = { count: wb.count + 1, lastWrong: now };
    } else if (isCorrect && store.wrongBook[qId] && store.settings.autoRemoveWrong) {
      delete store.wrongBook[qId];
      removedFromWrong = true;
    }

    saveState();
    updateNavBadges();
    return removedFromWrong;
  }

  function toggleFavorite(qId) {
    if (store.favorites[qId]) {
      delete store.favorites[qId];
      showToast("已取消收藏");
    } else {
      store.favorites[qId] = Date.now();
      showToast("已加入收藏夹");
    }
    saveState();
  }

  function getDisplayedOptions(q) {
    if (!q.options) return [];
    if (!store.settings.shuffleOptions) {
      return q.options.map((o) => ({ origKey: o.key, displayKey: o.key, text: o.text }));
    }
    if (!runtime.practice.optionOrder[q.id]) {
      const shuffled = shuffleArray(q.options);
      runtime.practice.optionOrder[q.id] = shuffled.map((o, idx) => ({
        origKey: o.key,
        displayKey: LETTERS[idx] || o.key,
        text: o.text,
      }));
    }
    return runtime.practice.optionOrder[q.id];
  }

  function remapExplanationLetters(text, displayedOpts) {
    if (!text || !Array.isArray(displayedOpts) || !displayedOpts.length) return text;
    const isShuffled = displayedOpts.some((o) => o.origKey !== o.displayKey);
    if (!isShuffled) return text;
    const keyMap = {};
    displayedOpts.forEach((o) => {
      keyMap[o.origKey] = o.displayKey;
    });
    return text.replace(/(^|[^A-Za-z])([A-F]+)(?=[^A-Za-z]|$)/g, (full, prefix, letters) => {
      if (letters.length === 1) {
        return prefix + (keyMap[letters] || letters);
      }
      const chars = letters.split("");
      if (!chars.every((ch) => keyMap[ch])) return full;
      return prefix + chars.map((ch) => keyMap[ch]).sort().join("");
    });
  }

  function formatAnswerKeysForDisplay(q, displayedOpts) {
    if (q.section === "judge") {
      return q.answer ? "正确 ✓" : "错误 ✕";
    }
    if (q.section === "short") {
      return q.answerText;
    }
    const mapKey = (orig) => {
      const found = displayedOpts.find((o) => o.origKey === orig);
      return found ? found.displayKey : orig;
    };
    if (q.acceptedSets && q.acceptedSets.length > 1) {
      return q.acceptedSets
        .map((set) => set.map(mapKey).sort().join(""))
        .join(" 或 ");
    }
    return q.answers.map(mapKey).sort().join("、");
  }

  // ================= NAVIGATION & THEME =================
  const ICON_SUN = `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>`;
  const ICON_MOON = `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`;

  function applyTheme() {
    document.documentElement.setAttribute("data-theme", store.theme);
    const btn = document.getElementById("themeToggleBtn");
    if (btn) {
      btn.innerHTML = store.theme === "dark" ? ICON_SUN : ICON_MOON;
      btn.title = store.theme === "dark" ? "切换到日间模式" : "切换到夜间模式";
    }
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute("content", store.theme === "dark" ? "#121417" : "#2563eb");
    }
  }

  function updateNavBadges() {
    const wrongCount = Object.keys(store.wrongBook).length;
    const badge = document.getElementById("navWrongBadge");
    badge.textContent = wrongCount;
    badge.classList.toggle("zero", wrongCount === 0);
  }

  function syncMobileImmersiveMode() {
    const isImmersive =
      runtime.view === "practice" || (runtime.view === "exam" && runtime.exam.phase === "running");
    document.body.classList.toggle("mobile-immersive-quiz", isImmersive);
  }

  function switchView(viewName) {
    if (runtime.practice.autoNextTimer) {
      clearTimeout(runtime.practice.autoNextTimer);
      runtime.practice.autoNextTimer = null;
    }
    if (runtime.kf2026.countdownTimer) {
      clearInterval(runtime.kf2026.countdownTimer);
      runtime.kf2026.countdownTimer = null;
    }
    runtime.view = viewName;
    runtime.mobileToolsOpen = false;
    syncMobileImmersiveMode();
    document.querySelectorAll(".nav-tab").forEach((el) => {
      el.classList.toggle("active", el.dataset.view === viewName);
    });
    document.querySelectorAll(".view").forEach((el) => {
      el.classList.toggle("active", el.id === `view-${viewName}`);
    });

    if (viewName === "home") renderHome();
    else if (viewName === "practice") {
      if (!runtime.practice.ids.length) {
        if (store.lastSession && store.lastSession.ids && store.lastSession.ids.length) {
          startPractice(store.lastSession.ids, {
            title: store.lastSession.title,
            mode: store.lastSession.mode,
            startIndex: store.lastSession.index || 0,
            switchToView: false,
          });
        } else {
          startPractice(
            QUESTIONS.map((q) => q.id),
            { title: "顺序刷题 · 全部题库", mode: "normal", switchToView: false }
          );
        }
      }
      renderPractice();
    } else if (viewName === "wrong") renderWrongBook();
    else if (viewName === "exam") renderExam();
    else if (viewName === "browse") renderBrowse();
    else if (viewName === "kf2026") renderKf2026View();

    window.scrollTo({ top: 0, behavior: "instant" });
  }

  function startPractice(ids, opts = {}) {
    const validIds = ids.filter((id) => QUESTION_MAP.has(id));
    if (!validIds.length) {
      showToast("当前条件下没有可刷的题目");
      return;
    }
    const finalIds = opts.shuffle ? shuffleArray(validIds) : validIds;
    const startIdx = Math.min(Math.max(0, opts.startIndex || 0), finalIds.length - 1);

    if (typeof opts.reciteMode === "boolean") {
      store.settings.reciteMode = opts.reciteMode;
    }

    const presentSections = new Set(finalIds.map((id) => QUESTION_MAP.get(id).section));
    const secFilter =
      presentSections.size > 1
        ? {
            single: presentSections.has("single"),
            multiple: presentSections.has("multiple"),
            judge: presentSections.has("judge"),
            short: presentSections.has("short"),
          }
        : null;

    runtime.practice = {
      title: opts.title || "刷题练习",
      mode: opts.mode || "normal",
      rawIds: finalIds.slice(),
      ids: finalIds,
      index: startIdx,
      sectionFilter: secFilter,
      reportedIds: new Set(),
      answers: {},
      optionOrder: {},
      autoNextTimer: null,
    };

    store.lastSession = {
      title: runtime.practice.title,
      mode: runtime.practice.mode,
      ids: finalIds,
      index: startIdx,
    };
    saveState();

    if (opts.switchToView !== false) {
      switchView("practice");
    }
  }

  // ================= 1. HOME VIEW =================
  function isUnmastered(qId) {
    const rec = store.records[qId];
    return !rec || rec.status !== "mastered" || Boolean(store.wrongBook[qId]);
  }

  function computeStats() {
    const total = QUESTIONS.length;
    let mastered = 0;
    let attempted = 0;
    let unmastered = 0;
    let totalAttempts = 0;
    let totalCorrect = 0;
    const bySection = {
      single: { total: 0, mastered: 0, wrong: 0, unseen: 0, unmastered: 0 },
      multiple: { total: 0, mastered: 0, wrong: 0, unseen: 0, unmastered: 0 },
      judge: { total: 0, mastered: 0, wrong: 0, unseen: 0, unmastered: 0 },
      short: { total: 0, mastered: 0, wrong: 0, unseen: 0, unmastered: 0 },
    };

    for (const q of QUESTIONS) {
      const sec = bySection[q.section];
      sec.total += 1;
      const rec = store.records[q.id];
      const inWrong = Boolean(store.wrongBook[q.id]);
      if (rec) {
        attempted += 1;
        totalAttempts += rec.attempts;
        totalCorrect += rec.correctCount;
        if (rec.status === "mastered" && !inWrong) {
          mastered += 1;
          sec.mastered += 1;
        }
      } else {
        sec.unseen += 1;
      }
      if (inWrong) {
        sec.wrong += 1;
      }
      if (isUnmastered(q.id)) {
        unmastered += 1;
        sec.unmastered += 1;
      }
    }

    const wrongCount = Object.keys(store.wrongBook).length;
    const favCount = Object.keys(store.favorites).length;
    const accuracy = totalAttempts ? Math.round((totalCorrect / totalAttempts) * 100) : 0;

    return { total, mastered, attempted, unmastered, wrongCount, favCount, accuracy, bySection };
  }

  function renderHome() {
    const stats = computeStats();
    const container = document.getElementById("view-home");
    const masteredPct = stats.total ? Math.round((stats.mastered / stats.total) * 100) : 0;
    const hasResume = store.lastSession && store.lastSession.ids && store.lastSession.ids.length > 0;

    const ringRadius = 36;
    const ringCirc = 2 * Math.PI * ringRadius;
    const ringOffset = ringCirc * (1 - masteredPct / 100);

    const enabledMap = getEnabledSections();
    const filterSuffix = getActiveFilterLabel(enabledMap);
    const filteredPool = QUESTIONS.filter((q) => isQuestionAllowedByMap(q, enabledMap));
    const filteredUnmasteredCount = filteredPool.filter((q) => isUnmastered(q.id)).length;

    const topics = [
      {
        key: "both",
        tone: "tone-gold",
        title: "两年重合题",
        desc: "2025 与 2026 两年均有考查的核心题",
        qs: filteredPool.filter((q) => q.is2025 && q.is2026),
        practiceTitle: `两年重合题${filterSuffix}`,
      },
      {
        key: "2026",
        tone: "tone-orange",
        title: "2026 共享真题",
        desc: "2026 共享题库回忆整理版",
        qs: filteredPool.filter((q) => q.is2026),
        practiceTitle: `2026 共享真题${filterSuffix}`,
      },
      {
        key: "2025",
        tone: "tone-blue",
        title: "2025 共享真题",
        desc: "2025 共享题库校订版",
        qs: filteredPool.filter((q) => q.is2025),
        practiceTitle: `2025 共享真题${filterSuffix}`,
      },
      {
        key: "rpdf",
        tone: "tone-teal",
        title: "复习笔记重点",
        desc: "复习笔记对应考点与补充题",
        qs: filteredPool.filter((q) => q.inReviewPdf),
        practiceTitle: `复习笔记重点${filterSuffix}`,
      },
    ];

    const count2026 = QUESTIONS.filter((q) => q.is2026).length;
    const count2025 = QUESTIONS.filter((q) => q.is2025).length;
    const countBoth = QUESTIONS.filter((q) => q.is2025 && q.is2026).length;

    const topicCardsHtml = topics
      .map((tp) => {
        const left = tp.qs.filter((q) => isUnmastered(q.id)).length;
        return `
          <div class="card topic-card ${tp.tone}">
            <div>
              <div class="topic-card-head">
                <div class="topic-card-title">${tp.title}</div>
                <span class="topic-card-count">${tp.qs.length} 题</span>
              </div>
              <div class="topic-card-desc">${tp.desc}</div>
            </div>
            <div class="topic-card-actions">
              <button class="btn btn-primary btn-sm" data-topic-all="${tp.key}">开始刷题</button>
              <button class="btn btn-soft btn-sm" data-topic-unmastered="${tp.key}">未掌握 (${left})</button>
            </div>
          </div>
        `;
      })
      .join("");

    const sectionCardsHtml = ["single", "multiple", "judge", "short"]
      .map((secKey) => {
        const meta = SECTION_META[secKey];
        const s = stats.bySection[secKey];
        const mPct = s.total ? (s.mastered / s.total) * 100 : 0;
        const wPct = s.total ? (s.wrong / s.total) * 100 : 0;
        return `
          <div class="card type-card sec-${secKey}">
            <div class="type-card-top">
              <div>
                <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;">
                  <h3>${meta.label}</h3>
                  <span class="tag ${meta.tagClass}">${s.total} 题</span>
                </div>
                <div class="type-card-meta">${meta.desc}</div>
              </div>
            </div>
            <div>
              <div style="display:flex;justify-content:space-between;font-size:12.5px;color:var(--text-secondary);margin-bottom:6px;font-variant-numeric:tabular-nums;">
                <span>已掌握 ${s.mastered} / ${s.total}</span>
                <span>未做 ${s.unseen} · 错题 ${s.wrong}</span>
              </div>
              <div class="progress-track">
                <div class="progress-fill-mastered" style="width:${mPct.toFixed(1)}%"></div>
                <div class="progress-fill-wrong" style="width:${wPct.toFixed(1)}%"></div>
              </div>
            </div>
            <div class="type-card-actions">
              <button class="btn btn-primary btn-sm" data-action="sec-order" data-sec="${secKey}">顺序刷题</button>
              <button class="btn btn-soft btn-sm" data-action="sec-unmastered" data-sec="${secKey}">未掌握 (${s.unmastered})</button>
              <button class="btn btn-sm" data-action="sec-unseen" data-sec="${secKey}">仅未做 (${s.unseen})</button>
              <button class="btn btn-sm" data-action="sec-random" data-sec="${secKey}">乱序</button>
              <button class="btn btn-sm" data-action="sec-recite" data-sec="${secKey}">背题</button>
            </div>
          </div>
        `;
      })
      .join("");

    container.innerHTML = `
      <div class="card hero-card">
        <div>
          <h1 class="hero-title">马克思主义基本原理</h1>
          <p class="hero-desc">
            2023 年版教材校订 · 共 ${stats.total} 题（含 2025 真题 ${count2025} 题、2026 真题 ${count2026} 题、重合题 ${countBoth} 题），附课本页码与解析。
          </p>
          <div class="hero-actions">
            ${
              hasResume
                ? `<button class="btn btn-primary btn-lg" id="homeResumeBtn">继续练习（第 ${(store.lastSession.index || 0) + 1}/${store.lastSession.ids.length} 题）</button>`
                : `<button class="btn btn-primary btn-lg" id="homeStartAllBtn">顺序练习${filterSuffix}</button>`
            }
            <button class="btn btn-soft btn-lg" id="homeUnmasteredBtn">未掌握 (${filteredUnmasteredCount})</button>
            <button class="btn btn-lg" id="homeRandomAllBtn">随机练习 (${filteredPool.length})</button>
          </div>
          <div class="hero-quick-links">
            <button class="hero-link-btn" id="homeWrongBtn">错题本 (${stats.wrongCount})</button>
            <button class="hero-link-btn" id="homeFavBtn">☆ 收藏夹 (${stats.favCount})</button>
            <button class="hero-link-btn" id="homeMockExamQuickBtn">模拟考试</button>
          </div>
          <div class="type-filter-bar" aria-label="刷题题型筛选">
            <span class="type-filter-label">刷题题型筛选：</span>
            ${[
              ["single", "单选"],
              ["multiple", "多选"],
              ["judge", "判断"],
              ["short", "知识卡片"],
            ]
              .map(
                ([k, lbl]) =>
                  `<button class="type-chip ${enabledMap[k] ? "active" : ""}" data-home-sec-toggle="${k}" title="点击开启或避开${lbl}">${enabledMap[k] ? "✓" : "+"} ${lbl}</button>`
              )
              .join("")}
            <button class="type-preset-btn" data-home-sec-preset="no-multiple" title="只刷单选、判断与知识卡片，避开多选题">避开多选</button>
            <button class="type-preset-btn" data-home-sec-preset="objective" title="只刷单选、多选、判断">仅客观题</button>
            ${filterSuffix ? `<button class="type-preset-btn" data-home-sec-preset="all">恢复全选</button>` : ""}
          </div>
        </div>

        <div class="hero-stats-wrap">
          <div class="mastery-ring-card">
            <div class="ring-box">
              <svg viewBox="0 0 86 86" aria-label="总掌握进度 ${masteredPct}%">
                <circle class="ring-track" cx="43" cy="43" r="${ringRadius}"></circle>
                <circle
                  class="ring-progress"
                  cx="43"
                  cy="43"
                  r="${ringRadius}"
                  stroke-dasharray="${ringCirc.toFixed(2)}"
                  stroke-dashoffset="${ringOffset.toFixed(2)}"
                ></circle>
              </svg>
              <div class="ring-center">
                <span class="ring-pct">${masteredPct}%</span>
                <span class="ring-sub">已掌握</span>
              </div>
            </div>
            <div class="stat-sub" style="text-align:center;">${stats.mastered} / ${stats.total} 题</div>
          </div>

          <div class="hero-stats">
            <div class="stat-tile">
              <div class="stat-label">累计正确率</div>
              <div class="stat-value">${stats.accuracy}%</div>
              <div class="stat-sub">已练习 ${stats.attempted} 题</div>
            </div>
            <div class="stat-tile">
              <div class="stat-label">今日已刷</div>
              <div class="stat-value" style="color:var(--primary)">${store.daily.count}</div>
              <div class="stat-sub">每日复习节奏</div>
            </div>
            <div class="stat-tile">
              <div class="stat-label">待攻克错题</div>
              <div class="stat-value" style="color:${stats.wrongCount ? "var(--danger)" : "var(--success)"}">${stats.wrongCount}</div>
              <div class="stat-sub">未掌握 ${stats.unmastered} 题</div>
            </div>
            <div class="stat-tile">
              <div class="stat-label">收藏题目</div>
              <div class="stat-value" style="color:var(--star)">${stats.favCount}</div>
              <div class="stat-sub">随时集中复盘</div>
            </div>
          </div>
        </div>
      </div>

      <div class="section-heading">
        <h2>真题与专题</h2>
        <span style="font-size:12.5px;color:var(--text-muted);">支持整套顺序练习或仅刷未掌握题目</span>
      </div>

      ${(() => {
        const kfQsAll = getKf2026Questions(null);
        const kfQsFiltered = getKf2026Questions(enabledMap);
        const kfLeft = kfQsFiltered.filter((q) => isUnmastered(q.id)).length;
        const kfTop3 = kfQsAll.slice(0, 3);
        const mq = kf2026State.myQuota;
        const kfObjCount = Object.keys(kf2026State.existing).length;
        const kfCardCount = kf2026State.cards.length;
        const previewHtml = kfTop3.length
          ? `<div class="kf-top-list">
               ${kfTop3
                 .map((kq) => {
                   const freq = getKf2026Freq(kq.id);
                   const secM = SECTION_META[kq.section];
                   const dispLabel = kq.isKf2026 ? `${getQuotaSecLabel(kq.kfQType)}·卡片` : secM.label;
                   return `<button class="kf-top-row" data-kf-jump="${kq.id}">
                     <span class="kf-freq-badge">×${freq}</span>
                     <span class="tag ${secM.tagClass}" style="flex-shrink:0;">${dispLabel}</span>
                     <span class="kf-top-stem">${escHtml(kq.cardTitle || kq.stem)}</span>
                   </button>`;
                 })
                 .join("")}
             </div>`
          : `<div class="kf-empty-hint">暂无已导入题目。考完后可点击「导入真题」，勾选已有题库或新建知识卡片，系统自动汇总考频。</div>`;
        const openSt = getKf2026OpenStatus();
        return `
          <div class="card kf-featured-card">
            <div class="kf-featured-left">
              <div class="kf-featured-head">
                <div class="kf-featured-title">2026 开发区真题</div>
                <span class="topic-card-count">${kfQsAll.length} 题（客观题 ${kfObjCount} · 卡片 ${kfCardCount}）</span>
                ${!openSt.isOpen ? `<span class="tag tag-warning">今日 08:10 开放导入</span>` : ""}
              </div>
              <div class="kf-featured-meta">
                累计上报 <strong>${kf2026State.totalReports}</strong> 人次 · 默认按考频从高到低练习 · 每人限报单选 20 / 多选 10 / 判断 10（本机已报 ${mq.single}/${mq.multiple}/${mq.judge}）
              </div>
              <div class="topic-card-actions">
                <button class="btn btn-primary btn-sm" id="kfStartPracticeBtn" ${kfQsFiltered.length ? "" : "disabled"}>按考频练习 (${kfQsFiltered.length})</button>
                <button class="btn btn-soft btn-sm" id="kfUnmasteredBtn" ${kfLeft ? "" : "disabled"}>未掌握 (${kfLeft})</button>
                <button class="btn btn-soft btn-sm" id="kfOpenImportBtn">${openSt.isOpen ? "+ 导入真题" : "预览导入页 (08:10开放)"}</button>
                <button class="btn btn-sm" id="kfOpenRankBtn">考频排行</button>
              </div>
            </div>
            <div class="kf-featured-right">${previewHtml}</div>
          </div>
        `;
      })()}

      <div class="topic-grid">${topicCardsHtml}</div>

      ${(() => {
        if (!remoteStats.available) return "";
        const hardRes = getHardestQuestionsResult(true);
        const hardest = hardRes.list;
        const top5 = hardest.slice(0, 5);
        const avgAcc = remoteStats.totalAttempts
          ? Math.round((remoteStats.totalCorrect / remoteStats.totalAttempts) * 100)
          : 0;
        const pSingle = Math.round(getBucketPriorRate("single") * 100);
        const pMulti4 = Math.round(getBucketPriorRate("multiple4") * 100);
        const pMulti5 = Math.round(getBucketPriorRate("multiple5") * 100);
        const pJudge = Math.round(getBucketPriorRate("judge") * 100);
        const rightHtml = top5.length
          ? `<div class="hard-list">
               ${top5
                 .map((hq) => {
                   const st = remoteStats.questions[hq.id];
                   const pct = Math.round((st.c / st.a) * 100);
                   const peerPct = Math.round(getBucketPriorRate(getStatBucket(hq)) * 100);
                   const relIdx = getCalibratedDifficultyIndex(hq, st).toFixed(2);
                   const tone = getRateTone(pct, hq);
                   const meta = SECTION_META[hq.section];
                   return `
                     <button class="hard-row" data-hard-qid="${hq.id}" title="实测答对 ${st.c}/${st.a}（${pct}%）· 同题型均值 ${peerPct}% · 校正指数 ${relIdx}">
                       <span class="hard-rate ${tone}">${pct}%</span>
                       <span class="tag ${meta.tagClass}" style="flex-shrink:0;">${meta.label}</span>
                       <span class="hard-stem">${escHtml(hq.stem)}</span>
                       <span class="hard-attempts">${st.a}次</span>
                     </button>
                   `;
                 })
                 .join("")}
             </div>`
          : `<div class="community-empty">
               <strong>全站统计已开启</strong><br />
               每当你和其他同学在线作答，系统会自动汇总每道题的全站正确率与各选项分布，并在此生成「全站易错 Top 50」冲刺榜单。作答后会自动更新统计。
             </div>`;
        const doubtQCount = QUESTIONS.filter((q) => getDoubtInfo(q.id)).length;
        return `
          <div class="section-heading">
            <h2>全站作答统计</h2>
            <span style="font-size:12.5px;color:var(--text-muted);">作答 ≥ ${hardRes.minAttempts} 次入榜（${hardRes.qualifiedCount} 题）· 同题型基准校正防多选霸榜</span>
          </div>
          <div class="card community-card">
            <div>
              <div style="font-size:15px;font-weight:600;">易错题排行</div>
              <div class="community-meta">
                <span>累计作答 <strong>${remoteStats.totalAttempts}</strong> 次</span>
                <span>均正确率 <strong>${remoteStats.totalAttempts ? avgAcc + "%" : "—"}</strong></span>
                <span>有效入榜 <strong>${hardRes.qualifiedCount}</strong> 题</span>
              </div>
              <div style="font-size:12px;color:var(--text-muted);margin:-8px 0 14px;font-variant-numeric:tabular-nums;">
                题型基准：单选 ${pSingle}% · 四选多选 ${pMulti4}% · 五选多选 ${pMulti5}% · 判断 ${pJudge}%
              </div>
              <div class="community-actions">
                <button class="btn btn-primary btn-sm" id="homeHardTop50Btn" ${hardest.length ? "" : "disabled"}>刷易错 Top ${Math.min(50, hardest.length || 50)}</button>
                <button class="btn btn-soft btn-sm" id="homeHardBrowseBtn">查看完整排行</button>
                ${
                  doubtQCount > 0
                    ? `<button class="btn btn-warning btn-sm" id="homeDoubtBrowseBtn">存疑题 (${doubtQCount}题)</button>`
                    : ""
                }
                <button class="btn btn-sm" id="homeRefreshStatsBtn">↻ 刷新数据</button>
              </div>
            </div>
            <div>${rightHtml}</div>
          </div>
        `;
      })()}

      <div class="section-heading">
        <h2>题型练习</h2>
        <button class="btn btn-sm" id="homeMockExamBtn">模拟考试</button>
      </div>
      <div class="section-grid">${sectionCardsHtml}</div>

      <div class="section-heading">
        <h2>章节练习</h2>
        <span style="font-size:12.5px;color:var(--text-muted);">按 2023 年版教材目录划分</span>
      </div>
      <div class="chapter-grid">
        ${CHAPTERS.map((ch, idx) => {
          const chQs = filteredPool.filter((q) => q.chapter === ch.key);
          const chMastered = chQs.filter((q) => !isUnmastered(q.id)).length;
          const chLeft = chQs.length - chMastered;
          const chPct = chQs.length ? Math.round((chMastered / chQs.length) * 100) : 0;
          const badgeNum = idx === 0 ? "导" : String(idx).padStart(2, "0");
          return `
            <div class="card chapter-card">
              <div>
                <div class="chapter-card-head">
                  <span class="chapter-num">${badgeNum}</span>
                  <div class="chapter-card-title">${ch.title} · ${ch.sub}</div>
                </div>
                <div class="chapter-card-sub">共 ${chQs.length} 题 · 已掌握 ${chMastered} · 待刷 ${chLeft}</div>
                <div class="mini-progress">
                  <div class="mini-progress-bar" style="width:${chPct}%"></div>
                </div>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button class="btn btn-primary btn-sm" data-ch-unmastered="${ch.key}" ${chLeft ? "" : "disabled"}>未做+错题</button>
                <button class="btn btn-sm" data-ch-practice="${ch.key}" ${chQs.length ? "" : "disabled"}>全章</button>
                <button class="btn btn-sm" data-ch-recite="${ch.key}" ${chQs.length ? "" : "disabled"}>背题</button>
              </div>
            </div>
          `;
        }).join("")}
      </div>

      <div class="card utility-bar">
        <div class="utility-info">
          支持 4 位同步码跨设备同步进度，也可导出本地 JSON 备份。
        </div>
        <div class="utility-actions">
          <button class="btn btn-soft btn-sm" id="homeSyncBtn">云端同步${store.syncId ? ` (${store.syncId})` : ""}</button>
          <button class="btn btn-sm" id="exportDataBtn">导出进度</button>
          <button class="btn btn-sm" id="importDataBtn">导入恢复</button>
          <button class="btn btn-sm btn-danger-outline" id="resetDataBtn">重置全部记录</button>
        </div>
      </div>
    `;

    // Bind events
    const resumeBtn = document.getElementById("homeResumeBtn");
    if (resumeBtn) {
      resumeBtn.addEventListener("click", () => {
        startPractice(store.lastSession.ids, {
          title: store.lastSession.title,
          mode: store.lastSession.mode,
          startIndex: store.lastSession.index || 0,
        });
      });
    }
    const startAllBtn = document.getElementById("homeStartAllBtn");
    if (startAllBtn) {
      startAllBtn.addEventListener("click", () => {
        startPractice(
          filteredPool.map((q) => q.id),
          { title: `顺序刷题 · 全部题库${filterSuffix}`, mode: "normal", reciteMode: false }
        );
      });
    }
    document.getElementById("homeUnmasteredBtn").addEventListener("click", () => {
      const wrongIds = filteredPool
        .filter((q) => store.wrongBook[q.id])
        .sort((a, b) => (store.wrongBook[b.id].count || 0) - (store.wrongBook[a.id].count || 0))
        .map((q) => q.id);
      const otherUnmastered = filteredPool.filter((q) => !store.wrongBook[q.id] && isUnmastered(q.id)).map((q) => q.id);
      startPractice([...wrongIds, ...otherUnmastered], {
        title: `未掌握攻坚${filterSuffix}`,
        mode: "wrong",
        reciteMode: false,
      });
    });

    container.querySelectorAll("[data-home-sec-toggle]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sec = btn.dataset.homeSecToggle;
        const cur = getEnabledSections();
        const next = { ...cur, [sec]: !cur[sec] };
        if (!Object.values(next).some(Boolean)) {
          showToast("至少需要保留 1 种题型");
          return;
        }
        store.settings.enabledSections = next;
        saveState();
        renderHome();
      });
    });
    container.querySelectorAll("[data-home-sec-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const p = btn.dataset.homeSecPreset;
        if (p === "no-multiple") {
          store.settings.enabledSections = { single: true, multiple: false, judge: true, short: true };
          showToast("已切换为：避开多选（单选 + 判断 + 知识卡片）");
        } else if (p === "objective") {
          store.settings.enabledSections = { single: true, multiple: true, judge: true, short: false };
          showToast("已切换为：仅客观题（单选 + 多选 + 判断）");
        } else {
          store.settings.enabledSections = { single: true, multiple: true, judge: true, short: true };
          showToast("已恢复全部题型");
        }
        saveState();
        renderHome();
      });
    });

    const kfStartBtn = document.getElementById("kfStartPracticeBtn");
    if (kfStartBtn) {
      kfStartBtn.addEventListener("click", () => {
        const list = getKf2026Questions(enabledMap);
        if (!list.length) {
          showToast("当前筛选下暂无 2026 开发区真题，点击「导入真题」添加");
          return;
        }
        startPractice(
          list.map((q) => q.id),
          { title: `2026 开发区真题（按考频）${filterSuffix}`, mode: "custom", reciteMode: false }
        );
      });
    }
    const kfUnmBtn = document.getElementById("kfUnmasteredBtn");
    if (kfUnmBtn) {
      kfUnmBtn.addEventListener("click", () => {
        const list = getKf2026Questions(enabledMap).filter((q) => isUnmastered(q.id));
        if (!list.length) {
          showToast("2026 开发区真题已全部掌握");
          return;
        }
        startPractice(
          list.map((q) => q.id),
          { title: `2026 开发区真题 · 未掌握${filterSuffix}`, mode: "custom", reciteMode: false }
        );
      });
    }
    const kfImportBtn = document.getElementById("kfOpenImportBtn");
    if (kfImportBtn) kfImportBtn.addEventListener("click", () => openKf2026ImportModal("existing"));
    const kfRankBtn = document.getElementById("kfOpenRankBtn");
    if (kfRankBtn) kfRankBtn.addEventListener("click", () => openKf2026ImportModal("rank"));
    container.querySelectorAll("[data-kf-jump]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const qid = btn.dataset.kfJump;
        const allIds = getKf2026Questions(null).map((q) => q.id);
        const startIdx = Math.max(0, allIds.indexOf(qid));
        startPractice(allIds, {
          title: "2026 开发区真题（按考频）",
          mode: "custom",
          startIndex: startIdx,
          reciteMode: false,
        });
      });
    });

    const topicMap = Object.fromEntries(topics.map((t) => [t.key, t]));
    container.querySelectorAll("[data-topic-all]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tp = topicMap[btn.dataset.topicAll];
        if (!tp) return;
        startPractice(
          tp.qs.map((q) => q.id),
          { title: tp.practiceTitle, mode: "custom", reciteMode: false }
        );
      });
    });
    container.querySelectorAll("[data-topic-unmastered]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tp = topicMap[btn.dataset.topicUnmastered];
        if (!tp) return;
        const wIds = tp.qs
          .filter((q) => store.wrongBook[q.id])
          .sort((a, b) => (store.wrongBook[b.id].count || 0) - (store.wrongBook[a.id].count || 0))
          .map((q) => q.id);
        const uIds = tp.qs.filter((q) => !store.wrongBook[q.id] && isUnmastered(q.id)).map((q) => q.id);
        startPractice([...wIds, ...uIds], {
          title: `未做+错题 · ${tp.practiceTitle}`,
          mode: "wrong",
          reciteMode: false,
        });
      });
    });

    document.getElementById("homeRandomAllBtn").addEventListener("click", () => {
      startPractice(
        filteredPool.map((q) => q.id),
        { title: `随机巩固 · 全部题库${filterSuffix}`, mode: "normal", shuffle: true, reciteMode: false }
      );
    });
    document.getElementById("homeWrongBtn").addEventListener("click", () => switchView("wrong"));
    document.getElementById("homeFavBtn").addEventListener("click", () => {
      const favIds = Object.keys(store.favorites).filter((id) => {
        const q = QUESTION_MAP.get(id);
        return q && isQuestionAllowedByMap(q, enabledMap);
      });
      if (!favIds.length) {
        showToast(Object.keys(store.favorites).length ? "当前题型筛选下没有已收藏题目" : "收藏夹还是空的，刷题时点击右上角 ☆ 即可收藏");
        return;
      }
      startPractice(favIds, { title: `收藏夹复习${filterSuffix}`, mode: "favorite", reciteMode: false });
    });
    document.getElementById("homeMockExamQuickBtn").addEventListener("click", () => switchView("exam"));
    document.getElementById("homeMockExamBtn").addEventListener("click", () => switchView("exam"));

    const hardTop50Btn = document.getElementById("homeHardTop50Btn");
    if (hardTop50Btn) {
      hardTop50Btn.addEventListener("click", () => {
        const hardRes = getHardestQuestionsResult(true);
        const hardestIds = hardRes.list.slice(0, 50).map((q) => q.id);
        startPractice(hardestIds, {
          title: `全站易错 Top ${hardestIds.length}${filterSuffix}`,
          mode: "custom",
          reciteMode: false,
        });
      });
    }
    const hardBrowseBtn = document.getElementById("homeHardBrowseBtn");
    if (hardBrowseBtn) {
      hardBrowseBtn.addEventListener("click", () => {
        runtime.browse.sort = "rate-asc";
        runtime.browse.limit = 40;
        switchView("browse");
      });
    }
    const doubtBrowseBtn = document.getElementById("homeDoubtBrowseBtn");
    if (doubtBrowseBtn) {
      doubtBrowseBtn.addEventListener("click", () => {
        runtime.browse.status = "doubted";
        runtime.browse.sort = "doubt-desc";
        runtime.browse.limit = 40;
        switchView("browse");
      });
    }
    const refreshStatsBtn = document.getElementById("homeRefreshStatsBtn");
    if (refreshStatsBtn) {
      refreshStatsBtn.addEventListener("click", () => {
        fetchRemoteStats(true);
        showToast("已刷新全站统计数据");
      });
    }
    container.querySelectorAll("[data-hard-qid]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const qid = btn.dataset.hardQid;
        const hardRes = getHardestQuestionsResult(true);
        const hardestIds = hardRes.list.map((q) => q.id);
        const startIdx = Math.max(0, hardestIds.indexOf(qid));
        startPractice(hardestIds, {
          title: `全站易错题${filterSuffix}`,
          mode: "custom",
          startIndex: startIdx,
          reciteMode: false,
        });
      });
    });

    container.querySelectorAll("[data-action]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const action = btn.dataset.action;
        const sec = btn.dataset.sec;
        const label = SECTION_META[sec].label;
        const secIds = QUESTIONS.filter((q) => q.section === sec).map((q) => q.id);
        if (action === "sec-order") {
          startPractice(secIds, { title: `顺序刷题 · ${label}`, mode: "normal", reciteMode: false });
        } else if (action === "sec-unmastered") {
          const wIds = secIds.filter((id) => store.wrongBook[id]);
          const uIds = secIds.filter((id) => !store.wrongBook[id] && isUnmastered(id));
          startPractice([...wIds, ...uIds], { title: `未做+错题 · ${label}（错题优先）`, mode: "wrong", reciteMode: false });
        } else if (action === "sec-unseen") {
          const unseen = secIds.filter((id) => !store.records[id]);
          startPractice(unseen, { title: `未做专项 · ${label}`, mode: "normal", reciteMode: false });
        } else if (action === "sec-random") {
          startPractice(secIds, { title: `乱序巩固 · ${label}`, mode: "normal", shuffle: true, reciteMode: false });
        } else if (action === "sec-recite") {
          startPractice(secIds, { title: `背题速览 · ${label}`, mode: "normal", reciteMode: true });
        }
      });
    });

    const homeSyncBtn = document.getElementById("homeSyncBtn");
    if (homeSyncBtn) homeSyncBtn.addEventListener("click", openSyncModal);
    document.getElementById("exportDataBtn").addEventListener("click", exportBackup);
    container.querySelectorAll("[data-ch-unmastered]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const chKey = btn.dataset.chUnmastered;
        const chObj = CHAPTERS.find((c) => c.key === chKey);
        const chIds = filteredPool.filter((q) => q.chapter === chKey).map((q) => q.id);
        const wIds = chIds.filter((id) => store.wrongBook[id]);
        const uIds = chIds.filter((id) => !store.wrongBook[id] && isUnmastered(id));
        startPractice([...wIds, ...uIds], {
          title: `未做+错题 · ${chObj ? chObj.title + " " + chObj.sub : chKey}${filterSuffix}`,
          mode: "wrong",
          reciteMode: false,
        });
      });
    });
    container.querySelectorAll("[data-ch-practice]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const chKey = btn.dataset.chPractice;
        const chObj = CHAPTERS.find((c) => c.key === chKey);
        const ids = filteredPool.filter((q) => q.chapter === chKey).map((q) => q.id);
        startPractice(ids, { title: `分章刷题 · ${chObj ? chObj.title + " " + chObj.sub : chKey}${filterSuffix}`, mode: "custom", reciteMode: false });
      });
    });
    container.querySelectorAll("[data-ch-recite]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const chKey = btn.dataset.chRecite;
        const chObj = CHAPTERS.find((c) => c.key === chKey);
        const ids = filteredPool.filter((q) => q.chapter === chKey).map((q) => q.id);
        startPractice(ids, { title: `分章背题 · ${chObj ? chObj.title + " " + chObj.sub : chKey}${filterSuffix}`, mode: "custom", reciteMode: true });
      });
    });
    document.getElementById("importDataBtn").addEventListener("click", () => {
      document.getElementById("importFileInput").click();
    });
    document.getElementById("resetDataBtn").addEventListener("click", confirmResetAll);
  }

  // ================= 2. PRACTICE VIEW =================
  function getPracticeState(qId) {
    if (!runtime.practice.answers[qId]) {
      runtime.practice.answers[qId] = {
        submitted: false,
        selected: [],
        judgeChoice: null,
        isCorrect: null,
        revealed: false,
        selfRate: null,
        draft: "",
      };
    }
    return runtime.practice.answers[qId];
  }

  function renderPractice() {
    const container = document.getElementById("view-practice");
    const { ids, index, title, mode } = runtime.practice;
    if (!ids.length) {
      container.innerHTML = `<div class="card empty-state"><h3>暂无刷题队列</h3><p>请返回总览选择题目开始复习</p></div>`;
      return;
    }

    const qId = ids[index];
    const q = QUESTION_MAP.get(qId);
    const pState = getPracticeState(qId);
    const secMeta = SECTION_META[q.section];
    const isStarred = Boolean(store.favorites[qId]);
    const wrongEntry = store.wrongBook[qId];
    const recite = store.settings.reciteMode;
    const displayedOpts = getDisplayedOptions(q);
    const noteText = store.notes[qId] || "";

    // Persist index
    if (store.lastSession) {
      store.lastSession.index = index;
      saveState();
    }

    // Build interactive body by question type
    let bodyHtml = "";
    const showAnswer = recite || pState.submitted || pState.revealed;
    const rStat = remoteStats.available ? getRemoteStat(qId) : null;

    if (q.section === "single" || q.section === "multiple") {
      const optionsHtml = displayedOpts
        .map((opt) => {
          const isSelected = pState.selected.includes(opt.origKey);
          const isAns = q.answers.includes(opt.origKey);
          let cls = "option-item";
          let statusPill = "";
          if (showAnswer) {
            cls += " locked";
            if (recite && !pState.submitted) {
              if (isAns) {
                cls += " correct";
                statusPill = `<span class="option-status-pill pill-correct">正确答案</span>`;
              }
            } else {
              if (isSelected && isAns) {
                cls += " correct";
                statusPill = `<span class="option-status-pill pill-correct">✓ 正确</span>`;
              } else if (isSelected && !isAns) {
                cls += " wrong";
                statusPill = `<span class="option-status-pill pill-wrong">✕ 错选</span>`;
              } else if (!isSelected && isAns) {
                if (q.acceptedSets && pState.isCorrect) {
                  cls += " correct";
                  statusPill = `<span class="option-status-pill pill-correct">备选答案</span>`;
                } else {
                  cls += q.multiSelect ? " missed" : " correct";
                  statusPill = q.multiSelect
                    ? `<span class="option-status-pill pill-missed">漏选</span>`
                    : `<span class="option-status-pill pill-correct">正确答案</span>`;
                }
              }
            }
          } else if (isSelected) {
            cls += " selected";
          }

          let distBarHtml = "";
          let distPctHtml = "";
          if (showAnswer && rStat) {
            const cnt = (rStat.o && rStat.o[opt.origKey]) || 0;
            const optPct = Math.min(100, Math.round((cnt / rStat.a) * 100));
            distBarHtml = `<span class="option-dist-fill" style="width:${optPct}%"></span>`;
            distPctHtml = `<span class="option-dist-pct" title="全站 ${cnt}/${rStat.a} 次选了此项">${optPct}%</span>`;
          }

          return `
            <button class="${cls}" data-opt-orig="${opt.origKey}" ${showAnswer ? "disabled" : ""}>
              ${distBarHtml}
              <span class="option-key">${opt.displayKey}</span>
              <span class="option-text">${escHtml(opt.text)}</span>
              ${statusPill}
              ${distPctHtml}
            </button>
          `;
        })
        .join("");

      bodyHtml = `<div class="options-list">${optionsHtml}</div>`;

      if (q.multiSelect && !showAnswer) {
        bodyHtml += `
          <div class="submit-row">
            <span class="hint-text">多选题：已选 ${pState.selected.length ? pState.selected.length + " 项" : "0 项"}（可按 A-E / 1-5 选择，Enter 提交）</span>
            <button class="btn btn-primary" id="submitMultiBtn" ${pState.selected.length ? "" : "disabled"}>提交答案 (Enter)</button>
          </div>
        `;
      }
    } else if (q.section === "judge") {
      const choices = [
        { val: true, label: "正确", icon: "✓", keyHint: "1 / T" },
        { val: false, label: "错误", icon: "✕", keyHint: "2 / F" },
      ];
      const judgeBtns = choices
        .map((c) => {
          let cls = "judge-btn";
          if (showAnswer) {
            cls += " locked";
            if (q.answer === c.val) cls += " correct";
            else if (pState.judgeChoice === c.val && q.answer !== c.val) cls += " wrong";
          } else if (pState.judgeChoice === c.val) {
            cls += " selected";
          }
          let distBarHtml = "";
          let distPctHtml = "";
          if (showAnswer && rStat) {
            const cnt = (rStat.o && rStat.o[String(c.val)]) || 0;
            const jPct = Math.min(100, Math.round((cnt / rStat.a) * 100));
            distBarHtml = `<span class="option-dist-fill" style="width:${jPct}%"></span>`;
            distPctHtml = `<span class="option-dist-pct" title="全站 ${cnt}/${rStat.a} 次选了此项">${jPct}%</span>`;
          }
          return `
            <button class="${cls}" data-judge="${c.val}" ${showAnswer ? "disabled" : ""}>
              ${distBarHtml}
              <span>${c.icon} ${c.label}</span>
              <span style="font-size:12px;opacity:0.65;font-weight:400;">(${c.keyHint})</span>
              ${distPctHtml}
            </button>
          `;
        })
        .join("");
      bodyHtml = `<div class="judge-grid">${judgeBtns}</div>`;
    } else if (q.section === "short") {
      const statsStripHtml = showAnswer ? buildQuestionStatsStripHtml(q, displayedOpts) : "";
      const isDoubtShort = Boolean(store.doubts && store.doubts[qId]);
      const diShort = remoteStats.available ? getDoubtInfo(qId) : null;
      const keyPoints = Array.isArray(q.keyPoints) ? q.keyPoints : [];
      const relatedQs = (Array.isArray(q.relatedIds) ? q.relatedIds : [])
        .map((rid) => QUESTION_MAP.get(rid))
        .filter(Boolean);
      const explainBlocksHtml = q.explanation
        ? q.explanation
            .split(/\n+/)
            .map((line) => line.trim())
            .filter(Boolean)
            .map((line) => `<div class="kcard-explain-line">${escHtml(line)}</div>`)
            .join("")
        : "";
      bodyHtml = !showAnswer
        ? `
          <div class="kcard-cover" id="revealShortBtn" role="button" tabindex="0">
                        <div class="kcard-cover-title">先回忆核心要点，再点击查看结论与解析</div>
            <div class="kcard-cover-sub">按 Space 或 Enter 翻开卡片</div>
            <span class="btn btn-primary btn-sm" style="margin-top:6px;">翻开知识卡片</span>
          </div>
        `
        : `
          <div class="short-answer-box kcard-back">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;flex-wrap:wrap;">
              <div class="short-answer-label" style="margin:0;">核心结论速记</div>
              <button class="btn btn-sm doubt-btn ${isDoubtShort ? "active" : ""}" id="doubtQuestionBtn" title="觉得本卡片结论或解析有误？点击标记存疑">
                ${isDoubtShort ? "已存疑" : "内容存疑"}${diShort ? ` (${diShort.pct}%)` : ""}
              </button>
            </div>
            ${statsStripHtml}
            <div class="short-answer-text">${escHtml(q.answerText)}</div>
            ${
              keyPoints.length
                ? `
                  <div class="kcard-points">
                    <div class="kcard-sublabel">核心要点拆解</div>
                    <ul class="kcard-point-list">
                      ${keyPoints.map((pt) => `<li>${escHtml(pt)}</li>`).join("")}
                    </ul>
                  </div>
                `
                : ""
            }
            ${q.source ? `<div style="margin-top:10px;"><span class="source-line">课本来源：${escHtml(q.source)}</span></div>` : ""}
            ${
              explainBlocksHtml
                ? `
                  <div class="kcard-explain">
                    <div class="kcard-sublabel">解析与客观题考法提示</div>
                    ${explainBlocksHtml}
                  </div>
                `
                : ""
            }
            ${
              relatedQs.length
                ? `
                  <div class="kcard-related-box">
                    <div class="kcard-related-head">
                      <span class="kcard-sublabel" style="margin:0;">关联客观题实战 (${relatedQs.length}题)</span>
                      <button class="btn btn-soft btn-sm" id="practiceRelatedBtn">练习这 ${relatedQs.length} 道关联题</button>
                    </div>
                    <div class="kcard-related-list">
                      ${relatedQs
                        .map((rq) => {
                          const rMeta = SECTION_META[rq.section];
                          return `<button class="kcard-related-chip" data-related-jump="${rq.id}" title="点击单题练习">
                            <span class="tag ${rMeta.tagClass}">${rMeta.label}</span>
                            <span class="kcard-related-stem">${escHtml(rq.stem)}</span>
                          </button>`;
                        })
                        .join("")}
                    </div>
                  </div>
                `
                : ""
            }
            ${q.extra ? `<div class="feedback-extra">补充来源：${escHtml(q.extra)}</div>` : ""}
          </div>
          <div class="self-rate-bar">
            <span class="self-rate-label">掌握度标记：</span>
            <button class="btn btn-sm ${pState.selfRate === "mastered" ? "btn-success" : ""}" data-self-rate="mastered">✓ 已掌握 (1)</button>
            <button class="btn btn-sm ${pState.selfRate === "fuzzy" ? "btn-warning" : ""}" data-self-rate="fuzzy">⚠ 需复习 · 加错题 (2)</button>
            <button class="btn btn-sm ${pState.selfRate === "wrong" ? "btn-danger-outline" : ""}" data-self-rate="wrong">✕ 不熟悉 · 加错题 (3)</button>
          </div>
        `;
    }

    // Explanation / Feedback panel for objective questions
    let feedbackHtml = "";
    if (q.section !== "short" && showAnswer) {
      const correctDisplay = formatAnswerKeysForDisplay(q, displayedOpts);
      let boxCls = "feedback-box";
      let headline = `<span>参考答案：<strong>${escHtml(correctDisplay)}</strong></span>`;
      if (pState.submitted) {
        boxCls += pState.isCorrect ? " is-correct" : " is-wrong";
        headline = pState.isCorrect
          ? `<span>✓ 回答正确！答案：<strong>${escHtml(correctDisplay)}</strong></span>`
          : `<span>✕ 回答错误 · 正确答案：<strong>${escHtml(correctDisplay)}</strong></span>`;
      }
      const displayExplain = remapExplanationLetters(q.explanation, displayedOpts);
      const statsStripHtml = buildQuestionStatsStripHtml(q, displayedOpts);
      const isDoubtObj = Boolean(store.doubts && store.doubts[qId]);
      const diObj = remoteStats.available ? getDoubtInfo(qId) : null;
      feedbackHtml = `
        <div class="${boxCls}">
          <div class="feedback-headline">
            ${headline}
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button class="btn btn-sm doubt-btn ${isDoubtObj ? "active" : ""}" id="doubtQuestionBtn" title="觉得本题答案或解析有误？点击标记存疑">
                ${isDoubtObj ? "已存疑" : "答案存疑"}${diObj ? ` (${diObj.pct}%)` : ""}
              </button>
              ${
                wrongEntry
                  ? `<button class="btn btn-sm" id="removeWrongInlineBtn" title="从错题本移出">移出错题本</button>`
                  : ""
              }
            </div>
          </div>
          ${statsStripHtml}
          ${q.source ? `<div><span class="source-line">课本来源：${escHtml(q.source)}</span></div>` : ""}
          ${displayExplain ? `<div class="feedback-explain"><strong>解析：</strong>${escHtml(displayExplain)}</div>` : ""}
          ${q.extra ? `<div class="feedback-extra"><strong>补充来源：</strong>${escHtml(q.extra)}</div>` : ""}
        </div>
      `;
    }

    // Navigator Sidebar
    let sidebarHtml = "";
    if (store.settings.showSidebar) {
      const cellsHtml = ids
        .map((id, i) => {
          const st = runtime.practice.answers[id];
          const rec = store.records[id];
          let cls = "nav-cell";
          if (i === index) cls += " current";
          if (st && (st.submitted || st.selfRate)) {
            cls += st.isCorrect ? " correct" : " wrong";
          } else if (rec) {
            if (rec.status === "mastered") cls += " correct";
            else if (rec.status === "wrong" || rec.status === "fuzzy") cls += " wrong";
          }
          if (store.favorites[id]) cls += " flagged";
          return `<button class="${cls}" data-jump="${i}" title="第 ${i + 1} 题">${i + 1}</button>`;
        })
        .join("");

      sidebarHtml = `
        <aside class="card navigator-card">
          <div class="navigator-header">
            <h4>答题卡 (${index + 1}/${ids.length})</h4>
            <button class="btn btn-sm" id="hideSidebarBtn" style="padding:2px 8px;">收起</button>
          </div>
          <div class="navigator-legend">
            <span><i class="legend-dot" style="background:var(--success)"></i>掌握</span>
            <span><i class="legend-dot" style="background:var(--danger)"></i>错题/模糊</span>
            <span><i class="legend-dot" style="background:var(--star)"></i>收藏</span>
          </div>
          <div class="navigator-grid" id="navGrid">${cellsHtml}</div>
        </aside>
      `;
    }

    const secFilterStripHtml = (() => {
      const sf = runtime.practice.sectionFilter;
      if (!sf || !runtime.practice.rawIds || runtime.practice.rawIds.length <= 1) return "";
      const rawCounts = { single: 0, multiple: 0, judge: 0, short: 0 };
      runtime.practice.rawIds.forEach((id) => {
        const itemQ = QUESTION_MAP.get(id);
        if (itemQ) rawCounts[itemQ.section] += 1;
      });
      const labels = [
        ["single", "单选"],
        ["multiple", "多选"],
        ["judge", "判断"],
        ["short", "知识卡片"],
      ].filter(([k]) => rawCounts[k] > 0);
      if (labels.length <= 1) return "";
      return `
        <div class="practice-type-strip">
          <span class="type-filter-label">本轮题型：</span>
          ${labels
            .map(
              ([k, lbl]) =>
                `<button class="type-chip ${sf[k] ? "active" : ""}" data-prac-sec-toggle="${k}">${sf[k] ? "✓" : "+"} ${lbl} (${rawCounts[k]})</button>`
            )
            .join("")}
          ${
            rawCounts.multiple > 0 && sf.multiple
              ? `<button class="type-preset-btn" id="pracSkipMultiBtn">一键避开多选</button>`
              : ""
          }
          ${
            labels.some(([k]) => !sf[k])
              ? `<button class="type-preset-btn" id="pracAllTypesBtn">恢复本轮全部题型</button>`
              : ""
          }
        </div>
      `;
    })();

    // Build mobile fixed bottom dock (fixed A/B/C/D + fixed Prev/Next thumb zone)
    let dockKeysHtml = "";
    if (q.section === "single" || q.section === "multiple") {
      dockKeysHtml = displayedOpts
        .map((opt) => {
          const isSelected = pState.selected.includes(opt.origKey);
          const isAns = q.answers.includes(opt.origKey);
          let cls = "dock-key-btn";
          if (showAnswer) {
            cls += " locked";
            if (recite && !pState.submitted) {
              if (isAns) cls += " correct";
            } else {
              if (isSelected && isAns) cls += " correct";
              else if (isSelected && !isAns) cls += " wrong";
              else if (!isSelected && isAns) cls += q.multiSelect && !(q.acceptedSets && pState.isCorrect) ? " missed" : " correct";
            }
          } else if (isSelected) {
            cls += " selected";
          }
          return `<button class="${cls}" data-opt-orig="${opt.origKey}" ${showAnswer ? "disabled" : ""}>${opt.displayKey}</button>`;
        })
        .join("");
    } else if (q.section === "judge") {
      dockKeysHtml = [
        { val: true, label: "✓ 正确" },
        { val: false, label: "✕ 错误" },
      ]
        .map((c) => {
          let cls = "dock-key-btn dock-judge-btn";
          if (showAnswer) {
            cls += " locked";
            if (q.answer === c.val) cls += " correct";
            else if (pState.judgeChoice === c.val && q.answer !== c.val) cls += " wrong";
          } else if (pState.judgeChoice === c.val) {
            cls += " selected";
          }
          return `<button class="${cls}" data-judge="${c.val}" ${showAnswer ? "disabled" : ""}>${c.label}</button>`;
        })
        .join("");
    } else if (q.section === "short") {
      dockKeysHtml = !showAnswer
        ? `<button class="dock-key-btn dock-reveal-btn" data-dock-reveal="1">翻开知识卡片</button>`
        : `
            <button class="dock-key-btn dock-rate-btn ${pState.selfRate === "mastered" ? "correct" : ""}" data-self-rate="mastered">✓ 已掌握</button>
            <button class="dock-key-btn dock-rate-btn ${pState.selfRate === "fuzzy" ? "missed" : ""}" data-self-rate="fuzzy">⚠ 需复习</button>
            <button class="dock-key-btn dock-rate-btn ${pState.selfRate === "wrong" ? "wrong" : ""}" data-self-rate="wrong">✕ 不熟悉</button>
          `;
    }

    let dockCenterBtnHtml = `<button class="btn dock-center-btn" id="dockSheetBtn">答题卡</button>`;
    if (q.multiSelect && !showAnswer) {
      dockCenterBtnHtml = `<button class="btn dock-center-btn ${pState.selected.length ? "btn-soft" : ""}" id="dockSubmitMultiBtn" ${pState.selected.length ? "" : "disabled"}>✓ 提交${pState.selected.length ? ` (${pState.selected.length})` : ""}</button>`;
    } else if (pState.submitted || pState.revealed) {
      dockCenterBtnHtml = `<button class="btn dock-center-btn" id="dockRedoBtn">↻ 重做</button>`;
    }

    const noteExpanded = Boolean(noteText) || runtime.mobileNoteExpandedId === qId;
    const progressPct = (((index + 1) / ids.length) * 100).toFixed(1);

    container.innerHTML = `
      <div class="mobile-quiz-topbar">
        <button class="mobile-top-btn" id="mobileQuizBackBtn" aria-label="返回总览">← 返回</button>
        <button class="mobile-top-center" id="mobileCounterBtn" title="展开答题卡">
          <span class="mobile-top-title">${escHtml(title)}</span>
          <span class="mobile-top-counter">${index + 1}/${ids.length}</span>
        </button>
        <div class="mobile-top-right">
          <button class="mobile-top-icon ${isStarred ? "active" : ""}" id="mobileStarBtn" aria-label="收藏">${isStarred ? "★" : "☆"}</button>
          <button class="mobile-top-icon ${runtime.mobileToolsOpen ? "active" : ""}" id="mobileToolsToggleBtn" aria-label="刷题设置">⚙</button>
        </div>
        <div class="mobile-top-progress"><div style="width:${progressPct}%"></div></div>
      </div>

      <div class="card practice-toolbar ${runtime.mobileToolsOpen ? "mobile-open" : ""}">
        <div class="practice-meta">
          <span class="practice-title">${escHtml(title)}</span>
          <span class="practice-counter">${index + 1} / ${ids.length}</span>
        </div>
        <div class="practice-controls">
          <button class="toggle-chip ${recite ? "active" : ""}" id="toggleReciteBtn" title="快捷键 R">
            背题模式
          </button>
          <button class="toggle-chip ${store.settings.shuffleOptions ? "active" : ""}" id="toggleShuffleOptBtn" title="打乱选择题选项顺序">
            选项乱序
          </button>
          <button class="toggle-chip ${store.settings.autoNext ? "active" : ""}" id="toggleAutoNextBtn" title="答对后自动跳到下一题">
            答对自动下一题
          </button>
          ${
            mode === "wrong"
              ? `<button class="toggle-chip ${store.settings.autoRemoveWrong ? "active" : ""}" id="toggleAutoRemoveBtn">✓ 答对自动移出错题</button>`
              : ""
          }
          <button class="toggle-chip ${store.settings.showSidebar ? "active" : ""}" id="toggleSidebarBtn">
            答题卡
          </button>
        </div>
        ${secFilterStripHtml}
      </div>

      <div class="practice-layout ${store.settings.showSidebar ? "" : "no-sidebar"}">
        <div class="card question-card">
          <div class="question-progress-stripe">
            <div class="question-progress-fill" style="width:${progressPct}%"></div>
          </div>
          <div class="question-header">
            <div class="question-tags">
              <span class="tag ${secMeta.tagClass}">${secMeta.label}</span>
              <span class="tag tag-neutral">#${q.number}</span>
              ${q.chapter ? `<span class="tag tag-neutral">${escHtml(q.chapter)}</span>` : ""}
              ${(() => {
                const kFreq = getKf2026Freq(q.id);
                return kFreq > 0 ? `<span class="tag tag-kf">开发区考频 ×${kFreq}</span>` : "";
              })()}
              ${q.is2026 && !q.isKf2026 ? `<span class="tag tag-2026">${q.reconstructed ? "2026真题还原" : "2026真题"}</span>` : ""}
              ${q.is2025 ? `<span class="tag tag-2025">2025真题</span>` : ""}
              ${q.inReviewPdf ? `<span class="tag tag-rpdf">${q.fromReviewPdf ? "复习笔记新增" : "笔记重点"}</span>` : ""}
              ${q.corrected ? `<span class="tag tag-judge" title="已对照2023年版教材修正或补全">✓ 已校订</span>` : ""}
              ${q.multiInSingle ? `<span class="tag tag-warning">多选提示：原题含 ${q.answers.length} 个答案</span>` : ""}
              ${q.needsReview ? `<span class="tag tag-warning" title="原题库标注待核对或文字不完整">⚠ 原题待核对</span>` : ""}
              ${wrongEntry ? `<span class="tag tag-danger">错题 ×${wrongEntry.count}</span>` : ""}
            </div>
            <button class="star-btn ${isStarred ? "starred" : ""}" id="starQuestionBtn" title="快捷键 S">
              ${isStarred ? "★ 已收藏" : "☆ 收藏"}
            </button>
          </div>

          ${q.section === "short" && q.cardTitle ? `<div class="kcard-title">${escHtml(q.cardTitle)}</div>` : ""}
          <div class="question-stem">${escHtml(q.stem)}</div>

          ${bodyHtml}
          ${feedbackHtml}

          <div class="note-box ${noteExpanded ? "mobile-note-open" : ""}">
            <button type="button" class="mobile-note-toggle" id="mobileNoteToggleBtn">
              ${noteExpanded ? "收起个人复习笔记" : "添加个人复习笔记"}
            </button>
            <div class="note-body-wrap">
              <div class="note-header">
                <span class="note-label">个人复习笔记</span>
                <span class="hint-text" id="noteSaveHint">${noteText ? "已保存在本地" : "失焦自动保存"}</span>
              </div>
              <textarea class="note-input" id="personalNoteInput" placeholder="记录口诀、易混点或自己的理解...">${escHtml(noteText)}</textarea>
            </div>
          </div>

          <div class="question-footer">
            <button class="btn" id="prevQBtn" ${index === 0 ? "disabled" : ""}>← 上一题</button>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              ${
                pState.submitted || pState.revealed
                  ? `<button class="btn btn-sm" id="redoQBtn">↻ 重做本题</button>`
                  : ""
              }
              <button class="btn btn-primary" id="nextQBtn">${index === ids.length - 1 ? "完成本轮 ✓" : "下一题 →"}</button>
            </div>
          </div>
        </div>

        ${sidebarHtml}
      </div>

      <div class="mobile-answer-dock" aria-label="快捷答题栏">
        <div class="dock-keys-row">${dockKeysHtml}</div>
        <div class="dock-nav-row">
          <button class="btn dock-prev-btn" id="dockPrevBtn" ${index === 0 ? "disabled" : ""}>← 上一题</button>
          ${dockCenterBtnHtml}
          <button class="btn btn-primary dock-next-btn" id="dockNextBtn">${index === ids.length - 1 ? "完成本轮 ✓" : "下一题 →"}</button>
        </div>
      </div>
    `;

    // Bind mobile immersive header & fixed bottom dock
    const mobileBackBtn = document.getElementById("mobileQuizBackBtn");
    if (mobileBackBtn) {
      mobileBackBtn.addEventListener("click", () => switchView("home"));
    }
    const mobileCounterBtn = document.getElementById("mobileCounterBtn");
    if (mobileCounterBtn) {
      mobileCounterBtn.addEventListener("click", () => {
        store.settings.showSidebar = !store.settings.showSidebar;
        saveState();
        renderPractice();
        if (store.settings.showSidebar) {
          const nav = container.querySelector(".navigator-card");
          if (nav) nav.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
      });
    }
    const mobileStarBtn = document.getElementById("mobileStarBtn");
    if (mobileStarBtn) {
      mobileStarBtn.addEventListener("click", () => {
        toggleFavorite(qId);
        renderPractice();
      });
    }
    const mobileToolsBtn = document.getElementById("mobileToolsToggleBtn");
    if (mobileToolsBtn) {
      mobileToolsBtn.addEventListener("click", () => {
        runtime.mobileToolsOpen = !runtime.mobileToolsOpen;
        renderPractice();
      });
    }
    const mobileNoteToggleBtn = document.getElementById("mobileNoteToggleBtn");
    if (mobileNoteToggleBtn) {
      mobileNoteToggleBtn.addEventListener("click", () => {
        runtime.mobileNoteExpandedId = noteExpanded ? null : qId;
        renderPractice();
      });
    }
    const dockRevealBtn = container.querySelector("[data-dock-reveal]");
    if (dockRevealBtn) {
      dockRevealBtn.addEventListener("click", () => {
        pState.revealed = true;
        renderPractice();
      });
    }
    const dockPrevBtn = document.getElementById("dockPrevBtn");
    if (dockPrevBtn) dockPrevBtn.addEventListener("click", () => goPracticeStep(-1));
    const dockNextBtn = document.getElementById("dockNextBtn");
    if (dockNextBtn) dockNextBtn.addEventListener("click", () => goPracticeStep(1));
    const dockSubmitMultiBtn = document.getElementById("dockSubmitMultiBtn");
    if (dockSubmitMultiBtn) dockSubmitMultiBtn.addEventListener("click", () => submitMultiChoice(q));
    const dockRedoBtn = document.getElementById("dockRedoBtn");
    if (dockRedoBtn) {
      dockRedoBtn.addEventListener("click", () => {
        delete runtime.practice.answers[qId];
        renderPractice();
      });
    }
    const dockSheetBtn = document.getElementById("dockSheetBtn");
    if (dockSheetBtn) {
      dockSheetBtn.addEventListener("click", () => {
        store.settings.showSidebar = !store.settings.showSidebar;
        saveState();
        renderPractice();
        if (store.settings.showSidebar) {
          const nav = container.querySelector(".navigator-card");
          if (nav) nav.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
      });
    }

    // Bind toolbar toggles
    document.getElementById("toggleReciteBtn").addEventListener("click", () => {
      store.settings.reciteMode = !store.settings.reciteMode;
      saveState();
      renderPractice();
    });
    document.getElementById("toggleShuffleOptBtn").addEventListener("click", () => {
      store.settings.shuffleOptions = !store.settings.shuffleOptions;
      runtime.practice.optionOrder = {};
      saveState();
      renderPractice();
    });
    document.getElementById("toggleAutoNextBtn").addEventListener("click", () => {
      store.settings.autoNext = !store.settings.autoNext;
      saveState();
      renderPractice();
    });
    const autoRemBtn = document.getElementById("toggleAutoRemoveBtn");
    if (autoRemBtn) {
      autoRemBtn.addEventListener("click", () => {
        store.settings.autoRemoveWrong = !store.settings.autoRemoveWrong;
        saveState();
        renderPractice();
      });
    }
    document.getElementById("toggleSidebarBtn").addEventListener("click", () => {
      store.settings.showSidebar = !store.settings.showSidebar;
      saveState();
      renderPractice();
    });
    const hideSidebarBtn = document.getElementById("hideSidebarBtn");
    if (hideSidebarBtn) {
      hideSidebarBtn.addEventListener("click", () => {
        store.settings.showSidebar = false;
        saveState();
        renderPractice();
      });
    }

    // Bind favorite
    document.getElementById("starQuestionBtn").addEventListener("click", () => {
      toggleFavorite(qId);
      renderPractice();
    });

    // Bind options
    container.querySelectorAll("[data-opt-orig]").forEach((btn) => {
      btn.addEventListener("click", () => handleChoiceClick(q, btn.dataset.optOrig));
    });
    const submitMultiBtn = document.getElementById("submitMultiBtn");
    if (submitMultiBtn) {
      submitMultiBtn.addEventListener("click", () => submitMultiChoice(q));
    }

    // Bind judge
    container.querySelectorAll("[data-judge]").forEach((btn) => {
      btn.addEventListener("click", () => handleJudgeClick(q, btn.dataset.judge === "true"));
    });

    // Bind knowledge card reveal & related objective practice
    const revealBtn = document.getElementById("revealShortBtn");
    if (revealBtn) {
      const doReveal = () => {
        pState.revealed = true;
        renderPractice();
      };
      revealBtn.addEventListener("click", doReveal);
      revealBtn.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          doReveal();
        }
      });
    }
    const pracRelatedBtn = document.getElementById("practiceRelatedBtn");
    if (pracRelatedBtn && Array.isArray(q.relatedIds)) {
      pracRelatedBtn.addEventListener("click", () => {
        const validRel = q.relatedIds.filter((rid) => QUESTION_MAP.has(rid));
        if (validRel.length) {
          startPractice(validRel, {
            title: `关联客观题 · ${q.cardTitle || q.stem.slice(0, 16)}`,
            mode: "custom",
            reciteMode: false,
          });
        }
      });
    }
    container.querySelectorAll("[data-related-jump]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const rid = btn.dataset.relatedJump;
        const validRel = (q.relatedIds || []).filter((id) => QUESTION_MAP.has(id));
        const idx = Math.max(0, validRel.indexOf(rid));
        startPractice(validRel.length ? validRel : [rid], {
          title: `关联客观题 · ${q.cardTitle || q.stem.slice(0, 16)}`,
          mode: "custom",
          startIndex: idx,
          reciteMode: false,
        });
      });
    });
    container.querySelectorAll("[data-self-rate]").forEach((btn) => {
      btn.addEventListener("click", () => handleShortRate(q, btn.dataset.selfRate));
    });

    // Doubt toggle inline
    const doubtBtn = document.getElementById("doubtQuestionBtn");
    if (doubtBtn) {
      doubtBtn.addEventListener("click", () => {
        toggleDoubt(qId);
        renderPractice();
      });
    }

    // Remove from wrong book inline
    const remWrongBtn = document.getElementById("removeWrongInlineBtn");
    if (remWrongBtn) {
      remWrongBtn.addEventListener("click", () => {
        delete store.wrongBook[qId];
        saveState();
        updateNavBadges();
        showToast("已移出错题本");
        renderPractice();
      });
    }

    // Personal note
    const noteEl = document.getElementById("personalNoteInput");
    noteEl.addEventListener("blur", () => {
      const val = noteEl.value.trim();
      if (val) store.notes[qId] = val;
      else delete store.notes[qId];
      saveState();
      const hint = document.getElementById("noteSaveHint");
      if (hint) hint.textContent = val ? "已保存 ✓" : "已清空";
    });

    // Footer nav
    document.getElementById("prevQBtn").addEventListener("click", () => goPracticeStep(-1));
    document.getElementById("nextQBtn").addEventListener("click", () => goPracticeStep(1));
    const redoBtn = document.getElementById("redoQBtn");
    if (redoBtn) {
      redoBtn.addEventListener("click", () => {
        delete runtime.practice.answers[qId];
        renderPractice();
      });
    }

    // Navigator jump
    container.querySelectorAll("[data-jump]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (runtime.practice.autoNextTimer) clearTimeout(runtime.practice.autoNextTimer);
        runtime.practice.index = Number(btn.dataset.jump);
        renderPractice();
      });
    });

    // Mid-session practice type filter
    function applyPracticeSectionFilter(nextMap) {
      const filteredIds = runtime.practice.rawIds.filter((id) => isQuestionAllowedByMap(QUESTION_MAP.get(id), nextMap));
      if (!filteredIds.length) {
        showToast("至少需要保留 1 种题型");
        return;
      }
      const curId = runtime.practice.ids[runtime.practice.index];
      runtime.practice.sectionFilter = nextMap;
      runtime.practice.ids = filteredIds;
      const newIdx = filteredIds.indexOf(curId);
      runtime.practice.index = newIdx >= 0 ? newIdx : Math.min(runtime.practice.index, filteredIds.length - 1);
      if (store.lastSession) {
        store.lastSession.ids = filteredIds;
        store.lastSession.index = runtime.practice.index;
        saveState();
      }
      renderPractice();
    }
    container.querySelectorAll("[data-prac-sec-toggle]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sec = btn.dataset.pracSecToggle;
        const sf = runtime.practice.sectionFilter;
        if (!sf) return;
        applyPracticeSectionFilter({ ...sf, [sec]: !sf[sec] });
      });
    });
    const skipMultiBtn = document.getElementById("pracSkipMultiBtn");
    if (skipMultiBtn) {
      skipMultiBtn.addEventListener("click", () => {
        const sf = runtime.practice.sectionFilter;
        if (sf) {
          applyPracticeSectionFilter({ ...sf, multiple: false });
          showToast("已在本轮避开多选题");
        }
      });
    }
    const allTypesBtn = document.getElementById("pracAllTypesBtn");
    if (allTypesBtn) {
      allTypesBtn.addEventListener("click", () => {
        applyPracticeSectionFilter({ single: true, multiple: true, judge: true, short: true });
        showToast("已恢复本轮全部题型");
      });
    }

    // Touch swipe left/right on question card for mobile one-handed practice
    bindCardSwipe(
      container.querySelector(".question-card"),
      () => goPracticeStep(-1),
      () => goPracticeStep(1)
    );

    // Scroll active cell into view inside desktop navigator without hijacking mobile scroll
    const activeCell = container.querySelector(".nav-cell.current");
    if (activeCell && window.innerWidth > 680) {
      activeCell.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }

  function reportPracticeOnce(q, isCorrect, selectedKeys) {
    if (!runtime.practice.reportedIds) runtime.practice.reportedIds = new Set();
    if (runtime.practice.reportedIds.has(q.id)) return;
    runtime.practice.reportedIds.add(q.id);
    reportRemoteAnswer(q, isCorrect, selectedKeys);
  }

  function handleChoiceClick(q, origKey) {
    const pState = getPracticeState(q.id);
    if (pState.submitted || store.settings.reciteMode) return;

    if (q.multiSelect) {
      const idx = pState.selected.indexOf(origKey);
      if (idx >= 0) pState.selected.splice(idx, 1);
      else pState.selected.push(origKey);
      renderPractice();
    } else {
      pState.selected = [origKey];
      pState.submitted = true;
      pState.isCorrect = isChoiceCorrect(q, pState.selected);
      const removed = recordResult(q.id, pState.isCorrect);
      reportPracticeOnce(q, pState.isCorrect, [origKey]);
      if (removed) showToast("答对了！已自动移出错题本");
      renderPractice();
      maybeAutoNext(pState.isCorrect);
    }
  }

  function submitMultiChoice(q) {
    const pState = getPracticeState(q.id);
    if (pState.submitted || !pState.selected.length) return;
    pState.submitted = true;
    pState.isCorrect = isChoiceCorrect(q, pState.selected);
    const removed = recordResult(q.id, pState.isCorrect);
    reportPracticeOnce(q, pState.isCorrect, pState.selected.slice());
    if (removed) showToast("答对了！已自动移出错题本");
    renderPractice();
    maybeAutoNext(pState.isCorrect);
  }

  function handleJudgeClick(q, val) {
    const pState = getPracticeState(q.id);
    if (pState.submitted || store.settings.reciteMode) return;
    pState.judgeChoice = val;
    pState.submitted = true;
    pState.isCorrect = val === q.answer;
    const removed = recordResult(q.id, pState.isCorrect);
    reportPracticeOnce(q, pState.isCorrect, [String(val)]);
    if (removed) showToast("答对了！已自动移出错题本");
    renderPractice();
    maybeAutoNext(pState.isCorrect);
  }

  function handleShortRate(q, rate) {
    const pState = getPracticeState(q.id);
    pState.selfRate = rate;
    pState.submitted = true;
    pState.isCorrect = rate === "mastered";
    const removed = recordResult(q.id, rate === "mastered", rate);
    reportPracticeOnce(q, rate === "mastered", [rate]);
    if (removed) showToast("已掌握！已自动移出错题本");
    else if (rate === "mastered") showToast("已标记为掌握 ✓");
    else showToast("已加入错题本，便于后续重点巩固");
    renderPractice();
    maybeAutoNext(rate === "mastered");
  }

  function maybeAutoNext(isCorrect) {
    if (!store.settings.autoNext || !isCorrect) return;
    if (runtime.practice.index >= runtime.practice.ids.length - 1) return;
    clearTimeout(runtime.practice.autoNextTimer);
    runtime.practice.autoNextTimer = setTimeout(() => {
      goPracticeStep(1);
    }, 650);
  }

  function goPracticeStep(delta) {
    clearTimeout(runtime.practice.autoNextTimer);
    const next = runtime.practice.index + delta;
    if (next < 0) return;
    if (next >= runtime.practice.ids.length) {
      // Finished round summary modal
      const ids = runtime.practice.ids;
      let done = 0;
      let right = 0;
      for (const id of ids) {
        const st = runtime.practice.answers[id];
        if (st && (st.submitted || st.selfRate)) {
          done += 1;
          if (st.isCorrect) right += 1;
        }
      }
      const wrongIds = ids.filter((id) => {
        const st = runtime.practice.answers[id];
        return st && (st.submitted || st.selfRate) && !st.isCorrect;
      });
      openModal(
        "本轮练习已完成",
        `
          <p>本轮共 <strong>${ids.length}</strong> 题，已作答 <strong>${done}</strong> 题，答对/已掌握 <strong>${right}</strong> 题，本次错题 <strong>${wrongIds.length}</strong> 题。</p>
          ${wrongIds.length ? `<p style="color:var(--text-secondary)">本次做错的题目已自动加入错题本，建议趁热打铁再刷一遍！</p>` : `<p style="color:var(--success)">太棒了！本轮无错题。</p>`}
        `,
        [
          { text: "返回总览", onClick: () => switchView("home") },
          ...(wrongIds.length
            ? [
                {
                  text: `重刷本次 ${wrongIds.length} 道错题`,
                  cls: "btn-primary",
                  onClick: () =>
                    startPractice(wrongIds, { title: "本次错题复盘", mode: "wrong", reciteMode: false }),
                },
              ]
            : []),
        ]
      );
      return;
    }
    if (document.activeElement && document.activeElement.tagName === "BUTTON") {
      document.activeElement.blur();
    }
    runtime.practice.index = next;
    renderPractice();
    if (window.innerWidth <= 680) {
      window.scrollTo({ top: 0, behavior: "instant" });
    }
  }

  // ================= 3. WRONG BOOK VIEW =================
  function renderWrongBook() {
    const container = document.getElementById("view-wrong");
    const wrongEntries = Object.entries(store.wrongBook)
      .map(([id, info]) => ({ q: QUESTION_MAP.get(id), ...info }))
      .filter((item) => item.q);

    const bySecCount = { all: wrongEntries.length, single: 0, multiple: 0, judge: 0, short: 0 };
    wrongEntries.forEach((e) => {
      bySecCount[e.q.section] += 1;
    });

    let filtered = wrongEntries.filter(
      (e) =>
        (runtime.wrongFilter.section === "all" || e.q.section === runtime.wrongFilter.section) &&
        (runtime.wrongFilter.chapter === "all" || e.q.chapter === runtime.wrongFilter.chapter)
    );
    if (runtime.wrongFilter.sort === "count") {
      filtered.sort((a, b) => b.count - a.count || b.lastWrong - a.lastWrong);
    } else {
      filtered.sort((a, b) => b.lastWrong - a.lastWrong);
    }

    const listHtml = filtered.length
      ? filtered
          .map((item) => {
            const q = item.q;
            const meta = SECTION_META[q.section];
            const ansText =
              q.section === "judge"
                ? q.answer
                  ? "正确"
                  : "错误"
                : q.section === "short"
                ? q.answerText
                : q.answers.join("、");
            return `
              <div class="card browse-item">
                <div class="browse-item-top">
                  <div class="question-tags">
                    <span class="tag ${meta.tagClass}">${meta.label} #${q.number}</span>
                    ${q.chapter ? `<span class="tag tag-neutral">${escHtml(q.chapter)}</span>` : ""}
                    <span class="tag tag-danger">错 ${item.count} 次</span>
                    ${store.favorites[q.id] ? `<span class="tag tag-warning">★ 已收藏</span>` : ""}
                  </div>
                  <div style="display:flex;gap:6px;">
                    <button class="btn btn-sm" data-wrong-practice="${q.id}">单题重练</button>
                    <button class="btn btn-sm btn-danger-outline" data-wrong-remove="${q.id}">移出</button>
                  </div>
                </div>
                ${q.section === "short" && q.cardTitle ? `<div class="kcard-browse-title">${escHtml(q.cardTitle)}</div>` : ""}
                <div class="browse-stem">${escHtml(q.stem)}</div>
                ${
                  q.options
                    ? `<div class="browse-options">${q.options
                        .map(
                          (o) =>
                            `<div class="browse-opt ${q.answers.includes(o.key) ? "is-ans" : ""}">${o.key}. ${escHtml(o.text)}</div>`
                        )
                        .join("")}</div>`
                    : ""
                }
                <div class="browse-ans-box">
                  ${q.source ? `<div><span class="source-line">${escHtml(q.source)}</span></div>` : ""}
                  <strong>${q.section === "short" ? "核心结论" : "答案"}：</strong>${escHtml(ansText)}
                  ${
                    q.section === "short" && Array.isArray(q.keyPoints) && q.keyPoints.length
                      ? `<ul class="kcard-point-list compact">${q.keyPoints.map((pt) => `<li>${escHtml(pt)}</li>`).join("")}</ul>`
                      : ""
                  }
                  ${q.explanation ? `<div style="margin-top:4px;color:var(--text-secondary);white-space:pre-line;"><strong>${q.section === "short" ? "解析与考法" : "解析"}：</strong>${escHtml(q.explanation)}</div>` : ""}
                </div>
              </div>
            `;
          })
          .join("")
      : `<div class="card empty-state">
           
           <h3>${wrongEntries.length ? "该题型下暂无错题" : "错题本空空如也"}</h3>
           <p>${wrongEntries.length ? "试试切换其他题型筛选" : "做错的客观题和标为需复习/不熟悉的知识卡片会自动收录到这里"}</p>
         </div>`;

    container.innerHTML = `
      <div class="card panel-header-card">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;">
          <div>
            <h2 style="margin:0 0 4px;">错题本（${wrongEntries.length} 题）</h2>
            <div style="font-size:13px;color:var(--text-secondary);">
              按错题频次优先排序，刷错题时答对会自动移出（可在刷题页关闭自动移出）。
            </div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="btn btn-primary" id="startWrongPracticeBtn" ${filtered.length ? "" : "disabled"}>
              练习当前错题 (${filtered.length})
            </button>
            <button class="btn" id="startWrongRandomBtn" ${filtered.length ? "" : "disabled"}>
              乱序练习
            </button>
            <button class="btn btn-danger-outline" id="clearWrongBookBtn" ${wrongEntries.length ? "" : "disabled"}>
              清空错题本
            </button>
          </div>
        </div>

        <div class="filter-row">
          <select class="filter-select" id="wrongSecSelect">
            <option value="all" ${runtime.wrongFilter.section === "all" ? "selected" : ""}>全部题型 (${bySecCount.all})</option>
            <option value="single" ${runtime.wrongFilter.section === "single" ? "selected" : ""}>单选题 (${bySecCount.single})</option>
            <option value="multiple" ${runtime.wrongFilter.section === "multiple" ? "selected" : ""}>多选题 (${bySecCount.multiple})</option>
            <option value="judge" ${runtime.wrongFilter.section === "judge" ? "selected" : ""}>判断题 (${bySecCount.judge})</option>
            <option value="short" ${runtime.wrongFilter.section === "short" ? "selected" : ""}>知识卡片 (${bySecCount.short})</option>
          </select>
          <select class="filter-select" id="wrongChSelect">
            <option value="all" ${runtime.wrongFilter.chapter === "all" ? "selected" : ""}>全部章节</option>
            ${CHAPTERS.map((c) => `<option value="${c.key}" ${runtime.wrongFilter.chapter === c.key ? "selected" : ""}>${c.title}</option>`).join("")}
          </select>
          <select class="filter-select" id="wrongSortSelect">
            <option value="count" ${runtime.wrongFilter.sort === "count" ? "selected" : ""}>按做错次数从高到低</option>
            <option value="recent" ${runtime.wrongFilter.sort === "recent" ? "selected" : ""}>按最近做错时间</option>
          </select>
        </div>
      </div>

      <div class="browse-list">${listHtml}</div>
    `;

    document.getElementById("wrongSecSelect").addEventListener("change", (e) => {
      runtime.wrongFilter.section = e.target.value;
      renderWrongBook();
    });
    document.getElementById("wrongChSelect").addEventListener("change", (e) => {
      runtime.wrongFilter.chapter = e.target.value;
      renderWrongBook();
    });
    document.getElementById("wrongSortSelect").addEventListener("change", (e) => {
      runtime.wrongFilter.sort = e.target.value;
      renderWrongBook();
    });
    document.getElementById("startWrongPracticeBtn").addEventListener("click", () => {
      startPractice(
        filtered.map((e) => e.q.id),
        { title: "错题本攻坚", mode: "wrong", reciteMode: false }
      );
    });
    document.getElementById("startWrongRandomBtn").addEventListener("click", () => {
      startPractice(
        filtered.map((e) => e.q.id),
        { title: "错题本乱序攻坚", mode: "wrong", shuffle: true, reciteMode: false }
      );
    });
    document.getElementById("clearWrongBookBtn").addEventListener("click", () => {
      openModal("确认清空错题本？", "<p>此操作将清空错题本中的所有题目（不会影响你的总做题记录和收藏夹）。</p>", [
        { text: "取消" },
        {
          text: "确认清空",
          cls: "btn-primary",
          onClick: () => {
            store.wrongBook = {};
            saveState();
            updateNavBadges();
            renderWrongBook();
            showToast("错题本已清空");
          },
        },
      ]);
    });

    container.querySelectorAll("[data-wrong-practice]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.wrongPractice;
        const allIds = filtered.map((e) => e.q.id);
        const startIdx = Math.max(0, allIds.indexOf(id));
        startPractice(allIds, { title: "错题本攻坚", mode: "wrong", startIndex: startIdx, reciteMode: false });
      });
    });

    container.querySelectorAll("[data-wrong-remove]").forEach((btn) => {
      btn.addEventListener("click", () => {
        delete store.wrongBook[btn.dataset.wrongRemove];
        saveState();
        updateNavBadges();
        renderWrongBook();
        showToast("已从错题本移出");
      });
    });
  }

  // ================= 4. MOCK EXAM VIEW =================
  function renderExam() {
    syncMobileImmersiveMode();
    if (runtime.exam.phase === "setup") renderExamSetup();
    else if (runtime.exam.phase === "running") renderExamRunner();
    else renderExamResult();
  }

  function renderExamSetup() {
    const container = document.getElementById("view-exam");
    const maxSingle = QUESTIONS.filter((q) => q.section === "single" && !q.multiSelect).length;
    const maxMulti = QUESTIONS.filter((q) => q.section === "multiple" || q.multiInSingle).length;
    const maxJudge = QUESTIONS.filter((q) => q.section === "judge").length;
    const maxShort = QUESTIONS.filter((q) => q.section === "short").length;
    const historyHtml = store.examHistory.length
      ? `
        <div class="card panel-header-card" style="margin-top:20px;">
          <h3 style="margin:0 0 12px;font-size:16px;">最近模考成绩</h3>
          <div style="display:flex;flex-direction:column;gap:8px;">
            ${store.examHistory
              .slice(0, 6)
              .map(
                (h) => `
                <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 12px;background:var(--bg);border-radius:8px;font-size:13.5px;flex-wrap:wrap;gap:8px;">
                  <span><strong>${escHtml(h.title)}</strong> <span style="color:var(--text-muted);margin-left:6px;">${escHtml(h.date)}</span></span>
                  <span style="font-variant-numeric:tabular-nums;">
                    得分 <strong style="color:var(--primary)">${h.score}/${h.totalScore}</strong> · 正确率 ${h.accuracy}% · 用时 ${formatDuration(h.durationSec)}
                  </span>
                </div>`
              )
              .join("")}
          </div>
        </div>
      `
      : "";

    container.innerHTML = `
      <div class="section-heading" style="margin-top:0;">
        <h2>模拟考试</h2>
        <span style="font-size:12.5px;color:var(--text-muted);">交卷自动评分并收录错题</span>
      </div>

      <div class="card exam-option-bar">
        <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-weight:500;">
          <input type="checkbox" id="examShuffleOptToggle" ${store.settings.examShuffleOptions !== false ? "checked" : ""} />
          模考开启选项乱序（仿真机考，成绩单与解析字母自动同步）
        </label>
        <span style="font-size:12.5px;color:var(--text-muted);">多选计分：全对 2 分 · 少选 1 分 · 多选/错选 0 分</span>
      </div>

      <div class="exam-setup-grid">
        <div class="card preset-card" data-preset="final40">
          <div>
            <span class="tag tag-2026" style="margin-bottom:8px;">期末原卷题型 · 50分</span>
            <h3>期末40题原卷仿真</h3>
            <p class="preset-desc">按真题卷结构：20单选(×1分) + 10多选(×2分，少选得1分，多选/错选0分) + 10判断(×1分)，共40题，限时35分钟。</p>
          </div>
          <button class="btn btn-primary">开始原卷仿真</button>
        </div>

        <div class="card preset-card" data-preset="sprint40">
          <div>
            <span class="tag tag-danger" style="margin-bottom:8px;">考前易错冲刺 · 50分</span>
            <h3>高频易错冲刺40题</h3>
            <p class="preset-desc">同样 20单选 + 10多选 + 10判断，优先抽取「你的个人错题 + 全站高频易错陷阱题」，限时35分钟。</p>
          </div>
          <button class="btn btn-primary">开始易错冲刺</button>
        </div>

        <div class="card preset-card" data-preset="real2026">
          <div>
            <span class="tag tag-2026" style="margin-bottom:8px;">2026真题 · 100分</span>
            <h3>2026真题高频模拟卷</h3>
            <p class="preset-desc">专抽 2026 真题库：30单选(×1分) + 25多选(×2分，少选得1分，多选/错选0分) + 20判断(×1分)，共75题，限时45分钟。</p>
          </div>
          <button class="btn btn-soft">开始真题模考</button>
        </div>

        <div class="card preset-card" data-preset="standard">
          <div>
            <span class="tag tag-single" style="margin-bottom:8px;">全库仿真 · 100分</span>
            <h3>标准仿真客观卷</h3>
            <p class="preset-desc">30单选(×1分) + 20多选(×2分，少选得1分，多选/错选0分) + 30判断(×1分)，共80题，限时45分钟。</p>
          </div>
          <button class="btn btn-soft">开始考试</button>
        </div>
      </div>

      <div class="card custom-exam-card">
        <h3 style="margin:0 0 4px;font-size:16px;">⚙ 自定义组卷</h3>
        <div style="font-size:13px;color:var(--text-secondary);">自由设定各客观题数量与考试时长（单选1分、多选2分[少选得1分/多选错选0分]、判断1分）</div>
        <div class="custom-grid">
          <div class="field-group">
            <label for="exSingle">单选题 (最多${maxSingle})</label>
            <input type="number" id="exSingle" min="0" max="${maxSingle}" value="25" />
          </div>
          <div class="field-group">
            <label for="exMulti">多选题 (最多${maxMulti})</label>
            <input type="number" id="exMulti" min="0" max="${maxMulti}" value="15" />
          </div>
          <div class="field-group">
            <label for="exJudge">判断题 (最多${maxJudge})</label>
            <input type="number" id="exJudge" min="0" max="${maxJudge}" value="20" />
          </div>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;">
          <div style="display:flex;align-items:center;gap:16px;flex-wrap:wrap;font-size:13.5px;">
            <label style="display:inline-flex;align-items:center;gap:6px;">
              时长(分钟):
              <input type="number" id="exMinutes" min="5" max="180" value="40" style="width:70px;border:1px solid var(--border);background:var(--bg);border-radius:6px;padding:5px 8px;" />
            </label>
            <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;">
              <input type="checkbox" id="exPrioritizeWeak" checked />
              优先抽取未做与错题
            </label>
          </div>
          <button class="btn btn-primary" id="startCustomExamBtn">开始自定义模拟考</button>
        </div>
      </div>

      ${historyHtml}
    `;

    const shuffleToggle = document.getElementById("examShuffleOptToggle");
    if (shuffleToggle) {
      shuffleToggle.addEventListener("change", () => {
        store.settings.examShuffleOptions = shuffleToggle.checked;
        saveState();
      });
    }

    container.querySelectorAll("[data-preset]").forEach((card) => {
      card.addEventListener("click", () => {
        const p = card.dataset.preset;
        const shuffleOpts = store.settings.examShuffleOptions !== false;
        if (p === "final40") {
          startExam({ title: "期末40题原卷仿真", single: 20, multiple: 10, judge: 10, short: 0, minutes: 35, prioritizeWeak: true, shuffleOptions: shuffleOpts });
        } else if (p === "sprint40") {
          startExam({ title: "高频易错冲刺40题", single: 20, multiple: 10, judge: 10, short: 0, minutes: 35, prioritizeHard: true, shuffleOptions: shuffleOpts });
        } else if (p === "real2026") {
          startExam({ title: "2026真题高频模拟卷", single: 30, multiple: 25, judge: 20, short: 0, minutes: 45, prioritizeWeak: true, only2026: true, shuffleOptions: shuffleOpts });
        } else if (p === "standard") {
          startExam({ title: "标准仿真客观卷", single: 30, multiple: 20, judge: 30, short: 0, minutes: 45, prioritizeWeak: true, shuffleOptions: shuffleOpts });
        }
      });
    });

    document.getElementById("startCustomExamBtn").addEventListener("click", () => {
      const single = Math.max(0, Math.min(maxSingle, Number(document.getElementById("exSingle").value) || 0));
      const multiple = Math.max(0, Math.min(maxMulti, Number(document.getElementById("exMulti").value) || 0));
      const judge = Math.max(0, Math.min(maxJudge, Number(document.getElementById("exJudge").value) || 0));
      const short = 0;
      const minutes = Math.max(5, Math.min(180, Number(document.getElementById("exMinutes").value) || 40));
      const prioritizeWeak = document.getElementById("exPrioritizeWeak").checked;
      if (single + multiple + judge + short === 0) {
        showToast("请至少选择1道题目");
        return;
      }
      startExam({
        title: "自定义模拟卷",
        single,
        multiple,
        judge,
        short,
        minutes,
        prioritizeWeak,
        shuffleOptions: store.settings.examShuffleOptions !== false,
      });
    });
  }

  function pickExamPool(candidates, count, opts = {}) {
    if (count <= 0) return [];
    if (opts.prioritizeHard) {
      const personalWrong = shuffleArray(candidates.filter((q) => store.wrongBook[q.id]));
      const rest = candidates.filter((q) => !store.wrongBook[q.id]);
      const withRemote = rest
        .filter((q) => getRemoteStat(q.id))
        .sort((a, b) => compareByCalibratedRate(a, remoteStats.questions[a.id], b, remoteStats.questions[b.id], true));
      // Mild shuffle inside top hard slice so consecutive sprint exams stay varied
      const hardTop = shuffleArray(withRemote.slice(0, Math.max(count * 2, 16)));
      const hardRest = shuffleArray(withRemote.slice(Math.max(count * 2, 16)));
      const unseenRest = shuffleArray(rest.filter((q) => !getRemoteStat(q.id)));
      return [...personalWrong, ...hardTop, ...hardRest, ...unseenRest].slice(0, count);
    }
    if (!opts.prioritizeWeak) {
      return shuffleArray(candidates).slice(0, count);
    }
    const weak = shuffleArray(candidates.filter((q) => store.wrongBook[q.id]));
    const unseen = shuffleArray(candidates.filter((q) => !store.wrongBook[q.id] && !store.records[q.id]));
    const rest = shuffleArray(candidates.filter((q) => !store.wrongBook[q.id] && store.records[q.id]));
    return [...weak, ...unseen, ...rest].slice(0, count);
  }

  function getExamDisplayedOptions(q) {
    if (!q.options) return [];
    if (!runtime.exam.shuffleOptions) {
      return q.options.map((o) => ({ origKey: o.key, displayKey: o.key, text: o.text }));
    }
    if (!runtime.exam.optionOrder[q.id]) {
      const shuffled = shuffleArray(q.options);
      runtime.exam.optionOrder[q.id] = shuffled.map((o, idx) => ({
        origKey: o.key,
        displayKey: LETTERS[idx] || o.key,
        text: o.text,
      }));
    }
    return runtime.exam.optionOrder[q.id];
  }

  function startExam(cfg) {
    const basePool = cfg.only2026 ? QUESTIONS.filter((q) => q.is2026) : QUESTIONS;
    const singlePool = basePool.filter((q) => q.section === "single" && !q.multiSelect);
    const multiPool = basePool.filter((q) => q.section === "multiple" || q.multiInSingle);
    const judgePool = basePool.filter((q) => q.section === "judge");
    const shortPool = basePool.filter((q) => q.section === "short");
    const pickOpts = { prioritizeWeak: Boolean(cfg.prioritizeWeak), prioritizeHard: Boolean(cfg.prioritizeHard) };

    const items = [
      ...pickExamPool(singlePool, cfg.single, pickOpts).map((q) => ({ q, points: 1 })),
      ...pickExamPool(multiPool, cfg.multiple, pickOpts).map((q) => ({ q, points: 2 })),
      ...pickExamPool(judgePool, cfg.judge, pickOpts).map((q) => ({ q, points: 1 })),
      ...pickExamPool(shortPool, cfg.short, pickOpts).map((q) => ({ q, points: 2 })),
    ];

    if (!items.length) {
      showToast("组卷失败，请检查题量");
      return;
    }

    clearInterval(runtime.exam.timerId);
    runtime.exam = {
      phase: "running",
      title: cfg.title,
      questions: items,
      index: 0,
      answers: {},
      optionOrder: {},
      shuffleOptions: cfg.shuffleOptions !== false,
      flagged: new Set(),
      startTime: Date.now(),
      durationSec: cfg.minutes * 60,
      remainingSec: cfg.minutes * 60,
      timerId: null,
      result: null,
      reviewOnlyWrong: false,
    };

    runtime.exam.timerId = setInterval(() => {
      runtime.exam.remainingSec -= 1;
      document.querySelectorAll(".exam-timer").forEach((timerEl) => {
        timerEl.textContent = `⏱ ${formatDuration(runtime.exam.remainingSec)}`;
        timerEl.classList.toggle("urgent", runtime.exam.remainingSec <= 300);
      });
      if (runtime.exam.remainingSec <= 0) {
        clearInterval(runtime.exam.timerId);
        showToast("考试时间到，已自动交卷");
        submitExam();
      }
    }, 1000);

    renderExam();
  }

  function isExamItemAnswered(item) {
    const val = runtime.exam.answers[item.q.id];
    if (item.q.section === "judge") return typeof val === "boolean";
    if (item.q.section === "short") return typeof val === "string" && val.trim().length > 0;
    return Array.isArray(val) && val.length > 0;
  }

  function renderExamRunner() {
    const container = document.getElementById("view-exam");
    const ex = runtime.exam;
    const item = ex.questions[ex.index];
    const q = item.q;
    const secMeta = SECTION_META[q.section];
    const ans = ex.answers[q.id];
    const isFlagged = ex.flagged.has(q.id);
    const answeredCount = ex.questions.filter(isExamItemAnswered).length;

    let bodyHtml = "";
    let examDockKeysHtml = "";
    if (q.section === "single" || q.section === "multiple") {
      const sel = Array.isArray(ans) ? ans : [];
      const displayedOpts = getExamDisplayedOptions(q);
      bodyHtml = `
        <div class="options-list">
          ${displayedOpts
            .map((o) => {
              const active = sel.includes(o.origKey);
              return `
                <button class="option-item ${active ? "selected" : ""}" data-exam-opt="${o.origKey}">
                  <span class="option-key">${o.displayKey}</span>
                  <span class="option-text">${escHtml(o.text)}</span>
                </button>
              `;
            })
            .join("")}
        </div>
      `;
      examDockKeysHtml = displayedOpts
        .map((o) => {
          const active = sel.includes(o.origKey);
          return `<button class="dock-key-btn ${active ? "selected" : ""}" data-exam-opt="${o.origKey}">${o.displayKey}</button>`;
        })
        .join("");
    } else if (q.section === "judge") {
      bodyHtml = `
        <div class="judge-grid">
          <button class="judge-btn ${ans === true ? "selected" : ""}" data-exam-judge="true">✓ 正确</button>
          <button class="judge-btn ${ans === false ? "selected" : ""}" data-exam-judge="false">✕ 错误</button>
        </div>
      `;
      examDockKeysHtml = `
        <button class="dock-key-btn dock-judge-btn ${ans === true ? "selected" : ""}" data-exam-judge="true">✓ 正确</button>
        <button class="dock-key-btn dock-judge-btn ${ans === false ? "selected" : ""}" data-exam-judge="false">✕ 错误</button>
      `;
    } else if (q.section === "short") {
      bodyHtml = `
        <textarea class="short-scratch" id="examShortInput" placeholder="请在此作答要点，交卷后可对照参考答案自评得分...">${escHtml(ans || "")}</textarea>
      `;
    }

    const examProgressPct = (((ex.index + 1) / ex.questions.length) * 100).toFixed(1);

    const cellsHtml = ex.questions
      .map((it, i) => {
        let cls = "nav-cell";
        if (i === ex.index) cls += " current";
        if (isExamItemAnswered(it)) cls += " answered";
        if (ex.flagged.has(it.q.id)) cls += " flagged";
        return `<button class="${cls}" data-exam-jump="${i}">${i + 1}</button>`;
      })
      .join("");

    container.innerHTML = `
      <div class="mobile-quiz-topbar">
        <button class="mobile-top-btn" id="mobileAbortExamBtn">退出</button>
        <div class="mobile-top-center" style="cursor:default;">
          <span class="mobile-top-counter">已答 ${answeredCount}/${ex.questions.length}</span>
          <span class="exam-timer ${ex.remainingSec <= 300 ? "urgent" : ""}" style="font-size:12px;padding:2px 7px;">⏱ ${formatDuration(ex.remainingSec)}</span>
        </div>
        <div class="mobile-top-right">
          <button class="mobile-top-icon ${isFlagged ? "active" : ""}" id="mobileFlagExamBtn" aria-label="标记疑难">${isFlagged ? "⚑" : "⚐"}</button>
          <button class="btn btn-primary btn-sm" id="mobileSubmitExamBtn" style="padding:4px 9px;font-size:12px;min-height:30px;">交卷</button>
        </div>
        <div class="mobile-top-progress"><div style="width:${examProgressPct}%"></div></div>
      </div>

      <div class="card practice-toolbar">
        <div class="practice-meta">
          <span class="practice-title">${escHtml(ex.title)}</span>
          <span class="practice-counter">已答 ${answeredCount} / ${ex.questions.length}</span>
          <span class="exam-timer ${ex.remainingSec <= 300 ? "urgent" : ""}" id="examTimerDisplay">⏱ ${formatDuration(ex.remainingSec)}</span>
        </div>
        <div class="practice-controls">
          <button class="btn btn-sm btn-danger-outline" id="abortExamBtn">退出考试</button>
          <button class="btn btn-primary btn-sm" id="submitExamBtn">交卷评分</button>
        </div>
      </div>

      <div class="practice-layout">
        <div class="card question-card">
          <div class="question-progress-stripe">
            <div class="question-progress-fill" style="width:${examProgressPct}%"></div>
          </div>
          <div class="question-header">
            <div class="question-tags">
              <span class="tag ${secMeta.tagClass}">${q.multiSelect ? "多选题" : secMeta.label}</span>
              <span class="tag tag-neutral">第 ${ex.index + 1} 题 · ${item.points} 分</span>
            </div>
            <button class="star-btn ${isFlagged ? "starred" : ""}" id="flagExamBtn">
              ${isFlagged ? "⚑ 已标记疑难" : "⚐ 标记待查"}
            </button>
          </div>

          ${q.section === "short" && q.cardTitle ? `<div class="kcard-title">${escHtml(q.cardTitle)}</div>` : ""}
          <div class="question-stem">${escHtml(q.stem)}</div>
          ${bodyHtml}

          <div class="question-footer">
            <button class="btn" id="examPrevBtn" ${ex.index === 0 ? "disabled" : ""}>← 上一题</button>
            <button class="btn btn-primary" id="examNextBtn">
              ${ex.index === ex.questions.length - 1 ? "交卷评分" : "下一题 →"}
            </button>
          </div>
        </div>

        <aside class="card navigator-card ${runtime.mobileExamSheetOpen ? "mobile-open" : ""}">
          <div class="navigator-header">
            <h4>考试答题卡</h4>
            <span style="font-size:12px;color:var(--text-muted)">${answeredCount}/${ex.questions.length}</span>
          </div>
          <div class="navigator-legend">
            <span><i class="legend-dot" style="background:var(--primary)"></i>已答</span>
            <span><i class="legend-dot" style="background:var(--star)"></i>标记</span>
          </div>
          <div class="navigator-grid">${cellsHtml}</div>
        </aside>
      </div>

      <div class="mobile-answer-dock" aria-label="考试快捷答题栏">
        ${examDockKeysHtml ? `<div class="dock-keys-row">${examDockKeysHtml}</div>` : ""}
        <div class="dock-nav-row">
          <button class="btn dock-prev-btn" id="dockExamPrevBtn" ${ex.index === 0 ? "disabled" : ""}>← 上一题</button>
          <button class="btn dock-center-btn ${runtime.mobileExamSheetOpen ? "btn-soft" : ""}" id="dockExamSheetBtn">答题卡</button>
          <button class="btn btn-primary dock-next-btn" id="dockExamNextBtn">
            ${ex.index === ex.questions.length - 1 ? "交卷评分" : "下一题 →"}
          </button>
        </div>
      </div>
    `;

    container.querySelectorAll("[data-exam-opt]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.examOpt;
        if (q.multiSelect) {
          const cur = Array.isArray(ex.answers[q.id]) ? ex.answers[q.id].slice() : [];
          const i = cur.indexOf(key);
          if (i >= 0) cur.splice(i, 1);
          else cur.push(key);
          ex.answers[q.id] = cur;
        } else {
          ex.answers[q.id] = [key];
        }
        renderExamRunner();
      });
    });

    container.querySelectorAll("[data-exam-judge]").forEach((btn) => {
      btn.addEventListener("click", () => {
        ex.answers[q.id] = btn.dataset.examJudge === "true";
        renderExamRunner();
      });
    });

    const shortInput = document.getElementById("examShortInput");
    if (shortInput) {
      shortInput.addEventListener("input", () => {
        ex.answers[q.id] = shortInput.value;
      });
    }

    document.getElementById("flagExamBtn").addEventListener("click", () => {
      if (ex.flagged.has(q.id)) ex.flagged.delete(q.id);
      else ex.flagged.add(q.id);
      renderExamRunner();
    });

    const goExamStep = (delta) => {
      const next = ex.index + delta;
      if (next >= 0 && next < ex.questions.length) {
        ex.index = next;
        renderExamRunner();
        scrollToTopOnMobile();
      } else if (delta > 0) {
        confirmSubmitExam();
      }
    };

    document.getElementById("examPrevBtn").addEventListener("click", () => goExamStep(-1));
    document.getElementById("examNextBtn").addEventListener("click", () => goExamStep(1));
    const dockExamPrevBtn = document.getElementById("dockExamPrevBtn");
    if (dockExamPrevBtn) dockExamPrevBtn.addEventListener("click", () => goExamStep(-1));
    const dockExamNextBtn = document.getElementById("dockExamNextBtn");
    if (dockExamNextBtn) dockExamNextBtn.addEventListener("click", () => goExamStep(1));
    const dockExamSheetBtn = document.getElementById("dockExamSheetBtn");
    if (dockExamSheetBtn) {
      dockExamSheetBtn.addEventListener("click", () => {
        runtime.mobileExamSheetOpen = !runtime.mobileExamSheetOpen;
        renderExamRunner();
        if (runtime.mobileExamSheetOpen) {
          const nav = container.querySelector(".navigator-card");
          if (nav) nav.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
      });
    }
    const mobileFlagExamBtn = document.getElementById("mobileFlagExamBtn");
    if (mobileFlagExamBtn) {
      mobileFlagExamBtn.addEventListener("click", () => {
        if (ex.flagged.has(q.id)) ex.flagged.delete(q.id);
        else ex.flagged.add(q.id);
        renderExamRunner();
      });
    }
    const mobileSubmitExamBtn = document.getElementById("mobileSubmitExamBtn");
    if (mobileSubmitExamBtn) mobileSubmitExamBtn.addEventListener("click", confirmSubmitExam);
    const mobileAbortExamBtn = document.getElementById("mobileAbortExamBtn");
    if (mobileAbortExamBtn) {
      mobileAbortExamBtn.addEventListener("click", () => {
        const abortBtn = document.getElementById("abortExamBtn");
        if (abortBtn) abortBtn.click();
      });
    }

    container.querySelectorAll("[data-exam-jump]").forEach((btn) => {
      btn.addEventListener("click", () => {
        ex.index = Number(btn.dataset.examJump);
        renderExamRunner();
      });
    });

    bindCardSwipe(
      container.querySelector(".question-card"),
      () => {
        if (ex.index > 0) {
          ex.index -= 1;
          renderExamRunner();
        }
      },
      () => {
        if (ex.index < ex.questions.length - 1) {
          ex.index += 1;
          renderExamRunner();
        }
      }
    );

    document.getElementById("submitExamBtn").addEventListener("click", confirmSubmitExam);
    document.getElementById("abortExamBtn").addEventListener("click", () => {
      openModal("退出当前考试？", "<p>退出后本次作答记录将不会保存。</p>", [
        { text: "继续答题" },
        {
          text: "确认退出",
          cls: "btn-primary",
          onClick: () => {
            clearInterval(runtime.exam.timerId);
            runtime.exam.phase = "setup";
            renderExam();
          },
        },
      ]);
    });
  }

  function confirmSubmitExam() {
    const ex = runtime.exam;
    const unanswered = ex.questions.length - ex.questions.filter(isExamItemAnswered).length;
    openModal(
      "确认交卷？",
      unanswered > 0
        ? `<p>还有 <strong>${unanswered}</strong> 道题尚未作答，确认现在交卷并查看成绩吗？</p>`
        : `<p>全部 ${ex.questions.length} 道题均已作答，确认交卷评分吗？</p>`,
      [
        { text: "再检查一下" },
        { text: "确认交卷", cls: "btn-primary", onClick: submitExam },
      ]
    );
  }

  function gradeChoiceExamAnswer(q, selectedOrigKeys, maxPoints) {
    const sorted = Array.isArray(selectedOrigKeys) ? Array.from(new Set(selectedOrigKeys)).sort() : [];
    if (!sorted.length) return { status: "wrong", earned: 0 };
    if (isChoiceCorrect(q, sorted)) return { status: "correct", earned: maxPoints };
    if (q.multiSelect) {
      const targetSets = Array.isArray(q.acceptedSets) && q.acceptedSets.length ? q.acceptedSets : [q.answers];
      const isStrictSubset = targetSets.some(
        (set) => sorted.length < set.length && sorted.every((k) => set.includes(k))
      );
      if (isStrictSubset) {
        return { status: "partial", earned: maxPoints / 2 };
      }
    }
    return { status: "wrong", earned: 0 };
  }

  function submitExam() {
    const ex = runtime.exam;
    clearInterval(ex.timerId);
    const usedSec = Math.max(1, Math.round((Date.now() - ex.startTime) / 1000));

    let objScore = 0;
    let objTotal = 0;
    let objCorrect = 0;
    let objPartial = 0;
    let objCount = 0;
    const details = [];
    const remoteBatch = [];

    for (const item of ex.questions) {
      const q = item.q;
      const userAns = ex.answers[q.id];
      if (q.section === "short") {
        details.push({ item, userAns: userAns || "", isCorrect: null, gradeStatus: "short", earned: 0, selfScore: 0 });
      } else {
        objTotal += item.points;
        objCount += 1;
        let gradeStatus = "wrong";
        let earned = 0;
        let selKeys = [];
        if (q.section === "judge") {
          const ok = userAns === q.answer;
          gradeStatus = ok ? "correct" : "wrong";
          earned = ok ? item.points : 0;
          if (typeof userAns === "boolean") selKeys = [String(userAns)];
        } else {
          const g = gradeChoiceExamAnswer(q, userAns, item.points);
          gradeStatus = g.status;
          earned = g.earned;
          if (Array.isArray(userAns)) selKeys = userAns.slice();
        }
        const ok = gradeStatus === "correct";
        objScore += earned;
        if (ok) objCorrect += 1;
        else if (gradeStatus === "partial") objPartial += 1;

        recordResult(q.id, ok, gradeStatus === "partial" ? "fuzzy" : null);
        if (selKeys.length) {
          remoteBatch.push({ id: q.id, correct: ok, selected: selKeys });
        }
        details.push({ item, userAns, isCorrect: ok, gradeStatus, earned });
      }
    }
    reportRemoteBatch(remoteBatch);

    const accuracy = objCount ? Math.round((objCorrect / objCount) * 100) : 0;
    const totalScore = ex.questions.reduce((s, it) => s + it.points, 0);

    ex.result = {
      objScore,
      objTotal,
      objCorrect,
      objPartial,
      objCount,
      totalScore,
      accuracy,
      usedSec,
      details,
    };

    store.examHistory.unshift({
      date: new Date().toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }),
      title: ex.title,
      score: objScore,
      totalScore: objTotal || totalScore,
      accuracy,
      durationSec: usedSec,
    });
    store.examHistory = store.examHistory.slice(0, 20);
    saveState();

    ex.phase = "result";
    renderExam();
  }

  function renderExamResult() {
    const container = document.getElementById("view-exam");
    const ex = runtime.exam;
    const res = ex.result;
    const shortSelfTotal = res.details.reduce((sum, d) => sum + (d.selfScore || 0), 0);
    const totalAchieved = res.objScore + shortSelfTotal;
    const wrongDetails = res.details.filter((d) => d.isCorrect === false);
    const list = ex.reviewOnlyWrong ? wrongDetails : res.details;

    container.innerHTML = `
      <div class="card score-banner">
        <div>
          <div style="font-size:13px;color:var(--text-secondary);margin-bottom:4px;">${escHtml(ex.title)} · 成绩报告</div>
          <div style="display:flex;align-items:baseline;gap:10px;">
            <span class="score-big">${totalAchieved}</span>
            <span style="font-size:18px;color:var(--text-muted)">/ ${res.totalScore} 分</span>
          </div>
          <div style="font-size:13px;color:var(--text-secondary);margin-top:8px;">
            客观题全对 <strong>${res.objCorrect}/${res.objCount}</strong>${res.objPartial ? `（少选得半分 <strong>${res.objPartial}</strong> 题）` : ""} · 满分率 <strong>${res.accuracy}%</strong> · 用时 <strong>${formatDuration(res.usedSec)}</strong> · 错题与漏选题已加入错题本
          </div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          ${
            wrongDetails.length
              ? `<button class="btn btn-primary" id="examPracticeWrongBtn">重刷本次 ${wrongDetails.length} 道错题/漏选</button>`
              : ""
          }
          <button class="btn" id="examAgainBtn">↻ 再考一场</button>
        </div>
      </div>

      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;flex-wrap:wrap;gap:10px;">
        <h3 style="margin:0;">逐题核对（显示 ${list.length} 题）</h3>
        <button class="toggle-chip ${ex.reviewOnlyWrong ? "active" : ""}" id="toggleOnlyWrongBtn">
          只看错题/漏选 (${wrongDetails.length})
        </button>
      </div>

      <div class="browse-list">
        ${list
          .map((d, idx) => {
            const q = d.item.q;
            const meta = SECTION_META[q.section];
            let statusTag = "";
            if (d.gradeStatus === "correct" || d.isCorrect === true) {
              statusTag = `<span class="tag tag-judge">✓ 全对 (+${d.item.points}分)</span>`;
            } else if (d.gradeStatus === "partial") {
              statusTag = `<span class="tag tag-warning">◐ 少选 (+${d.earned}分 / 满分${d.item.points}分)</span>`;
            } else if (d.isCorrect === false) {
              statusTag = `<span class="tag tag-danger">✕ ${q.multiSelect ? "多选/错选" : "错误"} (0分)</span>`;
            } else {
              statusTag = `<span class="tag tag-short">知识卡自评 (${d.selfScore}/${d.item.points}分)</span>`;
            }

            const displayedOpts = q.options ? getExamDisplayedOptions(q) : [];
            const mapKey = (orig) => {
              const found = displayedOpts.find((o) => o.origKey === orig);
              return found ? found.displayKey : orig;
            };
            let userAnsStr = "未作答";
            if (q.section === "judge" && typeof d.userAns === "boolean") userAnsStr = d.userAns ? "正确" : "错误";
            else if (Array.isArray(d.userAns) && d.userAns.length) userAnsStr = d.userAns.map(mapKey).sort().join("、");
            else if (typeof d.userAns === "string" && d.userAns.trim()) userAnsStr = d.userAns.trim();

            const correctStr = formatAnswerKeysForDisplay(q, displayedOpts);
            const displayExplain = q.options ? remapExplanationLetters(q.explanation, displayedOpts) : q.explanation;

            return `
              <div class="card browse-item">
                <div class="browse-item-top">
                  <div class="question-tags">
                    <span class="tag ${meta.tagClass}">${meta.label}</span>
                    ${statusTag}
                    ${(() => {
                      const st = remoteStats.available ? getRemoteStat(q.id) : null;
                      if (!st) return "";
                      const pct = Math.round((st.c / st.a) * 100);
                      const isLow = st.a < MIN_RANK_ATTEMPTS;
                      return `<span class="tag ${isLow ? "tag-neutral" : "tag-" + getRateTone(pct, q)}" title="${isLow ? "作答不足 5 次，统计波动较大" : `实测答对 ${st.c}/${st.a} · 同题型均值 ${Math.round(getBucketPriorRate(getStatBucket(q)) * 100)}%`}">全站 ${pct}% (${st.a}次${isLow ? "·样本少" : ""})</span>`;
                    })()}
                    ${(() => {
                      const di = remoteStats.available ? getDoubtInfo(q.id) : null;
                      if (!di) return "";
                      return `<span class="tag ${di.high ? "tag-doubt-high" : "tag-doubt"}" title="共 ${di.count} 人次标记本题答案存疑">存疑 ${di.pct}% (${di.count})</span>`;
                    })()}
                  </div>
                  <div style="display:flex;gap:6px;">
                    <button class="btn btn-sm doubt-btn ${store.doubts && store.doubts[q.id] ? "active" : ""}" data-res-doubt="${q.id}">${store.doubts && store.doubts[q.id] ? "已存疑" : "存疑"}</button>
                    <button class="btn btn-sm" data-res-star="${q.id}">${store.favorites[q.id] ? "★ 已收藏" : "☆ 收藏"}</button>
                  </div>
                </div>
                <div class="browse-stem">${escHtml(q.stem)}</div>
                ${
                  q.options
                    ? `<div class="browse-options">${displayedOpts
                        .map(
                          (o) =>
                            `<div class="browse-opt ${q.answers.includes(o.origKey) ? "is-ans" : ""}">${o.displayKey}. ${escHtml(o.text)}</div>`
                        )
                        .join("")}</div>`
                    : ""
                }
                <div class="browse-ans-box">
                  ${q.source ? `<div><span class="source-line">${escHtml(q.source)}</span></div>` : ""}
                  <div><strong>你的作答：</strong>${escHtml(userAnsStr)}</div>
                  <div style="margin-top:4px;"><strong>参考答案：</strong>${escHtml(correctStr)}</div>
                  ${displayExplain ? `<div style="margin-top:4px;color:var(--text-secondary)"><strong>${q.section === "short" ? "考点点拨" : "解析"}：</strong>${escHtml(displayExplain)}</div>` : ""}
                  ${
                    q.section === "short"
                      ? `<div style="margin-top:10px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                           <span style="font-size:12.5px;color:var(--text-secondary)">自评给分：</span>
                           <button class="btn btn-sm ${d.selfScore === 2 ? "btn-success" : ""}" data-short-score="${q.id}" data-val="2">满分 2分</button>
                           <button class="btn btn-sm ${d.selfScore === 1 ? "btn-warning" : ""}" data-short-score="${q.id}" data-val="1">部分 1分</button>
                           <button class="btn btn-sm ${d.selfScore === 0 ? "btn-danger-outline" : ""}" data-short-score="${q.id}" data-val="0">未掌握 0分</button>
                         </div>`
                      : ""
                  }
                </div>
              </div>
            `;
          })
          .join("")}
      </div>
    `;

    const pwBtn = document.getElementById("examPracticeWrongBtn");
    if (pwBtn) {
      pwBtn.addEventListener("click", () => {
        startPractice(
          wrongDetails.map((d) => d.item.q.id),
          { title: `${ex.title} · 错题复盘`, mode: "wrong", reciteMode: false }
        );
      });
    }
    document.getElementById("examAgainBtn").addEventListener("click", () => {
      runtime.exam.phase = "setup";
      renderExam();
    });
    document.getElementById("toggleOnlyWrongBtn").addEventListener("click", () => {
      ex.reviewOnlyWrong = !ex.reviewOnlyWrong;
      renderExamResult();
    });
    container.querySelectorAll("[data-res-doubt]").forEach((btn) => {
      btn.addEventListener("click", () => {
        toggleDoubt(btn.dataset.resDoubt);
        renderExamResult();
      });
    });
    container.querySelectorAll("[data-res-star]").forEach((btn) => {
      btn.addEventListener("click", () => {
        toggleFavorite(btn.dataset.resStar);
        renderExamResult();
      });
    });
    container.querySelectorAll("[data-short-score]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const qId = btn.dataset.shortScore;
        const val = Number(btn.dataset.val);
        const target = res.details.find((d) => d.item.q.id === qId);
        if (target) {
          target.selfScore = val;
          recordResult(qId, val === 2, val === 2 ? "mastered" : val === 1 ? "fuzzy" : "wrong");
          renderExamResult();
        }
      });
    });
  }

  // ================= 5. BROWSE & SEARCH VIEW =================
  function getFilteredBrowseQuestions() {
    const { query, section, chapter, status } = runtime.browse;
    const tokens = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    const filtered = getAllSearchableQuestions().filter((q) => {
      if (section === "no-multiple") {
        if (q.section === "multiple" || q.multiInSingle) return false;
      } else if (section === "single-judge") {
        if (!((q.section === "single" && !q.multiInSingle) || q.section === "judge")) return false;
      } else if (section === "objective") {
        if (q.section === "short") return false;
      } else if (section !== "all" && q.section !== section) {
        return false;
      }
      if (chapter !== "all" && q.chapter !== chapter) return false;
      if (status === "unmastered" && !isUnmastered(q.id)) return false;
      if (status === "unseen" && store.records[q.id]) return false;
      if (status === "mastered" && (!store.records[q.id] || store.records[q.id].status !== "mastered")) return false;
      if (status === "wrong" && !store.wrongBook[q.id]) return false;
      if (status === "favorite" && !store.favorites[q.id]) return false;
      if (status === "note" && !store.notes[q.id]) return false;
      if (status === "kf2026" && getKf2026Freq(q.id) <= 0) return false;
      if (status === "is2026" && !q.is2026) return false;
      if (status === "is2025" && !q.is2025) return false;
      if (status === "both2526" && !(q.is2025 && q.is2026)) return false;
      if (status === "reconstructed" && !q.reconstructed) return false;
      if (status === "inReviewPdf" && !q.inReviewPdf) return false;
      if (status === "fromReviewPdf" && !q.fromReviewPdf) return false;
      if (status === "corrected" && !q.corrected) return false;
      if (status === "review" && !q.needsReview) return false;
      if (status === "doubted" && !getDoubtInfo(q.id)) return false;
      if (status === "myDoubt" && !(store.doubts && store.doubts[q.id])) return false;

      if (tokens.length) {
        const hay = [
          q.stem,
          q.options ? q.options.map((o) => o.text).join(" ") : "",
          q.cardTitle || "",
          Array.isArray(q.keyPoints) ? q.keyPoints.join(" ") : "",
          q.answerText || "",
          q.source || "",
          q.chapter || "",
          q.explanation || "",
          q.extra || "",
          store.notes[q.id] || "",
          `#${q.number}`,
        ]
          .join(" ")
          .toLowerCase();
        return tokens.every((t) => hay.includes(t));
      }
      return true;
    });

    const sortMode = runtime.browse.sort || "default";
    if (sortMode === "rate-asc" || sortMode === "rate-desc") {
      const asc = sortMode === "rate-asc";
      filtered.sort((a, b) => {
        const sa = getRemoteStat(a.id);
        const sb = getRemoteStat(b.id);
        const tierA = !sa ? 2 : sa.a >= MIN_RANK_ATTEMPTS ? 0 : 1;
        const tierB = !sb ? 2 : sb.a >= MIN_RANK_ATTEMPTS ? 0 : 1;
        if (tierA !== tierB) return tierA - tierB;
        if (!sa && !sb) return 0;
        return compareByCalibratedRate(a, sa, b, sb, asc);
      });
    } else if (sortMode === "attempts-desc") {
      filtered.sort((a, b) => {
        const sa = getRemoteStat(a.id);
        const sb = getRemoteStat(b.id);
        return (sb ? sb.a : 0) - (sa ? sa.a : 0);
      });
    } else if (sortMode === "kf-freq-desc") {
      filtered.sort((a, b) => getKf2026Freq(b.id) - getKf2026Freq(a.id));
    } else if (sortMode === "doubt-desc") {
      filtered.sort((a, b) => {
        const da = getDoubtInfo(a.id);
        const db = getDoubtInfo(b.id);
        if (!da && !db) return 0;
        if (!da) return 1;
        if (!db) return -1;
        if (Math.abs(db.ratio - da.ratio) > 1e-9) return db.ratio - da.ratio;
        return db.count - da.count;
      });
    } else if (sortMode === "self-asc") {
      filtered.sort((a, b) => {
        const ra = store.records[a.id];
        const rb = store.records[b.id];
        const hasA = ra && ra.attempts > 0;
        const hasB = rb && rb.attempts > 0;
        if (!hasA && !hasB) return 0;
        if (!hasA) return 1;
        if (!hasB) return -1;
        const pa = ra.correctCount / ra.attempts;
        const pb = rb.correctCount / rb.attempts;
        if (pa !== pb) return pa - pb;
        return rb.attempts - ra.attempts;
      });
    }
    return filtered;
  }

  function renderBrowse() {
    const container = document.getElementById("view-browse");
    const matched = getFilteredBrowseQuestions();
    const visible = matched.slice(0, runtime.browse.limit);
    const qStr = runtime.browse.query;

    const itemsHtml = visible.length
      ? visible
          .map((q) => {
            const meta = SECTION_META[q.section];
            const showAns = runtime.browse.showAllAnswers || runtime.browse.revealedIds.has(q.id);
            const ansText =
              q.section === "judge"
                ? q.answer
                  ? "正确 ✓"
                  : "错误 ✕"
                : q.section === "short"
                ? q.answerText
                : q.answers.join("、");
            const note = store.notes[q.id];

            return `
              <div class="card browse-item">
                <div class="browse-item-top">
                  <div class="question-tags">
                    <span class="tag ${meta.tagClass}">${meta.label} #${q.number}</span>
                    ${q.chapter ? `<span class="tag tag-neutral">${escHtml(q.chapter)}</span>` : ""}
                    ${(() => {
                      const kFreq = getKf2026Freq(q.id);
                      return kFreq > 0 ? `<span class="tag tag-kf">开发区考频 ×${kFreq}</span>` : "";
                    })()}
                    ${q.is2026 && !q.isKf2026 ? `<span class="tag tag-2026">${q.reconstructed ? "2026真题还原" : "2026真题"}</span>` : ""}
                    ${q.is2025 ? `<span class="tag tag-2025">2025真题</span>` : ""}
                    ${q.inReviewPdf ? `<span class="tag tag-rpdf">${q.fromReviewPdf ? "复习笔记新增" : "笔记重点"}</span>` : ""}
                    ${q.corrected ? `<span class="tag tag-judge">✓ 已校订</span>` : ""}
                    ${store.wrongBook[q.id] ? `<span class="tag tag-danger">错题 ×${store.wrongBook[q.id].count}</span>` : ""}
                    ${store.records[q.id] && store.records[q.id].status === "mastered" ? `<span class="tag tag-judge">已掌握</span>` : ""}
                    ${q.needsReview ? `<span class="tag tag-warning">待核对</span>` : ""}
                    ${(() => {
                      const st = remoteStats.available ? getRemoteStat(q.id) : null;
                      if (!st) return "";
                      const pct = Math.round((st.c / st.a) * 100);
                      const isLow = st.a < MIN_RANK_ATTEMPTS;
                      return `<span class="tag ${isLow ? "tag-neutral" : "tag-" + getRateTone(pct, q)}" title="${isLow ? "作答不足 5 次，统计波动较大" : `实测答对 ${st.c}/${st.a} · 同题型均值 ${Math.round(getBucketPriorRate(getStatBucket(q)) * 100)}%`}">全站 ${pct}% (${st.a}次${isLow ? "·样本少" : ""})</span>`;
                    })()}
                    ${(() => {
                      const di = remoteStats.available ? getDoubtInfo(q.id) : null;
                      if (!di) return "";
                      return `<span class="tag ${di.high ? "tag-doubt-high" : "tag-doubt"}" title="共 ${di.count} 人次标记本题答案存疑（作答 ${di.attempts} 次）">存疑 ${di.pct}% (${di.count})</span>`;
                    })()}
                    ${
                      store.records[q.id] && store.records[q.id].attempts > 0
                        ? `<span class="tag tag-neutral">${store.records[q.id].correctCount}/${store.records[q.id].attempts}</span>`
                        : ""
                    }
                  </div>
                  <div style="display:flex;gap:6px;">
                    <button class="btn btn-sm" data-browse-toggle="${q.id}">${showAns ? "隐藏答案" : "看答案"}</button>
                    <button class="btn btn-sm" data-browse-star="${q.id}">${store.favorites[q.id] ? "★" : "☆"}</button>
                    <button class="btn btn-sm" data-browse-practice="${q.id}">从这题刷</button>
                  </div>
                </div>
                ${q.section === "short" && q.cardTitle ? `<div class="kcard-browse-title">${highlightText(q.cardTitle, qStr)}</div>` : ""}
                <div class="browse-stem">${highlightText(q.stem, qStr)}</div>
                ${
                  q.options
                    ? `<div class="browse-options">${q.options
                        .map(
                          (o) =>
                            `<div class="browse-opt ${showAns && q.answers.includes(o.key) ? "is-ans" : ""}">${o.key}. ${highlightText(o.text, qStr)}</div>`
                        )
                        .join("")}</div>`
                    : ""
                }
                ${
                  showAns
                    ? `<div class="browse-ans-box">
                         ${q.source ? `<div><span class="source-line">${highlightText(q.source, qStr)}</span></div>` : ""}
                         <strong>${q.section === "short" ? "核心结论" : "答案"}：</strong>${highlightText(ansText, qStr)}
                         ${
                           q.section === "short" && Array.isArray(q.keyPoints) && q.keyPoints.length
                             ? `<ul class="kcard-point-list compact">${q.keyPoints.map((pt) => `<li>${highlightText(pt, qStr)}</li>`).join("")}</ul>`
                             : ""
                         }
                         ${q.explanation ? `<div style="margin-top:4px;color:var(--text-secondary);white-space:pre-line;"><strong>${q.section === "short" ? "解析与考法" : "解析"}：</strong>${highlightText(q.explanation, qStr)}</div>` : ""}
                         ${q.extra ? `<div style="margin-top:4px;color:var(--text-muted);font-size:12.5px;"><strong>补充来源：</strong>${highlightText(q.extra, qStr)}</div>` : ""}
                         ${note ? `<div style="margin-top:6px;color:var(--primary);font-size:12.5px;"><strong>我的笔记：</strong>${highlightText(note, qStr)}</div>` : ""}
                       </div>`
                    : ""
                }
              </div>
            `;
          })
          .join("")
      : `<div class="card empty-state"><h3>未找到匹配题目</h3><p>换个关键词或放宽筛选条件试试</p></div>`;

    container.innerHTML = `
      <div class="card panel-header-card">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;">
          <div>
            <h2 style="margin:0 0 4px;">题库检索</h2>
            <div style="font-size:13px;color:var(--text-secondary);">
              共匹配 <strong>${matched.length}</strong> 题（输入关键词如“剩余价值”、“否定之否定”、“《共产党宣言》”即可按专题集中刷题）
            </div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="btn btn-primary" id="practiceFilteredBtn" ${matched.length ? "" : "disabled"}>
              练习筛选结果 (${matched.length})
            </button>
            <button class="btn" id="toggleAllAnsBtn">
              ${runtime.browse.showAllAnswers ? "隐藏全部答案" : "展开全部答案"}
            </button>
          </div>
        </div>

        <div class="filter-row">
          <input
            type="search"
            class="search-input"
            id="browseSearchInput"
            placeholder="搜索题干、选项、答案或解析（空格多词）..."
            value="${escHtml(runtime.browse.query)}"
          />
          <select class="filter-select" id="browseSecSelect">
            <option value="all" ${runtime.browse.section === "all" ? "selected" : ""}>全部题型</option>
            <option value="no-multiple" ${runtime.browse.section === "no-multiple" ? "selected" : ""}>避开多选（单选+判断+知识卡片）</option>
            <option value="single-judge" ${runtime.browse.section === "single-judge" ? "selected" : ""}>仅单选 + 判断</option>
            <option value="objective" ${runtime.browse.section === "objective" ? "selected" : ""}>仅客观题（单选+多选+判断）</option>
            <option value="single" ${runtime.browse.section === "single" ? "selected" : ""}>仅单选题</option>
            <option value="multiple" ${runtime.browse.section === "multiple" ? "selected" : ""}>仅多选题</option>
            <option value="judge" ${runtime.browse.section === "judge" ? "selected" : ""}>仅判断题</option>
            <option value="short" ${runtime.browse.section === "short" ? "selected" : ""}>仅知识卡片</option>
          </select>
          <select class="filter-select" id="browseChSelect">
            <option value="all" ${runtime.browse.chapter === "all" ? "selected" : ""}>全部章节</option>
            ${CHAPTERS.map((c) => `<option value="${c.key}" ${runtime.browse.chapter === c.key ? "selected" : ""}>${c.title} ${c.sub}</option>`).join("")}
          </select>
          <select class="filter-select" id="browseStatusSelect">
            <option value="all" ${runtime.browse.status === "all" ? "selected" : ""}>全部状态</option>
            <option value="unmastered" ${runtime.browse.status === "unmastered" ? "selected" : ""}>未掌握（未掌握）</option>
            <option value="unseen" ${runtime.browse.status === "unseen" ? "selected" : ""}>仅未做题目</option>
            <option value="mastered" ${runtime.browse.status === "mastered" ? "selected" : ""}>已掌握</option>
            <option value="wrong" ${runtime.browse.status === "wrong" ? "selected" : ""}>错题本中</option>
            <option value="favorite" ${runtime.browse.status === "favorite" ? "selected" : ""}>已收藏</option>
            <option value="note" ${runtime.browse.status === "note" ? "selected" : ""}>有个人笔记</option>
            <option value="kf2026" ${runtime.browse.status === "kf2026" ? "selected" : ""}>2026 开发区真题</option>
            <option value="is2026" ${runtime.browse.status === "is2026" ? "selected" : ""}>2026真题（全部）</option>
            <option value="is2025" ${runtime.browse.status === "is2025" ? "selected" : ""}>2025共享真题（全部）</option>
            <option value="both2526" ${runtime.browse.status === "both2526" ? "selected" : ""}>2025+2026两年重合高频</option>
            <option value="reconstructed" ${runtime.browse.status === "reconstructed" ? "selected" : ""}>2026新增还原题</option>
            <option value="inReviewPdf" ${runtime.browse.status === "inReviewPdf" ? "selected" : ""}>复习笔记重点（全部）</option>
            <option value="fromReviewPdf" ${runtime.browse.status === "fromReviewPdf" ? "selected" : ""}>复习笔记新增题</option>
            <option value="corrected" ${runtime.browse.status === "corrected" ? "selected" : ""}>已校订修正</option>
            <option value="review" ${runtime.browse.status === "review" ? "selected" : ""}>原题待核对</option>
            <option value="doubted" ${runtime.browse.status === "doubted" ? "selected" : ""}>有人标记答案存疑</option>
            <option value="myDoubt" ${runtime.browse.status === "myDoubt" ? "selected" : ""}>我标记的存疑题</option>
          </select>
          <select class="filter-select" id="browseSortSelect">
            <option value="default" ${runtime.browse.sort === "default" ? "selected" : ""}>默认题号排序</option>
            <option value="rate-asc" ${runtime.browse.sort === "rate-asc" ? "selected" : ""}>全站易错榜（同题型校正·作答≥5次优先）</option>
            <option value="kf-freq-desc" ${runtime.browse.sort === "kf-freq-desc" ? "selected" : ""}>2026 开发区考频从高到低</option>
            <option value="doubt-desc" ${runtime.browse.sort === "doubt-desc" ? "selected" : ""}>答案存疑比例从高到低</option>
            <option value="attempts-desc" ${runtime.browse.sort === "attempts-desc" ? "selected" : ""}>全站作答人次从高到低</option>
            <option value="rate-desc" ${runtime.browse.sort === "rate-desc" ? "selected" : ""}>全站高正确率（同题型校正·作答≥5次优先）</option>
            <option value="self-asc" ${runtime.browse.sort === "self-asc" ? "selected" : ""}>个人正确率从低到高</option>
          </select>
        </div>
      </div>

      <div class="browse-list">${itemsHtml}</div>

      ${
        matched.length > visible.length
          ? `<div style="text-align:center;margin-top:18px;">
               <button class="btn" id="loadMoreBrowseBtn">加载更多（已显示 ${visible.length} / ${matched.length}）</button>
             </div>`
          : ""
      }
    `;

    const searchInput = document.getElementById("browseSearchInput");
    searchInput.addEventListener("input", (e) => {
      runtime.browse.query = e.target.value;
      runtime.browse.limit = 40;
      renderBrowse();
      const el = document.getElementById("browseSearchInput");
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });

    document.getElementById("browseSecSelect").addEventListener("change", (e) => {
      runtime.browse.section = e.target.value;
      runtime.browse.limit = 40;
      renderBrowse();
    });
    document.getElementById("browseChSelect").addEventListener("change", (e) => {
      runtime.browse.chapter = e.target.value;
      runtime.browse.limit = 40;
      renderBrowse();
    });
    document.getElementById("browseStatusSelect").addEventListener("change", (e) => {
      runtime.browse.status = e.target.value;
      runtime.browse.limit = 40;
      renderBrowse();
    });
    document.getElementById("browseSortSelect").addEventListener("change", (e) => {
      runtime.browse.sort = e.target.value;
      runtime.browse.limit = 40;
      renderBrowse();
    });
    document.getElementById("toggleAllAnsBtn").addEventListener("click", () => {
      runtime.browse.showAllAnswers = !runtime.browse.showAllAnswers;
      renderBrowse();
    });
    document.getElementById("practiceFilteredBtn").addEventListener("click", () => {
      const label = runtime.browse.query.trim()
        ? `专题刷题 · "${runtime.browse.query.trim()}"`
        : "筛选结果刷题";
      startPractice(
        matched.map((q) => q.id),
        { title: label, mode: "custom", reciteMode: false }
      );
    });

    container.querySelectorAll("[data-browse-toggle]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.browseToggle;
        if (runtime.browse.revealedIds.has(id)) runtime.browse.revealedIds.delete(id);
        else runtime.browse.revealedIds.add(id);
        renderBrowse();
      });
    });
    container.querySelectorAll("[data-browse-star]").forEach((btn) => {
      btn.addEventListener("click", () => {
        toggleFavorite(btn.dataset.browseStar);
        renderBrowse();
      });
    });
    container.querySelectorAll("[data-browse-practice]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.browsePractice;
        const ids = matched.map((q) => q.id);
        const idx = Math.max(0, ids.indexOf(id));
        startPractice(ids, {
          title: runtime.browse.query.trim() ? `专题刷题 · "${runtime.browse.query.trim()}"` : "检索结果刷题",
          mode: "custom",
          startIndex: idx,
          reciteMode: false,
        });
      });
    });

    const loadMoreBtn = document.getElementById("loadMoreBrowseBtn");
    if (loadMoreBtn) {
      loadMoreBtn.addEventListener("click", () => {
        runtime.browse.limit += 50;
        renderBrowse();
      });
    }
  }

  // ================= BACKUP / IMPORT / RESET =================
  function exportBackup() {
    const blob = new Blob([JSON.stringify(store, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `马原刷题进度_${todayStr()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("已导出学习进度文件");
  }

  function importBackup(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(String(reader.result));
        if (!data || typeof data !== "object" || typeof data.records !== "object") {
          throw new Error("Invalid format");
        }
        const base = defaultPersistedState();
        Object.assign(store, base, data, {
          settings: { ...base.settings, ...(data.settings || {}) },
        });
        saveState();
        applyTheme();
        updateNavBadges();
        switchView("home");
        showToast("学习进度已成功恢复 ✓");
      } catch {
        showToast("导入失败：文件格式不正确");
      }
    };
    reader.readAsText(file, "utf-8");
  }

  function confirmResetAll() {
    openModal(
      "确认重置全部学习记录？",
      "<p>此操作将清空你的做题记录、错题本、收藏夹、个人笔记与模考历史，建议先点击“导出进度”备份。</p>",
      [
        { text: "取消" },
        {
          text: "确认重置",
          cls: "btn-primary",
          onClick: () => {
            const theme = store.theme;
            Object.assign(store, defaultPersistedState(), { theme });
            saveState();
            updateNavBadges();
            runtime.practice.ids = [];
            renderHome();
            showToast("已重置全部记录");
          },
        },
      ]
    );
  }

  function showShortcutsModal() {
    openModal(
      "快捷键说明",
      `
        <table class="kbd-table">
          <tr><td><kbd>A</kbd> - <kbd>E</kbd> 或 <kbd>1</kbd> - <kbd>5</kbd></td><td>选择单选/多选选项</td></tr>
          <tr><td><kbd>1</kbd> / <kbd>T</kbd> 与 <kbd>2</kbd> / <kbd>F</kbd></td><td>判断题选择 正确 / 错误</td></tr>
          <tr><td><kbd>Enter</kbd> 或 <kbd>Space</kbd></td><td>多选提交 / 翻开知识卡片 / 已答后下一题</td></tr>
          <tr><td><kbd>1</kbd> <kbd>2</kbd> <kbd>3</kbd>（翻开知识卡片后）</td><td>标记掌握度：已掌握 / 需复习 / 不熟悉</td></tr>
          <tr><td><kbd>←</kbd> / <kbd>→</kbd></td><td>上一题 / 下一题</td></tr>
          <tr><td><kbd>S</kbd></td><td>收藏 / 取消收藏当前题</td></tr>
          <tr><td><kbd>R</kbd></td><td>切换 背题模式</td></tr>
        </table>
      `,
      [{ text: "知道了", cls: "btn-primary" }]
    );
  }

  // ================= KEYBOARD HANDLER =================
  function handleKeyDown(e) {
    // Ignore modifier combos (Ctrl+C, Ctrl+R, Ctrl+S, Alt+..., etc.) and IME composition
    if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;

    // Ignore when typing in input/textarea/select
    const tag = (e.target && e.target.tagName) || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

    if (!document.getElementById("modalOverlay").classList.contains("hidden")) {
      if (e.key === "Escape") closeModal();
      return;
    }

    if (e.key === "?" || (e.shiftKey && e.key === "/")) {
      e.preventDefault();
      showShortcutsModal();
      return;
    }

    const key = e.key || "";
    const isSingleChar = key.length === 1;
    const keyUpper = isSingleChar ? key.toUpperCase() : "";

    // Parse strict single-key option index: A-F or 1-6 (also Numpad1-6)
    let optIdx = -1;
    if (isSingleChar && keyUpper >= "A" && keyUpper <= "F") {
      optIdx = keyUpper.charCodeAt(0) - 65;
    } else if (isSingleChar && key >= "1" && key <= "6") {
      optIdx = Number(key) - 1;
    } else if (/^Numpad[1-6]$/.test(e.code || "")) {
      optIdx = Number(e.code.slice(6)) - 1;
    }

    // Support keyboard shortcuts in Mock Exam runner too
    if (runtime.view === "exam" && runtime.exam.phase === "running") {
      const ex = runtime.exam;
      const item = ex.questions[ex.index];
      if (!item) return;
      const q = item.q;
      if (key === "ArrowLeft") {
        e.preventDefault();
        if (ex.index > 0) {
          ex.index -= 1;
          renderExamRunner();
        }
        return;
      }
      if (key === "ArrowRight") {
        e.preventDefault();
        if (ex.index < ex.questions.length - 1) {
          ex.index += 1;
          renderExamRunner();
        }
        return;
      }
      if (q.section === "single" || q.section === "multiple") {
        const displayedOpts = getExamDisplayedOptions(q);
        if (optIdx >= 0 && optIdx < displayedOpts.length) {
          e.preventDefault();
          const optKey = displayedOpts[optIdx].origKey;
          if (q.multiSelect) {
            const cur = Array.isArray(ex.answers[q.id]) ? ex.answers[q.id].slice() : [];
            const i = cur.indexOf(optKey);
            if (i >= 0) cur.splice(i, 1);
            else cur.push(optKey);
            ex.answers[q.id] = cur;
          } else {
            ex.answers[q.id] = [optKey];
          }
          renderExamRunner();
          return;
        }
      }
      if (q.section === "judge") {
        if (optIdx === 0 || keyUpper === "T") {
          e.preventDefault();
          ex.answers[q.id] = true;
          renderExamRunner();
          return;
        }
        if (optIdx === 1 || keyUpper === "F") {
          e.preventDefault();
          ex.answers[q.id] = false;
          renderExamRunner();
          return;
        }
      }
      return;
    }

    if (runtime.view !== "practice" || !runtime.practice.ids.length) return;

    const qId = runtime.practice.ids[runtime.practice.index];
    const q = QUESTION_MAP.get(qId);
    const pState = getPracticeState(qId);

    if (key === "ArrowLeft") {
      e.preventDefault();
      goPracticeStep(-1);
      return;
    }
    if (key === "ArrowRight") {
      e.preventDefault();
      goPracticeStep(1);
      return;
    }
    if (keyUpper === "S") {
      e.preventDefault();
      toggleFavorite(qId);
      renderPractice();
      return;
    }
    if (keyUpper === "R") {
      e.preventDefault();
      store.settings.reciteMode = !store.settings.reciteMode;
      saveState();
      renderPractice();
      return;
    }

    if (q.section === "single" || q.section === "multiple") {
      const displayedOpts = getDisplayedOptions(q);
      if (!pState.submitted && !store.settings.reciteMode) {
        if (optIdx >= 0 && optIdx < displayedOpts.length) {
          e.preventDefault();
          handleChoiceClick(q, displayedOpts[optIdx].origKey);
          return;
        }
        if ((key === "Enter" || key === " ") && q.multiSelect && pState.selected.length) {
          e.preventDefault();
          submitMultiChoice(q);
          return;
        }
      } else if (key === "Enter" || key === " ") {
        e.preventDefault();
        goPracticeStep(1);
        return;
      }
    } else if (q.section === "judge") {
      if (!pState.submitted && !store.settings.reciteMode) {
        if (optIdx === 0 || keyUpper === "T") {
          e.preventDefault();
          handleJudgeClick(q, true);
          return;
        }
        if (optIdx === 1 || keyUpper === "F") {
          e.preventDefault();
          handleJudgeClick(q, false);
          return;
        }
      } else if (key === "Enter" || key === " ") {
        e.preventDefault();
        goPracticeStep(1);
        return;
      }
    } else if (q.section === "short") {
      const shown = store.settings.reciteMode || pState.revealed;
      if (!shown && (key === "Enter" || key === " ")) {
        e.preventDefault();
        pState.revealed = true;
        renderPractice();
        return;
      }
      if (shown) {
        if (key === "1" || e.code === "Numpad1") {
          e.preventDefault();
          handleShortRate(q, "mastered");
          return;
        }
        if (key === "2" || e.code === "Numpad2") {
          e.preventDefault();
          handleShortRate(q, "fuzzy");
          return;
        }
        if (key === "3" || e.code === "Numpad3") {
          e.preventDefault();
          handleShortRate(q, "wrong");
          return;
        }
        if (key === "Enter" || key === " ") {
          e.preventDefault();
          goPracticeStep(1);
          return;
        }
      }
    }
  }

  // ================= 4-LETTER CLOUD SYNC =================
  function updateSyncBadge() {
    const btn = document.getElementById("syncBtn");
    const txt = document.getElementById("syncBtnText");
    if (!btn || !txt) return;
    if (store.syncId) {
      btn.classList.add("synced");
      const suffix = !store.syncToken ? " · 待验证" : "";
      txt.textContent = `${store.syncId}${suffix}`;
      btn.title = !store.syncToken
        ? `同步码 ${store.syncId}（请点击完成一次人机验证以启用自动同步）`
        : `已绑定同步码 ${store.syncId}${store.syncHasPin ? "（已开启口令保护）" : ""}`;
    } else {
      btn.classList.remove("synced");
      txt.textContent = "云同步";
      btn.title = "4位同步码云端同步进度";
    }
  }

  function buildSyncPayload() {
    return {
      theme: store.theme,
      records: store.records || {},
      wrongBook: store.wrongBook || {},
      favorites: store.favorites || {},
      doubts: store.doubts || {},
      notes: store.notes || {},
      daily: store.daily || { date: todayStr(), count: 0 },
      settings: store.settings || {},
      lastSession: store.lastSession || null,
      examHistory: store.examHistory || [],
    };
  }

  function mergeRemoteStoreData(remoteData, overwrite = false) {
    const base = defaultPersistedState();
    const keepSync = {
      syncId: store.syncId,
      syncPin: store.syncPin,
      syncHasPin: store.syncHasPin,
      syncToken: store.syncToken,
      kfToken: store.kfToken,
      localKf2026: store.localKf2026,
      autoSync: store.autoSync,
      lastSyncedAt: store.lastSyncedAt,
    };

    if (overwrite) {
      Object.assign(store, base, remoteData, {
        settings: {
          ...base.settings,
          ...(remoteData.settings || {}),
          enabledSections: {
            ...base.settings.enabledSections,
            ...((remoteData.settings && remoteData.settings.enabledSections) || {}),
          },
        },
        ...keepSync,
      });
    } else {
      // Smart merge: keep richest & latest records from both local and cloud
      const mergedRec = { ...(store.records || {}) };
      for (const [id, r] of Object.entries(remoteData.records || {})) {
        if (!QUESTION_MAP.has(id) || !r) continue;
        const l = mergedRec[id];
        if (!l) {
          mergedRec[id] = { ...r };
        } else {
          const newer = (r.lastAt || 0) >= (l.lastAt || 0) ? r : l;
          mergedRec[id] = {
            status: newer.status,
            attempts: Math.max(l.attempts || 0, r.attempts || 0),
            correctCount: Math.max(l.correctCount || 0, r.correctCount || 0),
            lastAt: Math.max(l.lastAt || 0, r.lastAt || 0),
          };
        }
      }
      store.records = mergedRec;

      const mergedWrong = { ...(store.wrongBook || {}) };
      for (const [id, w] of Object.entries(remoteData.wrongBook || {})) {
        if (!QUESTION_MAP.has(id) || !w) continue;
        const l = mergedWrong[id];
        if (!l) mergedWrong[id] = { ...w };
        else {
          mergedWrong[id] = {
            count: Math.max(l.count || 0, w.count || 0),
            lastWrong: Math.max(l.lastWrong || 0, w.lastWrong || 0),
          };
        }
      }
      // If merged record shows mastered more recently than wrongBook timestamp, respect mastery
      for (const [id, w] of Object.entries(mergedWrong)) {
        const rec = store.records[id];
        if (rec && rec.status === "mastered" && (rec.lastAt || 0) > (w.lastWrong || 0)) {
          delete mergedWrong[id];
        }
      }
      store.wrongBook = mergedWrong;

      const mergedFav = { ...(store.favorites || {}) };
      for (const [id, ts] of Object.entries(remoteData.favorites || {})) {
        if (QUESTION_MAP.has(id)) mergedFav[id] = Math.max(mergedFav[id] || 0, ts || 0);
      }
      store.favorites = mergedFav;

      const mergedDoubts = { ...(store.doubts || {}) };
      for (const [id, ts] of Object.entries(remoteData.doubts || {})) {
        if (QUESTION_MAP.has(id)) mergedDoubts[id] = Math.max(mergedDoubts[id] || 0, ts || 0);
      }
      store.doubts = mergedDoubts;

      const mergedNotes = { ...(store.notes || {}) };
      for (const [id, txt] of Object.entries(remoteData.notes || {})) {
        if (QUESTION_MAP.has(id) && txt && (!mergedNotes[id] || txt.length > mergedNotes[id].length)) {
          mergedNotes[id] = txt;
        }
      }
      store.notes = mergedNotes;

      if (remoteData.daily && remoteData.daily.date === todayStr()) {
        if (store.daily.date === todayStr()) {
          store.daily.count = Math.max(store.daily.count || 0, remoteData.daily.count || 0);
        } else {
          store.daily = { ...remoteData.daily };
        }
      }

      const histMap = new Map();
      for (const h of [...(store.examHistory || []), ...(remoteData.examHistory || [])]) {
        if (!h) continue;
        const k = `${h.date}|${h.title}|${h.score}|${h.durationSec}`;
        if (!histMap.has(k)) histMap.set(k, h);
      }
      store.examHistory = Array.from(histMap.values()).slice(0, 20);
    }

    _suppressAutoSync = true;
    pruneStaleIds();
    saveState();
    _suppressAutoSync = false;
    applyTheme();
    updateNavBadges();
    updateSyncBadge();
  }

  function formatSyncTime(tsSec) {
    if (!tsSec) return "尚未同步";
    const d = new Date(tsSec * 1000);
    return d.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }

  async function loadSyncCaptcha(imgId, inputId, stateObj, errEl = null) {
    const img = document.getElementById(imgId);
    const input = document.getElementById(inputId);
    if (!img || !STATS_API_BASE) return;
    stateObj.token = "";
    if (input) input.value = "";
    img.style.opacity = "0.45";
    try {
      const resp = await fetch(`${STATS_API_BASE}/captcha?_=${Date.now()}`, { cache: "no-store" });
      const res = await resp.json();
      if (resp.ok && res.ok && res.image && res.token) {
        stateObj.token = res.token;
        img.src = res.image;
        img.style.opacity = "1";
      } else if (errEl) {
        errEl.textContent = res.error || "人机验证码加载失败，请点击刷新";
        errEl.classList.remove("hidden");
      }
    } catch {
      if (errEl) {
        errEl.textContent = "无法获取人机验证码，请检查网络后点击刷新";
        errEl.classList.remove("hidden");
      }
    }
  }

  async function pushCloudSync({ silent = false, captchaToken = "", captchaCode = "" } = {}) {
    if (!STATS_API_BASE || !store.syncId) return { ok: false, error: "未绑定同步码" };
    try {
      const resp = await fetch(`${STATS_API_BASE}/sync/push`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          syncId: store.syncId,
          pin: store.syncPin || "",
          syncToken: store.syncToken || "",
          captchaToken: captchaToken || "",
          captchaCode: captchaCode || "",
          data: buildSyncPayload(),
        }),
      });
      const res = await resp.json();
      if (!resp.ok || !res.ok) {
        if (res && res.needCaptcha) {
          store.syncToken = "";
          _suppressAutoSync = true;
          saveState();
          _suppressAutoSync = false;
          updateSyncBadge();
        }
        if (!silent) showToast(res.error || "云端上传失败");
        return res;
      }
      store.lastSyncedAt = res.updatedAt || Math.floor(Date.now() / 1000);
      store.syncHasPin = Boolean(res.hasPin);
      if (res.syncToken) store.syncToken = res.syncToken;
      _suppressAutoSync = true;
      saveState();
      _suppressAutoSync = false;
      updateSyncBadge();
      if (!silent) showToast(`已上传到同步码 ${store.syncId}`);
      return res;
    } catch {
      if (!silent) showToast("网络异常，暂时无法连接云端同步服务");
      return { ok: false, error: "网络异常" };
    }
  }

  async function pullCloudSync(
    syncId,
    pin,
    { overwrite = false, silent = false, pushBackAfterMerge = true, captchaToken = "", captchaCode = "" } = {}
  ) {
    if (!STATS_API_BASE) return { ok: false, error: "当前为离线模式" };
    try {
      const resp = await fetch(`${STATS_API_BASE}/sync/pull`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          syncId,
          pin: pin || "",
          syncToken: store.syncId === syncId ? store.syncToken || "" : "",
          captchaToken: captchaToken || "",
          captchaCode: captchaCode || "",
        }),
      });
      const res = await resp.json();
      if (!resp.ok || !res.ok) {
        if (res && res.needCaptcha && store.syncId === syncId) {
          store.syncToken = "";
          _suppressAutoSync = true;
          saveState();
          _suppressAutoSync = false;
          updateSyncBadge();
        }
        if (!silent) showToast(res.error || "拉取失败");
        return res;
      }
      store.syncId = res.syncId;
      store.syncPin = pin || "";
      store.syncHasPin = Boolean(res.hasPin);
      if (res.syncToken) store.syncToken = res.syncToken;
      store.lastSyncedAt = res.updatedAt || Math.floor(Date.now() / 1000);
      mergeRemoteStoreData(res.data || {}, overwrite);

      if (!overwrite && pushBackAfterMerge) {
        // Write merged state back to cloud so both devices stay identical
        pushCloudSync({ silent: true });
      }
      if (runtime.view === "home") renderHome();
      else if (runtime.view === "practice") renderPractice();
      else if (runtime.view === "wrong") renderWrongBook();
      else if (runtime.view === "browse") renderBrowse();
      if (!silent) showToast(`已${overwrite ? "覆盖" : "合并"}同步 ${res.syncId} 的云端进度 ✓`);
      return res;
    } catch {
      if (!silent) showToast("网络异常，无法拉取云端进度");
      return { ok: false, error: "网络异常" };
    }
  }

  function openSyncModal() {
    if (!STATS_API_BASE) {
      openModal(
        "云端同步",
        `<div class="sync-section">
           <h4>当前为本地离线打开模式</h4>
           <p class="sync-hint">离线双击 HTML 无法直接联网同步。在线访问 <strong>https://mayuan.五舍没有阿姨聊天群.xyz/</strong> 即可使用 4 位英文字母同步码（支持人机验证与口令保护）在电脑与手机间实时同步进度；离线状态下请使用首页底部的「导出/导入 JSON」。</p>
         </div>`,
        [{ text: "知道了", cls: "btn-primary" }]
      );
      return;
    }

    if (store.syncId) {
      const spaced = store.syncId.split("").join(" ");
      const needHumanVerify = !store.syncToken;
      const boundCaptchaState = { token: "" };
      openModal(
        "云端同步",
        `
          <div class="sync-code-banner">
            <div>
              <div style="font-size:12px;color:var(--text-muted);margin-bottom:2px;">当前已绑定 4 位同步码</div>
              <div class="sync-code-big">${escHtml(spaced)}</div>
            </div>
            <div style="display:flex;flex-direction:column;align-items:flex-end;gap:6px;">
              <span class="tag ${store.syncHasPin ? "tag-judge" : "tag-warning"}">${store.syncHasPin ? "已开启口令拦截" : "尚未设置口令"}</span>
              <button class="btn btn-sm" id="syncCopyBtn">复制同步码</button>
            </div>
          </div>

          ${
            needHumanVerify
              ? `
                <div class="sync-section" style="border-color:var(--primary);background:var(--primary-soft);">
                  <h4>完成一次人机验证</h4>
                  <p class="sync-hint">为防止恶意脚本攻击数据库，本设备需先通过一次图形验证码校验；通过后 30 天内自动同步无需再输。</p>
                  <div class="captcha-box">
                    <img id="syncBoundCaptchaImg" class="captcha-img" alt="图形验证码" title="点击换一张" />
                    <button type="button" class="btn btn-sm captcha-refresh-btn" id="syncBoundCaptchaRefresh" title="换一张">↻</button>
                    <input type="text" class="sync-input code-box" id="syncBoundCaptchaInput" placeholder="输入4位字符" maxlength="4" autocomplete="off" />
                  </div>
                  <div class="sync-err hidden" id="syncBoundCaptchaErr"></div>
                </div>
              `
              : ""
          }

          <div class="sync-section">
            <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:10px;">
              <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:13.5px;font-weight:500;">
                <input type="checkbox" id="syncAutoToggle" ${store.autoSync ? "checked" : ""} />
                做题、收藏、记笔记后自动上传到云端
              </label>
              <span style="font-size:12px;color:var(--text-muted);">上次同步：${escHtml(formatSyncTime(store.lastSyncedAt))}</span>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button class="btn btn-primary btn-sm" id="syncPushNowBtn">立即上传本地进度</button>
              <button class="btn btn-soft btn-sm" id="syncPullMergeBtn">从云端拉取合并</button>
              <button class="btn btn-sm btn-danger-outline" id="syncUnbindBtn">解绑 / 切换同步码</button>
            </div>
          </div>

          <div class="sync-section">
            <h4>口令保护</h4>
            <p class="sync-hint">
              ${
                store.syncHasPin
                  ? "已开启拦截：任何设备拉取或上传你的同步码都必须验证口令（输错 6 次自动锁定 10 分钟）。留空新口令点击保存可关闭。"
                  : "强烈建议为你的专属 4 位同步码设置 4–16 位口令，防止他人猜中同步码读写你的进度。"
              }
            </p>
            <div class="sync-input-row">
              ${
                store.syncHasPin
                  ? `<input type="password" class="sync-input" id="syncCurPinInput" placeholder="当前口令" value="${escHtml(store.syncPin || "")}" />`
                  : ""
              }
              <input type="password" class="sync-input" id="syncNewPinInput" placeholder="${store.syncHasPin ? "新口令（4-16位，留空则关闭）" : "设置口令（4-16位数字或字母）"}" maxlength="16" />
              <button class="btn btn-primary btn-sm" id="syncSavePinBtn">保存口令</button>
            </div>
            <div class="sync-err hidden" id="syncPinErr"></div>
          </div>
        `,
        [{ text: "关闭" }]
      );

      const getBoundCaptcha = () => {
        if (!needHumanVerify) return { ok: true, token: "", code: "" };
        const errEl = document.getElementById("syncBoundCaptchaErr");
        const code = (document.getElementById("syncBoundCaptchaInput").value || "").trim().toUpperCase();
        errEl.classList.add("hidden");
        if (!boundCaptchaState.token || code.length !== 4) {
          errEl.textContent = "请先输入上方 4 位图形人机验证码";
          errEl.classList.remove("hidden");
          document.getElementById("syncBoundCaptchaInput").focus();
          return { ok: false, token: "", code: "" };
        }
        return { ok: true, token: boundCaptchaState.token, code };
      };

      const refreshBoundCaptcha = () => {
        if (!needHumanVerify) return;
        loadSyncCaptcha(
          "syncBoundCaptchaImg",
          "syncBoundCaptchaInput",
          boundCaptchaState,
          document.getElementById("syncBoundCaptchaErr")
        );
      };

      if (needHumanVerify) {
        refreshBoundCaptcha();
        document.getElementById("syncBoundCaptchaImg").addEventListener("click", refreshBoundCaptcha);
        document.getElementById("syncBoundCaptchaRefresh").addEventListener("click", refreshBoundCaptcha);
      }

      document.getElementById("syncCopyBtn").addEventListener("click", () => {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(store.syncId).then(() => showToast(`已复制同步码 ${store.syncId}`));
        } else {
          showToast(`你的同步码：${store.syncId}`);
        }
      });
      document.getElementById("syncAutoToggle").addEventListener("change", (e) => {
        store.autoSync = e.target.checked;
        _suppressAutoSync = true;
        saveState();
        _suppressAutoSync = false;
        showToast(store.autoSync ? "已开启自动云端同步" : "已关闭自动同步，可随时手动上传");
      });
      document.getElementById("syncPushNowBtn").addEventListener("click", async () => {
        const cap = getBoundCaptcha();
        if (!cap.ok) return;
        const res = await pushCloudSync({ silent: false, captchaToken: cap.token, captchaCode: cap.code });
        if (res && res.ok) {
          openSyncModal();
        } else if (res && res.needCaptcha) {
          if (needHumanVerify) {
            const errEl = document.getElementById("syncBoundCaptchaErr");
            errEl.textContent = res.error || "图形验证码错误，请重试";
            errEl.classList.remove("hidden");
            refreshBoundCaptcha();
          } else {
            openSyncModal();
          }
        }
      });
      document.getElementById("syncPullMergeBtn").addEventListener("click", async () => {
        const cap = getBoundCaptcha();
        if (!cap.ok) return;
        const res = await pullCloudSync(store.syncId, store.syncPin, {
          overwrite: false,
          silent: false,
          captchaToken: cap.token,
          captchaCode: cap.code,
        });
        if (res && res.ok) {
          openSyncModal();
        } else if (res && res.needCaptcha) {
          if (needHumanVerify) {
            const errEl = document.getElementById("syncBoundCaptchaErr");
            errEl.textContent = res.error || "图形验证码错误，请重试";
            errEl.classList.remove("hidden");
            refreshBoundCaptcha();
          } else {
            openSyncModal();
          }
        }
      });
      document.getElementById("syncUnbindBtn").addEventListener("click", () => {
        store.syncId = null;
        store.syncPin = "";
        store.syncHasPin = false;
        store.syncToken = "";
        _suppressAutoSync = true;
        saveState();
        _suppressAutoSync = false;
        updateSyncBadge();
        if (runtime.view === "home") renderHome();
        showToast("已解绑同步码（本地学习记录保留不变）");
        openSyncModal();
      });
      document.getElementById("syncSavePinBtn").addEventListener("click", async () => {
        const errEl = document.getElementById("syncPinErr");
        const curEl = document.getElementById("syncCurPinInput");
        const newPin = document.getElementById("syncNewPinInput").value.trim();
        const curPin = curEl ? curEl.value.trim() : store.syncPin || "";
        errEl.classList.add("hidden");
        const cap = getBoundCaptcha();
        if (!cap.ok) return;
        try {
          const resp = await fetch(`${STATS_API_BASE}/sync/set-pin`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              syncId: store.syncId,
              currentPin: curPin,
              newPin,
              syncToken: store.syncToken || "",
              captchaToken: cap.token,
              captchaCode: cap.code,
            }),
          });
          const res = await resp.json();
          if (!resp.ok || !res.ok) {
            if (res && res.needCaptcha) {
              store.syncToken = "";
              _suppressAutoSync = true;
              saveState();
              _suppressAutoSync = false;
              updateSyncBadge();
              if (!needHumanVerify) {
                showToast(res.error || "请先完成一次人机验证");
                openSyncModal();
                return;
              }
              refreshBoundCaptcha();
            }
            errEl.textContent = res.error || "修改失败";
            errEl.classList.remove("hidden");
            return;
          }
          store.syncPin = newPin;
          store.syncHasPin = Boolean(res.hasPin);
          if (res.syncToken) store.syncToken = res.syncToken;
          _suppressAutoSync = true;
          saveState();
          _suppressAutoSync = false;
          updateSyncBadge();
          showToast(res.hasPin ? "已开启口令拦截保护 ✓" : "已关闭口令保护");
          openSyncModal();
        } catch {
          errEl.textContent = "网络异常，请稍后再试";
          errEl.classList.remove("hidden");
        }
      });
      return;
    }

    // Unbound state: Human CAPTCHA + Bind/Pull existing 4-letter ID OR Create new 4-letter ID
    const unboundCaptchaState = { token: "" };
    openModal(
      "云端同步",
      `
        <div class="sync-section">
          <h4>图形人机验证</h4>
          <p class="sync-hint">绑定或生成同步码前需输入下方 4 位图形字符（不区分大小写，点击图片可刷新）；验证通过后本设备 30 天内自动同步免验证。</p>
          <div class="captcha-box">
            <img id="syncCaptchaImg" class="captcha-img" alt="图形验证码" title="点击换一张" />
            <button type="button" class="btn btn-sm captcha-refresh-btn" id="syncCaptchaRefresh" title="换一张">↻</button>
            <input type="text" class="sync-input code-box" id="syncCaptchaInput" placeholder="输入4位字符" maxlength="4" autocomplete="off" />
          </div>
          <div class="sync-err hidden" id="syncCaptchaErr"></div>
        </div>

        <div class="sync-section">
          <h4>已有 4 位同步码</h4>
          <p class="sync-hint">输入 4 位英文字母同步码即可跨设备同步进度；如已设口令需同时填写。</p>
          <div class="sync-input-row">
            <input type="text" class="sync-input code-box" id="syncPullIdInput" placeholder="4位字母如 ABCD" maxlength="4" autocomplete="off" />
            <input type="password" class="sync-input" id="syncPullPinInput" placeholder="口令（未设可留空）" maxlength="16" />
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="btn btn-primary btn-sm" id="syncBindMergeBtn">绑定并合并</button>
            <button class="btn btn-sm" id="syncBindOverwriteBtn">覆盖本地</button>
          </div>
          <div class="sync-err hidden" id="syncPullErr"></div>
        </div>

        <div class="sync-section">
          <h4>生成新 4 位同步码</h4>
          <p class="sync-hint">留空自动随机生成，也可自定义 4 个字母；建议顺手设置 4–16 位口令拦截保护。</p>
          <div class="sync-input-row">
            <input type="text" class="sync-input code-box" id="syncCreateIdInput" placeholder="留空自动生成" maxlength="4" autocomplete="off" />
            <input type="password" class="sync-input" id="syncCreatePinInput" placeholder="口令（4-16位，可选）" maxlength="16" />
          </div>
          <div style="display:flex;">
            <button class="btn btn-soft btn-sm" id="syncCreateBtn">生成同步码并上传</button>
          </div>
          <div class="sync-err hidden" id="syncCreateErr"></div>
        </div>
      `,
      [{ text: "关闭" }]
    );

    const refreshUnboundCaptcha = () => {
      loadSyncCaptcha(
        "syncCaptchaImg",
        "syncCaptchaInput",
        unboundCaptchaState,
        document.getElementById("syncCaptchaErr")
      );
    };
    refreshUnboundCaptcha();
    document.getElementById("syncCaptchaImg").addEventListener("click", refreshUnboundCaptcha);
    document.getElementById("syncCaptchaRefresh").addEventListener("click", refreshUnboundCaptcha);

    const readUnboundCaptcha = () => {
      const capErr = document.getElementById("syncCaptchaErr");
      capErr.classList.add("hidden");
      const code = (document.getElementById("syncCaptchaInput").value || "").trim().toUpperCase();
      if (!unboundCaptchaState.token || code.length !== 4) {
        capErr.textContent = "请先输入上方 4 位图形人机验证码";
        capErr.classList.remove("hidden");
        document.getElementById("syncCaptchaInput").focus();
        return null;
      }
      return { token: unboundCaptchaState.token, code };
    };

    const handleBind = async (overwrite) => {
      const errEl = document.getElementById("syncPullErr");
      errEl.classList.add("hidden");
      const cap = readUnboundCaptcha();
      if (!cap) return;
      const rawId = document.getElementById("syncPullIdInput").value.trim().toUpperCase();
      const pin = document.getElementById("syncPullPinInput").value.trim();
      if (!/^[A-Z]{4}$/.test(rawId)) {
        errEl.textContent = "请输入 4 个英文字母（如 ABCD）";
        errEl.classList.remove("hidden");
        return;
      }
      const res = await pullCloudSync(rawId, pin, {
        overwrite,
        silent: true,
        captchaToken: cap.token,
        captchaCode: cap.code,
      });
      if (!res || !res.ok) {
        errEl.textContent = (res && res.error) || "同步失败";
        errEl.classList.remove("hidden");
        refreshUnboundCaptcha();
        return;
      }
      showToast(`已绑定 ${res.syncId} 并完成${overwrite ? "覆盖" : "合并"}同步 ✓`);
      openSyncModal();
    };

    document.getElementById("syncBindMergeBtn").addEventListener("click", () => handleBind(false));
    document.getElementById("syncBindOverwriteBtn").addEventListener("click", () => handleBind(true));

    document.getElementById("syncCreateBtn").addEventListener("click", async () => {
      const errEl = document.getElementById("syncCreateErr");
      errEl.classList.add("hidden");
      const cap = readUnboundCaptcha();
      if (!cap) return;
      const customId = document.getElementById("syncCreateIdInput").value.trim().toUpperCase();
      const pin = document.getElementById("syncCreatePinInput").value.trim();
      if (customId && !/^[A-Z]{4}$/.test(customId)) {
        errEl.textContent = "自定义同步码必须是 4 个英文字母";
        errEl.classList.remove("hidden");
        return;
      }
      if (pin && (pin.length < 4 || pin.length > 16)) {
        errEl.textContent = "口令长度需为 4–16 位（或留空不设）";
        errEl.classList.remove("hidden");
        return;
      }
      try {
        const resp = await fetch(`${STATS_API_BASE}/sync/create`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            customId: customId || null,
            pin,
            captchaToken: cap.token,
            captchaCode: cap.code,
            data: buildSyncPayload(),
          }),
        });
        const res = await resp.json();
        if (!resp.ok || !res.ok) {
          errEl.textContent = res.error || "生成失败";
          errEl.classList.remove("hidden");
          refreshUnboundCaptcha();
          return;
        }
        store.syncId = res.syncId;
        store.syncPin = pin;
        store.syncHasPin = Boolean(res.hasPin);
        if (res.syncToken) store.syncToken = res.syncToken;
        store.lastSyncedAt = res.updatedAt || Math.floor(Date.now() / 1000);
        _suppressAutoSync = true;
        saveState();
        _suppressAutoSync = false;
        updateSyncBadge();
        if (runtime.view === "home") renderHome();
        showToast(`已生成专属同步码 ${res.syncId} 并上传进度 ✓`);
        openSyncModal();
      } catch {
        errEl.textContent = "网络异常，请稍后再试";
        errEl.classList.remove("hidden");
        refreshUnboundCaptcha();
      }
    });
  }

  // ================= 2026 KAIFAQU FULL-PAGE IMPORT VIEW =================
  function openKf2026ImportModal(initialTab = "existing") {
    runtime.kf2026.tab = initialTab || "existing";
    switchView("kf2026");
  }

  function findSimilarKfQuestions(rawStem, limit = 4) {
    const clean = (rawStem || "").replace(/[\s，。？！、；：“”‘’（）()\[\]【】·,.?!:;]+/g, "").toLowerCase();
    if (clean.length < 3) return [];
    const grams = new Set();
    for (let i = 0; i <= clean.length - 3; i++) grams.add(clean.slice(i, i + 3));
    const scored = [];
    for (const q of getAllSearchableQuestions()) {
      const optStr = q.options ? q.options.map((o) => o.text).join("") : "";
      const hay = ((q.stem || "") + (q.cardTitle || "") + optStr).replace(/[\s，。？！、；：“”‘’（）()\[\]【】·,.?!:;]+/g, "").toLowerCase();
      if (!hay) continue;
      if (hay.includes(clean.slice(0, Math.min(10, clean.length)))) {
        scored.push({ q, score: 100 });
        continue;
      }
      let hit = 0;
      for (const g of grams) {
        if (hay.includes(g)) hit += 1;
      }
      if (hit >= Math.min(2, grams.size) && hit / grams.size >= 0.4) {
        scored.push({ q, score: hit });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((x) => x.q);
  }

  function renderKf2026View() {
    const container = document.getElementById("view-kf2026");
    if (!container) return;
    const state = runtime.kf2026;
    const mq = kf2026State.myQuota;
    const lim = kf2026State.limits;
    const rem = {
      single: Math.max(0, lim.single - mq.single),
      multiple: Math.max(0, lim.multiple - mq.multiple),
      judge: Math.max(0, lim.judge - mq.judge),
      total: Math.max(0, lim.total - mq.total),
    };
    const myVotedSet = new Set(mq.myIds || []);
    const openSt = getKf2026OpenStatus();
    const needCap = Boolean(STATS_API_BASE && !store.kfToken && openSt.isOpen);

    if (state.countdownTimer) {
      clearInterval(state.countdownTimer);
      state.countdownTimer = null;
    }

    const countSelectedBySec = () => {
      const c = { single: 0, multiple: 0, judge: 0 };
      for (const id of state.selectedIds) {
        const q = QUESTION_MAP.get(id);
        if (q) c[getQuestionQuotaSec(q)] += 1;
      }
      return c;
    };

    const lockBannerHtml = !openSt.isOpen
      ? `
        <div class="kf-lock-banner" id="kfLockBanner">
          <span>2026 开发区真题导入将于今日 <strong>08:10</strong> 正式开放，当前可提前浏览选题与熟悉考点标签。</span>
          <span>距离开放：<strong id="kfCountdownText">${formatCountdown(openSt.remSec)}</strong></span>
        </div>
      `
      : "";

    const headerHtml = `
      <div class="card kf-page-header">
        <div class="kf-page-top">
          <div>
            <div class="kf-page-title-row">
              <button type="button" class="btn btn-sm" id="kfBackHomeBtn">← 返回总览</button>
              <h2>2026 开发区真题导入</h2>
            </div>
            <div class="kf-page-sub">支持从已有题库勾选或新建知识卡片记忆，自动加入「2026 开发区真题」专题并统计考频（每人限报不超过单场考题数）。</div>
          </div>
          <div class="kf-quota-pills" id="kfTopQuotaPills">
            <span class="kf-qpill ${rem.single === 0 ? "full" : ""}">单选 ${mq.single}/${lim.single}</span>
            <span class="kf-qpill ${rem.multiple === 0 ? "full" : ""}">多选 ${mq.multiple}/${lim.multiple}</span>
            <span class="kf-qpill ${rem.judge === 0 ? "full" : ""}">判断 ${mq.judge}/${lim.judge}</span>
            <span class="kf-qpill">合计 ${mq.total}/${lim.total}</span>
          </div>
        </div>
        <div class="kf-page-tabs">
          <button type="button" class="kf-tab ${state.tab === "existing" ? "active" : ""}" data-kf-tab="existing">1. 选已有真题</button>
          <button type="button" class="kf-tab ${state.tab === "card" ? "active" : ""}" data-kf-tab="card">2. 新增知识卡片</button>
          <button type="button" class="kf-tab ${state.tab === "rank" ? "active" : ""}" data-kf-tab="rank">考频排行 (${kf2026State.totalItems})</button>
          <button type="button" class="kf-tab ${state.tab === "commits" ? "active" : ""}" data-kf-tab="commits">提交记录 (${kf2026State.commitCount})</button>
        </div>
        ${lockBannerHtml}
      </div>
    `;

    const buildCaptchaPanelHtml = (prefix) =>
      needCap
        ? `
          <div class="kf-captcha-box-panel">
            <div style="font-size:12px;color:var(--text-secondary);margin-bottom:6px;">首次导入需完成一次图形人机验证（通过后 30 天免输）</div>
            <div class="captcha-box">
              <img id="${prefix}CaptchaImg" class="captcha-img" alt="图形验证码" title="点击刷新" />
              <button type="button" class="btn btn-sm captcha-refresh-btn" id="${prefix}CaptchaRefresh" title="换一张">↻</button>
              <input type="text" class="sync-input code-box" id="${prefix}CaptchaInput" placeholder="4位验证码" maxlength="4" autocomplete="off" />
            </div>
            <div class="sync-err hidden" id="${prefix}CaptchaErr"></div>
          </div>
        `
        : "";

    let bodyHtml = "";

    if (state.tab === "existing") {
      const visibleTags =
        state.chapterFilter && state.chapterFilter !== "all"
          ? KF2026_CONCEPT_TAGS.filter((t) => t.chapter === state.chapterFilter)
          : KF2026_CONCEPT_TAGS;

      bodyHtml = `
        <div class="kf-workbench">
          <div>
            <div class="card kf-filter-card">
              <div class="kf-filter-grid">
                <input type="search" class="sync-input" id="kfExistSearch" placeholder="搜题干或选项里的关键词（如 亚当斯密、剩余价值，支持空格多词）..." value="${escHtml(state.query)}" />
                <select class="filter-select" id="kfExistScope" title="选择搜索范围">
                  <option value="all" ${state.searchScope === "all" ? "selected" : ""}>题干+选项+解析</option>
                  <option value="options" ${state.searchScope === "options" ? "selected" : ""}>仅搜选项关键词</option>
                  <option value="stem" ${state.searchScope === "stem" ? "selected" : ""}>仅搜题干</option>
                </select>
                <select class="filter-select" id="kfExistSec">
                  <option value="all" ${state.secFilter === "all" ? "selected" : ""}>全部题型</option>
                  <option value="single" ${state.secFilter === "single" ? "selected" : ""}>单选题</option>
                  <option value="multiple" ${state.secFilter === "multiple" ? "selected" : ""}>多选题</option>
                  <option value="judge" ${state.secFilter === "judge" ? "selected" : ""}>判断题</option>
                </select>
                <select class="filter-select" id="kfExistChapter">
                  <option value="all" ${state.chapterFilter === "all" ? "selected" : ""}>全部章节</option>
                  ${CHAPTERS.map((c) => `<option value="${c.key}" ${state.chapterFilter === c.key ? "selected" : ""}>${c.title}</option>`).join("")}
                </select>
              </div>
              <div class="kf-filter-bottom">
                <span id="kfMatchCountText">正在计算...</span>
                <div class="kf-filter-toggles">
                  <label><input type="checkbox" id="kfShowOptsToggle" ${state.showOptions ? "checked" : ""} /> 显示选项预览</label>
                  <label><input type="checkbox" id="kfHideRepToggle" ${state.hideReported ? "checked" : ""} /> 隐藏我已上报</label>
                </div>
              </div>
              <div class="kf-concept-bar" id="kfExistConceptBar">
                <span class="kf-concept-label">考点标签：</span>
                <button type="button" class="kf-concept-chip ${!state.conceptTag ? "active" : ""}" data-kf-concept="">全部考点</button>
                ${visibleTags
                  .map(
                    (t) =>
                      `<button type="button" class="kf-concept-chip ${state.conceptTag === t.key ? "active" : ""}" data-kf-concept="${t.key}">${escHtml(t.label)}</button>`
                  )
                  .join("")}
              </div>
            </div>
            <div id="kfListArea"></div>
          </div>

          <aside class="card kf-side-panel" id="kfSidePanel">
            <div class="kf-side-head">
              <h3>已选题目 (<span id="kfSideCount">${state.selectedIds.size}</span>)</h3>
              <button type="button" class="btn btn-sm" id="kfClearSelBtn" ${state.selectedIds.size ? "" : "disabled"}>清空</button>
            </div>
            <div class="kf-quota-pills" id="kfSideSelBreakdown"></div>
            <div class="kf-side-selected-list" id="kfSideSelList"></div>
            ${buildCaptchaPanelHtml("kfSide")}
            <div class="sync-err hidden" id="kfExistErr"></div>
            <button type="button" class="btn btn-primary" id="kfImportExistBtn" style="width:100%;" ${!openSt.isOpen || !state.selectedIds.size ? "disabled" : ""}>
              ${openSt.isOpen ? `确认导入选中 (${state.selectedIds.size})` : "今日 08:10 开放提交"}
            </button>
          </aside>
        </div>

        <div class="kf-mobile-submit-bar" id="kfMobileBar">
          <div style="font-size:12.5px;color:var(--text-secondary);font-variant-numeric:tabular-nums;" id="kfMobileSelInfo">已选 0 题</div>
          <button type="button" class="btn btn-primary btn-sm" id="kfMobileImportBtn" ${!openSt.isOpen || !state.selectedIds.size ? "disabled" : ""}>
            ${openSt.isOpen ? `确认导入 (${state.selectedIds.size})` : "08:10 开放"}
          </button>
        </div>
      `;
    } else if (state.tab === "card") {
      const visibleCardTags =
        state.cardChapter
          ? KF2026_CONCEPT_TAGS.filter((t) => t.chapter === state.cardChapter)
          : KF2026_CONCEPT_TAGS;

      bodyHtml = `
        <div class="kf-card-workspace">
          <div class="card kf-card-editor-card">
            <div class="kf-card-form">
              <div class="kf-form-row">
                <div class="kf-form-field">
                  <label>原考题题型（计入对应限额）</label>
                  <div class="kf-type-seg">
                    ${[
                      ["single", `单选 (剩${rem.single})`],
                      ["multiple", `多选 (剩${rem.multiple})`],
                      ["judge", `判断 (剩${rem.judge})`],
                    ]
                      .map(
                        ([k, lbl]) =>
                          `<button type="button" class="kf-seg-btn ${state.cardType === k ? "active" : ""}" data-kf-ctype="${k}" ${rem[k] === 0 ? "disabled" : ""}>${lbl}</button>`
                      )
                      .join("")}
                  </div>
                </div>
                <div class="kf-form-field" style="max-width:170px;">
                  <label for="kfCardChapter">所属章节</label>
                  <select class="filter-select" id="kfCardChapter" style="width:100%;">
                    <option value="">未分类</option>
                    ${CHAPTERS.map((c) => `<option value="${c.key}" ${state.cardChapter === c.key ? "selected" : ""}>${c.title} ${c.sub}</option>`).join("")}
                  </select>
                </div>
              </div>

              <div class="kf-form-field">
                <label>快速选择考点标签（点击自动填入考点标题与章节）</label>
                <div class="kf-concept-bar" style="margin-top:0;padding-top:0;border-top:none;">
                  ${visibleCardTags
                    .map(
                      (t) =>
                        `<button type="button" class="kf-concept-chip ${state.cardConceptTag === t.key ? "active" : ""}" data-kf-card-tag="${t.key}">${escHtml(t.label)}</button>`
                    )
                    .join("")}
                </div>
              </div>

              <div class="kf-form-field">
                <label for="kfCardTitle">考点标题（选填，留空自动截取题干）</label>
                <input type="text" class="sync-input" id="kfCardTitle" maxlength="80" placeholder="例如：实践与认识 · 真理的检验标准" value="${escHtml(state.cardTitle)}" />
              </div>

              <div class="kf-form-field">
                <label for="kfCardStem">题目回忆 / 考点提问（必填，4–400字）</label>
                <textarea class="kf-textarea" id="kfCardStem" rows="3" maxlength="400" placeholder="输入考到的题干关键词或核心问题...">${escHtml(state.cardStem)}</textarea>
              </div>

              <div class="kf-form-field">
                <label for="kfCardAns">核心结论 / 正确答案（必填，2–800字）</label>
                <textarea class="kf-textarea" id="kfCardAns" rows="3" maxlength="800" placeholder="输入正确选项或核心结论要点...">${escHtml(state.cardAnswer)}</textarea>
              </div>

              <div class="kf-form-field">
                <label for="kfCardExp">补充解析或干扰项记忆（选填）</label>
                <textarea class="kf-textarea" id="kfCardExp" rows="2" maxlength="800" placeholder="可记录易混干扰项、教材页码或记忆口诀...">${escHtml(state.cardExplain)}</textarea>
              </div>

              ${buildCaptchaPanelHtml("kfCard")}
              <div class="sync-err hidden" id="kfCardErr"></div>
              <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px;">
                <button type="button" class="btn btn-primary" id="kfCreateCardBtn" ${openSt.isOpen ? "" : "disabled"}>
                  ${openSt.isOpen ? "保存知识卡片并加入专题" : "今日 08:10 开放提交"}
                </button>
              </div>
            </div>
          </div>

          <aside class="card kf-card-preview-card">
            <div style="font-size:13.5px;font-weight:700;margin-bottom:10px;">知识卡片实时预览</div>
            <div class="kf-preview-box" id="kfLivePreview"></div>
            <div id="kfSimWrap"></div>
          </aside>
        </div>
      `;
    } else if (state.tab === "rank") {
      const rankTokens = state.rankQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const allKf = getKf2026Questions(null).filter((q) => {
        if (state.rankFilter === "card" && !q.isKf2026) return false;
        if (state.rankFilter !== "all" && state.rankFilter !== "card" && getQuestionQuotaSec(q) !== state.rankFilter) return false;
        if (rankTokens.length) {
          const hay = ((q.cardTitle || "") + " " + (q.stem || "") + " " + (q.chapter || "")).toLowerCase();
          return rankTokens.every((t) => hay.includes(t));
        }
        return true;
      });
      const rankRows = allKf.length
        ? allKf
            .map((q) => {
              const freq = getKf2026Freq(q.id);
              const qsec = getQuestionQuotaSec(q);
              const already = myVotedSet.has(q.id);
              const secM = SECTION_META[q.section];
              const badgeText = q.isKf2026 ? `${getQuotaSecLabel(qsec)}·卡片` : getQuotaSecLabel(qsec);
              return `
                <div class="kf-rank-row">
                  <span class="kf-freq-badge">×${freq}</span>
                  <div class="kf-rank-main">
                    <div class="kf-pick-tags">
                      <span class="tag ${secM.tagClass}">${badgeText}</span>
                      ${q.chapter ? `<span class="tag tag-neutral">${escHtml(q.chapter)}</span>` : ""}
                      ${already ? `<span class="tag tag-judge">已上报</span>` : ""}
                    </div>
                    <div class="kf-pick-stem">${escHtml(q.cardTitle ? `${q.cardTitle} — ${q.stem}` : q.stem)}</div>
                    ${q.isKf2026 && q.answerText ? `<div style="margin-top:6px;font-size:13px;color:var(--text-secondary);">核心结论：${escHtml(q.answerText)}</div>` : ""}
                  </div>
                  <div class="kf-rank-actions">
                    <button type="button" class="btn btn-sm" data-kf-rank-prac="${q.id}">练习</button>
                    <button type="button" class="btn btn-sm ${already ? "" : "btn-soft"}" data-kf-up="${q.id}" ${already || !openSt.isOpen ? "disabled" : ""}>
                      ${already ? "已报" : openSt.isOpen ? "+1 考到" : "08:10 开放"}
                    </button>
                  </div>
                </div>
              `;
            })
            .join("")
        : `<div class="kf-empty-hint" style="padding:26px;text-align:center;">暂无已导入记录。08:10 开放后可从前两个标签页录入你考到的题目。</div>`;

      bodyHtml = `
        <div class="card kf-rank-toolbar">
          <div class="kf-rank-filters">
            ${[
              ["all", "全部"],
              ["single", "单选"],
              ["multiple", "多选"],
              ["judge", "判断"],
              ["card", "仅知识卡片"],
            ]
              .map(
                ([k, lbl]) =>
                  `<button type="button" class="type-chip ${state.rankFilter === k ? "active" : ""}" data-kf-rfilter="${k}">${lbl}</button>`
              )
              .join("")}
          </div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <input type="search" class="sync-input" id="kfRankSearch" placeholder="搜索已导入真题..." value="${escHtml(state.rankQuery)}" style="max-width:220px;" />
            <button type="button" class="btn btn-primary btn-sm" id="kfRankPracticeBtn" ${allKf.length ? "" : "disabled"}>按考频练习 (${allKf.length})</button>
          </div>
        </div>
        ${buildCaptchaPanelHtml("kfRank")}
        <div class="sync-err hidden" id="kfRankErr" style="margin-bottom:10px;"></div>
        <div class="kf-full-list">${rankRows}</div>
      `;
    } else {
      // Tab 4: Git-style Commit History & Admin Revert/Reset
      const adminKey = sessionStorage.getItem("mayuan_kf_admin_key") || "";
      const isAdmin = Boolean(adminKey);
      const commits = kf2026State.commits || [];
      const actionLabelMap = {
        import_existing: { text: "导入已有", cls: "tag-single" },
        create_card: { text: "新增卡片", cls: "tag-short" },
        upvote: { text: "考频+1", cls: "tag-kf" },
        revert_commit: { text: "撤销提交", cls: "tag-warning" },
        reset_to_rev: { text: "版本回滚", cls: "tag-danger" },
        purge_actor: { text: "清理封禁", cls: "tag-danger" },
      };

      const rowsHtml = commits.length
        ? commits
            .map((c) => {
              const am = actionLabelMap[c.action] || { text: c.action, cls: "tag-neutral" };
              const isUserCommit = ["import_existing", "create_card", "upvote"].includes(c.action);
              const dtStr = c.createdAt ? formatSyncTime(c.createdAt) : "";
              const adminBtns = isAdmin
                ? `
                  <div class="kf-commit-actions">
                    ${
                      isUserCommit && !c.reverted
                        ? `<button type="button" class="btn btn-sm btn-danger-outline" data-kf-revert="${c.rev}" title="仅撤销这一笔提交，不影响后续正常提交">撤销此笔</button>`
                        : ""
                    }
                    <button type="button" class="btn btn-sm" data-kf-reset="${c.rev}" title="将整个2026开发区题库恢复到此次提交后的状态">回滚到此版</button>
                    ${
                      isUserCommit && c.actorId && c.actorId !== "admin"
                        ? `<button type="button" class="btn btn-sm btn-danger-outline" data-kf-purge="${escHtml(c.actorId)}" title="一键撤销此人的全部提交并封禁">清理此人</button>`
                        : ""
                    }
                  </div>
                `
                : "";
              return `
                <div class="kf-commit-row ${c.reverted ? "reverted" : ""}">
                  <div class="kf-commit-left">
                    <span class="kf-commit-hash">#${c.rev} · ${escHtml(c.hash)}</span>
                  </div>
                  <div class="kf-commit-main">
                    <div class="kf-pick-tags">
                      <span class="tag ${am.cls}">${am.text}</span>
                      ${c.reverted ? `<span class="tag tag-neutral">已撤销</span>` : ""}
                      <span class="tag tag-neutral">提交者 ${escHtml(c.actorShort)}${c.ipShort ? ` / ${escHtml(c.ipShort)}` : ""}</span>
                      <span style="font-size:12px;color:var(--text-muted);">${escHtml(dtStr)}</span>
                    </div>
                    <div class="kf-commit-summary">${escHtml(c.summary)}</div>
                  </div>
                  ${adminBtns}
                </div>
              `;
            })
            .join("")
        : `<div class="kf-empty-hint" style="padding:26px;text-align:center;">${STATS_API_BASE ? "暂无提交记录。每次真题导入都会生成一条可追溯、可回退的快照记录。" : "离线模式暂不记录云端版本日志，请在在线站点查看。"}</div>`;

      bodyHtml = `
        <div class="card kf-rank-toolbar">
          <div style="font-size:13px;color:var(--text-secondary);">
            共 <strong>${kf2026State.commitCount}</strong> 条版本快照（支持单笔精准撤销 revert 与整库版本回滚 reset${kf2026State.bannedCount ? ` · 已拦截封禁 ${kf2026State.bannedCount} 项` : ""}）
          </div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <button type="button" class="btn btn-sm" id="kfRefreshCommitsBtn">↻ 刷新记录</button>
            ${
              !isAdmin
                ? `<div style="display:flex;gap:6px;align-items:center;">
                     <input type="password" class="sync-input" id="kfAdminKeyInput" placeholder="输入管理口令解锁回退" style="max-width:170px;height:32px;font-size:12.5px;" />
                     <button type="button" class="btn btn-primary btn-sm" id="kfAdminUnlockBtn">解锁管理</button>
                   </div>`
                : `<button type="button" class="btn btn-sm btn-danger-outline" id="kfResetZeroBtn">回滚到初始空库 (#0)</button>
                   <button type="button" class="btn btn-sm" id="kfExportCommitsBtn">导出日志 JSON</button>
                   <button type="button" class="btn btn-sm" id="kfAdminLockBtn">退出管理</button>`
            }
          </div>
        </div>
        <div class="sync-err hidden" id="kfCommitsErr" style="margin-bottom:10px;"></div>
        <div class="kf-full-list">${rowsHtml}</div>
      `;
    }

    container.innerHTML = `${headerHtml}${bodyHtml}`;

    if (!openSt.isOpen) {
      state.countdownTimer = setInterval(() => {
        const cur = getKf2026OpenStatus();
        const el = document.getElementById("kfCountdownText");
        if (cur.isOpen) {
          clearInterval(state.countdownTimer);
          state.countdownTimer = null;
          showToast("2026 开发区真题导入已正式开放");
          renderKf2026View();
        } else if (el) {
          el.textContent = formatCountdown(cur.remSec);
        }
      }, 1000);
    }

    const backBtn = document.getElementById("kfBackHomeBtn");
    if (backBtn) backBtn.addEventListener("click", () => switchView("home"));
    container.querySelectorAll("[data-kf-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.tab = btn.dataset.kfTab;
        renderKf2026View();
        if (state.tab === "commits") fetchKf2026Commits(true);
      });
    });

    const setupCaptcha = (prefix) => {
      if (!needCap) return { read: () => ({ ok: true, token: "", code: "" }), refresh: () => {} };
      const refresh = () =>
        loadSyncCaptcha(`${prefix}CaptchaImg`, `${prefix}CaptchaInput`, state.captcha, document.getElementById(`${prefix}CaptchaErr`));
      refresh();
      const img = document.getElementById(`${prefix}CaptchaImg`);
      const ref = document.getElementById(`${prefix}CaptchaRefresh`);
      if (img) img.addEventListener("click", refresh);
      if (ref) ref.addEventListener("click", refresh);
      const read = () => {
        const errEl = document.getElementById(`${prefix}CaptchaErr`);
        const inp = document.getElementById(`${prefix}CaptchaInput`);
        const code = ((inp && inp.value) || "").trim().toUpperCase();
        if (errEl) errEl.classList.add("hidden");
        if (!state.captcha.token || code.length !== 4) {
          if (errEl) {
            errEl.textContent = "请先输入 4 位图形人机验证码";
            errEl.classList.remove("hidden");
          }
          if (inp) inp.focus();
          return { ok: false, token: "", code: "" };
        }
        return { ok: true, token: state.captcha.token, code };
      };
      return { read, refresh };
    };

    const handleUpvoteItem = async (itemId, errEl, capCtrl) => {
      if (!getKf2026OpenStatus().isOpen) {
        showToast("2026 开发区真题导入将于今日 08:10 开放");
        return;
      }
      if (errEl) errEl.classList.add("hidden");
      if (!STATS_API_BASE) {
        const loc = store.localKf2026 || { existing: {}, cards: [], myVotes: {} };
        if (loc.myVotes[itemId]) {
          showToast("你已上报过该题");
          return;
        }
        const q = QUESTION_MAP.get(itemId);
        const qsec = getQuestionQuotaSec(q);
        if (rem[qsec] <= 0) {
          if (errEl) {
            errEl.textContent = `每人${getQuotaSecLabel(qsec)}最多上报 ${lim[qsec]} 题（已满）`;
            errEl.classList.remove("hidden");
          }
          return;
        }
        loc.myVotes[itemId] = qsec;
        if (q && q.isKf2026) {
          const c = (loc.cards || []).find((x) => x.id === itemId);
          if (c) {
            c.freq = (c.freq || 1) + 1;
            c.lastAt = Math.floor(Date.now() / 1000);
          }
        } else {
          loc.existing[itemId] = {
            freq: ((loc.existing[itemId] && loc.existing[itemId].freq) || 0) + 1,
            lastAt: Math.floor(Date.now() / 1000),
          };
        }
        store.localKf2026 = loc;
        saveState();
        loadLocalOfflineKf2026();
        showToast("已累加考频 +1");
        renderKf2026View();
        return;
      }
      const cap = capCtrl.read();
      if (!cap.ok) return;
      try {
        const resp = await fetch(`${STATS_API_BASE}/kf2026/upvote`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: itemId,
            kfToken: store.kfToken || "",
            captchaToken: cap.token,
            captchaCode: cap.code,
          }),
        });
        const res = await resp.json();
        if (res.kfToken) {
          store.kfToken = res.kfToken;
          saveState();
        }
        if (!resp.ok || !res.ok) {
          if (res.needCaptcha) {
            store.kfToken = "";
            saveState();
            if (!needCap) {
              renderKf2026View();
              return;
            }
            capCtrl.refresh();
          }
          if (errEl) {
            errEl.textContent = res.error || "操作失败";
            errEl.classList.remove("hidden");
          }
          return;
        }
        if (res.summary) applyKf2026Summary(res.summary, res.myQuota);
        showToast(res.incremented ? "已累加考频 +1" : "你已上报过该题");
        renderKf2026View();
      } catch {
        if (errEl) {
          errEl.textContent = "网络异常，请稍后再试";
          errEl.classList.remove("hidden");
        }
      }
    };

    if (state.tab === "existing") {
      const capCtrl = setupCaptcha("kfSide");

      const refreshSideCart = () => {
        const selCounts = countSelectedBySec();
        const cntEl = document.getElementById("kfSideCount");
        if (cntEl) cntEl.textContent = String(state.selectedIds.size);
        const brEl = document.getElementById("kfSideSelBreakdown");
        if (brEl) {
          brEl.innerHTML = `
            <span class="kf-qpill">已选单选 ${selCounts.single}/${rem.single}</span>
            <span class="kf-qpill">多选 ${selCounts.multiple}/${rem.multiple}</span>
            <span class="kf-qpill">判断 ${selCounts.judge}/${rem.judge}</span>
          `;
        }
        const listEl = document.getElementById("kfSideSelList");
        if (listEl) {
          if (!state.selectedIds.size) {
            listEl.innerHTML = `<div style="font-size:12.5px;color:var(--text-muted);padding:10px 0;">点击左侧题目卡片即可勾选加入清单。</div>`;
          } else {
            listEl.innerHTML = Array.from(state.selectedIds)
              .map((id) => {
                const q = QUESTION_MAP.get(id);
                if (!q) return "";
                const qsec = getQuestionQuotaSec(q);
                return `
                  <div class="kf-side-item">
                    <span class="tag ${SECTION_META[q.section].tagClass}" style="flex-shrink:0;">${getQuotaSecLabel(qsec).slice(0, 2)}</span>
                    <span class="kf-side-item-stem">${escHtml(q.stem)}</span>
                    <button type="button" class="kf-side-remove" data-kf-unpick="${id}" title="移除">✕</button>
                  </div>
                `;
              })
              .join("");
            listEl.querySelectorAll("[data-kf-unpick]").forEach((b) => {
              b.addEventListener("click", () => {
                state.selectedIds.delete(b.dataset.kfUnpick);
                refreshExistList();
                refreshSideCart();
              });
            });
          }
        }
        const isOpenNow = getKf2026OpenStatus().isOpen;
        const clrBtn = document.getElementById("kfClearSelBtn");
        if (clrBtn) clrBtn.disabled = !state.selectedIds.size;
        const impBtn = document.getElementById("kfImportExistBtn");
        if (impBtn) {
          impBtn.disabled = !isOpenNow || !state.selectedIds.size;
          impBtn.textContent = isOpenNow ? `确认导入选中 (${state.selectedIds.size})` : "今日 08:10 开放提交";
        }
        const mobInfo = document.getElementById("kfMobileSelInfo");
        if (mobInfo) {
          mobInfo.textContent = `已选 ${state.selectedIds.size} 题（单${selCounts.single} 多${selCounts.multiple} 判${selCounts.judge}）`;
        }
        const mobBtn = document.getElementById("kfMobileImportBtn");
        if (mobBtn) {
          mobBtn.disabled = !isOpenNow || !state.selectedIds.size;
          mobBtn.textContent = isOpenNow ? `确认导入 (${state.selectedIds.size})` : "08:10 开放";
        }
      };

      const normSearchStr = (s) =>
        String(s || "")
          .toLowerCase()
          .replace(/[·•\s，。？！、；：“”‘’（）()\[\]【】,.?!:;\-_'"`]/g, "");

      const refreshExistList = () => {
        const listArea = document.getElementById("kfListArea");
        const countText = document.getElementById("kfMatchCountText");
        if (!listArea) return;
        const rawTokens = state.query.trim().split(/[\s，,、]+/).filter(Boolean);
        const normTokens = rawTokens.map(normSearchStr).filter(Boolean);
        const scope = state.searchScope || "all";

        const scoredMatches = [];
        for (const q of QUESTIONS) {
          const qsec = getQuestionQuotaSec(q);
          if (state.secFilter !== "all" && qsec !== state.secFilter) continue;
          if (state.chapterFilter !== "all" && q.chapter !== state.chapterFilter) continue;
          if (state.hideReported && myVotedSet.has(q.id)) continue;
          if (state.conceptTag && !matchQuestionConceptTag(q, state.conceptTag)) continue;

          if (!normTokens.length) {
            scoredMatches.push({ q, score: 0, hitOpt: false, hitStem: false });
            continue;
          }

          const stemNorm = normSearchStr((q.stem || "") + " " + (q.cardTitle || ""));
          const optsNorm = normSearchStr(q.options ? q.options.map((o) => o.text).join(" ") : "");
          const extraNorm = normSearchStr(
            [q.answerText || "", Array.isArray(q.keyPoints) ? q.keyPoints.join(" ") : "", q.explanation || "", q.chapter || "", `#${q.number}`].join(" ")
          );

          if (scope === "options") {
            if (!optsNorm || !normTokens.every((t) => optsNorm.includes(t))) continue;
            scoredMatches.push({ q, score: 120, hitOpt: true, hitStem: false });
          } else if (scope === "stem") {
            if (!normTokens.every((t) => stemNorm.includes(t))) continue;
            scoredMatches.push({ q, score: 120, hitOpt: false, hitStem: true });
          } else {
            const combined = stemNorm + " " + optsNorm + " " + extraNorm;
            if (!normTokens.every((t) => combined.includes(t))) continue;
            const hitOpt = Boolean(optsNorm) && normTokens.some((t) => optsNorm.includes(t));
            const allInOpt = Boolean(optsNorm) && normTokens.every((t) => optsNorm.includes(t));
            const hitStem = normTokens.some((t) => stemNorm.includes(t));
            const allInStem = normTokens.every((t) => stemNorm.includes(t));
            let score = 10;
            if (allInStem) score += 100;
            else if (hitStem) score += 50;
            if (allInOpt) score += 95;
            else if (hitOpt) score += 55;
            scoredMatches.push({ q, score, hitOpt, hitStem });
          }
        }

        if (normTokens.length) {
          scoredMatches.sort((a, b) => b.score - a.score);
        }

        const shown = scoredMatches.slice(0, state.limit);
        if (countText) {
          countText.textContent = `匹配 ${scoredMatches.length} 题（已展示 ${shown.length} 题）`;
        }
        if (!shown.length) {
          listArea.innerHTML = `
            <div class="card empty-state" style="padding:36px 20px;">
              <h3>未找到匹配的题库题目</h3>
              <p>可以换个考点标签或关键词试试，或切换到「2. 新增知识卡片」直接录入新题。</p>
            </div>
          `;
          return;
        }

        const qStr = rawTokens.join(" ");
        listArea.innerHTML = `
          <div class="kf-full-list">
            ${shown
              .map(({ q, hitOpt }) => {
                const qsec = getQuestionQuotaSec(q);
                const already = myVotedSet.has(q.id);
                const checked = state.selectedIds.has(q.id);
                const freq = getKf2026Freq(q.id);
                const secM = SECTION_META[q.section];
                const shouldShowOpts = state.showOptions || hitOpt;
                const optsHtml =
                  shouldShowOpts && q.options && q.options.length
                    ? `<div class="kf-pick-opts">${q.options
                        .map((o) => {
                          const optNorm = normSearchStr(o.text);
                          const isOptMatch = normTokens.length > 0 && normTokens.some((t) => optNorm.includes(t));
                          return `<div class="kf-pick-opt ${q.answers && q.answers.includes(o.key) ? "is-ans" : ""} ${isOptMatch ? "is-match" : ""}">${o.key}. ${highlightText(o.text, qStr)}</div>`;
                        })
                        .join("")}</div>`
                    : shouldShowOpts && q.section === "judge"
                    ? `<div class="kf-pick-opts"><div class="kf-pick-opt is-ans">参考答案：${q.answer ? "正确 ✓" : "错误 ✕"}</div></div>`
                    : "";
                return `
                  <label class="kf-pick-card ${checked ? "selected" : ""} ${already ? "disabled" : ""}">
                    <input type="checkbox" data-kf-pick="${q.id}" ${checked ? "checked" : ""} ${already ? "disabled" : ""} />
                    <div class="kf-pick-main">
                      <div class="kf-pick-tags">
                        <span class="tag ${secM.tagClass}">${getQuotaSecLabel(qsec)}</span>
                        <span class="tag tag-neutral">#${q.number}</span>
                        ${q.chapter ? `<span class="tag tag-neutral">${escHtml(q.chapter)}</span>` : ""}
                        ${hitOpt ? `<span class="tag tag-kf">命中选项</span>` : ""}
                        ${freq > 0 ? `<span class="tag tag-kf">开发区考频 ×${freq}</span>` : ""}
                        ${already ? `<span class="tag tag-judge">我已上报</span>` : ""}
                      </div>
                      <div class="kf-pick-stem">${highlightText(q.stem, qStr)}</div>
                      ${optsHtml}
                    </div>
                  </label>
                `;
              })
              .join("")}
          </div>
          ${
            scoredMatches.length > shown.length
              ? `<div style="text-align:center;margin-top:14px;"><button type="button" class="btn" id="kfLoadMoreBtn">加载更多（剩余 ${scoredMatches.length - shown.length} 题）</button></div>`
              : ""
          }
        `;

        listArea.querySelectorAll("[data-kf-pick]").forEach((cb) => {
          cb.addEventListener("change", () => {
            const qid = cb.dataset.kfPick;
            const errEl = document.getElementById("kfExistErr");
            if (errEl) errEl.classList.add("hidden");
            if (cb.checked) {
              const q = QUESTION_MAP.get(qid);
              const qsec = getQuestionQuotaSec(q);
              const curSel = countSelectedBySec();
              if (curSel[qsec] + 1 > rem[qsec]) {
                cb.checked = false;
                if (errEl) {
                  errEl.textContent = `每人${getQuotaSecLabel(qsec)}最多上报 ${lim[qsec]} 题（当前剩余 ${rem[qsec]} 题）`;
                  errEl.classList.remove("hidden");
                }
                showToast(`每人${getQuotaSecLabel(qsec)}最多上报 ${lim[qsec]} 题`);
                return;
              }
              state.selectedIds.add(qid);
              cb.closest(".kf-pick-card").classList.add("selected");
            } else {
              state.selectedIds.delete(qid);
              cb.closest(".kf-pick-card").classList.remove("selected");
            }
            refreshSideCart();
          });
        });

        const moreBtn = document.getElementById("kfLoadMoreBtn");
        if (moreBtn) {
          moreBtn.addEventListener("click", () => {
            state.limit += 40;
            refreshExistList();
          });
        }
      };

      refreshExistList();
      refreshSideCart();

      const searchEl = document.getElementById("kfExistSearch");
      if (searchEl) {
        searchEl.addEventListener("input", () => {
          state.query = searchEl.value;
          state.limit = 40;
          refreshExistList();
        });
      }
      const scopeEl = document.getElementById("kfExistScope");
      if (scopeEl) {
        scopeEl.addEventListener("change", () => {
          state.searchScope = scopeEl.value;
          state.limit = 40;
          refreshExistList();
        });
      }
      const secEl = document.getElementById("kfExistSec");
      if (secEl) {
        secEl.addEventListener("change", () => {
          state.secFilter = secEl.value;
          state.limit = 40;
          refreshExistList();
        });
      }
      const chEl = document.getElementById("kfExistChapter");
      if (chEl) {
        chEl.addEventListener("change", () => {
          state.chapterFilter = chEl.value;
          if (state.conceptTag) {
            const curTag = KF2026_CONCEPT_TAGS.find((t) => t.key === state.conceptTag);
            if (curTag && state.chapterFilter !== "all" && curTag.chapter !== state.chapterFilter) {
              state.conceptTag = "";
            }
          }
          state.limit = 40;
          renderKf2026View();
        });
      }
      const optTog = document.getElementById("kfShowOptsToggle");
      if (optTog) {
        optTog.addEventListener("change", () => {
          state.showOptions = optTog.checked;
          refreshExistList();
        });
      }
      const hideTog = document.getElementById("kfHideRepToggle");
      if (hideTog) {
        hideTog.addEventListener("change", () => {
          state.hideReported = hideTog.checked;
          state.limit = 40;
          refreshExistList();
        });
      }
      container.querySelectorAll("[data-kf-concept]").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.conceptTag = btn.dataset.kfConcept;
          state.limit = 40;
          container.querySelectorAll("[data-kf-concept]").forEach((b) => b.classList.toggle("active", b === btn));
          refreshExistList();
        });
      });

      const clrBtn = document.getElementById("kfClearSelBtn");
      if (clrBtn) {
        clrBtn.addEventListener("click", () => {
          state.selectedIds.clear();
          refreshExistList();
          refreshSideCart();
        });
      }

      const submitSelected = async () => {
        if (!getKf2026OpenStatus().isOpen) {
          showToast("2026 开发区真题导入将于今日 08:10 开放");
          return;
        }
        const errEl = document.getElementById("kfExistErr");
        if (errEl) errEl.classList.add("hidden");
        const ids = Array.from(state.selectedIds);
        if (!ids.length) return;
        if (!STATS_API_BASE) {
          const loc = store.localKf2026 || { existing: {}, cards: [], myVotes: {} };
          const nowTs = Math.floor(Date.now() / 1000);
          let added = 0;
          for (const qid of ids) {
            if (loc.myVotes[qid]) continue;
            const q = QUESTION_MAP.get(qid);
            const qsec = getQuestionQuotaSec(q);
            loc.myVotes[qid] = qsec;
            loc.existing[qid] = {
              freq: ((loc.existing[qid] && loc.existing[qid].freq) || 0) + 1,
              lastAt: nowTs,
            };
            added += 1;
          }
          store.localKf2026 = loc;
          saveState();
          loadLocalOfflineKf2026();
          state.selectedIds.clear();
          showToast(`已导入 ${added} 道题到 2026 开发区真题`);
          renderKf2026View();
          return;
        }
        const cap = capCtrl.read();
        if (!cap.ok) {
          const sideEl = document.getElementById("kfSidePanel");
          if (sideEl && window.innerWidth <= 680) sideEl.scrollIntoView({ behavior: "smooth", block: "center" });
          return;
        }
        const impBtn = document.getElementById("kfImportExistBtn");
        if (impBtn) impBtn.disabled = true;
        try {
          const resp = await fetch(`${STATS_API_BASE}/kf2026/import-existing`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ids,
              kfToken: store.kfToken || "",
              captchaToken: cap.token,
              captchaCode: cap.code,
            }),
          });
          const res = await resp.json();
          if (res.kfToken) {
            store.kfToken = res.kfToken;
            saveState();
          }
          if (!resp.ok || !res.ok) {
            if (res.needCaptcha) {
              store.kfToken = "";
              saveState();
              if (!needCap) {
                renderKf2026View();
                return;
              }
              capCtrl.refresh();
            }
            if (errEl) {
              errEl.textContent = res.error || "导入失败";
              errEl.classList.remove("hidden");
            }
            if (impBtn) impBtn.disabled = false;
            return;
          }
          if (res.summary) applyKf2026Summary(res.summary, res.myQuota);
          state.selectedIds.clear();
          showToast(`已导入 ${res.imported} 道题并更新考频`);
          renderKf2026View();
        } catch {
          if (errEl) {
            errEl.textContent = "网络异常，请稍后再试";
            errEl.classList.remove("hidden");
          }
          if (impBtn) impBtn.disabled = false;
        }
      };

      const impBtn = document.getElementById("kfImportExistBtn");
      if (impBtn) impBtn.addEventListener("click", submitSelected);
      const mobImpBtn = document.getElementById("kfMobileImportBtn");
      if (mobImpBtn) mobImpBtn.addEventListener("click", submitSelected);
    } else if (state.tab === "card") {
      const capCtrl = setupCaptcha("kfCard");

      const updatePreviewAndSim = () => {
        const prev = document.getElementById("kfLivePreview");
        if (prev) {
          const titleDisp = state.cardTitle.trim() || (state.cardStem.trim() ? state.cardStem.trim().slice(0, 24) : "考点标题预览");
          const stemDisp = state.cardStem.trim() || "在左侧填写题目回忆或考点提问...";
          const ansDisp = state.cardAnswer.trim() || "核心结论 / 正确答案将显示在这里";
          prev.innerHTML = `
            <div class="kf-pick-tags" style="margin-bottom:8px;">
              <span class="tag tag-short">知识卡片</span>
              <span class="tag tag-kf">原题型：${getQuotaSecLabel(state.cardType)}</span>
              ${state.cardChapter ? `<span class="tag tag-neutral">${escHtml(state.cardChapter)}</span>` : ""}
            </div>
            <div style="font-size:15.5px;font-weight:700;color:var(--primary);margin-bottom:6px;">${escHtml(titleDisp)}</div>
            <div style="font-size:14px;line-height:1.6;margin-bottom:10px;">${escHtml(stemDisp)}</div>
            <div style="padding:10px 12px;background:var(--surface);border:1px solid var(--border);border-radius:6px;font-size:13.5px;line-height:1.6;">
              <div style="font-size:11.5px;font-weight:700;color:var(--success);margin-bottom:4px;">核心结论</div>
              <div>${escHtml(ansDisp)}</div>
              ${state.cardExplain.trim() ? `<div style="margin-top:6px;padding-top:6px;border-top:1px dashed var(--border);font-size:12.5px;color:var(--text-secondary);">${escHtml(state.cardExplain.trim())}</div>` : ""}
            </div>
          `;
        }
        const simWrap = document.getElementById("kfSimWrap");
        if (simWrap) {
          const queryText = state.cardStem.trim() || state.cardTitle.trim();
          const sims = findSimilarKfQuestions(queryText, 4);
          if (!sims.length) {
            simWrap.innerHTML = "";
          } else {
            const isOpenNow = getKf2026OpenStatus().isOpen;
            simWrap.innerHTML = `
              <div class="kf-sim-box">
                <div style="font-size:12px;font-weight:600;color:var(--warning);margin-bottom:6px;">检测到题库已有相似题目，可直接 +1 累加考频（避免重复建卡）：</div>
                ${sims
                  .map(
                    (sq) => `
                    <div class="kf-sim-row">
                      <span class="kf-sim-stem">${escHtml(sq.stem)}</span>
                      <button type="button" class="btn btn-sm" data-kf-quick-up="${sq.id}" ${myVotedSet.has(sq.id) || !isOpenNow ? "disabled" : ""}>${myVotedSet.has(sq.id) ? "已报" : isOpenNow ? "+1 考到" : "08:10"}</button>
                    </div>`
                  )
                  .join("")}
              </div>
            `;
            simWrap.querySelectorAll("[data-kf-quick-up]").forEach((qb) => {
              qb.addEventListener("click", () => handleUpvoteItem(qb.dataset.kfQuickUp, document.getElementById("kfCardErr"), capCtrl));
            });
          }
        }
      };

      updatePreviewAndSim();

      container.querySelectorAll("[data-kf-ctype]").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.cardType = btn.dataset.kfCtype;
          container.querySelectorAll("[data-kf-ctype]").forEach((b) => b.classList.toggle("active", b === btn));
          updatePreviewAndSim();
        });
      });
      const chEl = document.getElementById("kfCardChapter");
      if (chEl) {
        chEl.addEventListener("change", () => {
          state.cardChapter = chEl.value;
          renderKf2026View();
        });
      }
      container.querySelectorAll("[data-kf-card-tag]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const key = btn.dataset.kfCardTag;
          const tagObj = KF2026_CONCEPT_TAGS.find((t) => t.key === key);
          if (!tagObj) return;
          if (state.cardConceptTag === key) {
            state.cardConceptTag = "";
          } else {
            state.cardConceptTag = key;
            state.cardTitle = tagObj.label;
            if (!state.cardChapter) state.cardChapter = tagObj.chapter;
          }
          renderKf2026View();
        });
      });

      const tEl = document.getElementById("kfCardTitle");
      if (tEl) tEl.addEventListener("input", () => { state.cardTitle = tEl.value; updatePreviewAndSim(); });
      const sEl = document.getElementById("kfCardStem");
      if (sEl) sEl.addEventListener("input", () => { state.cardStem = sEl.value; updatePreviewAndSim(); });
      const aEl = document.getElementById("kfCardAns");
      if (aEl) aEl.addEventListener("input", () => { state.cardAnswer = aEl.value; updatePreviewAndSim(); });
      const eEl = document.getElementById("kfCardExp");
      if (eEl) eEl.addEventListener("input", () => { state.cardExplain = eEl.value; updatePreviewAndSim(); });

      const createBtn = document.getElementById("kfCreateCardBtn");
      if (createBtn) {
        createBtn.addEventListener("click", async () => {
          if (!getKf2026OpenStatus().isOpen) {
            showToast("2026 开发区真题导入将于今日 08:10 开放");
            return;
          }
          const errEl = document.getElementById("kfCardErr");
          errEl.classList.add("hidden");
          const stem = state.cardStem.trim();
          const ans = state.cardAnswer.trim();
          if (stem.length < 4) {
            errEl.textContent = "题目回忆 / 考点提问至少需要 4 个字";
            errEl.classList.remove("hidden");
            return;
          }
          if (ans.length < 2) {
            errEl.textContent = "请填写核心结论或参考答案";
            errEl.classList.remove("hidden");
            return;
          }
          if (rem[state.cardType] <= 0) {
            errEl.textContent = `每人${getQuotaSecLabel(state.cardType)}最多上报 ${lim[state.cardType]} 题（当前已满）`;
            errEl.classList.remove("hidden");
            return;
          }
          if (!STATS_API_BASE) {
            const loc = store.localKf2026 || { existing: {}, cards: [], myVotes: {} };
            const nowTs = Math.floor(Date.now() / 1000);
            const cid = "kf26-" + Math.random().toString(16).slice(2, 10);
            loc.cards.unshift({
              id: cid,
              cardTitle: state.cardTitle.trim() || stem.slice(0, 24),
              stem,
              answerText: ans,
              explanation: state.cardExplain.trim(),
              chapter: state.cardChapter,
              qType: state.cardType,
              freq: 1,
              createdAt: nowTs,
              lastAt: nowTs,
            });
            loc.myVotes[cid] = state.cardType;
            store.localKf2026 = loc;
            saveState();
            loadLocalOfflineKf2026();
            state.cardConceptTag = "";
            state.cardTitle = "";
            state.cardStem = "";
            state.cardAnswer = "";
            state.cardExplain = "";
            showToast("已保存为知识卡片并加入 2026 开发区真题");
            state.tab = "rank";
            renderKf2026View();
            return;
          }
          const cap = capCtrl.read();
          if (!cap.ok) return;
          createBtn.disabled = true;
          try {
            const resp = await fetch(`${STATS_API_BASE}/kf2026/create-card`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                title: state.cardTitle.trim(),
                stem,
                answerText: ans,
                explanation: state.cardExplain.trim(),
                chapter: state.cardChapter,
                qType: state.cardType,
                kfToken: store.kfToken || "",
                captchaToken: cap.token,
                captchaCode: cap.code,
              }),
            });
            const res = await resp.json();
            if (res.kfToken) {
              store.kfToken = res.kfToken;
              saveState();
            }
            if (!resp.ok || !res.ok) {
              if (res.needCaptcha) {
                store.kfToken = "";
                saveState();
                if (!needCap) {
                  renderKf2026View();
                  return;
                }
                capCtrl.refresh();
              }
              errEl.textContent = res.error || "保存失败";
              errEl.classList.remove("hidden");
              createBtn.disabled = false;
              return;
            }
            if (res.summary) applyKf2026Summary(res.summary, res.myQuota);
            state.cardConceptTag = "";
            state.cardTitle = "";
            state.cardStem = "";
            state.cardAnswer = "";
            state.cardExplain = "";
            showToast(res.merged ? "已匹配到同题卡片并累加考频 +1" : "已新增知识卡片并加入 2026 开发区真题");
            state.tab = "rank";
            renderKf2026View();
          } catch {
            errEl.textContent = "网络异常，请稍后再试";
            errEl.classList.remove("hidden");
            createBtn.disabled = false;
          }
        });
      }
    } else if (state.tab === "rank") {
      const capCtrl = setupCaptcha("kfRank");
      container.querySelectorAll("[data-kf-rfilter]").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.rankFilter = btn.dataset.kfRfilter;
          renderKf2026View();
        });
      });
      const rSearch = document.getElementById("kfRankSearch");
      if (rSearch) {
        rSearch.addEventListener("input", () => {
          const pos = rSearch.selectionStart;
          state.rankQuery = rSearch.value;
          renderKf2026View();
          const next = document.getElementById("kfRankSearch");
          if (next) {
            next.focus();
            if (typeof pos === "number") next.setSelectionRange(pos, pos);
          }
        });
      }
      container.querySelectorAll("[data-kf-up]").forEach((btn) => {
        btn.addEventListener("click", () => handleUpvoteItem(btn.dataset.kfUp, document.getElementById("kfRankErr"), capCtrl));
      });
      container.querySelectorAll("[data-kf-rank-prac]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const qid = btn.dataset.kfRankPrac;
          const allIds = getKf2026Questions(null).map((q) => q.id);
          const idx = Math.max(0, allIds.indexOf(qid));
          startPractice(allIds, { title: "2026 开发区真题（按考频）", mode: "custom", startIndex: idx, reciteMode: false });
        });
      });
      const rpBtn = document.getElementById("kfRankPracticeBtn");
      if (rpBtn) {
        rpBtn.addEventListener("click", () => {
          const list = getKf2026Questions(null).filter((q) => {
            if (state.rankFilter === "card") return Boolean(q.isKf2026);
            if (state.rankFilter !== "all") return getQuestionQuotaSec(q) === state.rankFilter;
            return true;
          });
          if (!list.length) return;
          startPractice(
            list.map((q) => q.id),
            { title: "2026 开发区真题（按考频）", mode: "custom", reciteMode: false }
          );
        });
      }
    } else {
      const errEl = document.getElementById("kfCommitsErr");
      const refBtn = document.getElementById("kfRefreshCommitsBtn");
      if (refBtn) {
        refBtn.addEventListener("click", () => {
          fetchKf2026Commits(false);
          fetchKf2026(true);
          showToast("已刷新提交记录");
        });
      }
      const unlockBtn = document.getElementById("kfAdminUnlockBtn");
      if (unlockBtn) {
        unlockBtn.addEventListener("click", async () => {
          const inp = document.getElementById("kfAdminKeyInput");
          const key = ((inp && inp.value) || "").trim();
          if (errEl) errEl.classList.add("hidden");
          if (!key) {
            if (errEl) {
              errEl.textContent = "请输入管理口令";
              errEl.classList.remove("hidden");
            }
            return;
          }
          try {
            const resp = await fetch(`${STATS_API_BASE}/kf2026/admin/verify`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ adminKey: key }),
            });
            const res = await resp.json();
            if (!resp.ok || !res.ok) {
              if (errEl) {
                errEl.textContent = res.error || "口令校验失败";
                errEl.classList.remove("hidden");
              }
              return;
            }
            sessionStorage.setItem("mayuan_kf_admin_key", key);
            showToast("已解锁管理回退权限");
            renderKf2026View();
          } catch {
            if (errEl) {
              errEl.textContent = "网络异常，无法校验";
              errEl.classList.remove("hidden");
            }
          }
        });
      }
      const lockBtn = document.getElementById("kfAdminLockBtn");
      if (lockBtn) {
        lockBtn.addEventListener("click", () => {
          sessionStorage.removeItem("mayuan_kf_admin_key");
          showToast("已退出管理模式");
          renderKf2026View();
        });
      }
      const expBtn = document.getElementById("kfExportCommitsBtn");
      if (expBtn) {
        expBtn.addEventListener("click", () => {
          const blob = new Blob([JSON.stringify(kf2026State.commits || [], null, 2)], { type: "application/json" });
          const a = document.createElement("a");
          a.href = URL.createObjectURL(blob);
          a.download = `kf2026-commits-${todayStr()}.json`;
          a.click();
          URL.revokeObjectURL(a.href);
        });
      }

      const runAdminAction = async (endpoint, payload, okMsg) => {
        const key = sessionStorage.getItem("mayuan_kf_admin_key") || "";
        if (errEl) errEl.classList.add("hidden");
        try {
          const resp = await fetch(`${STATS_API_BASE}/kf2026/admin/${endpoint}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ adminKey: key, ...payload }),
          });
          const res = await resp.json();
          if (!resp.ok || !res.ok) {
            if (errEl) {
              errEl.textContent = res.error || "操作失败";
              errEl.classList.remove("hidden");
            }
            return;
          }
          if (res.summary) applyKf2026Summary(res.summary);
          await fetchKf2026Commits(true);
          showToast(okMsg);
          renderKf2026View();
        } catch {
          if (errEl) {
            errEl.textContent = "网络异常，请稍后再试";
            errEl.classList.remove("hidden");
          }
        }
      };

      const rst0 = document.getElementById("kfResetZeroBtn");
      if (rst0) {
        rst0.addEventListener("click", () => {
          openModal("确认回滚至初始空库 (#0)？", "<p>此操作会将 2026 开发区真题与考频清空为初始状态（历史版本快照仍保留，可随时再回滚恢复）。</p>", [
            { text: "取消" },
            {
              text: "确认回滚",
              cls: "btn-primary",
              onClick: () => runAdminAction("reset", { rev: 0 }, "已回滚至初始空库 (#0)"),
            },
          ]);
        });
      }

      container.querySelectorAll("[data-kf-revert]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const rev = Number(btn.dataset.kfRevert);
          openModal(`确认撤销提交 #${rev}？`, "<p>仅撤销这一笔提交的新增考频/卡片，不影响后续其他同学的正常提交。</p>", [
            { text: "取消" },
            {
              text: "确认撤销",
              cls: "btn-primary",
              onClick: () => runAdminAction("revert", { rev }, `已精准撤销提交 #${rev}`),
            },
          ]);
        });
      });

      container.querySelectorAll("[data-kf-reset]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const rev = Number(btn.dataset.kfReset);
          openModal(`确认回滚至版本 #${rev}？`, "<p>将整个 2026 开发区真题专题恢复到该次提交完成时的完整快照。</p>", [
            { text: "取消" },
            {
              text: "确认回滚",
              cls: "btn-primary",
              onClick: () => runAdminAction("reset", { rev }, `已整库回滚至版本 #${rev}`),
            },
          ]);
        });
      });

      container.querySelectorAll("[data-kf-purge]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const actorId = btn.dataset.kfPurge;
          openModal(
            `封禁并清理提交者 ${actorId.slice(0, 6)}？`,
            "<p>将一次性撤销该提交者的全部未撤销导入记录，并封禁其设备与 IP 哈希以防继续恶意加题。</p>",
            [
              { text: "取消" },
              {
                text: "确认封禁清理",
                cls: "btn-primary",
                onClick: () => runAdminAction("purge-actor", { actorId, banIp: true }, `已封禁并清理提交者 ${actorId.slice(0, 6)}`),
              },
            ]
          );
        });
      });
    }
  }

  // ================= INIT =================
  function init() {
    applyTheme();
    updateNavBadges();
    updateSyncBadge();
    const subEl = document.getElementById("brandSub");
    if (subEl) subEl.textContent = `2023版教材 · ${QUESTIONS.length}题`;

    const brandHomeBtn = document.getElementById("brandHomeBtn");
    brandHomeBtn.addEventListener("click", () => switchView("home"));
    brandHomeBtn.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        switchView("home");
      }
    });
    document.querySelectorAll(".nav-tab").forEach((tab) => {
      tab.addEventListener("click", () => switchView(tab.dataset.view));
    });
    const syncBtn = document.getElementById("syncBtn");
    if (syncBtn) syncBtn.addEventListener("click", openSyncModal);
    document.getElementById("themeToggleBtn").addEventListener("click", () => {
      store.theme = store.theme === "dark" ? "light" : "dark";
      saveState();
      applyTheme();
    });
    document.getElementById("shortcutsBtn").addEventListener("click", showShortcutsModal);
    document.getElementById("modalCloseBtn").addEventListener("click", closeModal);
    document.getElementById("modalOverlay").addEventListener("click", (e) => {
      if (e.target.id === "modalOverlay") closeModal();
    });
    document.getElementById("importFileInput").addEventListener("change", (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) importBackup(f);
      e.target.value = "";
    });

    document.addEventListener("keydown", handleKeyDown);
    renderHome();
    fetchRemoteStats(true);
    fetchKf2026(true);
    if (store.syncId && store.autoSync && store.syncToken && STATS_API_BASE) {
      pullCloudSync(store.syncId, store.syncPin, { overwrite: false, silent: true, pushBackAfterMerge: false });
    }
  }

  init();
})();
