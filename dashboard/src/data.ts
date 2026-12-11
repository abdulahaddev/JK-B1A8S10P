import { initializeApp } from "firebase/app";
import {
  endAt,
  get,
  getDatabase,
  limitToLast,
  onValue,
  orderByKey,
  query,
  ref,
  remove,
  set,
  startAt,
  update,
} from "firebase/database";
import { useEffect, useRef, useState } from "react";
import { ctrlRows, readings, toCtrl } from "./telemetry";
import type { Boot, BoardEvent, Control, Crash, Ctrl, CtrlInfo, Device, Info, Reading } from "./types";

const app = initializeApp({
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  databaseURL: import.meta.env.VITE_FIREBASE_DB_URL,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
});
const db = getDatabase(app);

/** Path the board reads and writes under: "" = the database root, "test" for a test build (VITE_DB_ROOT). */
export const DB_ROOT = String(import.meta.env.VITE_DB_ROOT ?? "").replace(/^\/+|\/+$/g, "");
const dbRef = (path: string) => ref(db, DB_ROOT ? `${DB_ROOT}/${path}` : path);

/** A live node: re-renders on every change Firebase pushes. */
export function useNode<T>(path: string): T | null | undefined {
  const [value, setValue] = useState<T | null | undefined>(undefined);
  useEffect(() => onValue(dbRef(path), (s) => setValue(s.val() as T | null)), [path]);
  return value;
}

export const useDevice = () => useNode<Device>("device");
export const useInfo = () => useNode<Info>("info");
export const useControl = () => useNode<Control>("control");

/** Keyed children ("<unix ts>": {...}) as a sorted array with ts. */
function keyed<T>(obj: Record<string, Omit<T, "ts">> | null): (T & { ts: number })[] {
  if (!obj) return [];
  return Object.entries(obj)
    .map(([k, v]) => ({ ...(v as object), ts: Number(k) }) as T & { ts: number })
    .sort((a, b) => a.ts - b.ts);
}

/** Last N children of a keyed node, live. */
export function useLatest<T>(path: string, n: number): (T & { ts: number })[] {
  const [rows, setRows] = useState<(T & { ts: number })[]>([]);
  useEffect(
    () => onValue(query(dbRef(path), orderByKey(), limitToLast(n)), (s) => setRows(keyed<T>(s.val()))),
    [path, n],
  );
  return rows;
}

/** The newest reading, live. */
export function useLatestReading(): Reading | undefined {
  const [row, setRow] = useState<Reading | undefined>(undefined);
  useEffect(
    () => onValue(query(dbRef("telemetry"), orderByKey(), limitToLast(1)), (s) => setRow(readings(s.val())[0])),
    [],
  );
  return row;
}

/** The newest solar controller reading, live. */
export function useLatestCtrl(): Ctrl | null | undefined {
  const [row, setRow] = useState<Ctrl | null | undefined>(undefined);
  useEffect(
    () =>
      onValue(query(dbRef("controller"), orderByKey(), limitToLast(1)), (s) => {
        const e = Object.entries((s.val() ?? {}) as Record<string, unknown>)[0];
        setRow(e ? toCtrl(Number(e[0]), e[1]) : null);
      }),
    [],
  );
  return row;
}
export const useCtrlInfo = () => useNode<CtrlInfo>("controller_info");

export const useBoots = () => useLatest<Boot>("boots", 50);
export const useCrashes = () => useLatest<Crash>("crashes", 20);

/** The newest n events of the board's flash event log (fw 1.2.42+), newest first, live. */
export function useEvents(n = 300): BoardEvent[] | null {
  const [rows, setRows] = useState<BoardEvent[] | null>(null);
  useEffect(
    () =>
      onValue(query(dbRef("events"), orderByKey(), limitToLast(n)), (s) => {
        const v = (s.val() ?? {}) as Record<string, Omit<BoardEvent, "key" | "ts" | "boot" | "up">>;
        const out = Object.entries(v).map(([key, e]) => {
          const [ts, boot, up] = key.split("-").map(Number);
          return { ...e, key, ts, boot, up } as BoardEvent;
        });
        // newest first: by time, events without a time (logged before the clock was set) last
        out.sort((a, b) => (b.ts || 0) - (a.ts || 0) || b.boot - a.boot || b.up - a.up);
        setRows(out);
      }),
    [n],
  );
  return rows;
}

// Several charts can ask for the same comparison window at once: share one request per window.
const cache = new Map<string, { at: number; rows: Promise<unknown[]> }>();

/** A keyed node between two unix times (inclusive); identical windows within 30 s reuse one request. */
function fetchWindow<T>(path: string, parse: (v: Record<string, unknown> | null) => T[], from: number, to: number): Promise<T[]> {
  const k = `${path}:${from}-${to}`;
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < 30_000) return hit.rows as Promise<T[]>;
  const q = query(dbRef(path), orderByKey(), startAt(String(from)), endAt(String(to)));
  const rows = get(q).then((s) => parse(s.val()));
  rows.catch(() => cache.delete(k));
  cache.set(k, { at: Date.now(), rows });
  for (const [key, v] of cache) if (Date.now() - v.at > 300_000) cache.delete(key);
  return rows;
}

/** Telemetry between two unix times (inclusive). */
export const fetchReadings = (from: number, to: number) => fetchWindow("telemetry", readings, from, to);
/** Solar controller readings between two unix times (inclusive). */
export const fetchCtrl = (from: number, to: number) => fetchWindow("controller", ctrlRows, from, to);

/** Hourly cumulative charge counter (energy/<ts> = Ah). */
export async function fetchEnergy(from: number): Promise<{ ts: number; ah: number }[]> {
  const q = query(dbRef("energy"), orderByKey(), startAt(String(from)));
  const v = (await get(q)).val() as Record<string, number> | null;
  return v ? Object.entries(v).map(([k, ah]) => ({ ts: Number(k), ah })).sort((a, b) => a.ts - b.ts) : [];
}

/**
 * A history window that reloads when its range changes and refreshes in place every `refreshS`.
 * Keeps showing the previous data while a reload is in flight (no flash).
 */
function useWindow<T>(fetch: (from: number, to: number) => Promise<T[]>, from: number, to: number, refreshS: number) {
  const [rows, setRows] = useState<T[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const key = useRef("");
  useEffect(() => {
    const t = setInterval(() => setTick((x) => x + 1), refreshS * 1000);
    return () => clearInterval(t);
  }, [refreshS]);
  useEffect(() => {
    const k = `${from}-${to}-${tick}`;
    key.current = k;
    setLoading(true);
    fetch(from, to)
      .then((r) => key.current === k && setRows(r))
      .finally(() => key.current === k && setLoading(false));
  }, [fetch, from, to, tick]);
  return { rows, loading };
}
export const useReadings = (from: number, to: number, refreshS = 60) => useWindow(fetchReadings, from, to, refreshS);
/** Solar controller history, like useReadings. */
export const useCtrlReadings = (from: number, to: number, refreshS = 60) => useWindow(fetchCtrl, from, to, refreshS);

/** The same controller window moved back by `shiftS` (0 = off). */
export function useShiftedCtrl(from: number, to: number, shiftS: number) {
  const [rows, setRows] = useState<Ctrl[] | null>(null);
  const key = useRef("");
  useEffect(() => {
    const k = `${from}-${to}-${shiftS}`;
    key.current = k;
    if (!shiftS) {
      setRows(null);
      return;
    }
    fetchCtrl(from - shiftS, to - shiftS).then((r) => key.current === k && setRows(r));
  }, [from, to, shiftS]);
  return shiftS ? rows : null;
}

/** The same window moved back by `shiftS` (0 = off: nothing is fetched). */
export function useShifted(from: number, to: number, shiftS: number) {
  const [rows, setRows] = useState<Reading[] | null>(null);
  const [loading, setLoading] = useState(false);
  const key = useRef("");
  useEffect(() => {
    const k = `${from}-${to}-${shiftS}`;
    key.current = k;
    if (!shiftS) {
      setRows(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    fetchReadings(from - shiftS, to - shiftS)
      .then((r) => key.current === k && setRows(r))
      .finally(() => key.current === k && setLoading(false));
  }, [from, to, shiftS]);
  return { rows: shiftS ? rows : null, loading };
}

// Remote control (same nodes as tools/control.py). 1.2.28+ boards remove handled commands themselves;
// the clear functions stay for cancelling and for older boards.
// The host goes in the same write, so a board never reads a version without its host.
export const setOta = (version: string, host: string) => update(dbRef("control"), { ota: version, ota_host: host });
export const clearOta = () => remove(dbRef("control/ota"));
export const setCheckInterval = (seconds: number) => set(dbRef("control/check_s"), seconds);
export const setOtaHost = (host: string) => set(dbRef("control/ota_host"), host);
// Radio settings (fw 1.2.29+): written together, applied by the board at its next control read
export const requestRestart = () => set(dbRef("control/restart"), String(Math.floor(Date.now() / 1000)));
export const clearRestart = () => remove(dbRef("control/restart"));
// One kept connection to Firebase (fw 1.2.41+): "keep" or "off", applied at the board's next control read
export const setKeepalive = (on: boolean) => set(dbRef("control/keepalive"), on ? "keep" : "off");
