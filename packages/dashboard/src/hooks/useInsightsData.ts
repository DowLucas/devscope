import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { useBotScopeStore } from "@/stores/botScopeStore";

export function useInsightsData<T>(
  endpoint: string,
  developerId?: string,
  days?: number
) {
  const [data, setData] = useState<T | null>(null);
  // apiFetch adds include_bots=1 from the store; the key makes the toggle refetch.
  const includeBots = useBotScopeStore((s) => s.includeBots);
  const fetchKey = `${endpoint}:${developerId ?? ""}:${days ?? ""}:${includeBots ? "bots" : "people"}`;
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const loading = loadedKey !== fetchKey;

  useEffect(() => {
    const key = fetchKey;
    const params = new URLSearchParams();
    if (developerId) params.set("developerId", developerId);
    if (days) params.set("days", String(days));

    const qs = params.toString();
    const url = `/api/insights/${endpoint}${qs ? `?${qs}` : ""}`;

    apiFetch(url)
      .then((r) => r.json())
      .then((d) => {
        setData(d as T);
        setLoadedKey(key);
      })
      .catch(() => setLoadedKey(key));
  }, [endpoint, developerId, days, fetchKey]);

  return { data, loading };
}
