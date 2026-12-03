import { useEffect, useState } from "react";
import type { ReportCapabilityResult } from "../shared/types";
import { usePort } from "../shell/port/PortContext";
import type { SupportPort } from "@officedex/contracts/services";

const results = new WeakMap<SupportPort, ReportCapabilityResult>();

export function useReportCapability(): ReportCapabilityResult | null {
  const { support } = usePort();
  const [result, setResult] = useState<ReportCapabilityResult | null>(() => results.get(support) ?? null);

  useEffect(() => {
    const cached = results.get(support);
    setResult(cached ?? null);
    if (cached) return;
    let cancelled = false;
    let promise: Promise<ReportCapabilityResult>;
    try {
      promise = support.capability();
    } catch {
      const fallback: ReportCapabilityResult = { enabled: false, reason: "probe-failed" };
      results.set(support, fallback);
      setResult(fallback);
      return;
    }
    if (!promise || typeof promise.then !== "function") {
      const fallback: ReportCapabilityResult = { enabled: false, reason: "probe-failed" };
      results.set(support, fallback);
      setResult(fallback);
      return;
    }
    promise.then((r) => {
      if (cancelled) return;
      results.set(support, r);
      setResult(r);
    }).catch(() => {
      if (cancelled) return;
      const fallback: ReportCapabilityResult = { enabled: false, reason: "probe-failed" };
      results.set(support, fallback);
      setResult(fallback);
    });
    return () => { cancelled = true; };
  }, [support]);

  return result;
}
