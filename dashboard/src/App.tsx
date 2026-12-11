import type { LucideIcon } from "lucide-react";
import { CalendarRange, SlidersHorizontal, BarChart3, BatteryCharging, Cpu, LayoutDashboard, Moon, Sun, Zap } from "lucide-react";
import { useEffect, useState } from "react";
import { todayStart } from "./analytics";
import { Analytics } from "./components/Analytics";
import { DevicePage } from "./components/Device";
import { Energy } from "./components/Energy";
import { Overview } from "./components/Overview";
import { RemoteControl } from "./components/RemoteControl";
import { Ago, StatusPill } from "./components/ui";
import { useControlWatcher } from "./controlLog";
import { DB_ROOT, useControl, useCtrlReadings, useDevice, useInfo, useLatestReading, useReadings } from "./data";
import { useTheme, type Tokens } from "./theme";
import type { Reading } from "./types";

const PAGES = [
  { id: "overview", label: "Overview", icon: LayoutDashboard, sub: "Solar, load and battery right now" },
  { id: "analytics", label: "Analytics", icon: BarChart3, sub: "History, trends and comparisons" },
  { id: "energy", label: "Energy", icon: BatteryCharging, sub: "Solar and load per day, from the controller" },
  { id: "device", label: "Device", icon: Cpu, sub: "Board health and remote control" },
] as const satisfies readonly { id: string; label: string; icon: LucideIcon; sub: string }[];
type PageId = (typeof PAGES)[number]["id"];

// Global range for Overview and Analytics; refresh = how often its readings are fetched again
const RANGES = [
  { id: "24h", label: "Last 24 Hours", refresh: 120 },
  { id: "today", label: "Today", refresh: 120 },
  { id: "yesterday", label: "Yesterday", refresh: 3600 },
  { id: "week", label: "This Week", refresh: 600 },
] as const;
type RangeId = (typeof RANGES)[number]["id"];

/** Local midnight of the first day of this week (the browser locale's first weekday, else Monday). */
function weekStart(): number {
  let first = 1; // 1 = Monday .. 7 = Sunday
  try {
    const loc = new Intl.Locale(navigator.language) as Intl.Locale & { weekInfo?: { firstDay: number }; getWeekInfo?: () => { firstDay: number } };
    first = loc.getWeekInfo?.().firstDay ?? loc.weekInfo?.firstDay ?? 1;
  } catch {
    /* older browsers: Monday */
  }
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  const back = (d.getDay() - (first % 7) + 7) % 7; // getDay: 0 = Sunday
  d.setDate(d.getDate() - back);
  return Math.floor(d.getTime() / 1000);
}

/** The range as unix seconds [from, to] at time `now`. */
function rangeWindow(id: RangeId, now: number): { from: number; to: number } {
  const t0 = todayStart();
  switch (id) {
    case "today":
      return { from: t0, to: now };
    case "yesterday":
      return { from: t0 - 86400, to: t0 };
    case "week":
      return { from: weekStart(), to: now };
    default:
      return { from: now - 86400, to: now };
  }
}

/** Local midnight of the 1st of this month. */
function monthStart(): number {
  const d = new Date();
  return Math.floor(new Date(d.getFullYear(), d.getMonth(), 1).getTime() / 1000);
}

/** Wall clock in whole seconds, refreshed every `everyS` (keeps history queries stable in between). */
function useNow(everyS: number) {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    setNow(Math.floor(Date.now() / 1000));
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), everyS * 1000);
    return () => clearInterval(t);
  }, [everyS]);
  return now;
}

function remembered<T extends string>(key: string, ok: readonly { id: T }[], fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return ok.some((o) => o.id === v) ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}

function remember(key: string, v: string) {
  try {
    localStorage.setItem(key, v);
  } catch {
    /* not essential */
  }
}

const pageFromHash = (): PageId => {
  const h = window.location.hash.replace("#", "");
  return PAGES.some((p) => p.id === h) ? (h as PageId) : "overview";
};

function usePage() {
  const [page, setPage] = useState<PageId>(pageFromHash);
  useEffect(() => {
    const on = () => setPage(pageFromHash());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return page;
}

// Each page fetches only its own history window.
function OverviewPage(p: { rangeId: RangeId; latest?: Reading; info: ReturnType<typeof useInfo>; device: ReturnType<typeof useDevice>; clock: number; tokens: Tokens }) {
  const range = RANGES.find((r) => r.id === p.rangeId)!;
  const now = useNow(range.refresh);
  const { from, to } = rangeWindow(range.id, now);
  const trend = useReadings(from, to, 3600);
  // The Today card always covers since midnight; Yesterday's range does not hold it
  const own = range.id === "yesterday";
  const today = useReadings(own ? todayStart() : 0, own ? now : 0, 3600);
  const todayRows = own ? today.rows : trend.rows;
  // Energy per day of this month: refetched hourly (a month of readings is a few MB)
  const hour = useNow(3600);
  const month = useReadings(monthStart(), hour, 3600);
  // Controller readings for calendar-day solar and load: today every 2 min, the month hourly (like the BMS month)
  const twoMin = useNow(120);
  const ctrlToday = useCtrlReadings(todayStart(), twoMin, 3600);
  const ctrlMonth = useCtrlReadings(monthStart(), hour, 3600);
  const ctrlRange = useCtrlReadings(from, to, 3600);
  return (
    <Overview
      ctrlToday={ctrlToday.rows}
      ctrlMonth={ctrlMonth.rows}
      ctrlMonthLoading={ctrlMonth.loading}
      ctrlRows={ctrlRange.rows}
      latest={p.latest}
      info={p.info}
      device={p.device}
      clock={p.clock}
      rows={trend.rows}
      todayRows={todayRows}
      monthRows={month.rows}
      monthLoading={month.loading}
      loading={trend.loading}
      from={from}
      now={to}
      rangeLabel={range.label}
      tokens={p.tokens}
    />
  );
}

function AnalyticsPage({ rangeId, tokens }: { rangeId: RangeId; tokens: Tokens }) {
  const range = RANGES.find((r) => r.id === rangeId)!;
  const now = useNow(range.refresh);
  const { from, to } = rangeWindow(range.id, now);
  const cur = useReadings(from, to, 3600);
  const ctrl = useCtrlReadings(from, to, 3600);
  return <Analytics rows={cur.rows} ctrlRows={ctrl.rows} loading={cur.loading || ctrl.loading} from={from} to={to} rangeLabel={range.label} tokens={tokens} />;
}

function EnergyPage({ tokens }: { tokens: Tokens }) {
  const now = useNow(600);
  const week = useReadings(todayStart() - 7 * 86400, now, 3600);
  const ctrl = useCtrlReadings(todayStart() - 7 * 86400, now, 3600);
  return <Energy rows={week.rows} ctrlRows={ctrl.rows} loading={week.loading || ctrl.loading} tokens={tokens} />;
}

export default function App() {
  const { mode, tokens: t, toggle } = useTheme();
  const page = usePage();
  const [rangeId, setRangeId] = useState<RangeId>(() => remembered("range", RANGES, "24h"));
  useEffect(() => remember("range", rangeId), [rangeId]);

  const [controlOpen, setControlOpen] = useState(false);

  const device = useDevice();
  const control = useControl();
  useControlWatcher(device, control);
  const info = useInfo();
  const latest = useLatestReading();
  const clock = useNow(5); // for "x s ago"

  const current = PAGES.find((p) => p.id === page)!;

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="logo" aria-hidden>
            <Zap size={18} strokeWidth={2.5} />
          </span>
          <div>
            <b>JK-BMS</b>
            <span>{info?.device_model ?? "JK-B1A8S10P"}</span>
          </div>
        </div>
        <nav aria-label="Pages">
          {PAGES.map(({ id, label, icon: Icon }) => (
            <a key={id} href={`#${id}`} className={id === page ? "on" : ""} aria-current={id === page ? "page" : undefined}>
              <Icon size={18} aria-hidden />
              <span>{label}</span>
            </a>
          ))}
        </nav>
      </aside>

      <main className="main">
        <header className="topbar">
          <div>
            <h1>
              {current.label}
              {DB_ROOT && (
                <span className="test-badge" title={`Reading and writing under /${DB_ROOT} in Firebase (VITE_DB_ROOT)`}>
                  test data · /{DB_ROOT}
                </span>
              )}
            </h1>
            <p className="sub">
              {current.sub}
              {latest && (
                <>
                  {" · last reading "}
                  <Ago ts={latest.ts} />
                </>
              )}
            </p>
          </div>
          <div className="topbar-right">
            {(page === "overview" || page === "analytics") && (
              <label className="range-select" title="Time range of the graphs">
                <CalendarRange size={15} aria-hidden />
                <select value={rangeId} onChange={(e) => setRangeId(e.target.value as RangeId)} aria-label="Time range">
                  {RANGES.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <button className="secondary rc-open" onClick={() => setControlOpen(true)} title="Firmware update and restart (password)">
              <SlidersHorizontal size={15} aria-hidden />
              <span>Remote control</span>
              {(control?.ota || control?.restart) && <i className="rc-dot" aria-label="Request pending" />}
            </button>
            <button className="icon-btn theme-icon" onClick={toggle} aria-label={mode === "dark" ? "Switch to light theme" : "Switch to dark theme"} title={mode === "dark" ? "Light mode" : "Dark mode"}>
              {mode === "dark" ? <Sun size={16} /> : <Moon size={16} />}
            </button>
          </div>
        </header>
        {info?.errors ? (
          <div className="banner" role="alert">
            <StatusPill kind="critical">BMS alarm</StatusPill> {info.errors}
          </div>
        ) : null}

        {page === "overview" && <OverviewPage rangeId={rangeId} latest={latest} info={info} device={device} clock={clock} tokens={t} />}
        {page === "analytics" && <AnalyticsPage rangeId={rangeId} tokens={t} />}
        {page === "energy" && <EnergyPage tokens={t} />}
        {page === "device" && <DevicePage d={device} info={info} />}
      </main>

      <RemoteControl open={controlOpen} onClose={() => setControlOpen(false)} device={device} />

      <nav className="bottom-nav" aria-label="Pages">
        {PAGES.map(({ id, label, icon: Icon }) => (
          <a key={id} href={`#${id}`} className={id === page ? "on" : ""} aria-current={id === page ? "page" : undefined}>
            <Icon size={20} aria-hidden />
            <span>{label}</span>
          </a>
        ))}
      </nav>
    </div>
  );
}
