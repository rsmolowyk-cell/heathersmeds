import React, { useEffect, useMemo, useRef, useState } from "react";

// Medication Schedule Printer (MVP)
// - Data-driven meds (no hardcoding)
// - Normal rules: Fixed times (daily), Days of week, Every N days, PRN
// - Child rules: generate OTHER meds relative to each occurrence of the parent
//   * Child events are generated ONLY from base events (prevents infinite recursion)
//   * Spillover to previous day is allowed (real timestamps)
// - Weekly print view with print CSS
// - Local persistence via localStorage + Import/Export JSON

// -------------------- Types --------------------

/** @typedef {"fixed_times"|"days_of_week"|"every_x_hours"|"every_n_days"|"prn"} RuleType */

/** @typedef {{
 *  type: RuleType,
 *  times?: string[],
 *  dow?: number[],
 *  time?: string,
 *  n?: number,
 *  startDate?: string,
 *  intervalHours?: number,        // for every_x_hours
 *  anchorAt?: string,             // for every_x_hours (ISO string)
 *  endAt?: string,                // optional stop time (ISO string)
 * }} MedRule */

/** @typedef {{
 *  id: string,
 *  childMedId: string,
 *  offsetMinutes: number,         // negative = before
 * }} ChildRule */

/** @typedef {{
 *  id: string,
 *  name: string,
 *  dose?: string,
 *  notes?: string,
 *  active: boolean,
 *  rules: MedRule[],
 *  childRules: ChildRule[],
 * }} Medication */

/** @typedef {{
 *  id: string,
 *  medId: string,
 *  at: string,                    // ISO string
 *  kind: "base"|"child",
 *  source?: { parentMedId: string, parentEventId: string, childRuleId: string, offsetMinutes: number },
 * }} Event */

// -------------------- Utilities --------------------

const LS_KEY = "med_schedule_printer_v1";

function uid(prefix = "id") {
  return `${prefix}_${Math.random().toString(16).slice(2)}_${Date.now().toString(16)}`;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}
function toDateTimeLocalValue(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d)) return "";
  const y = d.getFullYear();
  const m = pad2(d.getMonth() + 1);
  const da = pad2(d.getDate());
  const hh = pad2(d.getHours());
  const mm = pad2(d.getMinutes());
  return `${y}-${m}-${da}T${hh}:${mm}`;
}

function fromDateTimeLocalValue(v) {
  // v like "2025-12-23T08:00"
  if (!v) return "";
  const d = new Date(v); // interpreted as local
  return d.toISOString();
}


function formatDateYYYYMMDD(d) {
  const y = d.getFullYear();
  const m = pad2(d.getMonth() + 1);
  const da = pad2(d.getDate());
  return `${y}-${m}-${da}`;
}

function parseYYYYMMDD(s) {
  // Local date at midnight
  const [y, m, d] = s.split("-").map((x) => parseInt(x, 10));
  return new Date(y, m - 1, d, 0, 0, 0, 0);
}

function setTimeOnDate(dateObj, hhmm) {
  const [hh, mm] = hhmm.split(":").map((x) => parseInt(x, 10));
  const d = new Date(dateObj);
  d.setHours(hh, mm, 0, 0);
  return d;
}

function addMinutes(dateObj, minutes) {
  return new Date(dateObj.getTime() + minutes * 60 * 1000);
}

function startOfWeekMonday(dateObj) {
  const d = new Date(dateObj);
  const day = d.getDay(); // 0=Sun
  const diff = (day === 0 ? -6 : 1 - day); // shift to Monday
  d.setDate(d.getDate() + diff);
  d.setHours(0, 0, 0, 0);
  return d;
}

function endOfWeekSunday(dateObj) {
  const s = startOfWeekMonday(dateObj);
  const e = new Date(s);
  e.setDate(e.getDate() + 7);
  e.setMilliseconds(-1);
  return e;
}

function sameISO(a, b) {
  return new Date(a).toISOString() === new Date(b).toISOString();
}

function minutesAbsMax(meds) {
  let max = 0;
  for (const m of meds) {
    for (const cr of m.childRules || []) {
      max = Math.max(max, Math.abs(cr.offsetMinutes || 0));
    }
  }
  return max;
}

function dowName(i) {
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][i] || "?";
}

function fmtTime12h(dateObj) {
  const d = new Date(dateObj);
  let h = d.getHours();
  const m = d.getMinutes();
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12;
  if (h === 0) h = 12;
  return `${h}:${pad2(m)} ${ampm}`;
}

function safeJsonParse(s) {
  try {
    return { ok: true, value: JSON.parse(s) };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

// -------------------- Default seed (minimal) --------------------

function defaultState() {
  /** @type {Medication[]} */
  const meds = [
    {
      id: uid("med"),
      name: "Example Medication",
      dose: "",
      notes: "Delete this example once you add your own meds.",
      active: true,
      rules: [],
      childRules: [],
    },
  ];
  return { version: 1, meds };
}

function loadState() {
  const raw = localStorage.getItem(LS_KEY);
  if (!raw) return defaultState();
  const parsed = safeJsonParse(raw);
  if (!parsed.ok) return defaultState();
  const v = parsed.value;
  if (!v || typeof v !== "object" || !Array.isArray(v.meds)) return defaultState();
  // basic sanitization
  return {
    version: 1,
    meds: v.meds.map((m) => ({
      id: String(m.id || uid("med")),
      name: String(m.name || "Untitled"),
      dose: m.dose ? String(m.dose) : "",
      notes: m.notes ? String(m.notes) : "",
      active: m.active !== false,
      rules: Array.isArray(m.rules) ? m.rules : [],
      childRules: Array.isArray(m.childRules) ? m.childRules : [],
    })),
  };
}

function saveState(state) {
  localStorage.setItem(LS_KEY, JSON.stringify(state));
}

// -------------------- Scheduler --------------------

/**
 * Generate base events (no child rules) within [windowStart, windowEnd]
 * @param {Medication[]} meds
 * @param {Date} windowStart
 * @param {Date} windowEnd
 * @returns {Event[]}
 */
function generateBaseEvents(meds, windowStart, windowEnd) {
  const events = [];
  const start = new Date(windowStart);
  const end = new Date(windowEnd);

  for (const med of meds) {
    if (!med.active) continue;

    for (const rule of med.rules || []) {
      if (!rule || !rule.type) continue;
      if (rule.type === "prn") {
        // PRN does not create timed events
        continue;
      }

      if (rule.type === "fixed_times") {
        const times = Array.isArray(rule.times) ? rule.times : [];
        // daily at each time
        for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
          for (const t of times) {
            if (!t) continue;
            const at = setTimeOnDate(d, t);
            if (at >= start && at <= end) {
              events.push({ id: uid("evt"), medId: med.id, at: at.toISOString(), kind: "base" });
            }
          }
        }
      }

      if (rule.type === "days_of_week") {
        const dow = Array.isArray(rule.dow) ? rule.dow : [];
        const time = rule.time || "09:00";
        for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
          if (dow.includes(d.getDay())) {
            const at = setTimeOnDate(d, time);
            if (at >= start && at <= end) {
              events.push({ id: uid("evt"), medId: med.id, at: at.toISOString(), kind: "base" });
            }
          }
        }
      }

      if (rule.type === "every_n_days") {
        const n = Math.max(1, parseInt(rule.n || 1, 10));
        const startDate = rule.startDate ? parseYYYYMMDD(rule.startDate) : new Date(start);
        const time = rule.time || "09:00";

        // Find first occurrence on/after windowStart by stepping from startDate.
        // This is simple and fine for week windows.
        let cur = setTimeOnDate(startDate, time);
        // Move forward until cur >= start - (some small)
        while (cur < start) {
          cur = new Date(cur);
          cur.setDate(cur.getDate() + n);
        }
        // Now add occurrences until end
        while (cur <= end) {
          if (cur >= start && cur <= end) {
            events.push({ id: uid("evt"), medId: med.id, at: cur.toISOString(), kind: "base" });
          }
          cur = new Date(cur);
          cur.setDate(cur.getDate() + n);
        }
      }
            if (rule.type === "every_x_hours") {
        const intervalHours = Math.max(1, parseInt(rule.intervalHours || 0, 10));
        if (!intervalHours) continue;

        // anchorAt is required for drifting schedules
        if (!rule.anchorAt) continue;

        const intervalMs = intervalHours * 60 * 60 * 1000;

        const t0 = new Date(rule.anchorAt).getTime();
        if (!Number.isFinite(t0)) continue;

        const startMs = start.getTime();
        const endMs = end.getTime();

        const ruleEndMs = rule.endAt ? new Date(rule.endAt).getTime() : Infinity;
        const effectiveEnd = Math.min(endMs, ruleEndMs);

        // Find first occurrence >= windowStart
        let k = 0;
        if (startMs > t0) k = Math.ceil((startMs - t0) / intervalMs);

        for (;;) {
          const t = t0 + k * intervalMs;
          if (t > effectiveEnd) break;
          if (t >= startMs && t <= endMs) {
            events.push({ id: uid("evt"), medId: med.id, at: new Date(t).toISOString(), kind: "base" });
          }
          k += 1;

          // safety guard
          if (k > 5000) break;
        }
      }

    }
  }

  // Sort for stable generation
  events.sort((a, b) => new Date(a.at) - new Date(b.at));
  return events;
}

/**
 * Generate child events from base events only.
 * @param {Medication[]} meds
 * @param {Event[]} baseEvents
 * @returns {Event[]}
 */
function generateChildEvents(meds, baseEvents) {
  const medById = new Map(meds.map((m) => [m.id, m]));
  const childEvents = [];

  for (const parentEvt of baseEvents) {
    const parentMed = medById.get(parentEvt.medId);
    if (!parentMed) continue;

    for (const cr of parentMed.childRules || []) {
      const childMed = medById.get(cr.childMedId);
      if (!childMed || !childMed.active) continue;

      const parentTime = new Date(parentEvt.at);
      const childTime = addMinutes(parentTime, parseInt(cr.offsetMinutes || 0, 10));

      childEvents.push({
        id: uid("evt"),
        medId: childMed.id,
        at: childTime.toISOString(),
        kind: "child",
        source: {
          parentMedId: parentMed.id,
          parentEventId: parentEvt.id,
          childRuleId: cr.id,
          offsetMinutes: parseInt(cr.offsetMinutes || 0, 10),
        },
      });
    }
  }

  childEvents.sort((a, b) => new Date(a.at) - new Date(b.at));
  return childEvents;
}

/**
 * Merge, de-dupe, and filter to week window.
 * @param {Event[]} events
 * @param {Date} weekStart
 * @param {Date} weekEnd
 * @returns {Event[]}
 */
function finalizeWeekEvents(events, weekStart, weekEnd) {
  const seen = new Set();
  const out = [];

  for (const e of events) {
    const t = new Date(e.at);
    if (t < weekStart || t > weekEnd) continue;

    // de-dupe key: med + time + kind + (if child) parent event id
    const parentKey = e.kind === "child" && e.source ? e.source.parentEventId : "-";
    const key = `${e.medId}|${new Date(e.at).toISOString()}|${e.kind}|${parentKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }

  out.sort((a, b) => new Date(a.at) - new Date(b.at));
  return out;
}

// -------------------- UI Components --------------------

function Pill({ children }) {
  return (
    <span className="inline-flex items-center rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] text-slate-700">
      {children}
    </span>
  );
}

function Button({ children, onClick, variant = "primary", title, disabled }) {
  const base =
    "inline-flex items-center justify-center rounded-xl px-3 py-2 text-sm font-medium transition border";
  const styles =
    variant === "primary"
      ? "bg-slate-900 text-white border-slate-900 hover:bg-slate-800"
      : variant === "ghost"
      ? "bg-white text-slate-900 border-slate-200 hover:bg-slate-50"
      : "bg-rose-600 text-white border-rose-600 hover:bg-rose-500";
  return (
    <button
      className={`${base} ${styles} ${disabled ? "opacity-50 cursor-not-allowed" : ""}`}
      onClick={onClick}
      title={title}
      disabled={disabled}
      type="button"
    >
      {children}
    </button>
  );
}

function Input({ value, onChange, placeholder, type = "text" }) {
  return (
    <input
      className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-slate-200"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      type={type}
    />
  );
}

function Textarea({ value, onChange, placeholder }) {
  return (
    <textarea
      className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-slate-200"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      rows={3}
    />
  );
}

function Select({ value, onChange, children }) {
  return (
    <select
      className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-slate-200"
      value={value}
      onChange={(e) => onChange(e.target.value)}
    >
      {children}
    </select>
  );
}

function Card({ title, subtitle, children, actions }) {
  return (
    <div className="rounded-2xl border border-slate-200 bg-white shadow-sm">
      <div className="flex items-start justify-between gap-3 border-b border-slate-100 p-4">
        <div>
          <div className="text-base font-semibold text-slate-900">{title}</div>
          {subtitle ? <div className="mt-0.5 text-sm text-slate-600">{subtitle}</div> : null}
        </div>
        {actions ? <div className="flex gap-2">{actions}</div> : null}
      </div>
      <div className="p-4">{children}</div>
    </div>
  );
}

function RuleBadge({ rule }) {
  if (!rule) return null;
  if (rule.type === "fixed_times") {
    const times = Array.isArray(rule.times) ? rule.times : [];
    return <Pill>Daily: {times.join(", ") || "(no times)"}</Pill>;
  }
  if (rule.type === "days_of_week") {
    const dows = Array.isArray(rule.dow) ? rule.dow : [];
    return <Pill>{dows.map(dowName).join(", ") || "(no days)"} @ {rule.time || "09:00"}</Pill>;
  }
  if (rule.type === "every_n_days") {
    return <Pill>Every {rule.n || 1} days @ {rule.time || "09:00"} (from {rule.startDate || "?"})</Pill>;
  }
    if (rule.type === "every_x_hours") {
    const h = rule.intervalHours || "?";
    const a = rule.anchorAt ? new Date(rule.anchorAt) : null;
    const anchorStr = a && !isNaN(a) ? `${formatDateYYYYMMDD(a)} ${fmtTime12h(a)}` : "(no anchor)";
    return <Pill>Every {h} hours (anchor {anchorStr})</Pill>;
  }
  if (rule.type === "prn") return <Pill>PRN</Pill>;
  return <Pill>Rule</Pill>;
}

function ChildRuleBadge({ childRule, medsById }) {
  const child = medsById.get(childRule.childMedId);
  const off = parseInt(childRule.offsetMinutes || 0, 10);
  const dir = off < 0 ? "before" : "after";
  const mins = Math.abs(off);
  return (
    <Pill>
      → {child ? child.name : "(missing med)"} {mins} min {dir}
    </Pill>
  );
}

// -------------------- Main App --------------------

export default function App() {
  const [state, setState] = useState(() => loadState());
  const [selectedMedId, setSelectedMedId] = useState(state.meds[0]?.id || "");
  const [view, setView] = useState("print"); // 'print' | 'manage' | 'edit' | 'import'
  const [weekDate, setWeekDate] = useState(() => formatDateYYYYMMDD(new Date()));
  const [importText, setImportText] = useState("");
  const printRef = useRef(null);

  useEffect(() => {
    saveState(state);
  }, [state]);

  const meds = state.meds;
  const medsById = useMemo(() => new Map(meds.map((m) => [m.id, m])), [meds]);

  const selectedMed = useMemo(() => meds.find((m) => m.id === selectedMedId) || null, [meds, selectedMedId]);

  // Week window
  const weekStart = useMemo(() => startOfWeekMonday(parseYYYYMMDD(weekDate)), [weekDate]);
  const weekEnd = useMemo(() => endOfWeekSunday(parseYYYYMMDD(weekDate)), [weekDate]);

  const weekEvents = useMemo(() => {
    const maxOffset = minutesAbsMax(meds);
    const windowStart = addMinutes(weekStart, -maxOffset);
    const windowEnd = addMinutes(weekEnd, maxOffset);

    const base = generateBaseEvents(meds, windowStart, windowEnd);
    const child = generateChildEvents(meds, base);
    const merged = finalizeWeekEvents([...base, ...child], weekStart, weekEnd);
    return { base, child, merged };
  }, [meds, weekStart, weekEnd]);

  const eventsByDay = useMemo(() => {
    /** @type {Map<string, Event[]>} */
    const map = new Map();
    for (let i = 0; i < 7; i++) {
      const d = new Date(weekStart);
      d.setDate(d.getDate() + i);
      map.set(formatDateYYYYMMDD(d), []);
    }
    for (const e of weekEvents.merged) {
      const day = formatDateYYYYMMDD(new Date(e.at));
      if (!map.has(day)) map.set(day, []);
      map.get(day).push(e);
    }
    // sort each day by time
    for (const [k, arr] of map.entries()) {
      arr.sort((a, b) => new Date(a.at) - new Date(b.at));
      map.set(k, arr);
    }
    return map;
  }, [weekEvents.merged, weekStart]);

  const prnMeds = useMemo(() => {
    return meds
      .filter((m) => m.active)
      .filter((m) => (m.rules || []).some((r) => r.type === "prn"));
  }, [meds]);

  // -------------------- State helpers --------------------

  function upsertMed(updated) {
    setState((prev) => {
      const idx = prev.meds.findIndex((m) => m.id === updated.id);
      const next = { ...prev, meds: [...prev.meds] };
      if (idx >= 0) next.meds[idx] = updated;
      else next.meds.unshift(updated);
      return next;
    });
  }

  function deleteMed(id) {
    setState((prev) => {
      const nextMeds = prev.meds.filter((m) => m.id !== id);
      // Also remove childRules that point to deleted med
      const cleaned = nextMeds.map((m) => ({
        ...m,
        childRules: (m.childRules || []).filter((cr) => cr.childMedId !== id),
      }));
      return { ...prev, meds: cleaned };
    });
    if (selectedMedId === id) {
      const fallback = meds.find((m) => m.id !== id)?.id || "";
      setSelectedMedId(fallback);
    }
  }

  function addNewMed() {
    const m = {
      id: uid("med"),
      name: "New Medication",
      dose: "",
      notes: "",
      active: true,
      rules: [],
      childRules: [],
    };
    setState((prev) => ({ ...prev, meds: [m, ...prev.meds] }));
    setSelectedMedId(m.id);
    setView("edit");
  }

  function exportJson() {
    const payload = JSON.stringify(state, null, 2);
    navigator.clipboard?.writeText(payload).catch(() => {});
    setImportText(payload);
    setView("import");
  }

  function importJson() {
    const parsed = safeJsonParse(importText);
    if (!parsed.ok) {
      alert(`Invalid JSON: ${parsed.error}`);
      return;
    }
    const v = parsed.value;
    if (!v || typeof v !== "object" || !Array.isArray(v.meds)) {
      alert("JSON must have a { meds: [...] } shape.");
      return;
    }
    setState(loadStateFromValue(v));
    setView("manage");
  }

  function loadStateFromValue(v) {
    return {
      version: 1,
      meds: v.meds.map((m) => ({
        id: String(m.id || uid("med")),
        name: String(m.name || "Untitled"),
        dose: m.dose ? String(m.dose) : "",
        notes: m.notes ? String(m.notes) : "",
        active: m.active !== false,
        rules: Array.isArray(m.rules) ? m.rules : [],
        childRules: Array.isArray(m.childRules) ? m.childRules : [],
      })),
    };
  }

  function doPrint() {
    window.print();
  }

  // -------------------- Render --------------------

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <PrintStyles />

      <div className="mx-auto max-w-6xl p-4 sm:p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <div className="text-2xl font-bold tracking-tight">Medication Schedule Printer</div>
            <div className="mt-1 text-sm text-slate-600">
              Add meds + rules → auto-generate a printable weekly schedule. Child meds can be scheduled relative to parent doses.
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            <Button variant={view === "print" ? "primary" : "ghost"} onClick={() => setView("print")}>
              Weekly Print
            </Button>
            <Button variant={view === "manage" ? "primary" : "ghost"} onClick={() => setView("manage")}>
              Manage Meds
            </Button>
            <Button variant={view === "import" ? "primary" : "ghost"} onClick={exportJson} title="Export JSON (also copies to clipboard if permitted)">
              Import/Export
            </Button>
          </div>
        </div>

        <div className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-3">
          <div className="lg:col-span-1">
            <Card
              title="Medications"
              subtitle="Select to edit. Add relative meds in the editor."
              actions={
                <>
                  <Button onClick={addNewMed} title="Add a new medication">+ Add</Button>
                </>
              }
            >
              <div className="flex flex-col gap-2">
                {meds.length === 0 ? (
                  <div className="text-sm text-slate-600">No medications yet.</div>
                ) : null}
                {meds.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => {
                      setSelectedMedId(m.id);
                      setView("edit");
                    }}
                    className={`flex w-full items-start justify-between gap-3 rounded-2xl border px-3 py-2 text-left transition ${
                      selectedMedId === m.id ? "border-slate-900 bg-white" : "border-slate-200 bg-white hover:bg-slate-50"
                    }`}
                  >
                    <div>
                      <div className="text-sm font-semibold">{m.name}</div>
                      <div className="mt-0.5 flex flex-wrap gap-1">
                        {!m.active ? <Pill>Inactive</Pill> : null}
                        {(m.rules || []).slice(0, 2).map((r, idx) => (
                          <RuleBadge key={idx} rule={r} />
                        ))}
                        {(m.rules || []).length > 2 ? <Pill>+{(m.rules || []).length - 2} more</Pill> : null}
                        {(m.childRules || []).length > 0 ? <Pill>{(m.childRules || []).length} relative</Pill> : null}
                      </div>
                    </div>
                    <div className="text-xs text-slate-500">Edit</div>
                  </button>
                ))}
              </div>
            </Card>

            <div className="mt-4 rounded-2xl border border-slate-200 bg-white p-4 text-sm text-slate-700">
              <div className="font-semibold">Print tips</div>
              <ul className="mt-2 list-disc pl-5 text-slate-600">
                <li>Use Weekly Print → choose a week → Print.</li>
                <li>Child meds (relative) are tagged so you know why they appear.</li>
                <li>PRN meds show in a separate section.</li>
              </ul>
            </div>
          </div>

          <div className="lg:col-span-2">
            {view === "edit" && selectedMed ? (
              <MedEditor
                med={selectedMed}
                meds={meds}
                medsById={medsById}
                onSave={upsertMed}
                onDelete={() => {
                  if (confirm(`Delete ${selectedMed.name}?`)) deleteMed(selectedMed.id);
                }}
                onDone={() => setView("manage")}
              />
            ) : null}

            {view === "manage" ? (
              <Card title="Manage" subtitle="Select a medication on the left to edit.">
                <div className="text-sm text-slate-700">
                  You can add medications and schedules, then print a weekly sheet.
                </div>
                <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="rounded-2xl border border-slate-200 bg-slate-50 p-3">
                    <div className="text-sm font-semibold">What’s supported (MVP)</div>
                    <ul className="mt-2 list-disc pl-5 text-sm text-slate-700">
                      <li>Daily fixed times (multiple per day)</li>
                      <li>Specific days of week</li>
                      <li>Every N days starting from a date</li>
                      <li>PRN section (no fixed time)</li>
                      <li>Relative meds before/after a parent dose</li>
                    </ul>
                  </div>
                  <div className="rounded-2xl border border-slate-200 bg-slate-50 p-3">
                    <div className="text-sm font-semibold">Next upgrades</div>
                    <ul className="mt-2 list-disc pl-5 text-sm text-slate-700">
                      <li>Anchors (with breakfast/bedtime)</li>
                      <li>Exceptions (skip/extra dose/change time on specific dates)</li>
                      <li>Conflict warnings</li>
                      <li>PDF export button</li>
                    </ul>
                  </div>
                </div>
              </Card>
            ) : null}

            {view === "import" ? (
              <Card
                title="Import / Export"
                subtitle="Export copies JSON to clipboard if allowed. Import replaces your current list."
                actions={
                  <>
                    <Button variant="ghost" onClick={() => setView("manage")}>Done</Button>
                  </>
                }
              >
                <div className="grid grid-cols-1 gap-3">
                  <div className="flex flex-wrap gap-2">
                    <Button onClick={exportJson} title="Generate export JSON">Export JSON</Button>
                    <Button variant="ghost" onClick={() => {
                      localStorage.removeItem(LS_KEY);
                      const s = defaultState();
                      setState(s);
                      setSelectedMedId(s.meds[0]?.id || "");
                      setImportText("");
                    }}>Reset to default</Button>
                    <Button variant="danger" onClick={importJson} title="Replace current meds with imported JSON">Import (replace)</Button>
                  </div>
                  <textarea
                    className="h-[340px] w-full rounded-2xl border border-slate-200 bg-white p-3 font-mono text-xs outline-none focus:ring-2 focus:ring-slate-200"
                    value={importText}
                    onChange={(e) => setImportText(e.target.value)}
                    placeholder="Exported JSON will appear here. Paste JSON here to import."
                  />
                  <div className="text-xs text-slate-600">
                    Tip: Save this JSON somewhere safe as a backup.
                  </div>
                </div>
              </Card>
            ) : null}

            {view === "print" ? (
              <Card
                title="Weekly Print"
                subtitle="Choose a date in the week you want. Then print."
                actions={
                  <>
                    <Button variant="ghost" onClick={() => setWeekDate(formatDateYYYYMMDD(new Date()))}>This Week</Button>
                    <Button onClick={doPrint}>Print</Button>
                  </>
                }
              >
                <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex items-center gap-2">
                    <div className="text-sm text-slate-700">Week containing:</div>
                    <Input type="date" value={weekDate} onChange={setWeekDate} />
                  </div>
                  <div className="text-xs text-slate-600">
                    Week: {formatDateYYYYMMDD(weekStart)} → {formatDateYYYYMMDD(weekEnd)}
                  </div>
                </div>

                <div ref={printRef} className="print-area">
                  <PrintableWeek
                    weekStart={weekStart}
                    eventsByDay={eventsByDay}
                    medsById={medsById}
                    prnMeds={prnMeds}
                  />
                </div>

                <div className="mt-4 rounded-2xl border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700">
                  Generated events this week: <b>{weekEvents.merged.length}</b> (base {weekEvents.base.length}, child {weekEvents.child.length}).
                </div>
              </Card>
            ) : null}
          </div>
        </div>

        <footer className="mt-10 pb-10 text-xs text-slate-500">
          <div>
            Data is stored locally in your browser (localStorage). Use Import/Export to back up.
          </div>
        </footer>
      </div>
    </div>
  );
}

function MedEditor({ med, meds, medsById, onSave, onDelete, onDone }) {
  const [draft, setDraft] = useState(() => structuredClone(med));

  useEffect(() => {
    setDraft(structuredClone(med));
  }, [med.id]);

  function update(patch) {
    setDraft((d) => ({ ...d, ...patch }));
  }

  function save() {
    // Basic validation
    if (!draft.name.trim()) {
      alert("Medication name is required.");
      return;
    }
    onSave({
      ...draft,
      name: draft.name.trim(),
      rules: Array.isArray(draft.rules) ? draft.rules : [],
      childRules: Array.isArray(draft.childRules) ? draft.childRules : [],
    });
    onDone();
  }

  return (
    <Card
      title={`Edit: ${med.name}`}
      subtitle="Update schedules and relative meds. Save when done."
      actions={
        <>
          <Button variant="ghost" onClick={onDone}>Cancel</Button>
          <Button onClick={save}>Save</Button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <div className="mb-1 text-xs font-semibold text-slate-700">Name</div>
            <Input value={draft.name} onChange={(v) => update({ name: v })} placeholder="Medication name" />
          </div>
          <div>
            <div className="mb-1 text-xs font-semibold text-slate-700">Dose (optional)</div>
            <Input value={draft.dose || ""} onChange={(v) => update({ dose: v })} placeholder="e.g., 10 mg" />
          </div>
        </div>

        <div>
          <div className="mb-1 text-xs font-semibold text-slate-700">Notes (optional)</div>
          <Textarea value={draft.notes || ""} onChange={(v) => update({ notes: v })} placeholder="Instructions, with food, avoid grapefruit, etc." />
        </div>

        <div className="flex items-center justify-between rounded-2xl border border-slate-200 bg-slate-50 p-3">
          <div>
            <div className="text-sm font-semibold">Active</div>
            <div className="text-xs text-slate-600">Inactive meds won’t appear in the schedule.</div>
          </div>
          <label className="inline-flex items-center gap-2">
            <input
              type="checkbox"
              checked={draft.active}
              onChange={(e) => update({ active: e.target.checked })}
              className="h-4 w-4"
            />
            <span className="text-sm">Enabled</span>
          </label>
        </div>

        <RuleEditor draft={draft} setDraft={setDraft} />

        <ChildRulesEditor draft={draft} setDraft={setDraft} meds={meds} medsById={medsById} />

        <div className="flex items-center justify-between rounded-2xl border border-rose-200 bg-rose-50 p-3">
          <div>
            <div className="text-sm font-semibold text-rose-800">Danger zone</div>
            <div className="text-xs text-rose-700">Delete this medication permanently.</div>
          </div>
          <Button variant="danger" onClick={onDelete}>Delete</Button>
        </div>
      </div>
    </Card>
  );
}

function RuleEditor({ draft, setDraft }) {
  const rules = Array.isArray(draft.rules) ? draft.rules : [];

  function updateRule(idx, patch) {
    setDraft((d) => {
      const next = structuredClone(d);
      next.rules[idx] = { ...next.rules[idx], ...patch };
      return next;
    });
  }

  function deleteRule(idx) {
    setDraft((d) => {
      const next = structuredClone(d);
      next.rules.splice(idx, 1);
      return next;
    });
  }

  function addRule(type) {
    /** @type {MedRule} */
    let r;
    if (type === "fixed_times") r = { type, times: ["09:00"] };
    else if (type === "days_of_week") r = { type, dow: [1, 3, 5], time: "09:00" }; // Mon/Wed/Fri
    else if (type === "every_n_days") r = { type, n: 2, startDate: formatDateYYYYMMDD(new Date()), time: "09:00" };
    else if (type === "every_x_hours") {
      // default: every 8 hours starting now rounded to next hour
      const now = new Date();
      now.setMinutes(0, 0, 0);
      r = { type, intervalHours: 8, anchorAt: now.toISOString() };
    }

    else r = { type: "prn" };

    setDraft((d) => {
      const next = structuredClone(d);
      next.rules = [...(next.rules || []), r];
      return next;
    });
  }

  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-sm font-semibold">Schedule rules</div>
          <div className="text-xs text-slate-600">Rules generate base doses for this medication.</div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="ghost" onClick={() => addRule("fixed_times")}>+ Daily times</Button>
          <Button variant="ghost" onClick={() => addRule("days_of_week")}>+ Days of week</Button>
          <Button variant="ghost" onClick={() => addRule("every_x_hours")}>+ Every X hours</Button>
          <Button variant="ghost" onClick={() => addRule("every_n_days")}>+ Every N days</Button>
          <Button variant="ghost" onClick={() => addRule("prn")}>+ PRN</Button>
        </div>
      </div>

      <div className="mt-3 flex flex-col gap-3">
        {rules.length === 0 ? (
          <div className="text-sm text-slate-600">No rules yet. Add one above.</div>
        ) : null}

        {rules.map((r, idx) => (
          <div key={idx} className="rounded-2xl border border-slate-200 bg-slate-50 p-3">
            <div className="flex items-start justify-between gap-3">
              <div className="text-sm font-semibold">{ruleTitle(r.type)}</div>
              <Button variant="ghost" onClick={() => deleteRule(idx)}>Remove</Button>
            </div>

            {r.type === "fixed_times" ? (
              <div className="mt-3">
                <div className="text-xs font-semibold text-slate-700">Times (24h HH:MM)</div>
                <div className="mt-2 flex flex-wrap gap-2">
                  {(r.times || []).map((t, j) => (
                    <div key={j} className="flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-2 py-1">
                      <input
                        type="time"
                        value={t}
                        onChange={(e) => {
                          const nextTimes = [...(r.times || [])];
                          nextTimes[j] = e.target.value;
                          updateRule(idx, { times: nextTimes });
                        }}
                        className="text-sm"
                      />
                      <button
                        type="button"
                        className="text-xs text-slate-500 hover:text-slate-800"
                        onClick={() => {
                          const nextTimes = [...(r.times || [])];
                          nextTimes.splice(j, 1);
                          updateRule(idx, { times: nextTimes });
                        }}
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                  <Button
                    variant="ghost"
                    onClick={() => updateRule(idx, { times: [...(r.times || []), "21:00"] })}
                  >
                    + Add time
                  </Button>
                </div>
              </div>
            ) : null}

            {r.type === "days_of_week" ? (
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <div className="text-xs font-semibold text-slate-700">Days</div>
                  <div className="mt-2 grid grid-cols-4 gap-2">
                    {[0, 1, 2, 3, 4, 5, 6].map((d) => (
                      <label key={d} className="flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-2 py-1 text-xs">
                        <input
                          type="checkbox"
                          checked={(r.dow || []).includes(d)}
                          onChange={(e) => {
                            const set = new Set(r.dow || []);
                            if (e.target.checked) set.add(d);
                            else set.delete(d);
                            updateRule(idx, { dow: Array.from(set).sort((a, b) => a - b) });
                          }}
                        />
                        {dowName(d)}
                      </label>
                    ))}
                  </div>
                </div>
                <div>
                  <div className="text-xs font-semibold text-slate-700">Time</div>
                  <div className="mt-2">
                    <input
                      type="time"
                      value={r.time || "09:00"}
                      onChange={(e) => updateRule(idx, { time: e.target.value })}
                      className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm"
                    />
                  </div>
                </div>
              </div>
            ) : null}

            {r.type === "every_n_days" ? (
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <div className="text-xs font-semibold text-slate-700">Every N days</div>
                  <Input
                    type="number"
                    value={String(r.n || 2)}
                    onChange={(v) => updateRule(idx, { n: Math.max(1, parseInt(v || "1", 10)) })}
                    placeholder="2"
                  />
                </div>
                <div>
                  <div className="text-xs font-semibold text-slate-700">Start date</div>
                  <Input
                    type="date"
                    value={r.startDate || formatDateYYYYMMDD(new Date())}
                    onChange={(v) => updateRule(idx, { startDate: v })}
                    placeholder="YYYY-MM-DD"
                  />
                </div>
                <div>
                  <div className="text-xs font-semibold text-slate-700">Time</div>
                  <Input
                    type="time"
                    value={r.time || "09:00"}
                    onChange={(v) => updateRule(idx, { time: v })}
                    placeholder="09:00"
                  />
                </div>
              </div>
            ) : null}
            {r.type === "every_x_hours" ? (
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <div className="text-xs font-semibold text-slate-700">Interval (hours)</div>
                  <Input
                    type="number"
                    value={String(r.intervalHours || 8)}
                    onChange={(v) => updateRule(idx, { intervalHours: Math.max(1, parseInt(v || "1", 10)) })}
                    placeholder="8"
                  />
                </div>
                <div>
                  <div className="text-xs font-semibold text-slate-700">Anchor date/time</div>
                  <Input
                    type="datetime-local"
                    value={toDateTimeLocalValue(r.anchorAt)}
                    onChange={(v) => updateRule(idx, { anchorAt: fromDateTimeLocalValue(v) })}
                  />
                </div>
                <div>
                  <div className="text-xs font-semibold text-slate-700">End (optional)</div>
                  <Input
                    type="datetime-local"
                    value={toDateTimeLocalValue(r.endAt)}
                    onChange={(v) => updateRule(idx, { endAt: v ? fromDateTimeLocalValue(v) : "" })}
                    placeholder=""
                  />
                </div>
              </div>
            ) : null}

            {r.type === "prn" ? (
              <div className="mt-2 text-xs text-slate-600">
                PRN meds won’t appear as timed items; they’ll be listed in the PRN section.
              </div>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}

function ChildRulesEditor({ draft, setDraft, meds, medsById }) {
  const childRules = Array.isArray(draft.childRules) ? draft.childRules : [];

  function addChildRule() {
    // default to first other med if exists
    const candidate = meds.find((m) => m.id !== draft.id);
    if (!candidate) {
      alert("Add the child medication first (as a normal medication), then attach it here.");
      return;
    }
    const cr = { id: uid("cr"), childMedId: candidate.id, offsetMinutes: -30 };
    setDraft((d) => {
      const next = structuredClone(d);
      next.childRules = [...(next.childRules || []), cr];
      return next;
    });
  }

  function updateChildRule(idx, patch) {
    setDraft((d) => {
      const next = structuredClone(d);
      next.childRules[idx] = { ...next.childRules[idx], ...patch };
      return next;
    });
  }

  function deleteChildRule(idx) {
    setDraft((d) => {
      const next = structuredClone(d);
      next.childRules.splice(idx, 1);
      return next;
    });
  }

  const selectableMeds = meds.filter((m) => m.id !== draft.id);

  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-sm font-semibold">Relative medications (child rules)</div>
          <div className="text-xs text-slate-600">
            For each scheduled dose of this medication, generate another medication before/after it. Spillover across days is allowed.
          </div>
        </div>
        <Button variant="ghost" onClick={addChildRule}>+ Add relative med</Button>
      </div>

      <div className="mt-3 flex flex-col gap-2">
        {childRules.length === 0 ? (
          <div className="text-sm text-slate-600">No relative meds attached.</div>
        ) : null}

        {childRules.map((cr, idx) => {
          const child = medsById.get(cr.childMedId);
          const off = parseInt(cr.offsetMinutes || 0, 10);
          const dir = off < 0 ? "before" : "after";
          const mins = Math.abs(off);
          return (
            <div key={cr.id} className="rounded-2xl border border-slate-200 bg-slate-50 p-3">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
                <div className="grid w-full grid-cols-1 gap-3 sm:grid-cols-3">
                  <div>
                    <div className="mb-1 text-xs font-semibold text-slate-700">Generate medication</div>
                    <Select
                      value={cr.childMedId}
                      onChange={(v) => updateChildRule(idx, { childMedId: v })}
                    >
                      {selectableMeds.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div>
                    <div className="mb-1 text-xs font-semibold text-slate-700">Direction</div>
                    <Select
                      value={dir}
                      onChange={(v) => {
                        const sign = v === "before" ? -1 : 1;
                        updateChildRule(idx, { offsetMinutes: sign * mins });
                      }}
                    >
                      <option value="before">Before</option>
                      <option value="after">After</option>
                    </Select>
                  </div>
                  <div>
                    <div className="mb-1 text-xs font-semibold text-slate-700">Offset minutes</div>
                    <Input
                      type="number"
                      value={String(mins)}
                      onChange={(v) => {
                        const val = Math.max(0, parseInt(v || "0", 10));
                        const sign = dir === "before" ? -1 : 1;
                        updateChildRule(idx, { offsetMinutes: sign * val });
                      }}
                      placeholder="30"
                    />
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs text-slate-600">
                    Preview: <b>{child ? child.name : "(missing)"}</b> {mins} min {dir}
                  </div>
                  <Button variant="ghost" onClick={() => deleteChildRule(idx)}>Remove</Button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function PrintableWeek({ weekStart, eventsByDay, medsById, prnMeds }) {
  const days = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(weekStart);
    d.setDate(d.getDate() + i);
    days.push(d);
  }

  const hasPrn = (prnMeds || []).length > 0;

  return (
    <div className="print-doc">
      {days.map((d) => {
        const key = formatDateYYYYMMDD(d);
        const events = eventsByDay.get(key) || [];

        return (
          <div key={key} className="day-page">
            <div className="day-page-header">
              <div className="day-page-title">
                Medication Schedule — {["Sun","Mon","Tue","Wed","Thu","Fri","Sat"][d.getDay()]} {key}
              </div>
              <div className="day-page-subtitle">
                Week of {formatDateYYYYMMDD(weekStart)}
              </div>
            </div>

            <div className="day-page-body">
              {events.length === 0 ? (
                <div className="empty">No scheduled meds</div>
              ) : (
                <div className="event-list">
                  {events.map((e) => {
                    const med = medsById.get(e.medId);
                    const time = fmtTime12h(e.at);
                    const label = med ? med.name : "(Unknown med)";
                    const dose = med?.dose ? ` — ${med.dose}` : "";
                    const note = med?.notes || "";

                    let tag = null;
                    if (e.kind === "child" && e.source) {
                      const parentMed = medsById.get(e.source.parentMedId);
                      const mins = Math.abs(e.source.offsetMinutes);
                      const dir = e.source.offsetMinutes < 0 ? "before" : "after";
                      tag = `${mins} min ${dir} ${parentMed ? parentMed.name : "(parent)"}`;
                    }

                    return (
                      <div key={e.id} className={`event ${e.kind === "child" ? "event-child" : ""}`}>
                        <div className="event-time">{time}</div>
                        <div className="event-main">
                          <div className="event-name">
                            {label}
                            <span className="event-dose">{dose}</span>
                          </div>
                          {tag ? <div className="event-tag">↳ {tag}</div> : null}
                          {note ? <div className="event-notes">{note}</div> : null}
                        </div>
                        <div className="event-check">☐</div>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="notes-box">
                <div className="notes-title">Notes</div>
                <div className="notes-lines">
                  <div className="line" />
                  <div className="line" />
                  <div className="line" />
                  <div className="line" />
                </div>
              </div>
            </div>
          </div>
        );
      })}

      {hasPrn ? (
  <div className="prn-page">
    <div className="day-page-header">
      <div className="day-page-title">PRN / As-needed Medications</div>
      <div className="day-page-subtitle">Week of {formatDateYYYYMMDD(weekStart)}</div>
    </div>

    <div className="prn-box">
      <div className="prn-box-title">PRN List</div>

      <ul className="prn-bullets">
        {prnMeds.map((m) => (
          <li key={m.id} className="prn-li">
            <span className="prn-text">
              <b>{m.name}</b>
              {m.dose ? ` — ${m.dose}` : ""}
              {m.notes ? ` — ${m.notes}` : ""}
            </span>
          </li>
        ))}
      </ul>
    </div>
  </div>
) : null}

    </div>
  );
}


function dIndexMonStart(dateObj) {
  // returns 0..6 where 0 is Mon
  const day = dateObj.getDay();
  return day === 0 ? 6 : day - 1;
}

function ruleTitle(type) {
  if (type === "fixed_times") return "Daily times";
  if (type === "days_of_week") return "Days of week";
  if (type === "every_x_hours") return "Every X hours";
  if (type === "every_n_days") return "Every N days";
  if (type === "prn") return "PRN";
  return "Rule";
}

function PrintStyles() {
  return (
    <style>{`
      /* ---- Screen styling (fine to keep simple) ---- */
      .day-page, .prn-page {
        border: 1px solid #e2e8f0;
        border-radius: 16px;
        background: white;
        padding: 14px;
        margin-bottom: 12px;
      }

      .day-page-header {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 12px;
        padding-bottom: 10px;
        border-bottom: 1px solid #e2e8f0;
        margin-bottom: 10px;
      }
      .day-page-title { font-size: 16px; font-weight: 800; color: #0f172a; }
      .day-page-subtitle { font-size: 12px; color: #475569; }

      .event-list { display: flex; flex-direction: column; gap: 8px; }
      .event {
        display: grid;
        grid-template-columns: 76px 1fr 18px;
        gap: 10px;
        align-items: start;
        border: 1px solid #e2e8f0;
        background: #ffffff;
        border-radius: 12px;
        padding: 10px;
      }
      .event-child { background: #f8fafc; }
      .event-time { font-size: 12px; font-weight: 800; color: #0f172a; line-height: 1.2; }
      .event-main { min-width: 0; }
      .event-name { font-size: 12px; font-weight: 800; color: #0f172a; overflow-wrap: anywhere; }
      .event-dose { font-weight: 600; color: #334155; }
      .event-tag { margin-top: 2px; font-size: 11px; color: #475569; overflow-wrap: anywhere; }
      .event-notes { margin-top: 2px; font-size: 11px; color: #475569; white-space: pre-wrap; overflow-wrap: anywhere; }
      .event-check { font-size: 14px; color: #0f172a; text-align: right; }

      .notes-box {
        margin-top: 12px;
        border: 1px solid #e2e8f0;
        border-radius: 14px;
        padding: 10px;
        background: #ffffff;
      }
      .notes-title { font-size: 12px; font-weight: 800; margin-bottom: 8px; color: #0f172a; }
      .notes-lines .line { height: 18px; border-bottom: 1px solid #e2e8f0; }

      /* --- PRN (screen) --- */
      .prn-body { display: flex; flex-direction: column; gap: 12px; }
      .prn-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 10px; }
      .prn-item {
        border: 1px solid #e2e8f0;
        border-radius: 12px;
        padding: 10px;
        background: white;
      }
      .prn-row {
        display: flex;
        justify-content: space-between;
        gap: 10px;
        align-items: flex-start;
      }
      .prn-name { font-size: 12px; color: #0f172a; font-weight: 700; }
      .prn-notes { margin-top: 6px; font-size: 11px; color: #475569; white-space: pre-wrap; overflow-wrap: anywhere; }
      .prn-check { font-size: 14px; color: #0f172a; }

      /* ---- Print rules ---- */
      @media print {
        /* Print ONLY the .print-area */
        body * { visibility: hidden !important; }
        .print-area, .print-area * { visibility: visible !important; }
        .print-area {
          position: absolute !important;
          left: 0 !important;
          top: 0 !important;
          width: 100% !important;
        }

        /* DO NOT lock orientation */
        @page { margin: 0.4in; }

        /* each day/prn page is its own sheet */
        .day-page, .prn-page {
          break-after: page;
          page-break-after: always;
          break-inside: avoid;
          page-break-inside: avoid;
          border: none !important;
          border-radius: 0 !important;
          padding: 0 !important;
          margin: 0 !important;
        }

        /* Force sane print colors (prevents "light gray invisible text") */
        html, body {
          color: #000 !important;
          background: #fff !important;
          -webkit-text-size-adjust: 100% !important;
          print-color-adjust: exact;
          -webkit-print-color-adjust: exact;
        }
        * { color: #000 !important; }

        /* ===== PRN: single box + bullet list ===== */
.prn-page {
  page-break-before: always;
  break-before: page;
}

.prn-box {
  border: 1px solid #e2e8f0;
  border-radius: 14px;
  padding: 12px;
  background: #ffffff;
}

.prn-box-title {
  font-size: 12px;
  font-weight: 800;
  margin-bottom: 8px;
  color: #0f172a;
}

.prn-bullets {
  margin: 0;
  padding-left: 18px; /* real bullets */
  font-size: 12px;
  color: #0f172a;
}

.prn-li {
  margin: 6px 0;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.prn-check {
  margin-right: 8px;
}

      }
    `}</style>
  );
}
