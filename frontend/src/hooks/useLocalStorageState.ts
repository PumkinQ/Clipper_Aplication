"use client";

import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";

/**
 * Persisted React state backed by localStorage.
 *
 * Hydration-safe: the first client render uses `initial`, then the stored
 * value is loaded inside an effect so SSR output always matches.
 */
export function useLocalStorageState<T>(key: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const [state, setState] = useState<T>(initial);
  const [hydrated, setHydrated] = useState(false);
  const latestKey = useRef(key);

  useEffect(() => {
    latestKey.current = key;
    try {
      const raw = window.localStorage.getItem(key);
      if (raw !== null) {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && initial && typeof initial === "object" && !Array.isArray(initial)) {
          // Merge stored values over defaults so new fields keep sane defaults.
          setState({ ...(initial as object), ...(parsed as object) } as T);
        } else {
          setState(parsed as T);
        }
      }
    } catch {
      // Ignore malformed or unavailable storage.
    }
    setHydrated(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    if (!hydrated) return;
    try {
      window.localStorage.setItem(latestKey.current, JSON.stringify(state));
    } catch {
      // Ignore quota / private-mode errors.
    }
  }, [state, hydrated]);

  return [state, setState];
}
