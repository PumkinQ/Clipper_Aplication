"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getHardware, updateConfig } from "@/lib/api";
import { errorMessage } from "@/lib/format";
import type { HardwareMode, HardwarePayload } from "@/lib/types";

/** Load hardware/config state and let the user flip the CPU/GPU toggle. */
export function useHardware() {
  const [payload, setPayload] = useState<HardwarePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  const refresh = useCallback(async (force = false) => {
    setLoading(true);
    setError(null);
    try {
      const data = await getHardware(force);
      if (mountedRef.current) setPayload(data);
      return data;
    } catch (err) {
      if (mountedRef.current) setError(errorMessage(err));
      return null;
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refresh(false);
    return () => {
      mountedRef.current = false;
    };
  }, [refresh]);

  const setMode = useCallback(async (mode: HardwareMode) => {
    setSaving(true);
    try {
      const data = await updateConfig({ hardware_mode: mode });
      if (mountedRef.current) {
        setPayload(data);
        setError(null);
      }
      return data;
    } catch (err) {
      const message = errorMessage(err);
      if (mountedRef.current) setError(message);
      throw err;
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }, []);

  return { payload, loading, saving, error, refresh, setMode };
}
