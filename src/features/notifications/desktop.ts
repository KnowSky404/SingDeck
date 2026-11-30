import { useCallback, useEffect, useRef, useState } from "react";
import type { InstanceSession } from "@/api/session";
import { localNotifications, type NotificationEntry } from "@/api/notifications";
import type { Translate } from "@/lib/i18n";

export async function requestDesktopPermission(session: Pick<InstanceSession, "signal">) {
  const scope = session.signal;
  if (!scope || scope.aborted) return;
  let permission: NotificationPermission;
  try {
    permission = await Notification.requestPermission();
  } catch {
    permission = "denied";
  }
  if (!scope.aborted && session.signal === scope) return { permission, scope };
}

export function deliverDesktopAlerts(history: NotificationEntry[], after: number, t: Translate) {
  for (const entry of history) {
    if (entry.sequence <= after) break;
    if (entry.source !== "local") continue;
    try {
      new Notification("SingDeck", { body: t(localNotifications[entry.kind].title), tag: `singdeck:${entry.kind}` });
    } catch {
      // Some browsers expose permission but only support service worker notifications.
    }
  }
}

export function useDesktopAlerts(session: InstanceSession, history: NotificationEntry[], t: Translate) {
  const available = window.isSecureContext && typeof Notification === "function";
  const [enabledScope, setEnabledScope] = useState<AbortSignal>();
  const [permission, setPermission] = useState(() => available ? Notification.permission : undefined);
  const effectivePermission = useRef(permission);
  const activeScope = useRef<AbortSignal | undefined>(undefined);
  const pending = useRef<{ scope: AbortSignal } | undefined>(undefined);
  const observed = useRef(0);
  const scope = session.signal;
  const enabled = Boolean(available && permission === "granted" && scope && !scope.aborted && enabledScope === scope);

  const refreshPermission = useCallback(() => {
    const current = Notification.permission;
    if (current !== "granted") {
      if (effectivePermission.current !== current) pending.current = undefined;
      activeScope.current = undefined;
      setEnabledScope(undefined);
    }
    effectivePermission.current = current;
    setPermission(current);
    return current;
  }, []);

  useEffect(() => {
    if (!available) return;
    let disposed = false;
    let status: PermissionStatus | undefined;
    async function watchPermission() {
      try {
        const next = await navigator.permissions?.query({ name: "notifications" });
        if (disposed) return;
        status = next;
        status?.addEventListener("change", refreshPermission);
        refreshPermission();
      } catch {
        // Focus and visibility events still work when the query is unsupported.
      }
    }
    window.addEventListener("focus", refreshPermission);
    document.addEventListener("visibilitychange", refreshPermission);
    void watchPermission();
    return () => {
      disposed = true;
      status?.removeEventListener("change", refreshPermission);
      window.removeEventListener("focus", refreshPermission);
      document.removeEventListener("visibilitychange", refreshPermission);
    };
  }, [available, refreshPermission]);

  useEffect(() => {
    if (!enabled || scope?.aborted || activeScope.current !== scope) return;
    const after = observed.current;
    observed.current = Math.max(after, history[0]?.sequence ?? 0);
    const current = Notification.permission;
    if (current !== "granted") {
      // Disarm even for a foreground notice and keep this denial if the browser regrants immediately.
      activeScope.current = undefined;
      pending.current = undefined;
      effectivePermission.current = current;
      queueMicrotask(() => {
        if (!activeScope.current) setEnabledScope(undefined);
        if (effectivePermission.current === current) setPermission(current);
      });
      return;
    }
    if (document.hidden) deliverDesktopAlerts(history, after, t);
  }, [enabled, scope, history, t]);

  async function toggle() {
    if (!available) return;
    if (enabled) {
      if (activeScope.current === scope) {
        activeScope.current = undefined;
        setEnabledScope(undefined);
      }
      refreshPermission();
      return;
    }
    if (!scope || scope.aborted || session.signal !== scope) return;
    const current = refreshPermission();
    if (current === "denied" || activeScope.current === scope) return;
    if (current === "default" && pending.current?.scope === scope) return;
    const request = { scope };
    pending.current = request;
    const result = current === "granted" ? { permission: current, scope } : await requestDesktopPermission(session);
    if (pending.current !== request) return;
    pending.current = undefined;
    if (!result || scope.aborted || session.signal !== scope) return;
    const granted = refreshPermission() === "granted";
    if (result.permission === "granted" && granted) {
      observed.current = session.currentNotificationSequence;
      activeScope.current = scope;
      setEnabledScope(scope);
    }
  }

  return { available, enabled, denied: permission === "denied", toggle };
}
