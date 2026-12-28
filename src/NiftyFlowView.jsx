import { useState, useEffect, useMemo, useRef } from "react";
import {
  CANONICAL_EOD_SEED_HISTORY,
  mergeEodHistory,
  loadAndSanitizeStorageHistory,
  normalizeDateToIso,
  formatIsoToDisplayDate,
  buildTodayEodRow,
  eodRowsForStorage,
  isSessionDate,
  isSeedRow,
  isCarryRow,
  computeEodTrackStats,
  formatEodWinRate,
  eodUnresolvedLabel,
  nseTimestampIstMinutes,
} from "./eodTrackRecord.js";
import {
  classifyFuturesQuadrant,
} from "./smartMoneyFusion.js";
import { isSpotFrozenAt, closingAuctionNote } from "./flowCalc.js";
import { fnoCloseMinsFor, fnoCloseTimeStrFor } from "./sessionClock.js";
import { parseCalibratedPlan, isCalibratedSessions, calibratedPlanTiming } from "./planDocV2.js";
import { PlanDocHalves, isStructuredPlan } from "./PlanDocHalves.jsx";
import { WeeklyAstroGrid } from "./WeeklyAstroGrid.jsx";
import { DataQualityStrip, PanelDataMarker } from "./DataQualityStrip.jsx";
import { TurnTrackerPanel, TurnRadarRow } from "./TurnTrackerPanel.jsx";
import { DayBiasPanel } from "./DayBiasPanel.jsx";
import { computeDayPlan, planRelation } from "./dayPlan.js";
import { OfficialClosePanel } from "./OfficialClosePanel.jsx";
import { PositioningPanel } from "./PositioningPanel.jsx";
import { EodVerdictCard } from "./EodVerdictCard.jsx";
import { WeeklyOutlookCard, primeWeeklyOutlook } from "./WeeklyOutlookCard.jsx";
import { SwingLevelsCard } from "./SwingLevelsCard.jsx";
import { PcrChartCard } from "./PcrChartCard.jsx";
import { getSessionKind, getSessionKindForDate, isMuhuratTomorrow } from "./marketCalendar.js";
import { useAutoRefresh } from "./useAutoRefresh.js";
import { useLiveStream } from "./useLiveStream.js";
import { tvSignalTone } from "./tvSignalTone.js";
import { formatSignalStamp } from "./signalStamp.js";
import { DataFreshnessBadge } from "./DataFreshness.jsx";

// ─── MODULE-LEVEL CACHE (Prevents refetching or freezing on tab switches) ──
let globalOiCache = null;
let globalArgonCache = null;

function useResponsive() {
  const [dim, setDim] = useState(() => {
    const w = typeof window !== "undefined" ? window.innerWidth : 1200;
    return {
      isMobile: w < 768,
      isTablet: w >= 768 && w < 1024,
      isDesktop: w >= 1024,
      width: w,
    };
  });

  useEffect(() => {
    const fn = () => {
      const w = window.innerWidth;
      setDim({
        isMobile: w < 768,
        isTablet: w >= 768 && w < 1024,
        isDesktop: w >= 1024,
        width: w,
      });
    };
    window.addEventListener("resize", fn);
    return () => window.removeEventListener("resize", fn);
  }, []);

  return dim;
}

function useIsMobile() {
  return useResponsive().isMobile;
}

function formatLots(n) {
  if (n == null || isNaN(n)) return "0";
  const abs = Math.abs(n);
  const sign = n > 0 ? "+" : n < 0 ? "-" : "";
  if (abs >= 100000) return `${sign}${(abs / 100000).toFixed(1)}L`;
  if (abs >= 1000) return `${sign}${(abs / 1000).toFixed(1)}k`;
  return `${sign}${abs.toLocaleString("en-IN")}`;
}

function formatLotsAbs(n) {
  if (n == null || isNaN(n)) return "0";
  const abs = Math.abs(n);
  if (abs >= 100000) return `${(abs / 100000).toFixed(1)}L`;
  if (abs >= 1000) return `${(abs / 1000).toFixed(1)}k`;
  return `${abs.toLocaleString("en-IN")}`;
}

// Calendar-gated (src/marketCalendar.js): true only on a weekend date in the Muhurat list.
function isMuhuratSessionToday() {
  return getSessionKind(Date.now()) === "MUHURAT";
}

function getMarketSessionStatus() {
  const nowIst = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const day = nowIst.getDay(); // 0 = Sunday, 6 = Saturday
  // Weekends are closed unless the date is in the Muhurat list (src/marketCalendar.js).
  const isSunday = isMuhuratSessionToday(); // "the Muhurat session", not merely a calendar Sunday
  // any closed day: a weekend, or an NSE trading holiday (src/marketCalendar.js, since 24-Nov-2026)
  const isoToday = `${nowIst.getFullYear()}-${String(nowIst.getMonth() + 1).padStart(2, "0")}-${String(nowIst.getDate()).padStart(2, "0")}`;
  const isSaturday = !isSunday && (day === 0 || day === 6 || getSessionKindForDate(isoToday) === "CLOSED");
  const mins = nowIst.getHours() * 60 + nowIst.getMinutes();

  // Sunday Diwali Muhurat Trading Window: 14:00 to 16:00 IST (mins 840 to 960)
  if (isSunday) {
    const isMuhuratActive = mins >= 840 && mins <= 960;
    let reason = "";
    if (mins < 840) {
      reason = "🪔 Diwali Muhurat Pre-market · Opens 14:00 IST (Trading 14:20 - 15:20) · Friday Settled Preserved";
    } else if (mins > 960) {
      reason = "🪔 Diwali Muhurat Closed · Settled at 16:00 IST (Preserved until Mon 09:15 AM)";
    }
    return { isAutoActive: isMuhuratActive, reason, isSundayDiwali: true };
  }

  // Saturday
  if (isSaturday) {
    if (isMuhuratTomorrow(Date.now())) {
      return { isAutoActive: false, reason: "Saturday · Diwali Muhurat Session Tomorrow 14:00 - 16:00 IST (Friday Settled Preserved)" };
    }
    if (day >= 1 && day <= 5) {
      return { isAutoActive: false, reason: "NSE Trading Holiday · Market Closed · Resumes Next Trading Day 09:15 AM (Last Session Settled Preserved)" };
    }
    return { isAutoActive: false, reason: `${day === 0 ? "Sunday" : "Saturday"} · Weekend Closed · Resumes Monday 09:15 AM (Friday Settled Preserved)` };
  }

  // Weekday (Mon-Fri)
  // F&O close by date: 15:40 until 4-Dec-2026, 15:45 from 7-Dec-2026 (src/sessionClock.js).
  const closeMins = fnoCloseMinsFor();
  const isWithinHours = mins >= 555 && mins <= closeMins;
  let reason = "";
  if (mins < 555) {
    reason = "Pre-market · Resumes 09:15 AM (Previous Session Preserved)";
  } else if (mins > closeMins) {
    reason = `Market Closed · Settled at ${fnoCloseTimeStrFor()} IST (Preserved until Next Market Open 09:15 AM)`;
  }

  return { isAutoActive: isWithinHours, reason };
}

function getIstDayInfo() {
  try {
    const nowIst = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
    const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    return { dayName: dayNames[nowIst.getDay()], dayNum: nowIst.getDay() };
  } catch (e) {
    const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const d = new Date();
    return { dayName: dayNames[d.getDay()], dayNum: d.getDay() };
  }
}

function getSessionDayAndDate(sess) {
  if (!sess) return { day: "Day", date: "", label: "Day" };
  if (sess.day && sess.date) {
    return { day: sess.day, date: sess.date, label: sess.label || `${sess.day} · ${sess.date}` };
  }
  const sessStr = sess.session || "";
  const dayMatch = sessStr.match(/\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/i);
  const day = dayMatch ? (dayMatch[1].charAt(0).toUpperCase() + dayMatch[1].slice(1).toLowerCase()) : sessStr.split("(")[0].trim();
  const m1 = sessStr.match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})\b/i);
  let date = "";
  if (m1) {
    date = `${m1[2]} ${m1[1].slice(0, 3).charAt(0).toUpperCase() + m1[1].slice(1, 3).toLowerCase()}`;
  } else {
    const m2 = sessStr.match(/\b(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/i);
    if (m2) date = `${m2[1]} ${m2[2].slice(0, 3).charAt(0).toUpperCase() + m2[2].slice(1, 3).toLowerCase()}`;
  }
  return { day, date, label: date ? `${day} · ${date}` : day };
}

const MONTHS_LIST = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_REGEX_STR = MONTHS_LIST.join("|");

function parseArgonDocClient(text) {
  if (!text || typeof text !== "string") return [];
  let targetText = text;
  const tab2Idx = text.search(/Tab\s*2\s*:/i);
  if (tab2Idx !== -1) {
    targetText = text.slice(0, tab2Idx);
  } else {
    const archiveIdx = text.search(/(?:4|5)\.\s*Completed\s*Week\s*Correlation/i);
    if (archiveIdx !== -1) targetText = text.slice(0, archiveIdx);
  }

  const dayRegex = /^(Monday|Tuesday|Wednesday|Thursday|Friday)/i;
  const monthRegex = new RegExp(`\\b(${MONTH_REGEX_STR})[a-z]*\\.?\\s+(\\d{1,2})\\b`, "i");
  const dayNumMonthRegex = new RegExp(`\\b(\\d{1,2})\\s+(${MONTH_REGEX_STR})[a-z]*\\b`, "i");

  // Strategy 1: Tab-separated cells
  const cells = targetText.split("\t").map(s => s.trim()).filter(Boolean);
  const rows = [];
  let i = 0;

  while (i < cells.length) {
    const cleanCell = cells[i].replace(/\r?\n/g, " ").trim();
    const dayMatch = cleanCell.match(dayRegex);

    if (dayMatch && i + 4 < cells.length) {
      const nextCellClean = cells[i + 1].replace(/\r?\n/g, " ").trim();
      if (!dayRegex.test(nextCellClean)) {
        const fullSession = cleanCell;
        const matchedDay = dayMatch[1].charAt(0).toUpperCase() + dayMatch[1].slice(1).toLowerCase();

        let dateStr = "";
        const m1 = cleanCell.match(monthRegex);
        if (m1) {
          const mName = m1[1].slice(0, 3);
          dateStr = `${m1[2]} ${mName.charAt(0).toUpperCase() + mName.slice(1).toLowerCase()}`;
        } else {
          const m2 = cleanCell.match(dayNumMonthRegex);
          if (m2) {
            const mName = m2[2].slice(0, 3);
            dateStr = `${m2[1]} ${mName.charAt(0).toUpperCase() + mName.slice(1).toLowerCase()}`;
          }
        }

        const stance = cells[i + 1].replace(/\r?\n/g, " ").trim();
        const forecast = cells[i + 2].replace(/\r?\n/g, " ").trim();
        const action = cells[i + 3].replace(/\r?\n/g, " ").trim();
        let sectors = cells[i + 4].replace(/\r?\n/g, " ").trim();
        sectors = sectors.split(/(?:\d+\.\s*(?:Weekly|Completed)|Tab\s*2:)/i)[0].trim();

        const label = dateStr ? `${matchedDay} · ${dateStr}` : matchedDay;
        rows.push({
          session: fullSession,
          day: matchedDay,
          date: dateStr,
          label: label,
          stance: stance,
          forecast: forecast,
          action: action,
          sectors: sectors,
        });

        i += 5;
        continue;
      }
    }
    i += 1;
  }

  if (rows.length >= 4) return rows;

  // Strategy 2: Line regex fallback
  const lineRows = [];
  const lineDayRegex = /^\s*(Monday|Tuesday|Wednesday|Thursday|Friday)\b[^\n]*/gim;
  const matches = [];
  let m;
  while ((m = lineDayRegex.exec(targetText)) !== null) {
    matches.push({ day: m[1], index: m.index });
  }

  for (let idx = 0; idx < matches.length; idx++) {
    const cur = matches[idx];
    const nextIdx = idx + 1 < matches.length ? matches[idx + 1].index : targetText.length;
    const block = targetText.slice(cur.index, nextIdx).trim();
    const blockLines = block.split(/\r?\n/).map(s => s.trim()).filter(Boolean);

    if (blockLines.length >= 2) {
      const fullSession = blockLines[0];
      const matchedDay = cur.day.charAt(0).toUpperCase() + cur.day.slice(1).toLowerCase();

      let dateStr = "";
      const m1 = fullSession.match(monthRegex);
      if (m1) {
        const mName = m1[1].slice(0, 3);
        dateStr = `${m1[2]} ${mName.charAt(0).toUpperCase() + mName.slice(1).toLowerCase()}`;
      } else {
        const m2 = fullSession.match(dayNumMonthRegex);
        if (m2) {
          const mName = m2[2].slice(0, 3);
          dateStr = `${m2[1]} ${mName.charAt(0).toUpperCase() + mName.slice(1).toLowerCase()}`;
        }
      }

      const stance = blockLines[1] || "";
      const forecast = blockLines[2] || "";
      const action = blockLines[3] || "";
      let sectors = blockLines.slice(4).join(" ") || "";
      sectors = sectors.split(/(?:\d+\.\s*(?:Weekly|Completed)|Tab\s*2:)/i)[0].trim();

      const label = dateStr ? `${matchedDay} · ${dateStr}` : matchedDay;
      lineRows.push({
        session: fullSession,
        day: matchedDay,
        date: dateStr,
        label: label,
        stance: stance,
        forecast: forecast,
        action: action,
        sectors: sectors,
      });
    }
  }

  return lineRows.length > 0 ? lineRows : rows;
}

function findBestSessionIndex(sessions, serverDayName, todaySession) {
  if (!sessions || sessions.length === 0) return 0;

  // 1. If todaySession provided from server, match directly
  if (todaySession) {
    const todayStr = typeof todaySession === "string" ? todaySession : todaySession.session;
    const todayDay = typeof todaySession === "object" ? todaySession.day : null;
    const idx = sessions.findIndex(s =>
      (todayStr && s.session === todayStr) ||
      (todayDay && s.day && s.day.toLowerCase() === todayDay.toLowerCase())
    );
    if (idx !== -1) return idx;
  }

  const { dayName, dayNum } = getIstDayInfo();
  const targetDay = (serverDayName || dayName).toLowerCase();

  // 2. Direct match with current day (e.g. "friday" or "monday")
  let idx = sessions.findIndex(s =>
    (s.day && s.day.toLowerCase() === targetDay) ||
    (s.session && s.session.toLowerCase().includes(targetDay))
  );
  if (idx !== -1) return idx;

  // 3. Weekend logic: Saturday -> show Friday, Sunday -> show Monday
  if (dayNum === 6) {
    idx = sessions.findIndex(s =>
      (s.day && s.day.toLowerCase() === "friday") ||
      (s.session && s.session.toLowerCase().includes("friday"))
    );
    if (idx !== -1) return idx;
  } else if (dayNum === 0) {
    idx = sessions.findIndex(s =>
      (s.day && s.day.toLowerCase() === "monday") ||
      (s.session && s.session.toLowerCase().includes("monday"))
    );
    if (idx !== -1) return idx;
  }

  // 4. Default to first session
  return 0;
}

function NiftyIntradayLineChart({
  timeline = [],
  spot = 22696.65,
  isDark,
  t,
  hasRedis,
  eodHistory = [],
  rollover = null,
  activeExpiry = null,
  selectedExpiry = null,
  onSelectExpiry = null,
}) {
  const { isMobile, isTablet, isDesktop } = useResponsive();
  const [mode, setMode] = useState("diff"); // "diff" (Net Put - Call) or "dual" (Put vs Call)
  const [hoverIdx, setHoverIdx] = useState(null);
  const [threshold, setThreshold] = useState(75000); // Institutional Conviction Threshold (Default: 75k)
  const [zoom, setZoom] = useState(1); // 1 = Fit, 1.5 = 1.5x, 2 = 2x
  const [isFullscreen, setIsFullscreen] = useState(false);
  const chartWrapperRef = useRef(null);
  const [selectedSessionIdx, setSelectedSessionIdx] = useState(0);
  const [historicalTimelines, setHistoricalTimelines] = useState({});
  const [loadingTimeline, setLoadingTimeline] = useState(false);

  // Available trading sessions (Latest + last 7 to 14 days)
  const availableSessions = useMemo(() => {
    const sessions = [];
    const latestDateStr = (eodHistory && eodHistory[0]?.date) || "06-Nov-2026";
    const latestIso = (eodHistory && eodHistory[0]?.isoDate) || "2026-11-06";
    const latestDay = (eodHistory && eodHistory[0]?.dayName) || "Friday";

    sessions.push({
      index: 0,
      isoDate: latestIso,
      date: latestDateStr,
      dayName: latestDay,
      label: "⚡ Latest",
      display: `${latestDateStr.slice(0, 6)} (${latestDay.slice(0, 3)})`,
      fullTitle: `${latestDateStr} (${latestDay}) · Latest Session`,
      pcr: eodHistory && eodHistory[0]?.pcr,
      floor: eodHistory && eodHistory[0]?.floor,
      roof: eodHistory && eodHistory[0]?.roof,
      verdict: eodHistory && eodHistory[0]?.verdict,
      isLatest: true,
    });

    if (Array.isArray(eodHistory)) {
      eodHistory.slice(1, 12).forEach((s, i) => {
        const iso = s.isoDate || s.id?.replace("eod_", "") || s.date;
        sessions.push({
          index: i + 1,
          isoDate: iso,
          date: s.date,
          dayName: s.dayName || "",
          label: s.date.slice(0, 6),
          display: `${s.date.slice(0, 6)} (${(s.dayName || "").slice(0, 3)})`,
          fullTitle: `${s.date} (${s.dayName || ""})`,
          pcr: s.pcr,
          floor: s.floor,
          roof: s.roof,
          verdict: s.verdict,
          isLatest: false,
        });
      });
    }

    return sessions;
  }, [eodHistory]);

  const activeSession = availableSessions[selectedSessionIdx] || availableSessions[0];

  // Load timeline for historical session when selected
  useEffect(() => {
    if (selectedSessionIdx === 0) return;
    const iso = activeSession?.isoDate;
    if (!iso || historicalTimelines[iso]) return;

    let cancelled = false;
    setLoadingTimeline(true);

    try {
      const local = localStorage.getItem(`nifty_timeline_v2_${iso}`);
      if (local) {
        const parsed = JSON.parse(local);
        if (Array.isArray(parsed) && parsed.length > 0) {
          setHistoricalTimelines(prev => ({ ...prev, [iso]: parsed }));
          setLoadingTimeline(false);
          return;
        }
      }
    } catch (e) {}

    fetch(`/api/nifty-oi?timelineDate=${encodeURIComponent(iso)}`)
      .then(r => r.json())
      .then(data => {
        if (!cancelled && data?.timeline && Array.isArray(data.timeline)) {
          setHistoricalTimelines(prev => ({ ...prev, [iso]: data.timeline }));
          try {
            localStorage.setItem(`nifty_timeline_v2_${iso}`, JSON.stringify(data.timeline));
          } catch (e) {}
        }
      })
      .catch(err => {
        console.warn("Failed to load historical timeline:", err);
      })
      .finally(() => {
        if (!cancelled) setLoadingTimeline(false);
      });

    return () => { cancelled = true; };
  }, [selectedSessionIdx, activeSession?.isoDate, historicalTimelines]);

  const activeTimeline = useMemo(() => {
    if (selectedSessionIdx === 0) {
      return timeline && timeline.length > 0 ? timeline : [];
    }
    const iso = activeSession?.isoDate;
    return historicalTimelines[iso] || [];
  }, [selectedSessionIdx, timeline, activeSession?.isoDate, historicalTimelines]);

  // Fallback points if empty (switches smoothly based on selected date)
  const points = useMemo(() => {
    if (activeTimeline && activeTimeline.length > 0) return activeTimeline;
    if (selectedSessionIdx === 0 && timeline && timeline.length > 0) return timeline;
    return [
      { time: "09:15", minutes: 555, putWriting: 0, callWriting: 0, netDiff: 0, spot },
      { time: "10:00", minutes: 600, putWriting: 45000, callWriting: 25000, netDiff: 20000, spot },
      { time: "11:30", minutes: 690, putWriting: 140000, callWriting: 80000, netDiff: 60000, spot },
      { time: "13:30", minutes: 810, putWriting: 279500, callWriting: 157500, netDiff: 122000, spot },
    ];
  }, [activeTimeline, timeline, selectedSessionIdx, spot]);

  // Responsive SVG canvas dimensions
  const svgWidth = isMobile ? 850 : isTablet ? 980 : 1100;
  const svgHeight = isMobile ? 260 : isTablet ? 300 : 340;
  const padLeft = isMobile ? 55 : isTablet ? 65 : 75;
  const padRight = isMobile ? 25 : isTablet ? 30 : 35;
  const padTop = isMobile ? 26 : isTablet ? 30 : 34;
  const padBottom = isMobile ? 36 : isTablet ? 40 : 44;
  const plotW = svgWidth - padLeft - padRight;
  const plotH = svgHeight - padTop - padBottom;

  const isSundayChart = isMuhuratSessionToday() ||
    (points.length > 0 && points.every(p => (p.minutes || 0) >= 800));

  const startMin = isSundayChart ? 840 : 555; // 14:00 on Sunday Muhurat, 09:15 on weekdays
  // 16:00 on Sunday Muhurat; on weekdays the F&O close: 15:45 when the session has ticks after
  // 15:40 (from 7-Dec-2026) or is still being drawn under today's 15:45 close; a session that
  // ended at 15:40 (before 7-Dec-2026) keeps its 15:40 axis.
  const lastPointMin = points.reduce((a, p) => Math.max(a, p.minutes || 0), 0);
  const weekdayEnd = lastPointMin > 940 || (lastPointMin < 940 && fnoCloseMinsFor() === 945) ? 945 : 940;
  const endMin = isSundayChart ? 960 : weekdayEnd;
  const spanMin = endMin - startMin;

  const xPos = (m) => padLeft + ((Math.max(startMin, Math.min(endMin, m)) - startMin) / spanMin) * plotW;

  // Max diff bound symmetric around 0 (ensures threshold line is always cleanly visible)
  const maxDiff = useMemo(() => {
    let max = Math.max(50000, threshold * 1.35);
    points.forEach(p => {
      max = Math.max(max, Math.abs(p.netDiff || 0));
    });
    return Math.ceil((max * 1.15) / 10000) * 10000;
  }, [points, threshold]);

  // Max dual bound
  const maxDual = useMemo(() => {
    let max = 50000;
    points.forEach(p => {
      max = Math.max(max, p.putWriting || 0, p.callWriting || 0);
    });
    return Math.ceil((max * 1.15) / 10000) * 10000;
  }, [points]);

  const yCenter = padTop + plotH / 2;
  const yDiffPos = (d) => yCenter - (d / maxDiff) * (plotH / 2);
  const yDualPos = (v) => padTop + plotH - (v / maxDual) * plotH;

  // Path generators
  const diffLinePath = useMemo(() => {
    if (!points.length) return "";
    return points.map((p, i) => `${i === 0 ? "M" : "L"} ${xPos(p.minutes)} ${yDiffPos(p.netDiff)}`).join(" ");
  }, [points, maxDiff]);

  const diffAreaPath = useMemo(() => {
    if (!points.length) return "";
    const firstX = xPos(points[0].minutes);
    const lastX = xPos(points[points.length - 1].minutes);
    const line = points.map((p, i) => `${i === 0 ? "M" : "L"} ${xPos(p.minutes)} ${yDiffPos(p.netDiff)}`).join(" ");
    return `${line} L ${lastX} ${yCenter} L ${firstX} ${yCenter} Z`;
  }, [points, maxDiff]);

  const putLinePath = useMemo(() => {
    if (!points.length) return "";
    return points.map((p, i) => `${i === 0 ? "M" : "L"} ${xPos(p.minutes)} ${yDualPos(p.putWriting)}`).join(" ");
  }, [points, maxDual]);

  const callLinePath = useMemo(() => {
    if (!points.length) return "";
    return points.map((p, i) => `${i === 0 ? "M" : "L"} ${xPos(p.minutes)} ${yDualPos(p.callWriting)}`).join(" ");
  }, [points, maxDual]);

  const putAreaPath = useMemo(() => {
    if (!points.length) return "";
    const firstX = xPos(points[0].minutes);
    const lastX = xPos(points[points.length - 1].minutes);
    const bottomY = padTop + plotH;
    const line = points.map((p, i) => `${i === 0 ? "M" : "L"} ${xPos(p.minutes)} ${yDualPos(p.putWriting)}`).join(" ");
    return `${line} L ${lastX} ${bottomY} L ${firstX} ${bottomY} Z`;
  }, [points, maxDual]);

  const callAreaPath = useMemo(() => {
    if (!points.length) return "";
    const firstX = xPos(points[0].minutes);
    const lastX = xPos(points[points.length - 1].minutes);
    const bottomY = padTop + plotH;
    const line = points.map((p, i) => `${i === 0 ? "M" : "L"} ${xPos(p.minutes)} ${yDualPos(p.callWriting)}`).join(" ");
    return `${line} L ${lastX} ${bottomY} L ${firstX} ${bottomY} Z`;
  }, [points, maxDual]);

  // Hourly grid points
  const timeLabels = isSundayChart
    ? [
        { label: "14:00", min: 840 },
        { label: "14:20", min: 860 },
        { label: "14:40", min: 880 },
        { label: "15:00", min: 900 },
        { label: "15:20", min: 920 },
        { label: "15:40", min: 940 },
        { label: "16:00", min: 960 },
      ]
    : [
        { label: "09:15", min: 555 },
        { label: "10:00", min: 600 },
        { label: "11:00", min: 660 },
        { label: "12:00", min: 720 },
        { label: "13:00", min: 780 },
        { label: "14:00", min: 840 },
        { label: "15:00", min: 900 },
        { label: endMin === 945 ? "15:45" : "15:40", min: endMin },
      ];

  const latestPoint = points[points.length - 1];
  const hovered = hoverIdx !== null && points[hoverIdx] ? points[hoverIdx] : latestPoint;

  const handlePointer = (clientX, targetRect) => {
    const mouseX = ((clientX - targetRect.left) / targetRect.width) * svgWidth;
    let closestIdx = 0;
    let minDistance = Infinity;
    points.forEach((p, idx) => {
      const dist = Math.abs(xPos(p.minutes) - mouseX);
      if (dist < minDistance) {
        minDistance = dist;
        closestIdx = idx;
      }
    });
    setHoverIdx(closestIdx);
  };

  const handleMouseMove = (e) => {
    handlePointer(e.clientX, e.currentTarget.getBoundingClientRect());
  };

  const handleTouch = (e) => {
    if (!e.touches || !e.touches[0]) return;
    handlePointer(e.touches[0].clientX, e.currentTarget.getBoundingClientRect());
  };

  const currentDiff = latestPoint?.netDiff || 0;
  const isBullBreach = currentDiff >= threshold;
  const isBearBreach = currentDiff <= -threshold;

  // Responsive chart height in CSS pixels
  const chartHeightPx = useMemo(() => {
    if (isFullscreen) return "calc(100vh - 170px)";
    if (isMobile) {
      if (zoom === 1) return "260px";
      if (zoom === 1.5) return "310px";
      return "360px"; // 2x
    }
    if (isTablet) {
      if (zoom === 1) return "320px";
      if (zoom === 1.5) return "390px";
      return "460px"; // 2x
    }
    // Desktop (>= 1024px)
    if (zoom === 1) return "380px";
    if (zoom === 1.5) return "460px";
    return "540px"; // 2x! Expands both vertically and horizontally
  }, [isFullscreen, isMobile, isTablet, zoom]);

  const getSvgWidth = () => {
    if (zoom === 1) return "100%";
    if (zoom === 1.5) return "150%";
    return "200%";
  };

  const getSvgMinWidth = () => {
    if (zoom === 1) return "100%";
    if (isMobile) return zoom === 1.5 ? "900px" : "1200px";
    if (isTablet) return zoom === 1.5 ? "1200px" : "1600px";
    return zoom === 1.5 ? "1600px" : "2200px";
  };

  const renderSvgContent = () => (
    <svg
      viewBox={`0 0 ${svgWidth} ${svgHeight}`}
      style={{
        width: getSvgWidth(),
        minWidth: getSvgMinWidth(),
        height: chartHeightPx,
        display: "block",
        cursor: "crosshair",
        touchAction: zoom > 1 ? "pan-x" : "auto"
      }}
      onMouseMove={handleMouseMove}
      onMouseLeave={() => setHoverIdx(null)}
      onTouchStart={handleTouch}
      onTouchMove={handleTouch}
      onTouchEnd={() => setHoverIdx(null)}
    >
      <defs>
        <linearGradient id="diffGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#22c55e" stopOpacity="0.4" />
          <stop offset="50%" stopColor="#22c55e" stopOpacity="0.05" />
          <stop offset="50%" stopColor="#ef4444" stopOpacity="0.05" />
          <stop offset="100%" stopColor="#ef4444" stopOpacity="0.4" />
        </linearGradient>

        <linearGradient id="putGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#22c55e" stopOpacity="0.35" />
          <stop offset="100%" stopColor="#22c55e" stopOpacity="0.02" />
        </linearGradient>

        <linearGradient id="callGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#ef4444" stopOpacity="0.35" />
          <stop offset="100%" stopColor="#ef4444" stopOpacity="0.02" />
        </linearGradient>
      </defs>

      {/* BACKGROUND GRID LINES & TIME LABELS */}
      {timeLabels.map((tl, i) => {
        const x = xPos(tl.min);
        return (
          <g key={tl.label}>
            <line
              x1={x} y1={padTop}
              x2={x} y2={padTop + plotH}
              stroke={isDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.06)"}
              strokeDasharray="3 3"
            />
            <text
              x={x}
              y={padTop + plotH + (isMobile ? 18 : 22)}
              fill={t.textMuted}
              fontSize={isMobile ? "10.5" : isTablet ? "12" : "13"}
              fontFamily="monospace"
              fontWeight="700"
              textAnchor={i === 0 ? "start" : i === timeLabels.length - 1 ? "end" : "middle"}
            >
              {tl.label}
            </text>
          </g>
        );
      })}

      {/* NET DIFFERENCE MODE */}
      {mode === "diff" && (
        <>
          {/* CHOP / NOISE CORRIDOR BAND */}
          <rect
            x={padLeft}
            y={yDiffPos(threshold)}
            width={plotW}
            height={Math.max(0, yDiffPos(-threshold) - yDiffPos(threshold))}
            fill={isDark ? "rgba(255,255,255,0.025)" : "rgba(0,0,0,0.02)"}
          />

          {/* BULL CONVICTION THRESHOLD (+LINE) */}
          <line
            x1={padLeft} y1={yDiffPos(threshold)}
            x2={padLeft + plotW} y2={yDiffPos(threshold)}
            stroke="#16a34a"
            strokeWidth={isMobile ? "1.25" : "1.75"}
            strokeDasharray="4 3"
          />
          <text
            x={padLeft + plotW - 4}
            y={yDiffPos(threshold) - 4}
            fill="#16a34a"
            fontSize={isMobile ? "9.5" : isTablet ? "11" : "12"}
            fontWeight="800"
            fontFamily="monospace"
            textAnchor="end"
          >
            ▲ +{formatLots(threshold)} BULL CONVICTION
          </text>

          {/* BEAR CONVICTION THRESHOLD (-LINE) */}
          <line
            x1={padLeft} y1={yDiffPos(-threshold)}
            x2={padLeft + plotW} y2={yDiffPos(-threshold)}
            stroke="#ef4444"
            strokeWidth={isMobile ? "1.25" : "1.75"}
            strokeDasharray="4 3"
          />
          <text
            x={padLeft + plotW - 4}
            y={yDiffPos(-threshold) + (isMobile ? 12 : 14)}
            fill="#ef4444"
            fontSize={isMobile ? "9.5" : isTablet ? "11" : "12"}
            fontWeight="800"
            fontFamily="monospace"
            textAnchor="end"
          >
            ▼ -{formatLots(threshold)} BEAR CONVICTION
          </text>

          {/* ZERO BASELINE */}
          <line
            x1={padLeft} y1={yCenter}
            x2={padLeft + plotW} y2={yCenter}
            stroke={isDark ? "rgba(255,255,255,0.25)" : "rgba(0,0,0,0.25)"}
            strokeWidth={isMobile ? "1.5" : "2"}
            strokeDasharray="4 4"
          />
          <text x={padLeft - 8} y={yCenter + 4} fill={t.textMuted} fontSize={isMobile ? "10" : "12"} textAnchor="end" fontFamily="monospace" fontWeight="700">
            0
          </text>
          <text x={padLeft - 8} y={padTop + 12} fill="#16a34a" fontSize={isMobile ? "10" : "12"} textAnchor="end" fontFamily="monospace" fontWeight="800">
            +{formatLots(maxDiff)}
          </text>
          <text x={padLeft - 8} y={padTop + plotH} fill="#ef4444" fontSize={isMobile ? "10" : "12"} textAnchor="end" fontFamily="monospace" fontWeight="800">
            -{formatLots(maxDiff)}
          </text>

          {/* AREA FILL */}
          <path d={diffAreaPath} fill="url(#diffGrad)" />

          {/* MAIN NET LINE */}
          <path d={diffLinePath} fill="none" stroke="#38bdf8" strokeWidth={isMobile ? "3" : isTablet ? "3.5" : "4"} strokeLinecap="round" strokeLinejoin="round" />

          {/* POINTS */}
          {points.map((p, idx) => (
            <circle
              key={idx}
              cx={xPos(p.minutes)}
              cy={yDiffPos(p.netDiff)}
              r={idx === points.length - 1 ? (isMobile ? 5.5 : isTablet ? 7 : 8) : (isMobile ? 3 : isTablet ? 4 : 5)}
              fill={p.netDiff >= 0 ? "#22c55e" : "#ef4444"}
              stroke={isDark ? "#080f1a" : "#fff"}
              strokeWidth={isMobile ? "1.5" : "2"}
            />
          ))}
        </>
      )}

      {/* DUAL MODE */}
      {mode === "dual" && (
        <>
          <line
            x1={padLeft} y1={padTop + plotH}
            x2={padLeft + plotW} y2={padTop + plotH}
            stroke={isDark ? "rgba(255,255,255,0.2)" : "rgba(0,0,0,0.2)"}
            strokeWidth="1.5"
          />
          <text x={padLeft - 8} y={padTop + plotH} fill={t.textMuted} fontSize={isMobile ? "10" : "12"} textAnchor="end" fontFamily="monospace">
            0
          </text>
          <text x={padLeft - 8} y={padTop + plotH / 2} fill={t.textMuted} fontSize={isMobile ? "10" : "12"} textAnchor="end" fontFamily="monospace">
            {formatLots(maxDual / 2)}
          </text>
          <text x={padLeft - 8} y={padTop + 12} fill={t.textMuted} fontSize={isMobile ? "10" : "12"} textAnchor="end" fontFamily="monospace" fontWeight="800">
            {formatLots(maxDual)}
          </text>

          <path d={putAreaPath} fill="url(#putGrad)" />
          <path d={callAreaPath} fill="url(#callGrad)" />

          <path d={putLinePath} fill="none" stroke="#22c55e" strokeWidth={isMobile ? "2.5" : isTablet ? "3" : "3.5"} strokeLinecap="round" strokeLinejoin="round" />
          <path d={callLinePath} fill="none" stroke="#ef4444" strokeWidth={isMobile ? "2.5" : isTablet ? "3" : "3.5"} strokeLinecap="round" strokeLinejoin="round" />

          {points.map((p, idx) => (
            <g key={idx}>
              <circle
                cx={xPos(p.minutes)}
                cy={yDualPos(p.putWriting)}
                r={idx === points.length - 1 ? (isMobile ? 5 : 6.5) : (isMobile ? 3 : 4)}
                fill="#22c55e"
                stroke={isDark ? "#080f1a" : "#fff"}
                strokeWidth="1.5"
              />
              <circle
                cx={xPos(p.minutes)}
                cy={yDualPos(p.callWriting)}
                r={idx === points.length - 1 ? (isMobile ? 5 : 6.5) : (isMobile ? 3 : 4)}
                fill="#ef4444"
                stroke={isDark ? "#080f1a" : "#fff"}
                strokeWidth="1.5"
              />
            </g>
          ))}
        </>
      )}

      {/* HOVER / TOUCH CROSSHAIR */}
      {hovered && (
        <g>
          <line
            x1={xPos(hovered.minutes)}
            y1={padTop}
            x2={xPos(hovered.minutes)}
            y2={padTop + plotH}
            stroke={isDark ? "#38bdf8" : "#0284c7"}
            strokeWidth={isMobile ? "1.5" : "2"}
            strokeDasharray="3 3"
          />
          {mode === "diff" ? (
            <circle
              cx={xPos(hovered.minutes)}
              cy={yDiffPos(hovered.netDiff)}
              r={isMobile ? 6 : 8}
              fill="#38bdf8"
              stroke="#fff"
              strokeWidth="2.5"
            />
          ) : (
            <>
              <circle
                cx={xPos(hovered.minutes)}
                cy={yDualPos(hovered.putWriting)}
                r={isMobile ? 5 : 7}
                fill="#22c55e"
                stroke="#fff"
                strokeWidth="2"
              />
              <circle
                cx={xPos(hovered.minutes)}
                cy={yDualPos(hovered.callWriting)}
                r={isMobile ? 5 : 7}
                fill="#ef4444"
                stroke="#fff"
                strokeWidth="2"
              />
            </>
          )}
        </g>
      )}
    </svg>
  );

  return (
    <>
      <div style={{
        background: t.surface,
        border: `1.5px solid ${t.border}`,
        borderRadius: 12,
        padding: isMobile ? "12px 10px" : "16px 18px",
        marginBottom: 16,
        boxShadow: "0 4px 14px rgba(0,0,0,0.06)"
      }}>
        {/* ── DAY SELECTOR WITH LEFT / RIGHT ARROWS (PAST 7-14 DAYS) ── */}
        <div style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
          background: isDark ? "#091220" : "#f1f5f9",
          border: `1px solid ${t.border}`,
          borderRadius: 8,
          padding: isMobile ? "6px 8px" : "8px 12px",
          marginBottom: 10,
        }}>
          {/* LEFT / RIGHT ARROW BUTTONS */}
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              onClick={() => setSelectedSessionIdx(prev => Math.min(availableSessions.length - 1, prev + 1))}
              disabled={selectedSessionIdx >= availableSessions.length - 1}
              title="Previous Trading Day (Older)"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 4,
                background: selectedSessionIdx < availableSessions.length - 1 ? (isDark ? "#1e293b" : "#ffffff") : "transparent",
                color: selectedSessionIdx < availableSessions.length - 1 ? t.text : t.textMuted,
                border: `1px solid ${selectedSessionIdx < availableSessions.length - 1 ? t.border : "transparent"}`,
                borderRadius: 6,
                padding: isMobile ? "5px 8px" : "6px 12px",
                fontSize: isMobile ? 11 : 12,
                fontWeight: 800,
                cursor: selectedSessionIdx < availableSessions.length - 1 ? "pointer" : "not-allowed",
                opacity: selectedSessionIdx >= availableSessions.length - 1 ? 0.4 : 1,
                transition: "all 0.15s ease",
              }}
            >
              ◀ <span>Older</span>
            </button>

            <div style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              background: isDark ? "#132338" : "#ffffff",
              border: `1px solid ${isDark ? "#38bdf855" : "#bae6fd"}`,
              padding: isMobile ? "4px 8px" : "5px 12px",
              borderRadius: 6,
              fontWeight: 800,
              fontSize: isMobile ? 11 : 12.5,
              color: isDark ? "#38bdf8" : "#0284c7",
            }}>
              <span>📅</span>
              <span>{activeSession?.display || activeSession?.date}</span>
              {activeSession?.isLatest && (
                <span style={{
                  fontSize: 9.5,
                  fontWeight: 900,
                  padding: "1px 5px",
                  borderRadius: 4,
                  background: isDark ? "#15803d" : "#dcfce7",
                  color: isDark ? "#86efac" : "#166534",
                }}>
                  LATEST
                </span>
              )}
            </div>

            <button
              onClick={() => setSelectedSessionIdx(prev => Math.max(0, prev - 1))}
              disabled={selectedSessionIdx <= 0}
              title="Next Trading Day (Newer)"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 4,
                background: selectedSessionIdx > 0 ? (isDark ? "#1e293b" : "#ffffff") : "transparent",
                color: selectedSessionIdx > 0 ? t.text : t.textMuted,
                border: `1px solid ${selectedSessionIdx > 0 ? t.border : "transparent"}`,
                borderRadius: 6,
                padding: isMobile ? "5px 8px" : "6px 12px",
                fontSize: isMobile ? 11 : 12,
                fontWeight: 800,
                cursor: selectedSessionIdx > 0 ? "pointer" : "not-allowed",
                opacity: selectedSessionIdx <= 0 ? 0.4 : 1,
                transition: "all 0.15s ease",
              }}
            >
              <span>Newer</span> ▶
            </button>
          </div>

          {/* DAY SELECTOR PILLS */}
          <div style={{
            display: "flex",
            alignItems: "center",
            gap: 4,
            overflowX: "auto",
            maxWidth: isMobile ? "100%" : "60%",
            padding: "2px 0",
            WebkitOverflowScrolling: "touch",
          }}>
            {availableSessions.map((s, idx) => {
              const isSelected = selectedSessionIdx === idx;
              return (
                <button
                  key={s.isoDate || idx}
                  onClick={() => setSelectedSessionIdx(idx)}
                  style={{
                    whiteSpace: "nowrap",
                    padding: isMobile ? "3px 7px" : "4px 9px",
                    borderRadius: 6,
                    fontSize: isMobile ? 10 : 11,
                    fontWeight: isSelected ? 800 : 600,
                    cursor: "pointer",
                    border: isSelected ? `1.5px solid ${t.accent}` : `1px solid ${t.border}`,
                    background: isSelected ? t.accent : (isDark ? "#111c2e" : "#ffffff"),
                    color: isSelected ? "#ffffff" : t.textMuted,
                    transition: "all 0.15s ease",
                  }}
                >
                  {s.isLatest ? "⚡ Latest" : s.display}
                </button>
              );
            })}
          </div>
        </div>

        {/* HISTORICAL SESSION CONTEXT BANNER */}
        {selectedSessionIdx > 0 && activeSession && (
          <div style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 8,
            padding: isMobile ? "6px 8px" : "8px 12px",
            borderRadius: 6,
            background: isDark ? "rgba(234, 179, 8, 0.12)" : "#fef9c3",
            border: `1px solid ${isDark ? "#ca8a0466" : "#fde047"}`,
            color: isDark ? "#fde047" : "#854d0e",
            fontSize: isMobile ? 11 : 12,
            marginBottom: 10,
          }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <span>📜 <strong>Viewing Past Session:</strong> {activeSession.fullTitle}</span>
              {activeSession.pcr && <span>· PCR: <strong>{activeSession.pcr}</strong></span>}
              {activeSession.floor && activeSession.roof && <span>· Corridor: <strong>{activeSession.floor} – {activeSession.roof}</strong></span>}
              {activeSession.verdict && <span>· EOD: <strong>{activeSession.verdict}</strong></span>}
            </div>
            <button
              onClick={() => setSelectedSessionIdx(0)}
              style={{
                background: isDark ? "#ca8a04" : "#eab308",
                color: "#ffffff",
                border: "none",
                borderRadius: 4,
                padding: "3px 8px",
                fontSize: 10.5,
                fontWeight: 800,
                cursor: "pointer",
              }}
            >
              ↺ Back to Latest
            </button>
          </div>
        )}

        {/* HEADER & VIEW TOGGLES */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10, marginBottom: 12 }}>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: isMobile ? 14 : isTablet ? 16 : 17, fontWeight: 900, color: t.text }}>
                📈 INTRADAY CALL vs PUT &amp; ΔOI
              </span>
              <span style={{
                fontSize: isMobile ? 10 : 11,
                fontWeight: 800,
                padding: "3px 8px",
                borderRadius: 6,
                background: isBullBreach
                  ? (isDark ? "#052e16" : "#dcfce7")
                  : isBearBreach
                  ? (isDark ? "#2d0a0a" : "#fee2e2")
                  : (isDark ? "#1e293b" : "#f1f5f9"),
                color: isBullBreach ? "#16a34a" : isBearBreach ? "#ef4444" : t.textMuted,
                border: `1px solid ${isBullBreach ? "#16a34a55" : isBearBreach ? "#ef444455" : t.border}`
              }}>
                {isBullBreach
                  ? `🔥 BULL (> +${formatLots(threshold)})`
                  : isBearBreach
                  ? `🚨 BEAR (< -${formatLots(threshold)})`
                  : `⚪ CHOP (±${formatLots(threshold)})`}
              </span>
            </div>
            <div style={{ fontSize: isMobile ? 10.5 : 12, color: t.textMuted, marginTop: 3, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <span>09:15 → {fnoCloseTimeStrFor()} IST · Drag timeline to inspect live 5-minute cumulative writing delta</span>
              {hasRedis && (
                <span style={{
                  fontSize: isMobile ? 9.5 : 10.5,
                  padding: "1px 6px",
                  borderRadius: 6,
                  background: isDark ? "rgba(34, 197, 94, 0.2)" : "#dcfce7",
                  color: isDark ? "#4ade80" : "#166534",
                  fontWeight: 800,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4
                }}>
                  ● ☁️ Cloud Sync Active
                </span>
              )}
            </div>
          </div>

          {/* CONTROLS BAR: EXPIRY + MODE + THRESHOLD + ZOOM */}
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            {/* EXPIRY SWITCHER (Especially on Expiry Days) */}
            {rollover?.nearExpiry && (
              <div style={{ display: "flex", background: isDark ? "#0f172a" : "#f1f5f9", borderRadius: 8, padding: 2, border: `1px solid ${t.border}` }}>
                <button
                  onClick={() => onSelectExpiry && onSelectExpiry("near")}
                  style={{
                    background: (selectedExpiry === "near" || (selectedExpiry === "auto" && activeExpiry === rollover.nearExpiry)) ? "#3b82f6" : "transparent",
                    color: (selectedExpiry === "near" || (selectedExpiry === "auto" && activeExpiry === rollover.nearExpiry)) ? "#fff" : t.textMuted,
                    border: "none", borderRadius: 6, padding: isMobile ? "5px 8px" : "6px 12px",
                    fontSize: isMobile ? 10.5 : 12, fontWeight: 800, cursor: "pointer",
                    WebkitTapHighlightColor: "transparent"
                  }}
                  title="Chart This Week (0DTE Expiring)"
                >
                  ⚡ {rollover.nearExpiry}
                </button>
                {rollover.nextExpiry && (
                  <button
                    onClick={() => onSelectExpiry && onSelectExpiry("next")}
                    style={{
                      background: (selectedExpiry === "next" || (selectedExpiry !== "near" && activeExpiry === rollover.nextExpiry)) ? "#10b981" : "transparent",
                      color: (selectedExpiry === "next" || (selectedExpiry !== "near" && activeExpiry === rollover.nextExpiry)) ? "#fff" : t.textMuted,
                      border: "none", borderRadius: 6, padding: isMobile ? "5px 8px" : "6px 12px",
                      fontSize: isMobile ? 10.5 : 12, fontWeight: 800, cursor: "pointer",
                      WebkitTapHighlightColor: "transparent"
                    }}
                    title="Chart Next Week Expiry"
                  >
                    🔄 {rollover.nextExpiry}
                  </button>
                )}
              </div>
            )}

            {/* MODE TOGGLE */}
            <div style={{ display: "flex", background: isDark ? "#0f172a" : "#f1f5f9", borderRadius: 8, padding: 2, border: `1px solid ${t.border}` }}>
              <button
                onClick={() => setMode("diff")}
                style={{
                  background: mode === "diff" ? t.accent : "transparent",
                  color: mode === "diff" ? "#fff" : t.textMuted,
                  border: "none", borderRadius: 6, padding: isMobile ? "5px 8px" : "6px 12px",
                  fontSize: isMobile ? 10.5 : 12, fontWeight: 800, cursor: "pointer",
                  WebkitTapHighlightColor: "transparent"
                }}>
                ⚡ Net Diff
              </button>
              <button
                onClick={() => setMode("dual")}
                style={{
                  background: mode === "dual" ? t.accent : "transparent",
                  color: mode === "dual" ? "#fff" : t.textMuted,
                  border: "none", borderRadius: 6, padding: isMobile ? "5px 8px" : "6px 12px",
                  fontSize: isMobile ? 10.5 : 12, fontWeight: 800, cursor: "pointer",
                  WebkitTapHighlightColor: "transparent"
                }}>
                📊 Dual
              </button>
            </div>

            {/* ZOOM TOGGLE (Mobile, Tablet, Desktop) */}
            <div style={{
              display: "flex", alignItems: "center", gap: 3,
              background: isDark ? "#0f172a" : "#f1f5f9",
              padding: "2px 6px", borderRadius: 8, border: `1px solid ${t.border}`
            }}>
              <span style={{ fontSize: isMobile ? 9.5 : 11, color: t.textMuted, fontWeight: 700, marginRight: 2 }}>🔍 Zoom:</span>
              {[
                { label: isMobile ? "1x" : "1x Fit", val: 1 },
                { label: isMobile ? "1.5x" : "1.5x", val: 1.5 },
                { label: isMobile ? "2x" : "2x Zoom", val: 2 },
              ].map(z => (
                <button
                  key={z.val}
                  onClick={() => setZoom(z.val)}
                  style={{
                    background: zoom === z.val ? t.accent : "transparent",
                    color: zoom === z.val ? "#fff" : t.textMuted,
                    border: "none",
                    borderRadius: 4, padding: isMobile ? "3px 6px" : "5px 10px",
                    fontSize: isMobile ? 10 : 12, fontWeight: 800, cursor: "pointer",
                    WebkitTapHighlightColor: "transparent"
                  }}>
                  {z.label}
                </button>
              ))}
              <button
                onClick={() => setIsFullscreen(true)}
                title="Fullscreen / Expanded view"
                style={{
                  background: "transparent",
                  color: t.accentSub,
                  border: "none",
                  borderRadius: 4, padding: isMobile ? "3px 5px" : "5px 8px",
                  fontSize: isMobile ? 11 : 13, fontWeight: 800, cursor: "pointer"
                }}>
                ⛶
              </button>
            </div>

            {/* THRESHOLD SELECTOR */}
            {mode === "diff" && (
              <div style={{
                display: "flex", alignItems: "center", gap: 3,
                background: isDark ? "#0f172a" : "#f1f5f9",
                padding: "2px 6px", borderRadius: 8, border: `1px solid ${t.border}`
              }}>
                <span style={{ fontSize: isMobile ? 9.5 : 11, color: t.textMuted, fontWeight: 700, marginRight: 2 }}>Edge:</span>
                {[50000, 75000, 100000].map(val => (
                  <button
                    key={val}
                    onClick={() => setThreshold(val)}
                    style={{
                      background: threshold === val ? t.accent : "transparent",
                      color: threshold === val ? "#fff" : t.textMuted,
                      border: "none",
                      borderRadius: 4, padding: isMobile ? "3px 5px" : "5px 9px",
                      fontSize: isMobile ? 10 : 11.5, fontWeight: 800, cursor: "pointer",
                      WebkitTapHighlightColor: "transparent"
                    }}>
                    {formatLots(val)}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* SVG CHART CONTAINER WITH HORIZONTAL PAN / ZOOM */}
        <div
          ref={chartWrapperRef}
          style={{
            position: "relative",
            width: "100%",
            overflowX: zoom > 1 ? "auto" : "hidden",
            WebkitOverflowScrolling: "touch",
            border: zoom > 1 ? `1.5px dashed ${t.accent}` : "none",
            borderRadius: 8,
            paddingBottom: 4
          }}
        >
          {zoom > 1 && (
            <div style={{
              position: "absolute", top: 8, right: 10,
              fontSize: isMobile ? 9.5 : 11.5, fontWeight: 700,
              color: isDark ? "#38bdf8" : "#0284c7",
              background: isDark ? "rgba(15, 23, 42, 0.92)" : "rgba(255, 255, 255, 0.95)",
              padding: "4px 10px", borderRadius: 6, pointerEvents: "none", zIndex: 5,
              border: `1px solid ${isDark ? "#1e3a5f" : "#bae6fd"}`,
              boxShadow: "0 2px 8px rgba(0,0,0,0.15)"
            }}>
              {isMobile ? "👉 Swipe horizontally to inspect" : "↔️ Scroll or drag horizontally across timeline"}
            </div>
          )}
          {renderSvgContent()}
        </div>

        {/* HOVER TOOLTIP & CURRENT STATUS BAR */}
        <div style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 10,
          padding: isMobile ? "8px 10px" : "12px 16px",
          marginTop: 8,
          background: isDark ? "#0a1628" : "#f8fafc",
          borderRadius: 8,
          border: `1.5px solid ${t.border}`,
          fontSize: isMobile ? 11 : 13
        }}>
          <div style={{ display: "flex", alignItems: "center", gap: isMobile ? 8 : 16, flexWrap: "wrap" }}>
            <span>
              <strong style={{ color: t.text }}>Time:</strong> <span style={{ fontFamily: "monospace", fontWeight: 700 }}>{hovered?.time || "—"}</span>
            </span>
            {hovered?.spot && (
              <span>
                <strong style={{ color: t.text }}>Spot:</strong> <span style={{ fontFamily: "monospace", fontWeight: 700 }}>₹{hovered.spot.toLocaleString("en-IN")}</span>
                {(hovered.spotFrozen || isSpotFrozenAt(hovered.minutes)) && (
                  <span style={{ marginLeft: 4, fontSize: 9.5, fontWeight: 800, color: "#d97706" }} title={`NSE closing auction: ${closingAuctionNote()}; futures and options keep trading until ${fnoCloseTimeStrFor()}.`}>
                    ❄ frozen · closing auction
                  </span>
                )}
              </span>
            )}
            <span>
              <strong style={{ color: "#16a34a" }}>Put:</strong> <span style={{ fontFamily: "monospace", color: "#16a34a", fontWeight: 800 }}>+{formatLots(hovered?.putWriting)}</span>
            </span>
            <span>
              <strong style={{ color: "#ef4444" }}>Call:</strong> <span style={{ fontFamily: "monospace", color: "#ef4444", fontWeight: 800 }}>+{formatLots(hovered?.callWriting)}</span>
            </span>
            <span>
              <strong style={{ color: t.text }}>Net:</strong>{" "}
              <span style={{
                fontFamily: "monospace",
                fontWeight: 900,
                color: (hovered?.netDiff || 0) >= 0 ? "#16a34a" : "#ef4444"
              }}>
                {(hovered?.netDiff || 0) >= 0 ? "+" : ""}{formatLots(hovered?.netDiff)}
              </span>
            </span>
            {hovered?.futPrice && (
              <span>
                <strong style={{ color: "#38bdf8" }}>Fut:</strong>{" "}
                <span style={{ fontFamily: "monospace", color: "#38bdf8", fontWeight: 700 }}>
                  ₹{Number(hovered.futPrice).toLocaleString("en-IN")}
                </span>
              </span>
            )}
            {hovered?.futBasis != null && (
              <span>
                <strong style={{ color: t.textMuted }}>Basis:</strong>{" "}
                <span style={{
                  fontFamily: "monospace",
                  fontWeight: 700,
                  color: hovered.futBasis >= 0 ? "#16a34a" : "#ef4444"
                }}>
                  {hovered.futBasis >= 0 ? "+" : ""}{hovered.futBasis}
                </span>
              </span>
            )}
            {hovered?.futQuadrant && (
              <span style={{
                fontSize: 10,
                fontWeight: 800,
                padding: "2px 6px",
                borderRadius: 4,
                background: isDark ? "rgba(56, 189, 248, 0.15)" : "#e0f2fe",
                color: isDark ? "#38bdf8" : "#0284c7"
              }}>
                {String(hovered.futQuadrant).replace(/_/g, " ")}{hovered.futQuadrantSource ? ` · ${hovered.futQuadrantSource === "INTRADAY" ? "30m" : "day"}` : ""}
              </span>
            )}
          </div>

          <div style={{ fontSize: isMobile ? 10 : 11.5, color: t.textMuted, fontWeight: 600 }}>
            {zoom > 1 ? `🔍 Zoom Active (${zoom}x) · Drag timeline to inspect` : "💡 Hover or drag to inspect any 5m bar"}
          </div>
        </div>
      </div>

      {/* FULLSCREEN MODAL OVERLAY */}
      {isFullscreen && (
        <div style={{
          position: "fixed",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: isDark ? "#060d18" : "#ffffff",
          zIndex: 999999,
          padding: "14px",
          display: "flex",
          flexDirection: "column",
          overflowY: "auto",
          WebkitOverflowScrolling: "touch"
        }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
            <div>
              <div style={{ fontSize: 16, fontWeight: 900, color: t.text }}>
                📈 Fullscreen Intraday Line Graph (09:15 → {fnoCloseTimeStrFor()})
              </div>
              <div style={{ fontSize: 11, color: t.textMuted }}>
                Spot: ₹{spot.toLocaleString("en-IN")} · Swipe horizontally to pan
              </div>
            </div>
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <button
                onClick={() => setZoom(z => (z === 1 ? 1.5 : z === 1.5 ? 2 : 1))}
                style={{
                  background: t.accentBg, border: `1px solid ${t.accent}`,
                  color: t.accentSub, borderRadius: 8, padding: "6px 12px",
                  fontSize: 12, fontWeight: 800, cursor: "pointer"
                }}>
                Zoom ({zoom}x)
              </button>
              <button
                onClick={() => setIsFullscreen(false)}
                style={{
                  background: isDark ? "#1e293b" : "#e2e8f0", border: "none",
                  color: t.text, borderRadius: 8, padding: "6px 14px",
                  fontSize: 14, fontWeight: 900, cursor: "pointer"
                }}>
                ✕ Close
              </button>
            </div>
          </div>

          <div style={{
            flex: 1,
            overflowX: "auto",
            WebkitOverflowScrolling: "touch",
            border: `1.5px solid ${t.border}`,
            borderRadius: 12,
            padding: "10px",
            background: t.surface
          }}>
            {renderSvgContent()}
          </div>
        </div>
      )}
    </>
  );
}

function getTodayDateKey() {
  try {
    const parts = new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date());
    const y = parts.find(p => p.type === "year")?.value;
    const m = parts.find(p => p.type === "month")?.value;
    const d = parts.find(p => p.type === "day")?.value;
    return `${y}-${m}-${d}`;
  } catch (e) {
    return new Date().toISOString().slice(0, 10);
  }
}

function mergeTimelineArrays(localArr = [], serverArr = []) {
  const map = new Map();
  const sessionStatus = getMarketSessionStatus();
  const nowIst = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const nowMins = nowIst.getHours() * 60 + nowIst.getMinutes();
  const isSunday = isMuhuratSessionToday(); // the Muhurat session, not any calendar Sunday
  const openMins = isSunday ? 840 : 555;
  const closeMins = isSunday ? 960 : fnoCloseMinsFor();
  const isLive = sessionStatus.isAutoActive;

  for (const item of (Array.isArray(localArr) ? localArr : [])) {
    if (item && item.time) {
      const m = item.minutes || 0;
      if (isLive && (m < openMins || m > nowMins)) continue;
      if (!isLive && m > closeMins) continue;
      map.set(item.time, item);
    }
  }
  for (const item of (Array.isArray(serverArr) ? serverArr : [])) {
    if (item && item.time) {
      const m = item.minutes || 0;
      if (isLive && (m < openMins || m > nowMins)) continue;
      if (!isLive && m > closeMins) continue;
      map.set(item.time, item);
    }
  }

  const raw = Array.from(map.values()).sort((a, b) => (a.minutes || 0) - (b.minutes || 0));
  if (raw.length <= 1) return raw;

  // Bridge any intraday gaps, but NEVER bridge into the future!
  const maxBridgeMins = isLive ? nowMins : closeMins;
  const bridged = [];
  for (let i = 0; i < raw.length; i++) {
    const cur = raw[i];
    if (cur.minutes > maxBridgeMins) continue;
    bridged.push(cur);
    const next = raw[i + 1];
    if (next && next.minutes - cur.minutes > 2 && next.minutes <= maxBridgeMins) {
      const gapSteps = next.minutes - cur.minutes;
      for (let m = cur.minutes + 1; m < next.minutes; m++) {
        const fraction = (m - cur.minutes) / gapSteps;
        const h = Math.floor(m / 60);
        const min = m % 60;
        const timeStr = String(h).padStart(2, "0") + ":" + String(min).padStart(2, "0");
        const put = Math.round(cur.putWriting + fraction * (next.putWriting - cur.putWriting));
        const call = Math.round(cur.callWriting + fraction * (next.callWriting - cur.callWriting));
        const spot = Number(((cur.spot || 25000) + fraction * ((next.spot || 25000) - (cur.spot || 25000))).toFixed(2));
        bridged.push({
          time: timeStr,
          minutes: m,
          putWriting: put,
          callWriting: call,
          netDiff: put - call,
          spot: spot,
          isLiveTick: false,
        });
      }
    }
  }

  return bridged;
}

const SHOW_UNPROVEN_KEY = "options_scanner_show_unproven_v1";

/** One line where the hidden panels were, with the switch to show them (display only). */
function HiddenPanelsNote({ show, onToggle, t, isMobile }) {
  return (
    <div data-testid="hidden-panels-note" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", margin: "0 0 16px", padding: "7px 12px", borderRadius: 8, border: `1px dashed ${t.border}`, fontSize: isMobile ? 11 : 12, color: t.textSub }}>
      <span>
        {show ? "Showing" : "Hidden"}: <strong style={{ color: t.text }}>Institutional radar</strong> and <strong style={{ color: t.text }}>Weekly outlook</strong> — no proven edge in the Nov–Dec 2026 signal audits (radar calls 33% right; weekly down calls 0 of 4).
      </span>
      <button type="button" onClick={onToggle} aria-pressed={show} style={{ font: "inherit", fontSize: isMobile ? 11.5 : 12, fontWeight: 700, padding: isMobile ? "7px 10px" : "4px 10px", borderRadius: 6, cursor: "pointer", border: `1px solid ${t.border}`, background: "transparent", color: t.text }}>
        {show ? "Hide them" : "Show them"}
      </button>
    </div>
  );
}

export function NiftyFlowView({ t, isDark }) {
  const { isMobile, isTablet, isDesktop } = useResponsive();
  // Panels with no proven edge in the Nov-Dec 2026 audits (Institutional radar, Weekly outlook) are hidden
  // unless the reader opens them (owner request 27-Dec-2026: "if something is not working, remove it").
  const [showUnproven, setShowUnproven] = useState(() => {
    try { return localStorage.getItem(SHOW_UNPROVEN_KEY) === "1"; } catch (e) { return false; }
  });
  const toggleUnproven = () => setShowUnproven((v) => {
    try { localStorage.setItem(SHOW_UNPROVEN_KEY, v ? "0" : "1"); } catch (e) {}
    return !v;
  });
  // Start the Weekly Outlook request with the page, in parallel with /api/nifty-oi (it needs none of it).
  useEffect(() => { if (showUnproven) { try { primeWeeklyOutlook(); } catch (e) {} } }, [showUnproven]);
  const [mobileView, setMobileView] = useState("chart"); // "chart", "argon", "both"
  const [oiData, setOiData] = useState(() => globalOiCache);
  const [argonData, setArgonData] = useState(() => globalArgonCache);
  const [loading, setLoading] = useState(() => !globalOiCache);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedDayIdx, setSelectedDayIdx] = useState(() => findBestSessionIndex(globalArgonCache?.sessions, globalArgonCache?.currentDay, globalArgonCache?.todaySession));
  const [syncingDoc, setSyncingDoc] = useState(false);
  const [docSyncMsg, setDocSyncMsg] = useState("");
  const [refreshIntervalSec, setRefreshIntervalSec] = useState(60); // 1-min (60s) or 2-min (120s) auto-refresh
  const [marketStatus, setMarketStatus] = useState(getMarketSessionStatus());

  // EOD Overnight Carry Track Record & History State
  const [eodHistory, setEodHistory] = useState(() => loadAndSanitizeStorageHistory());
  const [eodTab, setEodTab] = useState("decision"); // "decision" | "history"
  const [historyFilter, setHistoryFilter] = useState("ALL"); // "ALL" | "BTST" | "STBT" | "CASH" | "WIN"
  const [expandedHistoryId, setExpandedHistoryId] = useState(null);
  const [editingOpenId, setEditingOpenId] = useState(null);
  const [customOpenSpot, setCustomOpenSpot] = useState("");
  const [tvSignal, setTvSignal] = useState(null);

  // Restore settled session & timeline from localStorage on mount (instant display, zero delay across reloads)
  useEffect(() => {
    try {
      const storedSession = localStorage.getItem("nifty_saved_session_v3");
      if (storedSession) {
        const parsed = JSON.parse(storedSession);
        if (parsed && (parsed.spotPrice || parsed.strikes?.length)) {
          globalOiCache = parsed;
          setOiData(parsed);
        }
      }
    } catch (e) {
      console.warn("Could not load local session cache:", e);
    }

    try {
      const todayKey = getTodayDateKey();
      const stored = localStorage.getItem(`nifty_timeline_v2_${todayKey}`);
      if (stored) {
        const localArr = JSON.parse(stored);
        if (Array.isArray(localArr) && localArr.length > 0) {
          setOiData(prev => {
            if (!prev) return { intradayTimeline: localArr, strikes: [] };
            const merged = mergeTimelineArrays(localArr, prev.intradayTimeline || []);
            return { ...prev, intradayTimeline: merged };
          });
        }
      }
    } catch (e) {
      console.warn("Could not load local timeline:", e);
    }

    try {
      const storedArgon = localStorage.getItem("argon_cached_sessions_v2");
      if (storedArgon) {
        const cached = JSON.parse(storedArgon);
        if (cached?.sessions?.length) {
          globalArgonCache = cached;
          setArgonData(cached);
          const todayIdx = findBestSessionIndex(cached.sessions, cached.currentDay, cached.todaySession);
          setSelectedDayIdx(todayIdx);
        }
      }
    } catch (e) {
      console.warn("Could not load local argon cache:", e);
    }

    try {
      const storedHistory = localStorage.getItem("options_scanner_eod_history_v5");
      if (storedHistory) {
        const parsed = JSON.parse(storedHistory);
        if (Array.isArray(parsed) && parsed.length > 0) {
          // Sanitised: closed-weekend rows dropped, provisional (in-progress) rows not reloaded.
          setEodHistory(prev => mergeEodHistory(prev, eodRowsForStorage(parsed)));
        }
      } else {
        localStorage.removeItem("options_scanner_eod_history_v4");
      }
    } catch (e) {
      console.warn("Could not load local EOD history:", e);
    }
  }, []);

  // Check market status every 5 seconds without triggering re-render if unchanged
  // (also re-checked at once when the tab becomes visible / regains focus after a suspension)
  useEffect(() => {
    const recheck = () => {
      setMarketStatus(prev => {
        const next = getMarketSessionStatus();
        if (prev.isAutoActive !== next.isAutoActive || prev.reason !== next.reason) {
          return next;
        }
        return prev;
      });
    };
    const statusTimer = setInterval(recheck, 5000);
    document.addEventListener("visibilitychange", recheck);
    window.addEventListener("focus", recheck);
    window.addEventListener("pageshow", recheck);
    return () => {
      clearInterval(statusTimer);
      document.removeEventListener("visibilitychange", recheck);
      window.removeEventListener("focus", recheck);
      window.removeEventListener("pageshow", recheck);
    };
  }, []);

  // The auto-refresh hook restarts its countdown when the interval changes.
  const changeInterval = (sec) => {
    setRefreshIntervalSec(sec);
  };

  const [selectedExpiryTab, setSelectedExpiryTab] = useState("auto");

  // Everything the dashboard does with one /api/nifty-oi payload. Called by the poll below and by
  // the live stream (src/useLiveStream.js), which rebuilds the same payload shape from the VM relay.
  const applyNiftyOiData = (data, activeTab) => {
    const todayKey = getTodayDateKey();
    const sessionStatus = getMarketSessionStatus();
    const nowIst = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
    const nowMins = nowIst.getHours() * 60 + nowIst.getMinutes();
    const isSunday = isMuhuratSessionToday(); // the Muhurat session, not any calendar Sunday
    const openMins = isSunday ? 840 : 555;
    let finalTimeline = data.intradayTimeline || [];

    // Check local storage to merge past points collected during the day (ONLY for default/near expiry)
    const isNearOrAuto = activeTab === "auto" || activeTab === "near" || activeTab === "today" || !activeTab || data.expiryDate === data.rollover?.nearExpiry;
    // Before the open the payload is still the last session. Kept under today's date, its prices would
    // fill any minute the server misses this morning, so nothing is stored and an earlier copy is dropped.
    if (isNearOrAuto && !sessionStatus.isAutoActive && nowMins < openMins) {
      try { localStorage.removeItem(`nifty_timeline_v2_${todayKey}`); } catch (e) { /* storage blocked */ }
    } else if (isNearOrAuto) {
      try {
        const stored = localStorage.getItem(`nifty_timeline_v2_${todayKey}`);
        if (stored) {
          const localArr = JSON.parse(stored);
          if (Array.isArray(localArr) && localArr.length > 0) {
            const prevLen = finalTimeline.length;
            finalTimeline = mergeTimelineArrays(localArr, finalTimeline);

            // If client has more points than server (e.g. serverless cold start), sync back to server ONLY during active market and never with future ticks
            if (sessionStatus.isAutoActive && localArr.length > prevLen + 5) {
              const livePayload = finalTimeline.filter(pt => pt && pt.minutes >= openMins && pt.minutes <= nowMins);
              if (livePayload.length > 0) {
                fetch("/api/nifty-oi", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ timeline: livePayload })
                }).catch(() => {});
              }
            }
          }
        }
        if (finalTimeline.length > 0) {
          localStorage.setItem(`nifty_timeline_v2_${todayKey}`, JSON.stringify(finalTimeline));
        }
      } catch (e) {
        // ignore localStorage errors (e.g. incognito)
      }
    }

    // A refresh without the VM's NSE data carries no 10:00 plan or 09:30 range: keep the day's saved ones.
    const istDay = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    const keepSaved = (k) => (data[k]?.status !== "OK" && globalOiCache?.[k]?.status === "OK" && globalOiCache[k].date === istDay ? globalOiCache[k] : data[k]);
    const fullData = { ...data, intradayTimeline: finalTimeline, dayFixed: keepSaved("dayFixed"), openRange: keepSaved("openRange") };
    globalOiCache = fullData;
    setOiData(fullData);

    // Fetch latest real-time TradingView v4.3 Webhook Bridge signal
    fetch("/api/tv-webhook")
      .then(r => r.ok ? r.json() : null)
      .then(res => {
        if (res?.latestSignal) {
          setTvSignal(res.latestSignal);
        }
      })
      .catch(() => {});
    try {
      localStorage.setItem("nifty_saved_session_v3", JSON.stringify(fullData));
    } catch (e) {}

    // Sync EOD History
    if (data.eodHistory || data.eodDecision) {
      setEodHistory(prev => {
        let merged = prev;
        const serverRows = Array.isArray(data.eodHistory) ? data.eodHistory : [];
        if (serverRows.length > 0) {
          merged = mergeEodHistory(merged, serverRows);
        }
        // Today's row: trust the server's row when it sent one. Only when it did not (and only on
        // a session day, from a live — not settled-cache — payload) build a local provisional row
        // with the same lifecycle as the server (IN_PROGRESS until the verdict is final).
        const serverHasToday = serverRows.some(r => normalizeDateToIso(r?.isoDate || r?.date || r?.id) === todayKey);
        if (data.eodDecision && !serverHasToday && isSessionDate(todayKey) && data.isLive !== false && !data.isSettledSession) {
          const existing = merged.find(r => r.isoDate === todayKey) || null;
          const todayEntry = buildTodayEodRow({
            todayIso: todayKey,
            nowMins,
            timeStr: `${new Date().toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false })} IST`,
            dayName: new Date().toLocaleDateString("en-US", { timeZone: "Asia/Kolkata", weekday: "long" }),
            spot: data.spotPrice,
            // Same finalisation guard as the server: real NSE spot + post-freeze data time.
            spotIsReal: data.spotIsReal === true,
            nseDataMins: nseTimestampIstMinutes(data.timestamp, todayKey),
            floorStrike: data.floor,
            roofStrike: data.roof,
            eodDecision: data.eodDecision,
            existing,
            extra: {
              stopLoss: data.eodDecision.stopLoss,
              target: data.eodDecision.target,
              audit: data.eodDecision.audit,
            },
          });
          if (todayEntry && todayEntry !== existing) {
            merged = [todayEntry, ...merged.filter(r => r.isoDate !== todayKey)];
          }
        }
        try {
          // Provisional rows and closed-weekend rows are never written to localStorage.
          localStorage.setItem("options_scanner_eod_history_v5", JSON.stringify(eodRowsForStorage(merged)));
        } catch (e) {}
        return merged;
      });
    }
  };

  const fetchNiftyOi = async (overrideExpiry = null) => {
    try {
      const activeTab = overrideExpiry !== null ? overrideExpiry : selectedExpiryTab;
      const q = (activeTab && activeTab !== "auto") ? `?expiry=${encodeURIComponent(activeTab)}` : "";
      const res = await fetch(`/api/nifty-oi${q}`);
      if (res.ok) {
        const data = await res.json();
        applyNiftyOiData(data, activeTab);
        return { ok: true };
      }
      // Reported to the auto-refresh freshness badge (nothing else changes on failure).
      return { ok: false, error: `HTTP ${res.status}` };
    } catch (e) {
      console.error("Failed to load /api/nifty-oi:", e);
      return { ok: false, error: e?.message || "network error" };
    }
  };

  const fetchArgon = async (force = false) => {
    if (force) setSyncingDoc(true);
    try {
      const url = force ? `/api/argon?force=true&_t=${Date.now()}` : "/api/argon";
      const res = await fetch(url);
      if (res.ok) {
        const data = await res.json();
        const isPlaceholder = !data.isLive && (data.source?.includes("dynamic") || data.source?.includes("fallback") || data.sessions?.[0]?.stance?.includes("AWAITING"));
        if (!isPlaceholder && data?.sessions && data.sessions.length > 0) {
          globalArgonCache = data;
          setArgonData(data);
          try {
            localStorage.setItem("argon_cached_sessions_v2", JSON.stringify(data));
          } catch (e) {}
          if (data.sessions?.length) {
            const todayIdx = findBestSessionIndex(data.sessions, data.currentDay, data.todaySession);
            setSelectedDayIdx(todayIdx);
          }
          if (force) {
            setDocSyncMsg("Synced live!");
            setTimeout(() => setDocSyncMsg(""), 3500);
          }
          if (force) setSyncingDoc(false);
          return;
        }
      }
    } catch (e) {
      console.warn("Failed to load /api/argon, trying direct Google Doc client fetch:", e);
    }

    // Direct client fallback to Google Docs export (Access-Control-Allow-Origin: * allows client fetch)
    try {
      const directRes = await fetch("https://docs.google.com/document/d/1P21Ba9Jlf9Ebn2rTKW0rTyQtzR_oJCPCyqFq_5LRB_c/export?format=txt", {
        headers: { "Cache-Control": "no-cache" },
        signal: AbortSignal.timeout(9000),
      });
      if (directRes.ok) {
        const text = await directRes.text();
        const calibrated = parseCalibratedPlan(text);
        const sessions = calibrated.length ? calibrated : parseArgonDocClient(text);
        if (sessions && (sessions.length >= 4 || isCalibratedSessions(sessions))) {
          const { dayName, dayNum } = getIstDayInfo();
          const targetDay = dayNum === 0 ? "Monday" : dayNum === 6 ? "Friday" : dayName;
          const todaySession = sessions.find(s => s.day?.toLowerCase() === targetDay.toLowerCase()) || sessions[0];
          const clientData = {
            success: true,
            isLive: true,
            source: "client_direct_gdoc",
            updatedAt: new Date().toISOString(),
            docUrl: "https://docs.google.com/document/d/1P21Ba9Jlf9Ebn2rTKW0rTyQtzR_oJCPCyqFq_5LRB_c/edit?usp=sharing",
            sessions,
            todaySession,
            currentDay: dayName,
          };
          globalArgonCache = clientData;
          setArgonData(clientData);
          try {
            localStorage.setItem("argon_cached_sessions_v2", JSON.stringify(clientData));
          } catch (e) {}

          // Silent sync back to server Redis so all other devices and future requests have it
          fetch("/api/argon", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sessions }),
          }).catch(() => {});

          const todayIdx = findBestSessionIndex(sessions, dayName, todaySession);
          setSelectedDayIdx(todayIdx);
          if (force) {
            setDocSyncMsg("Direct Doc Synced!");
            setTimeout(() => setDocSyncMsg(""), 3500);
          }
          if (force) setSyncingDoc(false);
          return;
        }
      }
    } catch (e) {
      console.error("Direct Google Doc client fetch also failed:", e);
      if (force) {
        setDocSyncMsg("Sync failed, check connection");
        setTimeout(() => setDocSyncMsg(""), 4000);
      }
    } finally {
      if (force) setSyncingDoc(false);
    }
  };

  // Auto-refresh of the option chain (src/useAutoRefresh.js): wall-clock schedule, active only
  // while the market session is live, immediate refresh on tab resume / session open, one final
  // refresh shortly after the close. Always calls the latest fetchNiftyOi (current expiry tab).
  // Live stream from the VM relay (phase 2; off unless VITE_STREAM_URL is set). It feeds the near /
  // auto view only; while it is live the 60 s polling pauses, and it resumes as soon as the stream
  // is lost, so the dashboard never depends on the VM alone.
  const streamTabRef = useRef(selectedExpiryTab);
  streamTabRef.current = selectedExpiryTab;
  const isNearView = ["auto", "near", "today"].includes(selectedExpiryTab);
  const liveStream = useLiveStream({
    enabled: marketStatus.isAutoActive && isNearView,
    onPayload: (payload) => applyNiftyOiData(payload, streamTabRef.current),
  });
  const streamLive = liveStream.status === "live";

  const autoRefresh = useAutoRefresh({
    refresh: () => fetchNiftyOi(),
    intervalSec: refreshIntervalSec,
    enabled: marketStatus.isAutoActive && !streamLive,
  });
  // The freshness badge reads the stream's last update while the stream is live.
  const freshness = streamLive
    ? { ...autoRefresh, lastSuccessAt: liveStream.lastPayloadAt ?? autoRefresh.lastSuccessAt, lastError: null }
    : autoRefresh;

  // Manual Refresh / initial load: same fetches as before, through the auto-refresh guard so the
  // schedule restarts from here and requests never overlap.
  const loadAll = async () => {
    setRefreshing(true);
    await autoRefresh.refreshNow(async () => {
      const [oiResult] = await Promise.all([fetchNiftyOi(), fetchArgon()]);
      return oiResult;
    });
    setRefreshing(false);
    setLoading(false);
  };

  useEffect(() => {
    loadAll();
  }, []);

  const countdown = autoRefresh.remainingSec;

  const maxBarVal = useMemo(() => {
    if (!oiData?.strikes?.length) return 100000;
    let max = 10000;
    oiData.strikes.forEach(s => {
      max = Math.max(max, Math.abs(s.putDeltaOI || 0), Math.abs(s.callDeltaOI || 0));
    });
    return max;
  }, [oiData]);

  if (loading && !oiData) {
    return (
      <div style={{ padding: "40px 14px", textAlign: "center", color: t.textMuted }}>
        <div style={{ fontSize: 28, marginBottom: 12 }}>⚡</div>
        <div style={{ fontSize: 14, fontWeight: 700 }}>Connecting to Nifty Option Chain & Weekly Prediction…</div>
        {/* The Weekly Outlook does not depend on the live chain: show it while the chain loads. */}
        {showUnproven && (
          <div style={{ maxWidth: 900, margin: "20px auto 0", textAlign: "left" }}>
            <WeeklyOutlookCard t={t} isDark={isDark} isMobile={isMobile} />
          </div>
        )}
      </div>
    );
  }

  const spot = oiData?.spotPrice || 22696.65;
  const floor = oiData?.floor || 22600;
  const roof = oiData?.roof || 22800;
  const strikes = oiData?.strikes || [];
  const currentSession = argonData?.sessions?.[selectedDayIdx] || null;

  const isSupportHeavier = oiData?.balanceStatus?.toLowerCase().includes("support");
  const isResistanceHeavier = oiData?.balanceStatus?.toLowerCase().includes("resistance");

  return (
    <div style={{ padding: isMobile ? "10px" : "16px 20px", maxWidth: 1400, margin: "0 auto" }}>
      {/* ── DATA-QUALITY STRIP (12-Nov: never show a history-based conclusion on missing data silently) ── */}
      <DataQualityStrip dataQuality={oiData?.dataQuality} isDark={isDark} isMobile={isMobile} />
      {/* ── TOP LIVE CONSOLIDATOR BANNER ── */}
      <div style={{
        background: t.surface,
        border: `1.5px solid ${t.border}`,
        borderRadius: 12,
        padding: isMobile ? "12px 14px" : "16px 20px",
        marginBottom: 16,
        boxShadow: "0 4px 14px rgba(0,0,0,0.06)"
      }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 10 }}>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: isMobile ? 16 : isTablet ? 18 : 20, fontWeight: 900, color: t.text }}>⚡ NIFTY LIVE OI CONSOLIDATOR</span>
              <span style={{
                background: isSupportHeavier ? (isDark ? "#052e16" : "#dcfce7") : isResistanceHeavier ? (isDark ? "#2d0a0a" : "#fee2e2") : (isDark ? "#1e293b" : "#f1f5f9"),
                color: isSupportHeavier ? "#16a34a" : isResistanceHeavier ? "#ef4444" : "#d97706",
                padding: "3px 8px", borderRadius: 6, fontSize: isMobile ? 11 : 12, fontWeight: 800,
                border: `1px solid ${isSupportHeavier ? "#16a34a44" : isResistanceHeavier ? "#ef444444" : "#d9770644"}`
              }}>
                {oiData?.balanceStatus || "Balanced"}
              </span>
              <span style={{ fontSize: isMobile ? 11 : 12, color: t.textMuted }}>
                ● {oiData?.timestamp || "Live"} · Expiry {oiData?.expiryDate || "Near"}
              </span>
            </div>
            <div style={{ fontSize: isMobile ? 11.5 : 12.5, color: t.textSub, marginTop: 4 }}>
              <strong>Action Bias:</strong> {oiData?.recommendation || "Evaluate support/resistance before entering stock options."}
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            {/* INTERVAL SELECTOR */}
            {marketStatus.isAutoActive && (
              <div style={{
                display: "flex", alignItems: "center", gap: 3,
                background: isDark ? "#0f172a" : "#f1f5f9",
                padding: "3px 6px", borderRadius: 8, border: `1px solid ${t.border}`
              }}>
                <span style={{ fontSize: isMobile ? 10 : 11, color: t.textMuted, fontWeight: 700, marginRight: 2 }}>Auto:</span>
                {[
                  { label: "1 min", sec: 60 },
                  { label: "2 min", sec: 120 },
                  { label: "5 min", sec: 300 },
                ].map(opt => (
                  <button
                    key={opt.sec}
                    onClick={() => changeInterval(opt.sec)}
                    style={{
                      background: refreshIntervalSec === opt.sec ? t.accent : "transparent",
                      color: refreshIntervalSec === opt.sec ? "#fff" : t.textMuted,
                      border: "none",
                      borderRadius: 4, padding: isMobile ? "3px 7px" : "4px 9px",
                      fontSize: isMobile ? 10 : 11.5, fontWeight: 800, cursor: "pointer",
                      WebkitTapHighlightColor: "transparent"
                    }}>
                    {opt.label}
                  </button>
                ))}
              </div>
            )}

            {/* COUNTDOWN OR PAUSED STATUS BADGE */}
            {marketStatus.isAutoActive ? (
              <div style={{
                display: "flex", alignItems: "center", gap: 6,
                fontSize: isMobile ? 11 : 12, color: t.textMuted,
                background: isDark ? "#0f172a" : "#f1f5f9",
                padding: isMobile ? "5px 9px" : "6px 12px", borderRadius: 6,
                border: `1px solid ${t.border}`,
                fontFamily: "monospace"
              }}>
                <span style={{ display: "inline-block", width: 7, height: 7, borderRadius: "50%", background: streamLive ? "#3b82f6" : "#22c55e" }} />
                {streamLive
                  ? "LIVE STREAM"
                  : liveStream.status === "lost"
                  ? `Stream lost · polling ${Math.floor(countdown / 60)}:${(countdown % 60).toString().padStart(2, "0")}`
                  : `${Math.floor(countdown / 60)}:${(countdown % 60).toString().padStart(2, "0")}`}
              </div>
            ) : (
              <div style={{
                display: "flex", alignItems: "center", gap: 6,
                fontSize: isMobile ? 11 : 12, color: isDark ? "#fbbf24" : "#b45309",
                background: isDark ? "#291e05" : "#fefce8",
                padding: isMobile ? "5px 10px" : "6px 12px", borderRadius: 6,
                border: `1px solid ${isDark ? "#78350f" : "#fef08a"}`,
                fontFamily: "monospace", fontWeight: 700
              }}>
                <span style={{ display: "inline-block", width: 7, height: 7, borderRadius: "50%", background: "#f59e0b" }} />
                ⏸️ {marketStatus.reason}
              </div>
            )}

            {/* DATA FRESHNESS (Updated HH:MM:SS IST · age; amber/red stale state in market hours) */}
            <DataFreshnessBadge t={t} isDark={isDark} isMobile={isMobile} auto={freshness} live={marketStatus.isAutoActive} />

            <button onClick={loadAll} disabled={refreshing} style={{
              background: t.accentBg, border: `1px solid ${t.accent}`,
              color: t.accentSub, borderRadius: 8, padding: isMobile ? "7px 12px" : "8px 14px",
              fontSize: isMobile ? 12 : 13, fontWeight: 700, cursor: refreshing ? "default" : "pointer",
              WebkitTapHighlightColor: "transparent"
            }}>
              {refreshing ? "Refreshing…" : "🔄 Refresh"}
            </button>
          </div>
        </div>

        {/* METRICS ROW (2x2 on mobile, 2x2 on tablet, 4-col on desktop) */}
        <div style={{
          display: "grid",
          gridTemplateColumns: isMobile ? "1fr 1fr" : isTablet ? "repeat(2, 1fr)" : "repeat(4, 1fr)",
          gap: isMobile ? 8 : 12,
          marginTop: 14,
          paddingTop: 14,
          borderTop: `1px solid ${t.border}`
        }}>
          <div style={{ background: isDark ? "#0a1628" : "#f8fafc", padding: isMobile ? "10px 12px" : "14px 16px", borderRadius: 10, border: `1px solid ${t.border}` }}>
            <div style={{ fontSize: isMobile ? 10 : 11.5, color: t.textMuted, textTransform: "uppercase", fontWeight: 700 }}>Nifty Spot</div>
            <div style={{ fontFamily: "monospace", fontSize: isMobile ? 17 : isTablet ? 22 : 25, fontWeight: 900, color: t.text, margin: "3px 0" }}>
              ₹{spot.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </div>
            <div style={{ fontSize: isMobile ? 9.5 : 11, color: t.textSub }}>Current Index Price</div>
          </div>

          <div style={{ background: isDark ? "#052e16" : "#f0fdf4", padding: isMobile ? "10px 12px" : "14px 16px", borderRadius: 10, border: "1px solid #16a34a44" }}>
            <div style={{ fontSize: isMobile ? 10 : 11.5, color: "#16a34a", textTransform: "uppercase", fontWeight: 800 }}>Floor (Support)</div>
            <div style={{ fontFamily: "monospace", fontSize: isMobile ? 17 : isTablet ? 22 : 25, fontWeight: 900, color: "#16a34a", margin: "3px 0" }}>
              {floor}
            </div>
            <div style={{ fontSize: isMobile ? 9.5 : 11, color: isDark ? "#86efac" : "#15803d" }}>{oiData?.floorShift || "Support holding"}</div>
            <PanelDataMarker panel={oiData?.dataQuality?.panels?.floorRoof} isDark={isDark} isMobile={isMobile} />
          </div>

          <div style={{ background: isDark ? "#2d0a0a" : "#fef2f2", padding: isMobile ? "10px 12px" : "14px 16px", borderRadius: 10, border: "1px solid #ef444444" }}>
            <div style={{ fontSize: isMobile ? 10 : 11.5, color: "#ef4444", textTransform: "uppercase", fontWeight: 800 }}>Roof (Resistance)</div>
            <div style={{ fontFamily: "monospace", fontSize: isMobile ? 17 : isTablet ? 22 : 25, fontWeight: 900, color: "#ef4444", margin: "3px 0" }}>
              {roof}
            </div>
            <div style={{ fontSize: isMobile ? 9.5 : 11, color: isDark ? "#fca5a5" : "#b91c1c" }}>{oiData?.roofShift || "Resistance holding"}</div>
          </div>

          <div style={{ background: isDark ? "#0a1628" : "#f8fafc", padding: isMobile ? "10px 12px" : "14px 16px", borderRadius: 10, border: `1px solid ${t.border}` }}>
            <div style={{ fontSize: isMobile ? 10 : 11.5, color: t.textMuted, textTransform: "uppercase", fontWeight: 700 }}>Intraday Writing (ΔOI)</div>
            <div style={{ fontFamily: "monospace", fontSize: isMobile ? 13 : isTablet ? 15 : 17, fontWeight: 800, color: t.text, margin: "4px 0" }}>
              <span style={{ color: "#16a34a" }}>Put: {oiData?.totalPutWritingFormatted || "—"}</span> vs <span style={{ color: "#ef4444" }}>Call: {oiData?.totalCallWritingFormatted || "—"}</span>
            </div>
            <div style={{ fontSize: isMobile ? 9.5 : 11, color: t.textSub, display: "flex", alignItems: "center", flexWrap: "wrap", gap: 5, marginTop: 2 }}>
              <span>Cum. PCR: <strong>{Number(oiData?.pcr || 1.0).toFixed(2)}</strong> · Day ΔPCR: <strong>{Number(oiData?.deltaPcr || 1.0).toFixed(2)}</strong></span>
              {(() => {
                const p = Number(oiData?.pcr || 1.0);
                if (p >= 1.65) return <span style={{ background: "#dc262622", color: "#ef4444", border: "1px solid #ef4444", borderRadius: 4, padding: "1px 5px", fontSize: 9, fontWeight: 800 }}>🚨 5Y PEAK OVERBOUGHT (≥1.65)</span>;
                if (p >= 1.40) return <span style={{ background: "#f9731622", color: "#f97316", border: "1px solid #f97316", borderRadius: 4, padding: "1px 5px", fontSize: 9, fontWeight: 800 }}>⚠️ OVERBOUGHT (≥1.40)</span>;
                if (p <= 0.52) return <span style={{ background: "#16a34a22", color: "#16a34a", border: "1px solid #16a34a", borderRadius: 4, padding: "1px 5px", fontSize: 9, fontWeight: 800 }}>🚀 5Y CAPITULATION FLOOR (≤0.52)</span>;
                if (p <= 0.65) return <span style={{ background: "#3b82f622", color: "#3b82f6", border: "1px solid #3b82f6", borderRadius: 4, padding: "1px 5px", fontSize: 9, fontWeight: 800 }}>⚠️ OVERSOLD (≤0.65)</span>;
                return null;
              })()}
              {oiData?.nearPcr && Number(oiData.nearPcr) !== Number(oiData.pcr) && (
                <span style={{ fontSize: 9, color: t.textMuted }} title="Near-money strike slice (+/- 550 pts)">
                  (Near: {Number(oiData.nearPcr).toFixed(2)})
                </span>
              )}
              {Number(oiData?.pcr || 1.0) >= 1.40 && (
                <span style={{ fontSize: 9.5, fontWeight: 800, padding: "1px 6px", borderRadius: 4, background: "#ea580c22", color: "#f97316", border: "1px solid #ea580c55" }}>
                  ⚠️ OVERBOUGHT
                </span>
              )}
              {Number(oiData?.pcr || 1.0) <= 0.65 && (
                <span style={{ fontSize: 9.5, fontWeight: 800, padding: "1px 6px", borderRadius: 4, background: "#9333ea22", color: "#c084fc", border: "1px solid #9333ea55" }}>
                  ⚠️ OVERSOLD
                </span>
              )}
              {Number(oiData?.pcr || 1.0) > 0.65 && Number(oiData?.pcr || 1.0) < 1.40 && (Number(oiData?.deltaPcr || 1.0) >= 1.25 || (Number(oiData?.pcr || 1.0) >= 1.15 && Number(oiData?.deltaPcr || 1.0) >= 1.10)) && (
                <span style={{ fontSize: 9.5, fontWeight: 800, padding: "1px 5px", borderRadius: 4, background: "#16a34a22", color: "#16a34a", border: "1px solid #16a34a44" }}>
                  🟢 BULLISH PCR
                </span>
              )}
              {Number(oiData?.pcr || 1.0) > 0.65 && Number(oiData?.pcr || 1.0) < 1.40 && (Number(oiData?.deltaPcr || 1.0) <= 0.80 || (Number(oiData?.pcr || 1.0) <= 0.88 && Number(oiData?.deltaPcr || 1.0) <= 0.90)) && (
                <span style={{ fontSize: 9.5, fontWeight: 800, padding: "1px 5px", borderRadius: 4, background: "#ef444422", color: "#ef4444", border: "1px solid #ef444444" }}>
                  🔴 BEARISH PCR
                </span>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* ── ⚡ SMART MONEY FUTURES & OPTIONS FUSION STRIP ── */}
      {Boolean(oiData?.futures || oiData?.fusion) && (() => {
        const fut = oiData?.futures;
        const fusion = oiData?.fusion || oiData?.eodDecision?.fusion;
        const quadrant = fusion?.quadrantInfo || (fut ? classifyFuturesQuadrant(fut) : null);
        const isBasisPos = (fut?.rawBasis || 0) >= 0;
        // Day view (src/dayPlan.js): the 10:00 plan and the headline; live views pass the clock so candles close on time.
        // Before the open, and on closed days, the payload is still the last session: its date says whose prices these are.
        const istNow = new Date(Date.now() + 330 * 60000);
        const istDay = istNow.toISOString().slice(0, 10);
        const sessionDay = oiData?.isLive ? istDay : oiData?.timelineRef?.iso || oiData?.dayFixed?.date || istDay;
        const dayView = computeDayPlan({
          timeline: oiData?.intradayTimeline,
          nowMins: oiData?.isLive ? istNow.getUTCHours() * 60 + istNow.getUTCMinutes() : null,
          date: sessionDay,
          today: istDay,
          quadrant: fut?.quadrantDay?.quadrant || quadrant?.quadrant || null,
          lean: oiData?.positioning?.status === "OK" ? oiData.positioning.open?.lean || null : null,
          official: oiData?.openRange || null, // NSE high/low at 09:30, saved by the server
          dayFixed: oiData?.dayFixed || null, // the 10:00 range and plan, saved by the server
          dayType: oiData?.dayType || null,
          pivots: oiData?.pivots || null, // last week's and last month's, from the VM
        });
        const tt = oiData?.turnTracker;
        const rel = planRelation(dayView, tt);
        const turnLine = tt?.status === "OK" && tt.stage && tt.stage !== "NO_TURN"
          ? `${tt.stageLabel}${tt.direction ? ` ${tt.direction.toLowerCase()}` : ""}${rel ? ` (${rel})` : ""}`
          : tt?.status === "OK" ? "no turn" : "";
        const basisColor = (fut?.rawBasis || 0) < 0 ? "#ef4444" : (fut?.adjustedBasisSpread || 0) >= -5 ? "#16a34a" : "#d97706";

        return (
          <div style={{
            background: isDark ? "#081324" : "#f0fdfa",
            border: `1.5px solid ${isDark ? "#1e3a8a66" : "#0d948833"}`,
            borderRadius: 12,
            padding: isMobile ? "12px 14px" : "14px 18px",
            marginBottom: 16,
            boxShadow: "0 4px 14px rgba(0,0,0,0.06)",
          }}>
            {/* Header */}
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6, marginBottom: 10 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ fontSize: isMobile ? 13 : 15, fontWeight: 900, color: t.text, display: "flex", alignItems: "center", gap: 6 }}>
                  ⚡ SMART MONEY FUTURES + OPTIONS FUSION
                </span>
                {fut?.isStale && (
                  <span style={{ fontSize: 9.5, fontWeight: 700, padding: "1px 6px", borderRadius: 4, background: "#f59e0b22", color: "#f59e0b", border: "1px solid #f59e0b44" }}>
                    Cached Snapshot
                  </span>
                )}
              </div>
              <div style={{ fontSize: isMobile ? 10.5 : 11.5, color: t.textSub, fontWeight: 600 }}>
                Near + Next Month Co-integration · Dynamic Fair-Value Spread
              </div>
            </div>

            {/* DAY VIEW — primary reading (src/dayPlan.js): range or trend day fixed at 10:00, and the levels that
                change it. TURN WATCH below is the old Turn Tracker, folded (no proven edge). Display only. */}
            <DayBiasPanel view={dayView} session={sessionDay === istDay ? null : sessionDay} t={t} isDark={isDark} isMobile={isMobile} />
            <details data-testid="turn-watch" style={{ marginBottom: 8 }}>
              <summary style={{ cursor: "pointer", fontSize: isMobile ? 11.5 : 12.5, fontWeight: 700, color: t.textSub, padding: "2px 0" }}>
                Turn watch{turnLine ? `: ${turnLine}` : ""} <span style={{ fontWeight: 600, color: t.textMuted }}>· counter-moves from the day's high or low, no proven edge</span>
              </summary>
              <div style={{ marginTop: 6 }}>
                <TurnTrackerPanel tracker={oiData?.turnTracker} t={t} isDark={isDark} isMobile={isMobile} />
                <PanelDataMarker panel={oiData?.dataQuality?.panels?.turnTracker} isDark={isDark} isMobile={isMobile} />
              </div>
            </details>

            {/* Puts against calls by strike + trend/range odds and likely range (display only) */}
            <PositioningPanel positioning={oiData?.positioning} dayType={oiData?.dayType} dayFixed={oiData?.dayFixed} spot={oiData?.spotPrice} t={t} isDark={isDark} isMobile={isMobile} />

            {/* Whole-day reading — small reference line (still what fusion, vetoes, sizing and EOD use) */}
            <div style={{ fontSize: isMobile ? 10 : 11, color: t.textSub, lineHeight: 1.45, marginTop: 6, paddingTop: 6, borderTop: `1px dashed ${t.border}` }}
              title="Whole-day reading: price and combined futures OI vs the previous close (OI falls back to the session open, labelled, when the previous close is not recorded or the contract rolled) and the fusion scenario. This is what the webhook validation, vetoes, sizing and the EOD score use.">
              <strong style={{ color: t.textMuted, textTransform: "uppercase", fontSize: isMobile ? 9.5 : 10 }}>Whole day (reference):</strong>{" "}
              Futures ₹{(fut?.lastPrice || spot).toLocaleString("en-IN", { maximumFractionDigits: 2 })}{" "}
              ({(fut?.priceChange || 0) >= 0 ? "+" : ""}{fut?.priceChange ?? "0"} pts {fut?.priceChangeBase === "SESSION_OPEN" ? "vs open" : "vs prev close"}) ·{" "}
              <strong style={{ color: quadrant?.color || t.textSub }}>{quadrant?.label || "NEUTRAL / CONSOLIDATION"}</strong>{" "}
              (ΔOI {fut?.combinedOiChangePct >= 0 ? "+" : ""}{fut?.combinedOiChangePct ?? 0}%{" "}
              {fut?.oiChangeBase === "PREV_CLOSE" ? "vs prev close" : "since open"}
              {fut?.oiChangeBase === "PREV_CLOSE" && Number.isFinite(Number(fut?.sessionOiChangePct))
                ? `; since open ${Number(fut.sessionOiChangePct) >= 0 ? "+" : ""}${fut.sessionOiChangePct}%`
                : fut?.oiChangeNote ? `: ${fut.oiChangeNote}` : ""}){" "}
              <span title="The exchange's live OI is provisional; NSE's final end-of-day OI is published ~18:00 IST (Official close panel below)." style={{ fontSize: isMobile ? 9 : 9.5, fontWeight: 700, padding: "0 5px", borderRadius: 4, background: "#f59e0b22", color: "#d97706" }}>LIVE OI · PROVISIONAL</span>{" "}
              · basis {fut?.rawBasis ?? "—"} ·{" "}
              Fusion: <strong style={{ color: fusion?.color || t.text }}>{fusion?.badge || "⚪ BALANCED FLOW"}</strong>
              {fusion?.eodCarryVeto ? ` · Veto: ${fusion.eodCarryVeto.replace("_", " ")}` : fusion?.actionableVerdict ? ` · ${fusion.actionableVerdict}` : ""}
              {fut?.isStale ? " · cached snapshot" : ""}
            </div>
            {fusion?.quadrantSource === "DAY" && fusion?.quadrantIntraday?.available && (
              <div style={{ fontSize: isMobile ? 9.5 : 10, color: t.textMuted, lineHeight: 1.4, marginTop: 2 }} title="Shown for information only: does not drive fusion, vetoes, sizing or the EOD score (set FUSION_QUADRANT_MODE=intraday to opt in).">
                Last {fusion.quadrantIntraday.windowMins} min (reference): <strong style={{ color: fusion.quadrantIntraday.color || t.textSub }}>{fusion.quadrantIntraday.label}</strong> ({fusion.quadrantIntraday.window})
              </div>
            )}
            <PanelDataMarker panel={oiData?.dataQuality?.panels?.intradayQuadrant} isDark={isDark} isMobile={isMobile} />

            {/* Official close: NSE's final end-of-day futures figures vs the live reading (display only) */}
            <OfficialClosePanel t={t} isDark={isDark} isMobile={isMobile} />

            {/* TradingView v4.3 Real-Time Webhook Bridge Live Strip */}
            {tvSignal && (() => {
              const tone = tvSignalTone(tvSignal);
              const pal = {
                VETO: { bg: isDark ? "rgba(239,68,68,0.18)" : "#fee2e2", border: "#ef4444", text: "#ef4444" },
                BLOCKED: { bg: isDark ? "rgba(148,163,184,0.16)" : "#f1f5f9", border: "#94a3b8", text: t.textSub },
                INFO: { bg: isDark ? "rgba(148,163,184,0.16)" : "#f1f5f9", border: "#94a3b8", text: t.textSub },
                LONG: { bg: isDark ? "rgba(16,185,129,0.18)" : "#ecfdf5", border: "#10b981", text: "#16a34a" },
                SHORT: { bg: isDark ? "rgba(245,158,11,0.18)" : "#fef3c7", border: "#f59e0b", text: "#d97706" },
              }[tone.kind];
              return (
              <div style={{
                marginTop: 10,
                padding: "8px 12px",
                borderRadius: 8,
                background: pal.bg,
                border: `1px solid ${pal.border}`,
                display: "flex",
                flexDirection: "column",
                gap: 6,
              }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8, flexWrap: "wrap" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span style={{ fontSize: 9.5, fontWeight: 900, padding: "2px 6px", borderRadius: 4, background: isDark ? "#0f172a" : "#ffffff", color: t.text, border: `1px solid ${t.border}` }}>
                    ⚡ TV v4.3 BRIDGE
                  </span>
                  <span style={{
                    fontSize: 11,
                    fontWeight: 900,
                    color: pal.text,
                  }}>
                    {tone.icon} {tvSignal.decision} · {tvSignal.grade} ({tvSignal.direction})
                    {tone.note ? <span style={{ fontWeight: 700 }}> · {tone.note}</span> : null}
                  </span>
                  <span style={{ fontSize: 10.5, fontWeight: 700, color: t.textSub }}>
                    Size: <strong style={{ color: t.text }}>{tvSignal.recommendedLots} Lot(s)</strong> ({tvSignal.tier})
                  </span>
                  {tvSignal.entryPrice > 0 && (
                    <span style={{ fontSize: 10.5, color: t.textMuted }}>
                      Entry: ₹{tvSignal.entryPrice} {tvSignal.stopLoss > 0 ? `| SL: ₹${tvSignal.stopLoss}` : ""}
                    </span>
                  )}
                </div>
                {(formatSignalStamp(tvSignal) || tvSignal.istTime) && (
                  <span
                    title="When the scanner received this TradingView alert (IST)"
                    style={{
                      marginLeft: "auto",
                      fontSize: isMobile ? 10 : 10.5,
                      fontWeight: 800,
                      padding: "2px 7px",
                      borderRadius: 4,
                      whiteSpace: "nowrap",
                      background: isDark ? "#0f172a" : "#ffffff",
                      color: t.text,
                      border: `1px solid ${t.border}`,
                    }}
                  >
                    🕒 {formatSignalStamp(tvSignal) || tvSignal.istTime}
                  </span>
                )}
                </div>
                {tvSignal.reasoning && (
                  <div style={{ fontSize: 10, color: t.textMuted, fontStyle: "italic" }}>
                    {tvSignal.reasoning}
                  </div>
                )}
              </div>
              );
            })()}
          </div>
        );
      })()}

      {/* ── 🧠 SMART MONEY & INSTITUTIONAL RADAR ── hidden unless shown (no proven edge, signal audits Nov-Dec 2026) */}
      <HiddenPanelsNote show={showUnproven} onToggle={toggleUnproven} t={t} isMobile={isMobile} />
      {oiData?.smartMoney && showUnproven && (
        <div style={{
          background: t.surface,
          border: `1.5px solid ${t.border}`,
          borderRadius: 12,
          padding: isMobile ? "12px 14px" : "16px 20px",
          marginBottom: 16,
          boxShadow: "0 4px 14px rgba(0,0,0,0.06)"
        }}>
          {/* Header Row */}
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: isMobile ? 14 : 16, fontWeight: 900, color: t.text }}>
                🧠 SMART MONEY &amp; INSTITUTIONAL RADAR
              </span>
              <span style={{
                fontSize: isMobile ? 10.5 : 11.5,
                fontWeight: 800,
                padding: "3px 9px",
                borderRadius: 6,
                background: oiData.smartMoney.bias === "BULLISH"
                  ? (isDark ? "#052e16" : "#dcfce7")
                  : oiData.smartMoney.bias === "BEARISH"
                  ? (isDark ? "#2d0a0a" : "#fee2e2")
                  : (isDark ? "#1e293b" : "#f1f5f9"),
                color: oiData.smartMoney.bias === "BULLISH"
                  ? "#16a34a"
                  : oiData.smartMoney.bias === "BEARISH"
                  ? "#ef4444"
                  : "#d97706",
                border: `1px solid ${
                  oiData.smartMoney.bias === "BULLISH" ? "#16a34a44" : oiData.smartMoney.bias === "BEARISH" ? "#ef444444" : "#d9770644"
                }`
              }}>
                {oiData.smartMoney.stance}
              </span>
            </div>

            <div style={{
              fontSize: isMobile ? 11 : 12.5,
              fontWeight: 800,
              color: oiData.smartMoney.conviction >= 75 ? "#16a34a" : oiData.smartMoney.conviction >= 65 ? "#d97706" : t.textMuted,
              display: "flex",
              alignItems: "center",
              gap: 5
            }}>
              <span>Conviction:</span>
              <span style={{ fontFamily: "monospace", fontSize: isMobile ? 12 : 13.5, background: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.05)", padding: "2px 6px", borderRadius: 4 }}>
                {oiData.smartMoney.conviction}%
              </span>
            </div>
          </div>

          {/* Action Interpretation Text */}
          <div style={{
            fontSize: isMobile ? 11.5 : 13,
            lineHeight: 1.55,
            color: t.text,
            background: isDark ? "#081324" : "#f8fafc",
            padding: isMobile ? "8px 10px" : "10px 14px",
            borderRadius: 8,
            borderLeft: `4px solid ${
              oiData.smartMoney.bias === "BULLISH" ? "#16a34a" : oiData.smartMoney.bias === "BEARISH" ? "#ef4444" : t.accent
            }`,
            marginBottom: 12
          }}>
            <strong style={{ color: t.accentSub }}>Institutional Footprint: </strong>
            {oiData.smartMoney.action}
          </div>

          {/* 4 Footprint Metric Tiles */}
          <div style={{
            display: "grid",
            gridTemplateColumns: isMobile ? "1fr 1fr" : isTablet ? "repeat(2, 1fr)" : "repeat(4, 1fr)",
            gap: isMobile ? 8 : 10,
            marginBottom: 10
          }}>
            {/* Tile 1: Support Floor Migration */}
            <div style={{ background: isDark ? "#061a10" : "#f0fdf4", padding: "10px 12px", borderRadius: 8, border: "1px solid #16a34a33" }}>
              <div style={{ fontSize: isMobile ? 9.5 : 10.5, color: "#16a34a", fontWeight: 800, textTransform: "uppercase" }}>Floor Migration</div>
              <div style={{ fontSize: isMobile ? 11 : 12, fontWeight: 700, color: t.text, marginTop: 3 }}>
                {oiData.smartMoney.floorMigration}
              </div>
            </div>

            {/* Tile 2: Ceiling Migration */}
            <div style={{ background: isDark ? "#1f0909" : "#fef2f2", padding: "10px 12px", borderRadius: 8, border: "1px solid #ef444433" }}>
              <div style={{ fontSize: isMobile ? 9.5 : 10.5, color: "#ef4444", fontWeight: 800, textTransform: "uppercase" }}>Ceiling Migration</div>
              <div style={{ fontSize: isMobile ? 11 : 12, fontWeight: 700, color: t.text, marginTop: 3 }}>
                {oiData.smartMoney.roofMigration}
              </div>
            </div>

            {/* Tile 3: ATM Corridor Flow (±200 pts) */}
            <div style={{ background: isDark ? "#0b1526" : "#f8fafc", padding: "10px 12px", borderRadius: 8, border: `1px solid ${t.border}` }}>
              <div style={{ fontSize: isMobile ? 9.5 : 10.5, color: t.textMuted, fontWeight: 800, textTransform: "uppercase" }}>ATM Corridor (±200)</div>
              <div style={{ fontSize: isMobile ? 11 : 12, fontWeight: 800, marginTop: 3, fontFamily: "monospace" }}>
                <span style={{ color: "#16a34a" }}>P: {oiData.smartMoney.instPutWritingFormatted}</span> vs <span style={{ color: "#ef4444" }}>C: {oiData.smartMoney.instCallWritingFormatted}</span>
              </div>
              <div style={{ fontSize: isMobile ? 9 : 10, color: t.textSub, marginTop: 2 }}>{oiData.smartMoney.putDominance}% Put Dominance</div>
            </div>

            {/* Tile 4: Max Pain Pinning Target */}
            <div style={{ background: isDark ? "#0b1526" : "#f8fafc", padding: "10px 12px", borderRadius: 8, border: `1px solid ${t.border}` }}>
              <div style={{ fontSize: isMobile ? 9.5 : 10.5, color: t.textMuted, fontWeight: 800, textTransform: "uppercase" }}>Max Pain (Writers' Pin)</div>
              <div style={{ fontSize: isMobile ? 15 : 17, fontWeight: 900, color: t.text, fontFamily: "monospace", marginTop: 2 }}>
                {oiData.smartMoney.maxPainStrike}
              </div>
              <div style={{ fontSize: isMobile ? 9 : 10, color: t.textSub }}>Minimum Loss Target</div>
            </div>
          </div>

          {/* 30-MIN MACRO (2x 15m CANDLE) ACTIONABLE REVERSAL CARD */}
          {oiData.smartMoney.macroTurn?.isTriggered ? (
            <div style={{
              background: oiData.smartMoney.macroTurn.direction === "BEARISH_TURN"
                ? (isDark ? "#2d0a0a" : "#fef2f2")
                : (isDark ? "#052e16" : "#f0fdf4"),
              border: `1.5px solid ${oiData.smartMoney.macroTurn.direction === "BEARISH_TURN" ? "#ef4444" : "#16a34a"}`,
              borderRadius: 8,
              padding: isMobile ? "12px 12px" : "14px 16px",
              marginTop: 6
            }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
                <span style={{
                  fontSize: isMobile ? 12.5 : 14,
                  fontWeight: 900,
                  color: oiData.smartMoney.macroTurn.direction === "BEARISH_TURN" ? "#ef4444" : "#16a34a",
                  display: "flex",
                  alignItems: "center",
                  gap: 6
                }}>
                  {oiData.smartMoney.macroTurn.title}
                </span>
                <span style={{
                  fontSize: isMobile ? 11 : 12,
                  fontWeight: 800,
                  background: oiData.smartMoney.macroTurn.direction === "BEARISH_TURN" ? "#ef444422" : "#16a34a22",
                  color: oiData.smartMoney.macroTurn.direction === "BEARISH_TURN" ? "#ef4444" : "#16a34a",
                  padding: "3px 9px",
                  borderRadius: 6,
                  border: `1px solid ${oiData.smartMoney.macroTurn.direction === "BEARISH_TURN" ? "#ef444455" : "#16a34a55"}`
                }}>
                  Target Move: {oiData.smartMoney.macroTurn.targetMove}
                </span>
              </div>

              <div style={{ fontSize: isMobile ? 11.5 : 13, color: t.text, fontWeight: 700, marginBottom: 8, lineHeight: 1.55 }}>
                🎯 <strong>Actionable Setup:</strong> {oiData.smartMoney.macroTurn.action}
              </div>

              {/* 2x 15m Candle Evidence Grid */}
              <div style={{
                display: "grid",
                gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr",
                gap: 6,
                background: isDark ? "rgba(0,0,0,0.35)" : "rgba(255,255,255,0.7)",
                padding: "8px 12px",
                borderRadius: 6,
                fontSize: isMobile ? 10.5 : 11.5,
                fontFamily: "monospace",
                color: t.textSub,
                marginBottom: 8
              }}>
                <div>• {oiData.smartMoney.macroTurn.candle1}</div>
                <div>• {oiData.smartMoney.macroTurn.candle2}</div>
              </div>

              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6, fontSize: isMobile ? 10.5 : 11.5, color: t.textMuted }}>
                <span>{oiData.smartMoney.macroTurn.summary}</span>
                <span style={{ color: "#ef4444", fontWeight: 800 }}>⛔ Invalidation: {oiData.smartMoney.macroTurn.invalidation}</span>
              </div>
            </div>
          ) : (
            /* Normal 30-Min In-Sync Strip */
            <div style={{
              fontSize: isMobile ? 10.5 : 11.5,
              padding: "8px 12px",
              borderRadius: 6,
              background: isDark ? "#0a1322" : "#f1f5f9",
              border: `1px solid ${t.border}`,
              color: t.textMuted,
              fontWeight: 700,
              display: "flex",
              alignItems: "center",
              gap: 6,
              lineHeight: 1.5
            }}>
              {oiData.smartMoney.trapAlert || "● 30-Min Flow In-Sync: Price action aligned with institutional writing flow."}
            </div>
          )}
          <PanelDataMarker panel={oiData?.dataQuality?.panels?.radar30} isDark={isDark} isMobile={isMobile} />
          <TurnRadarRow tracker={oiData?.turnTracker} isDark={isDark} isMobile={isMobile} t={t} />
        </div>
      )}

      {/* ── 🌙 EOD OVERNIGHT CARRY DECISION (BTST / STBT) & TRACK RECORD ── */}
      {(oiData?.eodDecision || oiData?.smartMoney?.eodDecision) && (() => {
        const eod = oiData.eodDecision || oiData.smartMoney.eodDecision;
        const isBull = eod.bias === "BULLISH";
        const isBear = eod.bias === "BEARISH";
        const color = isBull ? "#16a34a" : isBear ? "#ef4444" : "#d97706";
        const bgTint = isBull
          ? (isDark ? "#052e16" : "#f0fdf4")
          : isBear
          ? (isDark ? "#2d0a0a" : "#fef2f2")
          : (isDark ? "#291804" : "#fffbeb");
        const borderTint = isBull ? "#16a34a55" : isBear ? "#ef444455" : "#d9770655";

        // Performance metrics from eodHistory (src/eodTrackRecord.js computeEodTrackStats):
        // headline = rows recorded by the running system; hand-entered seed rows shown separately.
        // IN_PROGRESS and UNRESOLVED rows count neither in the win rate nor as cash days.
        const trackStats = computeEodTrackStats(eodHistory);
        const liveStats = trackStats.live;
        const seedStats = trackStats.seed;
        const winRateText = formatEodWinRate(liveStats); // "7/10 (70.0%)" / "… — too few to judge"
        const winRateShort = liveStats.resolved > 0
          ? `${liveStats.wins}/${liveStats.resolved}${liveStats.tooFew ? " (too few)" : ` · ${liveStats.winRatePct.toFixed(1)}%`}`
          : "too few";
        // The win rate counts carry calls only (BTST/STBT); "do not carry" days are scored separately by
        // the no-carry check, so the headline can sit unchanged for weeks of cash days — say so.
        const lastCarry = (eodHistory || []).filter(r => r && r.source !== "seed" && (r.bias === "BULLISH" || r.bias === "BEARISH")).map(r => r.isoDate).sort().pop() || null;
        const noCarryText = liveStats.cashChecked > 0 ? `no-carry right ${liveStats.cashCorrect}/${liveStats.cashChecked}` : "no-carry not checked yet";
        const seedWinRateText = seedStats.resolved > 0 ? `${seedStats.wins}/${seedStats.resolved} (${seedStats.winRatePct.toFixed(1)}%)` : "none";
        const netPts = liveStats.netPts;
        const netPtsFormatted = `${netPts >= 0 ? "+" : ""}${netPts.toFixed(1)}`;
        const isCashRow = h => h.outcome === "PRESERVED_CASH" && h.bias !== "BULLISH" && h.bias !== "BEARISH";

        // Filtered items
        const filteredHistory = (eodHistory || []).filter(h => {
          if (historyFilter === "BTST") return h.verdict && h.verdict.includes("BTST");
          if (historyFilter === "STBT") return h.verdict && h.verdict.includes("STBT");
          if (historyFilter === "CASH") return isCashRow(h);
          if (historyFilter === "WIN") return h.outcome === "WIN";
          return true;
        });
        const cashFilterCount = (eodHistory || []).filter(isCashRow).length;
        const winFilterCount = (eodHistory || []).filter(h => h.outcome === "WIN").length;

        const handleSaveCustomOpen = (id) => {
          const num = Number(customOpenSpot);
          if (!num || isNaN(num) || num <= 0) return;
          setEodHistory(prev => {
            const updated = prev.map(item => {
              if ((item.id === id || item.date === id) && (item.outcome === "PENDING" || item.outcome === "UNRESOLVED")) {
                const diff = Number((num - (item.entrySpot || num)).toFixed(1));
                let outcome = "PENDING";
                let gapPts = diff;
                if (item.bias === "BULLISH") {
                  gapPts = diff;
                  outcome = diff > 0 ? "WIN" : "LOSS";
                } else if (item.bias === "BEARISH") {
                  gapPts = -diff;
                  outcome = diff < 0 ? "WIN" : "LOSS";
                } else {
                  gapPts = 0;
                  outcome = "PRESERVED_CASH";
                }
                return {
                  ...item,
                  nextDayOpen: num,
                  gapPts,
                  outcome,
                  resolvedFrom: { date: null, time: null, source: "manual" },
                  notes: `Resolved open at ${num} (${gapPts >= 0 ? "+" : ""}${gapPts} pts)`
                };
              }
              return item;
            });
            try {
              localStorage.setItem("options_scanner_eod_history_v5", JSON.stringify(eodRowsForStorage(updated)));
              fetch("/api/nifty-oi", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ action: "sync_eod_history", history: updated })
              }).catch(() => {});
            } catch (e) {}
            return updated;
          });
          setEditingOpenId(null);
          setCustomOpenSpot("");
        };

        return (
          <div style={{
            background: t.surface,
            border: `1.5px solid ${t.border}`,
            borderRadius: 12,
            padding: isMobile ? "12px 14px" : "16px 20px",
            marginBottom: 16,
            boxShadow: "0 4px 14px rgba(0,0,0,0.06)",
          }}>
            {/* Header Row with View Tabs */}
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span style={{ fontSize: isMobile ? 14 : 16, fontWeight: 900, color: t.text }}>
                  🌙 EOD OVERNIGHT CARRY DECISION (BTST / STBT)
                </span>
                <span style={{
                  fontSize: isMobile ? 10 : 11,
                  fontWeight: 800,
                  padding: "3px 8px",
                  borderRadius: 6,
                  background: isDark ? "#1e293b" : "#f1f5f9",
                  color: t.textSub,
                  border: `1px solid ${t.border}`,
                }}>
                  {eod.statusLabel}
                </span>
              </div>
              <PanelDataMarker panel={oiData?.dataQuality?.panels?.eod} isDark={isDark} isMobile={isMobile} style={{ width: "100%" }} />

              {/* View Switcher Pills */}
              <div style={{
                display: "flex",
                gap: 4,
                background: isDark ? "#0f172a" : "#f1f5f9",
                padding: "3px 4px",
                borderRadius: 8,
                border: `1px solid ${t.border}`,
              }}>
                <button
                  onClick={() => setEodTab("decision")}
                  style={{
                    padding: "4px 10px",
                    borderRadius: 6,
                    fontSize: isMobile ? 10.5 : 11.5,
                    fontWeight: 800,
                    cursor: "pointer",
                    border: "none",
                    background: eodTab === "decision" ? t.accent : "transparent",
                    color: eodTab === "decision" ? "#ffffff" : t.textMuted,
                    transition: "all 0.15s ease",
                  }}
                >
                  🎯 Today's Decision
                </button>
                <button
                  onClick={() => setEodTab("history")}
                  style={{
                    padding: "4px 10px",
                    borderRadius: 6,
                    fontSize: isMobile ? 10.5 : 11.5,
                    fontWeight: 800,
                    cursor: "pointer",
                    border: "none",
                    background: eodTab === "history" ? t.accent : "transparent",
                    color: eodTab === "history" ? "#ffffff" : t.textMuted,
                    transition: "all 0.15s ease",
                    display: "flex",
                    alignItems: "center",
                    gap: 5,
                  }}
                >
                  <span>📜 Track Record</span>
                  <span style={{
                    fontSize: 9.5,
                    padding: "1px 5px",
                    borderRadius: 4,
                    background: eodTab === "history" ? "rgba(255,255,255,0.25)" : (isDark ? "#1e293b" : "#e2e8f0"),
                    color: eodTab === "history" ? "#ffffff" : t.text,
                    fontWeight: 900,
                  }}>
                    {winRateShort} Win
                  </span>
                </button>
              </div>
            </div>

            {/* TAB 1: CURRENT SESSION DECISION */}
            {eodTab === "decision" && (
              <>
                {/* VERDICT CARD — final verdict and results first; the long audit below is collapsed */}
                <EodVerdictCard card={eod.card} t={t} isDark={isDark} isMobile={isMobile} />
                {/* Weekly Outlook — shadow, display only (GET /api/swing; docs/weekly-outlook.md); hidden unless shown */}
                {showUnproven && <WeeklyOutlookCard t={t} isDark={isDark} isMobile={isMobile} />}
                {/* Swing levels and the short-on-rise paper test (src/swingLevels.js), display only */}
                <SwingLevelsCard oiData={oiData} t={t} isDark={isDark} isMobile={isMobile} />
                {/* PCR and Nifty, intraday and daily (src/pcrChart.js), display only */}
                <PcrChartCard oiData={oiData} t={t} isDark={isDark} isMobile={isMobile} />
                <details open={!eod.card} style={{ marginBottom: 8 }}>
                  <summary style={{ cursor: "pointer", fontSize: isMobile ? 11.5 : 12.5, fontWeight: 800, color: t.textSub, padding: "4px 0", marginBottom: 6 }}>
                    Full EOD audit and detail
                  </summary>
                {/* Conviction & Sizing Status Pill */}
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
                  <span style={{ fontSize: isMobile ? 11 : 12, color: t.textSub, fontWeight: 700 }}>
                    Target Morning Open Continuation · Invalidation Stop at Floor ({oiData?.floor}) / Roof ({oiData?.roof})
                  </span>
                  <span style={{
                    fontSize: isMobile ? 11 : 12,
                    fontWeight: 800,
                    padding: "3px 9px",
                    borderRadius: 6,
                    background: bgTint,
                    color: color,
                    border: `1px solid ${borderTint}`,
                  }}>
                    {eod.bias === "NEUTRAL" || eod.conviction == null ? (
                      <span title="No carry: no agreement figure; distance of the score to each threshold instead">
                        {eod.thresholdDistance?.text || `Score: ${eod.score > 0 ? `+${eod.score}` : eod.score}`}
                      </span>
                    ) : (
                      <>
                        <span title={eod.convictionLabel || "Agreement score (rule-based, not a probability)"}>
                          Agreement {eod.conviction}/100{eod.agreement ? ` (${eod.agreement.groupsAgreeing.length}/3 groups)` : ""} · rule-based, not a probability
                        </span> · Score: {eod.score > 0 ? `+${eod.score}` : eod.score}
                      </>
                    )}
                  </span>
                </div>

                {/* Verdict Banner */}
                <div style={{
                  background: bgTint,
                  border: `1.5px solid ${borderTint}`,
                  borderRadius: 8,
                  padding: isMobile ? "12px" : "14px 16px",
                  marginBottom: 10,
                }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6, marginBottom: 6 }}>
                    <span style={{
                      fontSize: isMobile ? 14 : 16,
                      fontWeight: 900,
                      color: color,
                      letterSpacing: "0.2px",
                    }}>
                      {eod.verdict}
                    </span>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      {eod.stopLoss && (
                        <span style={{
                          fontSize: isMobile ? 10.5 : 11.5,
                          fontWeight: 800,
                          color: "#ef4444",
                          padding: "2px 8px",
                          borderRadius: 4,
                          background: isDark ? "rgba(239,68,68,0.18)" : "#fee2e2",
                          border: "1px solid #ef444466",
                        }}>
                          🛑 Strict SL: {eod.stopLoss}
                        </span>
                      )}
                      {eod.target && (
                        <span style={{
                          fontSize: isMobile ? 10.5 : 11.5,
                          fontWeight: 800,
                          color: "#16a34a",
                          padding: "2px 8px",
                          borderRadius: 4,
                          background: isDark ? "rgba(22,163,74,0.18)" : "#dcfce7",
                          border: "1px solid #16a34a66",
                        }}>
                          🎯 Target: {eod.target}
                        </span>
                      )}
                      <span style={{
                        fontSize: isMobile ? 11 : 12,
                        fontWeight: 800,
                        color: color,
                        padding: "2px 8px",
                        borderRadius: 4,
                        background: isDark ? "rgba(0,0,0,0.3)" : "rgba(255,255,255,0.7)",
                        border: `1px solid ${borderTint}`,
                      }}>
                        Recommended Sizing: {eod.sizing}
                      </span>
                    </div>
                  </div>
                  <div style={{ fontSize: isMobile ? 11.5 : 12.5, color: t.text, fontWeight: 600, lineHeight: 1.55 }}>
                    {eod.action}
                  </div>
                </div>

                {/* PCR Extreme Sentiment Warning Banner */}
                {eod.pcrWarning && (
                  <div style={{
                    background: isDark ? "#2a1508" : "#fff7ed",
                    border: "1px solid #f9731666",
                    borderRadius: 8,
                    padding: "8px 12px",
                    fontSize: isMobile ? 10.5 : 11.5,
                    color: isDark ? "#fdba74" : "#c2410c",
                    lineHeight: 1.5,
                    marginBottom: 10,
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                  }}>
                    <span style={{ fontSize: 16 }}>⚠️</span>
                    <div>
                      <strong>PCR Extreme Warning:</strong> {eod.pcrWarning}. The market is stretched to extreme sentiment boundaries. High probability of contrarian mean-reversion pullbacks or sharp short squeezes. Sizing is strictly throttled.
                    </div>
                  </div>
                )}

                {/* Friday Weekend Risk Banner */}
                {eod.isFriday && (
                  <div style={{
                    background: isDark ? "#2a1e05" : "#fefce8",
                    border: "1px solid #eab30866",
                    borderRadius: 8,
                    padding: "8px 12px",
                    fontSize: isMobile ? 10.5 : 11.5,
                    color: isDark ? "#fde047" : "#854d0e",
                    lineHeight: 1.5,
                    marginBottom: 10,
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                  }}>
                    <span style={{ fontSize: 15 }}>⚠️</span>
                    <div>
                      <strong>Friday Weekend Decay Rule:</strong> Weekend carry incurs 48 hours of theta decay + global weekend event risk. Sizing is strictly capped at 50% max, requiring score ≥ 4. If signals are mixed, capital is preserved in 100% Cash.
                    </div>
                  </div>
                )}

                {/* 4-Pill Confluence Audit Grid */}
                <div style={{
                  display: "grid",
                  gridTemplateColumns: isMobile ? "1fr" : "repeat(2, 1fr)",
                  gap: 8,
                  marginBottom: 8,
                }}>
                  {(eod.audit || []).map((item, idx) => {
                    const itemBull = item.status === "BULLISH" || (item.status && item.status.includes("PUT_BLITZ")) || item.status === "BULLISH_VETO";
                    const itemBear = item.status === "BEARISH" || (item.status && item.status.includes("CALL_BLITZ")) || item.status === "BEARISH_VETO";
                    const isPcrWarn = item.warning || item.status === "EXTREME_OVERBOUGHT" || item.status === "EXTREME_OVERSOLD" || item.status === "HISTORICAL_PEAK_OVERBOUGHT" || item.status === "HISTORICAL_CAPITULATION_FLOOR";
                    const isPending = item.status === "AWAITING_DATA" || item.status === "MONITORING";
                    const itemColor = isPcrWarn
                      ? "#f97316"
                      : itemBull
                      ? "#16a34a"
                      : itemBear
                      ? "#ef4444"
                      : isPending
                      ? (isDark ? "#38bdf8" : "#0284c7")
                      : t.textMuted;
                    const itemBg = isPcrWarn
                      ? (isDark ? "#2a150833" : "#fff7ed")
                      : itemBull
                      ? (isDark ? "#052e1633" : "#f0fdf4")
                      : itemBear
                      ? (isDark ? "#2d0a0a33" : "#fef2f2")
                      : isPending
                      ? (isDark ? "#0c4a6e33" : "#f0f9ff")
                      : (isDark ? "#18181b33" : "#f9fafb");
                    const itemBorder = isPcrWarn
                      ? "#f9731644"
                      : itemBull
                      ? "#16a34a33"
                      : itemBear
                      ? "#ef444433"
                      : isPending
                      ? (isDark ? "#38bdf833" : "#bae6fd")
                      : t.border;

                    return (
                      <div key={idx} style={{
                        background: itemBg,
                        border: `1px solid ${itemBorder}`,
                        borderRadius: 6,
                        padding: "8px 10px",
                      }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 3 }}>
                          <span style={{ fontSize: isMobile ? 10.5 : 11, fontWeight: 800, color: t.textSub }}>
                            {item.label}
                          </span>
                          <span style={{ fontSize: 10, fontWeight: 900, color: itemColor }}>
                            {item.impact}
                          </span>
                        </div>
                        <div style={{ fontSize: isMobile ? 11 : 11.5, fontWeight: 700, color: itemColor, lineHeight: 1.4 }}>
                          {item.detail}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Timing / Invalidation Footer */}
                <div style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: 6,
                  fontSize: isMobile ? 10 : 11,
                  color: t.textMuted,
                  borderTop: `1px solid ${t.border}`,
                  paddingTop: 8,
                  marginTop: 4,
                  marginBottom: 10,
                }}>
                  <span>⏱️ <strong>Execution:</strong> Enter between 15:10 – 15:25 IST as post-market auction settles.</span>
                  <span>⛔ <strong>Stop / Invalidation:</strong> Exit at morning open if Nifty breaks Floor ({oiData?.floor}) or Roof ({oiData?.roof}).</span>
                </div>

                </details>

                {/* Quick Link to Track Record */}
                <div
                  onClick={() => setEodTab("history")}
                  style={{
                    background: isDark ? "#0f172a" : "#f8fafc",
                    border: `1px dashed ${t.border}`,
                    borderRadius: 8,
                    padding: "8px 12px",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    cursor: "pointer",
                    fontSize: isMobile ? 11 : 12,
                    fontWeight: 700,
                    color: t.accent,
                  }}
                >
                  <span>
                    📜 View Track Record &amp; Audit Log ({liveStats.sessions} recorded sessions · carry win rate {winRateText} · {noCarryText}{lastCarry ? ` · last carry call ${lastCarry}` : ""})
                    <span style={{ color: t.textMuted, fontWeight: 600 }}> · Hand-entered (before 7 Nov 2026): {seedWinRateText}</span>
                  </span>
                  <span>Review Past Trades →</span>
                </div>
              </>
            )}

            {/* TAB 2: HISTORICAL TRACK RECORD & AUDIT LOG */}
            {eodTab === "history" && (
              <div>
                {/* Performance Metrics Dashboard */}
                <div style={{
                  display: "grid",
                  gridTemplateColumns: isMobile ? "repeat(2, 1fr)" : "repeat(4, 1fr)",
                  gap: 8,
                  marginBottom: 12,
                }}>
                  <div style={{
                    background: isDark ? "#052e16" : "#f0fdf4",
                    border: "1px solid #16a34a44",
                    borderRadius: 8,
                    padding: "10px 12px",
                  }}>
                    <div style={{ fontSize: 10, fontWeight: 800, color: "#16a34a", textTransform: "uppercase" }}>Carried Win Rate · Recorded live</div>
                    <div style={{ fontSize: isMobile ? 18 : 22, fontWeight: 900, color: "#16a34a", margin: "2px 0" }}>
                      {liveStats.resolved > 0 ? `${liveStats.wins}/${liveStats.resolved}` : "—"}
                      {liveStats.resolved > 0 && (
                        <span style={{ fontSize: isMobile ? 12 : 14, fontWeight: 800, marginLeft: 6 }}>
                          {liveStats.winRatePct.toFixed(1)}%
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: 9.5, color: isDark ? "#86efac" : "#15803d" }}>
                      {liveStats.tooFew ? `Too few to judge (${liveStats.resolved} resolved carr${liveStats.resolved === 1 ? "y" : "ies"}; ≥10 needed)` : `${liveStats.wins} wins / ${liveStats.resolved} resolved carries`}
                      {(liveStats.pending + liveStats.unresolved + liveStats.inProgress) > 0 && ` · ${liveStats.pending} pending · ${liveStats.unresolved} unresolved · ${liveStats.inProgress} in progress (not scored)`}
                    </div>
                    <div style={{ fontSize: 9.5, color: t.textMuted, marginTop: 3 }}>
                      Hand-entered (before 7 Nov 2026): {seedWinRateText}
                    </div>
                  </div>

                  <div style={{
                    background: isDark ? "#0a1628" : "#f8fafc",
                    border: `1px solid ${t.border}`,
                    borderRadius: 8,
                    padding: "10px 12px",
                  }}>
                    <div style={{ fontSize: 10, fontWeight: 800, color: t.textMuted, textTransform: "uppercase" }}>Net Gap Points</div>
                    <div style={{ fontSize: isMobile ? 18 : 22, fontWeight: 900, color: netPts >= 0 ? "#16a34a" : "#ef4444", margin: "2px 0" }}>
                      {netPtsFormatted} pts
                    </div>
                    <div style={{ fontSize: 9.5, color: t.textSub }}>Morning gaps of resolved recorded-live carries</div>
                    <div style={{ fontSize: 9.5, color: t.textMuted, marginTop: 3 }}>
                      Hand-entered: {`${seedStats.netPts >= 0 ? "+" : ""}${seedStats.netPts.toFixed(1)}`} pts
                    </div>
                  </div>

                  <div style={{
                    background: isDark ? "#291804" : "#fffbeb",
                    border: "1px solid #d9770644",
                    borderRadius: 8,
                    padding: "10px 12px",
                  }}>
                    <div style={{ fontSize: 10, fontWeight: 800, color: "#d97706", textTransform: "uppercase" }}>Capital Preserved</div>
                    <div style={{ fontSize: isMobile ? 18 : 22, fontWeight: 900, color: "#d97706", margin: "2px 0" }}>
                      {liveStats.cashDays} Days
                    </div>
                    <div style={{ fontSize: 9.5, color: isDark ? "#fde047" : "#b45309" }}>Recorded-live no-carry days (final verdicts only)</div>
                    <div style={{ fontSize: 9.5, color: t.textMuted, marginTop: 3 }}>
                      {liveStats.cashChecked > 0
                        ? `No-carry correct: ${liveStats.cashCorrect}/${liveStats.cashChecked} (next open within ±0.35%)`
                        : "No-carry check: no next opens recorded yet"}
                    </div>
                    <div style={{ fontSize: 9.5, color: t.textMuted, marginTop: 3 }}>
                      Hand-entered: {seedStats.cashDays} days
                    </div>
                  </div>

                  <div style={{
                    background: isDark ? "#0f172a" : "#f1f5f9",
                    border: `1px solid ${t.border}`,
                    borderRadius: 8,
                    padding: "10px 12px",
                  }}>
                    <div style={{ fontSize: 10, fontWeight: 800, color: t.textMuted, textTransform: "uppercase" }}>Total Sessions</div>
                    <div style={{ fontSize: isMobile ? 18 : 22, fontWeight: 900, color: t.text, margin: "2px 0" }}>
                      {liveStats.sessions}
                    </div>
                    <div style={{ fontSize: 9.5, color: t.textSub }}>
                      Recorded-live EOD decisions{liveStats.inProgress > 0 ? ` (+${liveStats.inProgress} in progress)` : ""}
                    </div>
                    <div style={{ fontSize: 9.5, color: t.textMuted, marginTop: 3 }}>
                      Hand-entered: {seedStats.sessions}
                    </div>
                  </div>
                </div>

                {/* Filter Pills */}
                <div style={{ display: "flex", gap: 5, flexWrap: "wrap", marginBottom: 12 }}>
                  {[
                    { id: "ALL", label: `All (${eodHistory.length})` },
                    { id: "BTST", label: `🟢 BTST CE (${eodHistory.filter(h => h.verdict && h.verdict.includes("BTST")).length})` },
                    { id: "STBT", label: `🔴 STBT PE (${eodHistory.filter(h => h.verdict && h.verdict.includes("STBT")).length})` },
                    { id: "CASH", label: `🛡️ Cash Preserved (${cashFilterCount})` },
                    { id: "WIN", label: `✅ Wins Only (${winFilterCount})` },
                  ].map(f => (
                    <button
                      key={f.id}
                      onClick={() => setHistoryFilter(f.id)}
                      style={{
                        padding: "5px 10px",
                        borderRadius: 6,
                        fontSize: isMobile ? 10 : 11,
                        fontWeight: 800,
                        cursor: "pointer",
                        border: `1px solid ${historyFilter === f.id ? t.accent : t.border}`,
                        background: historyFilter === f.id ? (isDark ? "#1e3a8a33" : "#eff6ff") : "transparent",
                        color: historyFilter === f.id ? t.accent : t.textMuted,
                      }}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>

                {/* History Session Cards List */}
                <div style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 520, overflowY: "auto", paddingRight: 4 }}>
                  {filteredHistory.map((item, idx) => {
                    const isBTST = item.verdict && item.verdict.includes("BTST");
                    const isSTBT = item.verdict && item.verdict.includes("STBT");
                    const isCash = item.verdict && item.verdict.includes("CASH");
                    const cardBorder = isBTST ? "#16a34a44" : isSTBT ? "#ef444444" : "#d9770644";
                    const isExpanded = expandedHistoryId === item.id;
                    const isWin = item.outcome === "WIN";
                    const isLoss = item.outcome === "LOSS";
                    const isPending = item.outcome === "PENDING";
                    const isInProgress = item.outcome === "IN_PROGRESS";
                    const isUnresolved = item.outcome === "UNRESOLVED";
                    const canResolveOpen = isPending || isUnresolved;
                    const isHandEntered = isSeedRow(item);
                    const smallMarker = {
                      fontSize: 9,
                      fontWeight: 700,
                      padding: "1px 5px",
                      borderRadius: 3,
                      border: `1px solid ${t.border}`,
                      color: t.textMuted,
                      background: "transparent",
                    };

                    return (
                      <div
                        key={item.id || idx}
                        style={{
                          background: isDark ? "#0f172a" : "#f8fafc",
                          border: `1px solid ${cardBorder}`,
                          borderRadius: 8,
                          padding: isMobile ? "10px 12px" : "12px 14px",
                          transition: "all 0.15s ease",
                        }}
                      >
                        {/* Top Row: Date, Verdict Badge, Outcome */}
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6, marginBottom: 6 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <span style={{ fontSize: isMobile ? 11 : 12, fontWeight: 900, color: t.text }}>
                              📅 {item.date} {item.dayName ? `(${item.dayName})` : ""}
                            </span>
                            <span style={{
                              fontSize: 10,
                              fontWeight: 800,
                              padding: "2px 7px",
                              borderRadius: 4,
                              background: isBTST ? "#16a34a22" : isSTBT ? "#ef444422" : "#d9770622",
                              color: isBTST ? "#16a34a" : isSTBT ? "#ef4444" : "#d97706",
                              border: `1px solid ${cardBorder}`,
                            }}>
                              {item.verdict}
                            </span>
                            {isHandEntered && (
                              <span style={smallMarker} title="Typed into the source before 7 Nov 2026 (verdict written afterwards) — not recorded by the running system">
                                hand-entered
                              </span>
                            )}
                            {item.repaired && (
                              <span style={{ ...smallMarker, cursor: "help" }} title={item.notes || "Repaired"}>
                                repaired
                              </span>
                            )}
                          </div>

                          {/* Outcome Pill */}
                          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                            {isWin && (
                              <span style={{ fontSize: 10.5, fontWeight: 900, padding: "2px 8px", borderRadius: 4, background: "#16a34a", color: "#ffffff" }}>
                                ✅ WIN {item.gapPts != null ? `(${item.gapPts >= 0 ? "+" : ""}${item.gapPts} pts)` : ""}
                              </span>
                            )}
                            {isLoss && (
                              <span style={{ fontSize: 10.5, fontWeight: 900, padding: "2px 8px", borderRadius: 4, background: "#ef4444", color: "#ffffff" }}>
                                ❌ LOSS {item.gapPts != null ? `(${item.gapPts >= 0 ? "+" : ""}${item.gapPts} pts)` : ""}
                              </span>
                            )}
                            {item.outcome === "PRESERVED_CASH" && (
                              <span style={{ fontSize: 10.5, fontWeight: 900, padding: "2px 8px", borderRadius: 4, background: "#d97706", color: "#ffffff" }}>
                                🛡️ CASH PRESERVED
                              </span>
                            )}
                            {isPending && (
                              <span style={{ fontSize: 10.5, fontWeight: 900, padding: "2px 8px", borderRadius: 4, background: isDark ? "#334155" : "#e2e8f0", color: t.textSub }}>
                                ⏳ PENDING OPEN
                              </span>
                            )}
                            {isInProgress && (
                              <span title={item.notes || "session in progress — verdict not final"} style={{ fontSize: 10.5, fontWeight: 800, padding: "2px 8px", borderRadius: 4, background: "transparent", color: t.textSub, border: `1px solid ${t.border}` }}>
                                In progress
                              </span>
                            )}
                            {isUnresolved && (
                              <span title={item.notes || "next session's opening price not available"} style={{ fontSize: 10.5, fontWeight: 800, padding: "2px 8px", borderRadius: 4, background: isDark ? "#334155" : "#e2e8f0", color: isDark ? "#94a3b8" : "#64748b" }}>
                                {eodUnresolvedLabel(item)}
                              </span>
                            )}
                          </div>
                        </div>

                        {/* Middle Row: Trade Details & Gap Points */}
                        <div style={{
                          display: "grid",
                          gridTemplateColumns: isMobile ? "1fr" : "1.2fr 1fr",
                          gap: 6,
                          fontSize: isMobile ? 10.5 : 11.5,
                          marginBottom: 6,
                          background: isDark ? "#1e293b44" : "#ffffff",
                          padding: "6px 8px",
                          borderRadius: 6,
                          border: `1px solid ${t.border}`,
                        }}>
                          <div>
                            <span style={{ color: t.textMuted }}>{isInProgress ? "Spot now: " : "Carry Spot: "}</span>
                            <strong>₹{Number(item.entrySpot || 0).toLocaleString("en-IN")}</strong>
                            {item.nextDayOpen ? (
                              <span> → Next Open: <strong>₹{Number(item.nextDayOpen).toLocaleString("en-IN")}</strong>
                                {Number.isFinite(Number(item.openGapPts)) && item.cashCheck ? (
                                  <>
                                    <span style={{ color: t.textMuted }}> ({Number(item.openGapPts) >= 0 ? "+" : ""}{item.openGapPts} pts, {Number(item.openGapPct) >= 0 ? "+" : ""}{item.openGapPct}%)</span>
                                    <strong style={{ color: item.cashCheck === "CORRECT" ? "#16a34a" : "#d97706" }}>
                                      {item.cashCheck === "CORRECT" ? " · No-carry correct" : item.cashCheck === "MISSED_UP" ? " · Missed gap-up" : " · Missed gap-down"}
                                    </strong>
                                  </>
                                ) : null}
                              </span>
                            ) : item.cashCheck === "OPEN_NOT_RECORDED" ? (
                              <span style={{ color: t.textMuted }}> → Next Open: not recorded</span>
                            ) : (!isCarryRow(item) && item.outcome === "PRESERVED_CASH" && !isSeedRow(item)) ? (
                              <span style={{ color: t.textMuted }}> → Next Open: awaiting the next session (no-carry check)</span>
                            ) : isInProgress ? (
                              <span style={{ color: t.textMuted }}> · verdict not final</span>
                            ) : isUnresolved ? (
                              <span style={{ color: t.textMuted }}> → Next Open: not recorded</span>
                            ) : isPending ? (
                              <span style={{ color: t.textMuted }}> → Next Open: Awaiting 09:15 bell</span>
                            ) : (
                              <span style={{ color: t.textMuted }}> → Next Open: —</span>
                            )}
                          </div>
                          <div style={{ textAlign: isMobile ? "left" : "right" }}>
                            <span style={{ color: t.textMuted }}>Score: </span>
                            <strong>{item.score > 0 ? `+${item.score}` : item.score}</strong>
                            <span style={{ color: t.textMuted }}> · Agreement (rule-based): </span>
                            <strong>{item.conviction == null ? "— (no carry)" : `${item.conviction}/100`}</strong>
                            <span style={{ color: t.textMuted }}> · PCR: </span>
                            <strong>{item.pcr || "—"}</strong>
                          </div>
                        </div>

                        {/* Key Institutional Reasons / Notes */}
                        <div style={{ fontSize: isMobile ? 10 : 11, color: t.textSub, lineHeight: 1.45, marginBottom: 6 }}>
                          {item.keyReasons && <div>⚡ <strong>Drivers:</strong> {item.keyReasons}</div>}
                          {item.notes && <div style={{ color: t.textMuted, marginTop: 2 }}>📝 <strong>Notes:</strong> {item.notes}</div>}
                        </div>

                        {/* Manual Open Spot Resolution if Pending / Unresolved */}
                        {canResolveOpen && (
                          <div style={{
                            marginTop: 6,
                            padding: "6px 8px",
                            background: isDark ? "#1e293b" : "#f1f5f9",
                            borderRadius: 6,
                            display: "flex",
                            alignItems: "center",
                            gap: 6,
                            flexWrap: "wrap",
                            fontSize: 11,
                          }}>
                            {editingOpenId === item.id ? (
                              <div style={{ display: "flex", alignItems: "center", gap: 6, width: "100%" }}>
                                <input
                                  type="number"
                                  placeholder="Enter Next Open Spot (e.g. 24250)"
                                  value={customOpenSpot}
                                  onChange={e => setCustomOpenSpot(e.target.value)}
                                  style={{
                                    flex: 1,
                                    padding: "4px 8px",
                                    borderRadius: 4,
                                    border: `1px solid ${t.accent}`,
                                    background: t.surface,
                                    color: t.text,
                                    fontSize: 11,
                                  }}
                                />
                                <button
                                  onClick={() => handleSaveCustomOpen(item.id)}
                                  style={{
                                    padding: "4px 10px",
                                    borderRadius: 4,
                                    background: "#16a34a",
                                    color: "#ffffff",
                                    border: "none",
                                    fontWeight: 800,
                                    cursor: "pointer",
                                    fontSize: 10.5,
                                  }}
                                >
                                  Save Open
                                </button>
                                <button
                                  onClick={() => setEditingOpenId(null)}
                                  style={{
                                    padding: "4px 8px",
                                    borderRadius: 4,
                                    background: "transparent",
                                    color: t.textMuted,
                                    border: `1px solid ${t.border}`,
                                    fontWeight: 700,
                                    cursor: "pointer",
                                    fontSize: 10.5,
                                  }}
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <>
                                <span style={{ color: t.textMuted }}>{isUnresolved ? "Opening price not recorded:" : "Trade is pending outcome:"}</span>
                                <button
                                  onClick={() => {
                                    setEditingOpenId(item.id);
                                    setCustomOpenSpot(spot ? String(spot) : "");
                                  }}
                                  style={{
                                    padding: "3px 8px",
                                    borderRadius: 4,
                                    background: t.accent,
                                    color: "#ffffff",
                                    border: "none",
                                    fontWeight: 800,
                                    cursor: "pointer",
                                    fontSize: 10.5,
                                  }}
                                >
                                  Resolve Next Morning Open
                                </button>
                              </>
                            )}
                          </div>
                        )}

                        {/* Collapsible 4-Pill Audit Breakdown */}
                        {item.audit && item.audit.length > 0 && (
                          <div style={{ marginTop: 4 }}>
                            <button
                              onClick={() => setExpandedHistoryId(isExpanded ? null : item.id)}
                              style={{
                                background: "transparent",
                                border: "none",
                                color: t.accent,
                                fontSize: 10.5,
                                fontWeight: 800,
                                cursor: "pointer",
                                padding: "2px 0",
                              }}
                            >
                              {isExpanded ? "▲ Hide 4-Pill Confluence Audit" : "▼ View 4-Pill Confluence Audit"}
                            </button>

                            {isExpanded && (
                              <div style={{
                                display: "grid",
                                gridTemplateColumns: isMobile ? "1fr" : "repeat(2, 1fr)",
                                gap: 6,
                                marginTop: 6,
                                paddingTop: 6,
                                borderTop: `1px solid ${t.border}`,
                              }}>
                                {item.audit.map((a, aIdx) => (
                                  <div
                                    key={aIdx}
                                    style={{
                                      padding: "6px 8px",
                                      borderRadius: 4,
                                      background: isDark ? "#020617" : "#ffffff",
                                      border: `1px solid ${t.border}`,
                                      fontSize: 10.5,
                                    }}
                                  >
                                    <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 800 }}>
                                      <span style={{ color: t.textSub }}>{a.label}</span>
                                      <span style={{ color: a.status === "BULLISH" ? "#16a34a" : a.status === "BEARISH" ? "#ef4444" : t.textMuted }}>
                                        {a.impact}
                                      </span>
                                    </div>
                                    <div style={{ color: t.textMuted, fontSize: 10, marginTop: 2 }}>{a.detail}</div>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        );
      })()}

      {/* ── INTRADAY NET OI LINE GRAPH (WITH ZOOM & PAN) ── */}
      <NiftyIntradayLineChart
        timeline={oiData?.intradayTimeline}
        spot={spot}
        isDark={isDark}
        t={t}
        hasRedis={oiData?.hasRedis}
        eodHistory={oiData?.eodHistory}
        rollover={oiData?.rollover}
        activeExpiry={oiData?.expiryDate}
        selectedExpiry={selectedExpiryTab}
        onSelectExpiry={(exp) => {
          setSelectedExpiryTab(exp);
          fetchNiftyOi(exp);
        }}
      />

      {/* MOBILE SEGMENT SELECTOR (Strike Profile vs Argon Prediction) */}
      {isMobile && (
        <div style={{
          display: "flex",
          gap: 6,
          background: t.surface,
          padding: "5px",
          borderRadius: 10,
          border: `1.5px solid ${t.border}`,
          marginBottom: 14,
        }}>
          <button
            onClick={() => setMobileView("chart")}
            style={{
              flex: 1,
              padding: "10px 6px",
              borderRadius: 7,
              fontSize: 12,
              fontWeight: 800,
              cursor: "pointer",
              border: "none",
              background: mobileView === "chart" ? t.accent : "transparent",
              color: mobileView === "chart" ? "#ffffff" : t.textMuted,
              WebkitTapHighlightColor: "transparent"
            }}
          >
            📊 Strike ΔOI Profile
          </button>
          <button
            onClick={() => setMobileView("argon")}
            style={{
              flex: 1,
              padding: "10px 6px",
              borderRadius: 7,
              fontSize: 12,
              fontWeight: 800,
              cursor: "pointer",
              border: "none",
              background: mobileView === "argon" ? t.accent : "transparent",
              color: mobileView === "argon" ? "#ffffff" : t.textMuted,
              WebkitTapHighlightColor: "transparent"
            }}
          >
            🎯 Weekly &amp; Daily
          </button>
          <button
            onClick={() => setMobileView("both")}
            style={{
              padding: "10px 12px",
              borderRadius: 7,
              fontSize: 12,
              fontWeight: 800,
              cursor: "pointer",
              border: "none",
              background: mobileView === "both" ? t.accent : "transparent",
              color: mobileView === "both" ? "#ffffff" : t.textMuted,
              WebkitTapHighlightColor: "transparent"
            }}
          >
            Both
          </button>
        </div>
      )}

      {/* ── LOWER SECTION: STRIKE PROFILE & WEEKLY PREDICTION ── */}
      <div style={{
        display: "grid",
        gridTemplateColumns: isDesktop
          ? "minmax(0, 1.35fr) minmax(0, 1fr)"
          : "1fr",
        gap: isDesktop ? 20 : 16,
        alignItems: "start"
      }}>

        {/* ── LEFT: BI-DIRECTIONAL STRIKE ΔOI PROFILE CHART ── */}
        {(!isMobile || mobileView === "chart" || mobileView === "both") && (
          <div style={{
            background: isDark ? "#080f1a" : "#ffffff",
            border: `1.5px solid ${t.border}`,
            borderRadius: 12,
            padding: isMobile ? "12px 8px" : "18px 16px",
            overflowX: "auto"
          }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12, padding: "0 6px", flexWrap: "wrap", gap: 8 }}>
              <div>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span style={{ fontSize: isMobile ? 13 : isTablet ? 15 : 16, fontWeight: 900, color: t.text }}>
                    NIFTY OI CHANGE TODAY (CONTRACTS) · EXPIRY {oiData?.expiryDate || "CURRENT"}
                  </span>
                  {oiData?.rollover?.isAfternoonRollover && oiData?.expiryDate === oiData?.rollover?.nextExpiry && (
                    <span style={{
                      fontSize: 10,
                      fontWeight: 800,
                      padding: "2px 8px",
                      borderRadius: 6,
                      background: "rgba(16, 185, 129, 0.15)",
                      color: "#10b981",
                      border: "1px solid rgba(16, 185, 129, 0.3)",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4
                    }}>
                      🔄 AUTO-ROLLED TO NEXT WEEK
                    </span>
                  )}
                </div>
                <div style={{ fontSize: isMobile ? 10 : 11.5, color: t.textMuted }}>
                  Live institutional strike additions and unwinding
                </div>
              </div>

              {/* Expiry Selector Pills */}
              {oiData?.rollover?.nearExpiry && (
                <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                  <button
                    onClick={() => {
                      setSelectedExpiryTab("near");
                      fetchNiftyOi("near");
                    }}
                    style={{
                      padding: "4px 8px",
                      borderRadius: 6,
                      fontSize: 11,
                      fontWeight: 700,
                      cursor: "pointer",
                      border: "1px solid",
                      borderColor: (selectedExpiryTab === "near" || (selectedExpiryTab === "auto" && oiData?.expiryDate === oiData?.rollover?.nearExpiry)) ? "#3b82f6" : t.border,
                      background: (selectedExpiryTab === "near" || (selectedExpiryTab === "auto" && oiData?.expiryDate === oiData?.rollover?.nearExpiry)) ? "rgba(59, 130, 246, 0.2)" : "transparent",
                      color: (selectedExpiryTab === "near" || (selectedExpiryTab === "auto" && oiData?.expiryDate === oiData?.rollover?.nearExpiry)) ? "#3b82f6" : t.textMuted,
                    }}
                    title="View expiring contracts (0DTE)"
                  >
                    ⚡ {oiData.rollover.nearExpiry} (Today)
                  </button>
                  {oiData.rollover.nextExpiry && (
                    <button
                      onClick={() => {
                        setSelectedExpiryTab("next");
                        fetchNiftyOi("next");
                      }}
                      style={{
                        padding: "4px 8px",
                        borderRadius: 6,
                        fontSize: 11,
                        fontWeight: 700,
                        cursor: "pointer",
                        border: "1px solid",
                        borderColor: (selectedExpiryTab === "next" || (selectedExpiryTab !== "near" && selectedExpiryTab !== "monthly" && oiData?.expiryDate === oiData?.rollover?.nextExpiry)) ? "#10b981" : t.border,
                        background: (selectedExpiryTab === "next" || (selectedExpiryTab !== "near" && selectedExpiryTab !== "monthly" && oiData?.expiryDate === oiData?.rollover?.nextExpiry)) ? "rgba(16, 185, 129, 0.2)" : "transparent",
                        color: (selectedExpiryTab === "next" || (selectedExpiryTab !== "near" && selectedExpiryTab !== "monthly" && oiData?.expiryDate === oiData?.rollover?.nextExpiry)) ? "#10b981" : t.textMuted,
                      }}
                      title="View next week contracts for forward/overnight positioning"
                    >
                      🔄 {oiData.rollover.nextExpiry} (Next Week)
                    </button>
                  )}
                  {oiData.rollover.monthlyExpiry && (
                    <button
                      onClick={() => {
                        setSelectedExpiryTab("monthly");
                        fetchNiftyOi("monthly");
                      }}
                      style={{
                        padding: "4px 8px",
                        borderRadius: 6,
                        fontSize: 11,
                        fontWeight: 700,
                        cursor: "pointer",
                        border: "1px solid",
                        borderColor: (selectedExpiryTab === "monthly" || oiData?.expiryDate === oiData?.rollover?.monthlyExpiry) ? "#8b5cf6" : t.border,
                        background: (selectedExpiryTab === "monthly" || oiData?.expiryDate === oiData?.rollover?.monthlyExpiry) ? "rgba(139, 92, 246, 0.2)" : "transparent",
                        color: (selectedExpiryTab === "monthly" || oiData?.expiryDate === oiData?.rollover?.monthlyExpiry) ? "#8b5cf6" : t.textMuted,
                      }}
                      title="View active month-end swing contracts"
                    >
                      📅 {oiData.rollover.monthlyExpiry} (Monthly)
                    </button>
                  )}
                </div>
              )}

              <span style={{ fontSize: isMobile ? 10 : 12, color: t.textMuted, fontFamily: "monospace" }}>{oiData?.timestamp}</span>
            </div>

            {/* TABLE HEADER */}
            <div style={{
              display: "grid",
              gridTemplateColumns: isMobile ? "1fr 80px 1fr" : "1fr 100px 1fr",
              padding: isMobile ? "8px 0" : "10px 0",
              fontSize: isMobile ? 10 : 12,
              fontWeight: 800,
              textTransform: "uppercase",
              borderBottom: `1.5px solid ${t.border}`,
              color: t.textMuted,
              textAlign: "center"
            }}>
              <div style={{ textAlign: "right", paddingRight: 10 }}>put writers ΔOI</div>
              <div>strike</div>
              <div style={{ textAlign: "left", paddingLeft: 10 }}>ΔOI call writers</div>
            </div>

            {/* STRIKE ROWS */}
            <div style={{ display: "flex", flexDirection: "column", gap: 3, marginTop: 6 }}>
              {strikes.map((s, idx) => {
                const strike = s.strike;
                const isRoof = strike === roof;
                const isFloor = strike === floor;

                const prevStrike = idx > 0 ? strikes[idx - 1].strike : 999999;
                const showSpotAbove = prevStrike > spot && strike <= spot;

                const pDoi = s.putDeltaOI;
                const cDoi = s.callDeltaOI;

                const pWidth = Math.min(100, Math.round((Math.abs(pDoi) / maxBarVal) * 95));
                const cWidth = Math.min(100, Math.round((Math.abs(cDoi) / maxBarVal) * 95));

                const isPutBuilt = pDoi > 0;
                const isPutRemoved = pDoi < 0;
                const isCallBuilt = cDoi > 0;
                const isCallRemoved = cDoi < 0;

                return (
                  <div key={strike}>
                    {showSpotAbove && (
                      <div style={{
                        display: "flex", alignItems: "center", justifyContent: "center",
                        margin: "5px 0", padding: isMobile ? "3px 0" : "6px 0",
                        borderTop: "1.5px dashed #38bdf8",
                        borderBottom: "1.5px dashed #38bdf8",
                        background: isDark ? "rgba(56, 189, 248, 0.08)" : "rgba(14, 165, 233, 0.08)"
                      }}>
                        <span style={{ fontFamily: "monospace", fontSize: isMobile ? 10.5 : 12.5, fontWeight: 900, color: "#38bdf8" }}>
                          - - - - - - {spot.toFixed(2)} SPOT - - - - - -
                        </span>
                      </div>
                    )}

                    <div style={{
                      display: "grid",
                      gridTemplateColumns: isMobile ? "1fr 80px 1fr" : "1fr 100px 1fr",
                      alignItems: "center",
                      minHeight: isMobile ? 26 : 32,
                      fontSize: isMobile ? 11 : 13,
                      background: (isRoof || isFloor) ? (isDark ? "rgba(255,255,255,0.04)" : "#f8fafc") : "transparent"
                    }}>
                      {/* LEFT: PUT WRITERS BAR */}
                      <div style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 6, minWidth: 0, paddingRight: 6 }}>
                        {isFloor && (
                          <span style={{ background: "#16a34a", color: "#fff", fontSize: isMobile ? 7.5 : 9, fontWeight: 900, padding: isMobile ? "1px 4px" : "2px 6px", borderRadius: 3 }}>
                            FLOOR
                          </span>
                        )}
                        <span style={{
                          fontFamily: "monospace",
                          fontSize: isMobile ? 9 : 11.5,
                          fontWeight: 700,
                          color: isPutBuilt ? "#16a34a" : isPutRemoved ? (isDark ? "#86efac" : "#65a30d") : t.textMuted,
                          whiteSpace: "nowrap"
                        }}>
                          {s.putDeltaFormatted}
                        </span>
                        <div style={{ width: isMobile ? "60%" : "66%", display: "flex", justifyContent: "flex-end" }}>
                          <div style={{
                            width: `${Math.max(2, pWidth)}%`,
                            height: isMobile ? 13 : 16,
                            borderRadius: "3px 0 0 3px",
                            background: isPutBuilt
                              ? "#22c55e"
                              : isPutRemoved
                              ? (isDark ? "repeating-linear-gradient(45deg, #166534, #166534 3px, #052e16 3px, #052e16 6px)" : "repeating-linear-gradient(45deg, #86efac, #86efac 3px, #f0fdf4 3px, #f0fdf4 6px)")
                              : "#64748b",
                            border: isPutRemoved ? "1px solid #16a34a" : "none"
                          }} />
                        </div>
                      </div>

                      {/* CENTER: STRIKE PRICE */}
                      <div style={{
                        textAlign: "center",
                        fontFamily: "monospace",
                        fontWeight: (isRoof || isFloor) ? 900 : 700,
                        color: isRoof ? "#ef4444" : isFloor ? "#16a34a" : t.text,
                        fontSize: isMobile ? 11 : 13.5,
                        padding: isMobile ? "2px 0" : "4px 0",
                        borderRadius: 4,
                        background: isRoof ? (isDark ? "#2d0a0a" : "#fee2e2") : isFloor ? (isDark ? "#052e16" : "#dcfce7") : "transparent"
                      }}>
                        {strike}
                      </div>

                      {/* RIGHT: CALL WRITERS BAR */}
                      <div style={{ display: "flex", justifyContent: "flex-start", alignItems: "center", gap: 6, minWidth: 0, paddingLeft: 6 }}>
                        <div style={{ width: isMobile ? "60%" : "66%", display: "flex", justifyContent: "flex-start" }}>
                          <div style={{
                            width: `${Math.max(2, cWidth)}%`,
                            height: isMobile ? 13 : 16,
                            borderRadius: "0 3px 3px 0",
                            background: isCallBuilt
                              ? "#ef4444"
                              : isCallRemoved
                              ? (isDark ? "repeating-linear-gradient(45deg, #991b1b, #991b1b 3px, #2d0a0a 3px, #2d0a0a 6px)" : "repeating-linear-gradient(45deg, #fca5a5, #fca5a5 3px, #fef2f2 3px, #fef2f2 6px)")
                              : "#64748b",
                            border: isCallRemoved ? "1px solid #ef4444" : "none"
                          }} />
                        </div>
                        <span style={{
                          fontFamily: "monospace",
                          fontSize: isMobile ? 9 : 11.5,
                          fontWeight: 700,
                          color: isCallBuilt ? "#ef4444" : isCallRemoved ? (isDark ? "#fca5a5" : "#b91c1c") : t.textMuted,
                          whiteSpace: "nowrap"
                        }}>
                          {s.callDeltaFormatted}
                        </span>
                        {isRoof && (
                          <span style={{ background: "#ef4444", color: "#fff", fontSize: isMobile ? 7.5 : 9, fontWeight: 900, padding: isMobile ? "1px 4px" : "2px 6px", borderRadius: 3 }}>
                            ROOF
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* LEGEND BAR */}
            <div style={{
              display: "flex",
              justifyContent: "center",
              gap: isMobile ? 10 : 16,
              flexWrap: "wrap",
              paddingTop: 12,
              marginTop: 12,
              borderTop: `1px solid ${t.border}`,
              fontSize: isMobile ? 9.5 : 11.5,
              color: t.textMuted
            }}>
              <span style={{ display: "flex", alignItems: "center", gap: 5 }}>
                <span style={{ display: "inline-block", width: 12, height: 10, background: "#22c55e", borderRadius: 2 }} />
                floor built (Put writing)
              </span>
              <span style={{ display: "flex", alignItems: "center", gap: 5 }}>
                <span style={{ display: "inline-block", width: 12, height: 10, border: "1px solid #22c55e", background: isDark ? "#052e16" : "#f0fdf4", borderRadius: 2 }} />
                floor unwound
              </span>
              <span style={{ display: "flex", alignItems: "center", gap: 5 }}>
                <span style={{ display: "inline-block", width: 12, height: 10, background: "#ef4444", borderRadius: 2 }} />
                roof built (Call writing)
              </span>
              <span style={{ display: "flex", alignItems: "center", gap: 5 }}>
                <span style={{ display: "inline-block", width: 12, height: 10, border: "1px solid #ef4444", background: isDark ? "#2d0a0a" : "#fef2f2", borderRadius: 2 }} />
                roof covered
              </span>
            </div>

            {/* SUMMARY STRIP */}
            <div style={{
              background: isDark ? "#040810" : "#f8fafc",
              border: `1px solid ${t.border}`,
              borderRadius: 8,
              padding: isMobile ? "8px 10px" : "12px 14px",
              marginTop: 10,
              fontSize: isMobile ? 10.5 : 12,
              color: t.textSub,
              textAlign: "center",
              fontFamily: "monospace"
            }}>
              Floor <strong style={{ color: "#16a34a" }}>{floor}</strong> · Roof <strong style={{ color: "#ef4444" }}>{roof}</strong> · P: <span style={{ color: "#16a34a", fontWeight: 700 }}>{oiData?.totalPutWritingFormatted}</span> vs C: <span style={{ color: "#ef4444", fontWeight: 700 }}>{oiData?.totalCallWritingFormatted}</span> · {oiData?.balanceStatus} · PCR <strong>{oiData?.pcr}</strong>
            </div>
          </div>
        )}

        {/* ── RIGHT: WEEKLY & DAILY PREDICTION & CONFLUENCE ── */}
        {(!isMobile || mobileView === "argon" || mobileView === "both") && (
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            {/* WEEKLY & DAILY PREDICTION HEADER & DAY SELECTOR */}
            <div style={{
              background: t.surface,
              border: `1.5px solid ${t.border}`,
              borderRadius: 12,
              padding: isMobile ? "14px 12px" : "18px 20px",
              boxShadow: "0 4px 14px rgba(0,0,0,0.06)"
            }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12, flexWrap: "wrap", gap: 8 }}>
                <div>
                  <div style={{ fontSize: isMobile ? 14 : isTablet ? 16 : 17, fontWeight: 900, color: t.text }}>🎯 WEEKLY &amp; DAILY PREDICTION</div>
                  <div style={{ fontSize: isMobile ? 10 : 12, color: t.textMuted }}>Price Action Model &amp; Key Pivots</div>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  {docSyncMsg && (
                    <span style={{
                      fontSize: 10.5,
                      fontWeight: 800,
                      color: docSyncMsg.includes("failed") ? "#ef4444" : "#16a34a",
                      background: docSyncMsg.includes("failed") ? (isDark ? "#2d0a0a" : "#fee2e2") : (isDark ? "#052e16" : "#dcfce7"),
                      padding: "2px 7px",
                      borderRadius: 4,
                      border: `1px solid ${docSyncMsg.includes("failed") ? "#ef444444" : "#16a34a44"}`,
                    }}>
                      {docSyncMsg}
                    </span>
                  )}
                  <button
                    onClick={() => fetchArgon(true)}
                    disabled={syncingDoc}
                    title="Force immediate live sync from Google Doc"
                    style={{
                      padding: isMobile ? "4px 8px" : "5px 12px",
                      borderRadius: 6,
                      fontSize: isMobile ? 10.5 : 11.5,
                      fontWeight: 800,
                      background: isDark ? "#1e293b" : "#f1f5f9",
                      color: t.accent,
                      border: `1px solid ${t.border}`,
                      cursor: syncingDoc ? "wait" : "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      transition: "all 0.15s ease",
                    }}>
                    <span>{syncingDoc ? "⏳ Syncing..." : "🔄 Sync Live Doc"}</span>
                  </button>
                  <a href={argonData?.docUrl || "https://docs.google.com/document/d/1P21Ba9Jlf9Ebn2rTKW0rTyQtzR_oJCPCyqFq_5LRB_c/edit?usp=sharing"}
                    target="_blank" rel="noreferrer"
                    style={{ fontSize: isMobile ? 11 : 12.5, color: t.accentSub, textDecoration: "none", fontWeight: 700 }}>
                    Doc ↗
                  </a>
                </div>
              </div>

              {/* DAY SELECTOR BUTTONS */}
              <div style={{ display: "flex", gap: 6, overflowX: "auto", paddingBottom: 4 }}>
                {(argonData?.sessions || []).map((sess, idx) => {
                  const { day, date } = getSessionDayAndDate(sess);
                  const isSelected = selectedDayIdx === idx;
                  // Calibrated plan (one dated session): the badge comes from its own date — TODAY,
                  // NEXT, or STALE when the document has not been rewritten yet.
                  const planTiming = calibratedPlanTiming(sess);
                  const isToday = planTiming ? true : argonData?.todaySession
                    ? (argonData.todaySession.session === sess.session || (argonData.todaySession.day && argonData.todaySession.day === sess.day))
                    : (sess.session || "").toLowerCase().includes((argonData?.currentDay || getIstDayInfo().dayName).toLowerCase());
                  const dayNum = getIstDayInfo().dayNum;
                  const badgeText = planTiming || ((dayNum === 0 || dayNum === 6) ? "NEXT" : "TODAY");

                  return (
                    <button key={sess.session || idx} onClick={() => setSelectedDayIdx(idx)} style={{
                      padding: isMobile ? "7px 12px" : "8px 15px",
                      borderRadius: 20,
                      fontSize: isMobile ? 11 : 12.5,
                      fontWeight: 700,
                      cursor: "pointer",
                      border: "none",
                      background: isSelected ? t.accent : t.pillOff,
                      color: isSelected ? "#fff" : t.pillOffText,
                      outline: isSelected ? "none" : `1px solid ${t.border}`,
                      whiteSpace: "nowrap",
                      WebkitTapHighlightColor: "transparent",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      transition: "all 0.15s ease"
                    }}>
                      <span style={{ fontWeight: 800 }}>{day}</span>
                      {date && (
                        <span style={{
                          fontSize: isMobile ? 10 : 11,
                          fontWeight: 600,
                          opacity: isSelected ? 0.95 : 0.8,
                          padding: "1px 5px",
                          borderRadius: 6,
                          background: isSelected ? "rgba(255,255,255,0.22)" : (isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.06)")
                        }}>
                          {date}
                        </span>
                      )}
                      {isToday && (
                        <span style={{
                          fontSize: isMobile ? 8.5 : 9.5,
                          padding: "1px 5px",
                          borderRadius: 6,
                          background: isSelected ? "rgba(255,255,255,0.3)" : planTiming === "STALE" ? (isDark ? "rgba(217, 119, 6, 0.25)" : "#fef3c7") : (isDark ? "rgba(34, 197, 94, 0.25)" : "#dcfce7"),
                          color: isSelected ? "#fff" : planTiming === "STALE" ? (isDark ? "#fbbf24" : "#92400e") : (isDark ? "#4ade80" : "#166534"),
                          fontWeight: 800,
                          letterSpacing: 0.3
                        }} title={planTiming === "STALE" ? "The plan document still shows an earlier session: it has not been rewritten yet" : undefined}>
                          {badgeText}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              {/* ACTIVE DAY CARD */}
              {currentSession && (
                <div style={{ marginTop: 14 }}>
                  <div style={{
                    padding: isMobile ? "10px 12px" : "12px 14px",
                    borderRadius: 8,
                    background: isDark ? "#0f1f38" : "#f1f5f9",
                    borderLeft: `4px solid ${t.accent}`,
                    marginBottom: 12
                  }}>
                    <div style={{ fontSize: isMobile ? 13 : 15, fontWeight: 900, color: t.text }}>{currentSession.session}</div>
                    <div style={{
                      display: "inline-block",
                      marginTop: 4,
                      fontSize: isMobile ? 11 : 12,
                      fontWeight: 800,
                      color: (currentSession.stance || "").toUpperCase().includes("BEAR") || (currentSession.stance || "").toUpperCase().includes("EXIT")
                        ? "#ef4444"
                        : (currentSession.stance || "").toUpperCase().includes("BOUNCE") || (currentSession.stance || "").toUpperCase().includes("MOMENTUM") || (currentSession.stance || "").toUpperCase().includes("BULL")
                        ? "#16a34a"
                        : "#d97706",
                      background: (currentSession.stance || "").toUpperCase().includes("BEAR") || (currentSession.stance || "").toUpperCase().includes("EXIT")
                        ? (isDark ? "#2d0a0a" : "#fee2e2")
                        : (currentSession.stance || "").toUpperCase().includes("BOUNCE") || (currentSession.stance || "").toUpperCase().includes("MOMENTUM") || (currentSession.stance || "").toUpperCase().includes("BULL")
                        ? (isDark ? "#052e16" : "#dcfce7")
                        : (isDark ? "#2a1b0a" : "#fef3c7"),
                      padding: "2px 7px",
                      borderRadius: 4
                    }}>
                      {currentSession.stance}
                    </div>
                  </div>

                  {isStructuredPlan(currentSession) ? (
                    <PlanDocHalves session={currentSession} t={t} isDark={isDark} isMobile={isMobile} />
                  ) : (
                    <div style={{ fontSize: isMobile ? 12 : 13.5, lineHeight: 1.65, color: t.text, marginBottom: 12 }}>
                      <strong style={{ color: t.accentSub }}>Forecast &amp; Key Levels:</strong><br />
                      {/* pre-line: the calibrated plan puts each half and the key levels on their own line */}
                      <span style={{ whiteSpace: "pre-line" }}>{currentSession.forecast}</span>
                    </div>
                  )}

                  <div style={{
                    background: isDark ? "rgba(220, 38, 38, 0.08)" : "#fef2f2",
                    border: "1px solid rgba(220, 38, 38, 0.2)",
                    borderRadius: 8,
                    padding: isMobile ? "10px" : "12px 14px",
                    fontSize: isMobile ? 11.5 : 13,
                    lineHeight: 1.6,
                    color: isDark ? "#fca5a5" : "#b91c1c",
                    marginBottom: 12
                  }}>
                    <strong>Execution Rule (Day Before):</strong><br />
                    {currentSession.action}
                  </div>

                  {String(currentSession.sectors || "").trim() && (
                    <div style={{ fontSize: isMobile ? 11 : 12.5, color: t.textMuted, lineHeight: 1.6 }}>
                      <strong style={{ color: t.text }}>Sectors Guidance:</strong><br />
                      {currentSession.sectors}
                    </div>
                  )}

                  <WeeklyAstroGrid session={currentSession} t={t} isDark={isDark} isMobile={isMobile} />
                </div>
              )}
            </div>

            {/* ── CONFLUENCE VERDICT BOX ── */}
            <div style={{
              background: isDark ? "#081b2e" : "#f0fdf4",
              border: `1.5px solid ${isDark ? "#1e3a5f" : "#86efac"}`,
              borderRadius: 12,
              padding: isMobile ? "14px 16px" : "16px 20px"
            }}>
              <div style={{ fontSize: isMobile ? 12 : 14, fontWeight: 900, color: isDark ? "#38bdf8" : "#166534", textTransform: "uppercase" }}>
                ⚡ LIVE CONFLUENCE VERDICT (Price Action + OI)
              </div>
              <div style={{ fontSize: isMobile ? 12 : 13.5, lineHeight: 1.7, color: t.text, marginTop: 8 }}>
                • <strong>Roof Alignment:</strong> Call resistance wall at <strong>{roof}</strong> ({oiData?.totalCallWritingFormatted} calls built) acts as the hard ceiling.<br />
                • <strong>Floor Alignment:</strong> Put support cushion at <strong>{floor}</strong> ({oiData?.totalPutWritingFormatted} puts built) is the active battleground.<br />
                • <strong>Decision Rule:</strong>
                {isSupportHeavier ? (
                  <span style={{ color: "#16a34a", fontWeight: 700 }}>
                    {" "}Support is heavier. Favorable to take CALLS in strong accumulation stocks on dips toward {floor}.
                  </span>
                ) : isResistanceHeavier ? (
                  <span style={{ color: "#ef4444", fontWeight: 700 }}>
                    {" "}Resistance is heavier. Do not chase long stock calls into {roof}. Favor PUT setups in high distribution stocks.
                  </span>
                ) : (
                  <span style={{ color: "#d97706", fontWeight: 700 }}>
                    {" "}Market is balanced within {floor}–{roof}. Play quick range-reversals or stay selective in Tier A names.
                  </span>
                )}
              </div>
            </div>
          </div>
        )}

      </div>
    </div>
  );
}
