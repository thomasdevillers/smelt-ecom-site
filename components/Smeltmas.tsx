"use client";
import { createContext, useContext, useState, useEffect, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import {
  defaultTheme,
  season,
  deliveryCutoff,
  seasonEnd,
  type ThemeSettings,
} from "@/lib/smeltmas";
import { api } from "@/lib/admin/client";
import StarMark from "./ui/StarMark";
import s from "./Smeltmas.module.css";

const Theme = createContext(season(defaultTheme, 0));
export const useSmeltmas = () => useContext(Theme);
export function Seasonal({
  children,
  otherwise = null,
}: {
  children: ReactNode;
  otherwise?: ReactNode;
}) {
  return useSmeltmas().enabled ? children : otherwise;
}
export function StoreTheme({
  children,
  settings,
  preview,
  now,
}: {
  children: ReactNode;
  settings: ThemeSettings;
  preview: boolean;
  now: number;
}) {
  const router = useRouter();
  const path = usePathname();
  const [time, setTime] = useState(now);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!settings.enabled && !preview) return;
    let timer: ReturnType<typeof setTimeout>;
    function sync() {
      clearTimeout(timer);
      const current = Date.now();
      setTime(current);
      const next = [deliveryCutoff, seasonEnd].find((date) => date > current);
      if (next) timer = setTimeout(sync, Math.min(next - current, 2147483647));
    }
    sync();
    window.addEventListener("pageshow", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pageshow", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [settings.enabled, preview, now]);
  const state = season(settings, time, preview);
  async function exit() {
    try {
      await api("smeltmas", { method: "POST", body: JSON.stringify({ preview: false }) });
      router.replace("/admin");
      router.refresh();
    } catch {
      setFailed(true);
    }
  }
  return (
    <Theme.Provider value={state}>
      <div className={state.enabled ? s.theme : undefined}>
        {preview && (
          <div className={s.preview}>
            Private Smeltmas preview <button onClick={exit}>Exit preview ↗</button>
            {failed && <a href="/admin">Sign in again</a>}
          </div>
        )}
        {state.snow && (path === "/" || path === "/product") && (
          <div className={s.snow} aria-hidden="true">
            {Array.from({ length: 16 }, (_, i) => (
              <span
                key={i}
                style={{
                  left: (i % 2 ? 84 : 1) + ((i * 7) % 15) + "%",
                  animationDelay: -i * 3.7 + "s",
                  animationDuration: 11 + (i % 7) + "s",
                }}
              />
            ))}
          </div>
        )}
        {children}
      </div>
    </Theme.Provider>
  );
}
export function Cutoff() {
  return useSmeltmas().delivery ? (
    <p className={s.cutoff}>Order before 21 December for delivery before Christmas.</p>
  ) : null;
}

export function Lights() {
  const path = usePathname();
  if (!useSmeltmas().enabled || path.startsWith("/checkout")) return null;
  return (
    <div className={s.lights} aria-hidden="true">
      {Array.from({ length: 12 }, (_, i) => (
        <svg key={i} viewBox="0 0 180 40" fill="none">
          <path d="M0 1Q90 43 180 1" stroke="#16412f" strokeWidth="1.6" />
          {[18, 53, 91, 127, 162].map((x, j) => (
            <g
              key={x}
              transform={`translate(${x} ${[8, 18, 21, 18, 8][j]}) rotate(${[18, 8, -6, -15, -23][j]})`}
            >
              <path fill="#16412f" d="M-3 0h6v6h-6z" />
              <path
                d="M-3 5C-10 18 10 18 3 5Z"
                fill={["#bf3431", "#e6a632", "#fff9db"][(i * 5 + j) % 3]}
                stroke="#80522f"
                strokeWidth=".65"
                style={{ animationDelay: -j * 0.8 + "s" }}
              />
            </g>
          ))}
        </svg>
      ))}
    </div>
  );
}

export function SantaHat() {
  return (
    <svg
      className={s.hat}
      viewBox="0 0 54 42"
      aria-hidden="true"
      stroke="#381f19"
      strokeWidth="1.6"
      strokeLinejoin="round"
    >
      <path fill="#bf302c" d="M16 32Q16 22 14 16L6 22Q6 -4 29 5Q40 9 48 33Z" />
      <path fill="#922722" stroke="none" d="M16 27L14 16 24 10 19 17 23 27Z" />
      <g fill="#fff9e7">
        <path d="M12 31Q12 26 17 27Q23 24 27 26Q33 24 38 26Q43 24 47 27Q54 28 51 35Q50 39 44 37Q40 39 35 37Q30 39 26 37Q21 39 18 37Q11 39 12 31Z" />
        <circle cx="7" cy="22" r="6" />
      </g>
    </svg>
  );
}
export function Holly() {
  return (
    <svg
      aria-hidden="true"
      className={s.holly}
      viewBox="0 0 100 82"
      stroke="#f8efd9"
      strokeWidth="2"
      fill="#176443"
    >
      <path d="M50 60Q38 43 24 51Q28 37 5 26Q24 30 30 14Q33 30 50 25Q42 40 50 60Z" />
      <path d="M50 60Q65 47 82 55Q76 39 96 28Q73 34 72 15Q66 31 54 28Q61 40 50 60Z" />
      <path d="M22 33L50 60L80 35" fill="none" />
      <g fill="#bf302c">
        <circle cx="43" cy="61" r="10" />
        <circle cx="61" cy="62" r="10" />
        <circle cx="52" cy="49" r="10" />
      </g>
    </svg>
  );
}
export function GiftTag({ label }: { label: string }) {
  return (
    <Seasonal>
      <div aria-hidden="true" className={s.tag}>
        <svg viewBox="0 0 114 75" fill="#b83232" stroke="#7c261d" strokeWidth="1.5">
          <path d="M53 31L18 64 34 61 37 73 60 34 79 72 83 59 99 62 63 27Z" />
          <path d="M57 30C7 -34 -28 47 55 35C134 49 118 -31 57 30Z" />
          <path fill="none" d="M18 19Q36 19 54 33M99 18Q84 17 61 32" />
          <rect x="49" y="23" width="17" height="17" rx="6" />
        </svg>
        <span>{label}</span>
      </div>
    </Seasonal>
  );
}
export function Postcard() {
  return (
    <Seasonal>
      <section className={s.card}>
        <div className={s.stamp} aria-hidden="true">
          <StarMark size={28} />
          <small>CAPE TOWN</small>
        </div>
        <h2>Merry Smeltmas!</h2>
        <p>
          Thanks for making our little sauna hat adventure possible. Here’s to good company, cold
          plunges and very hot saunas this December.
        </p>
        <strong>Warm regards, Tom &amp; Marc</strong>
      </section>
    </Seasonal>
  );
}
