"use client";
import { useState, useEffect } from "react";
import { api } from "@/lib/admin/client";
import type { ThemeSettings } from "@/lib/smeltmas";
import styles from "./Smeltmas.module.css";

export default function Smeltmas() {
  const [theme, setTheme] = useState<ThemeSettings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    api<ThemeSettings>("smeltmas")
      .then((data) => {
        if (active) setTheme(data);
      })
      .catch(() => {
        if (active) setError("Couldn’t load Christmas settings. Refresh to retry.");
      });
    return () => {
      active = false;
    };
  }, []);
  async function change(update: Partial<ThemeSettings> | { preview: true }) {
    if (!theme || busy) return;
    setBusy(true);
    setError("");
    try {
      const preview = "preview" in update;
      if (!preview && !("enabled" in update)) setTheme({ ...theme, ...update });
      const result = await api<ThemeSettings>("smeltmas", {
        method: "POST",
        body: JSON.stringify(preview ? update : { ...theme, ...update }),
      });
      // Reload the storefront layout so it reads the newly set preview cookie.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      if (preview) window.location.assign("/");
      else setTheme(result);
    } catch (err) {
      setTheme(theme);
      setError(err instanceof Error ? err.message : "Couldn’t save changes.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className={styles.panel}>
      <summary>
        ✳ &nbsp; Smeltmas{" "}
        <span>{theme ? (theme.enabled ? "Live" : "Off") : error ? "Unavailable" : "…"}</span>
      </summary>
      <div className={styles.settings}>
        <button
          type="button"
          role="switch"
          aria-label="Christmas theme"
          aria-checked={theme?.enabled ?? false}
          disabled={!theme || busy}
          onClick={() => change({ enabled: !theme?.enabled })}
        >
          Christmas theme {theme?.enabled ? "on" : "off"}
        </button>
        <label>
          <input
            type="checkbox"
            checked={theme?.snow ?? false}
            disabled={!theme || busy}
            onChange={(e) => change({ snow: e.target.checked })}
          />{" "}
          Snowfall
        </label>
        <label>
          <input
            type="checkbox"
            checked={theme?.autoEnd ?? false}
            disabled={!theme || busy}
            onChange={(e) => change({ autoEnd: e.target.checked })}
          />{" "}
          Switch off after 26 Dec 2026
        </label>
        <button type="button" disabled={!theme || busy} onClick={() => change({ preview: true })}>
          Preview privately ↗
        </button>
      </div>
      <p>
        {busy ? "Saving…" : "Changes save immediately."} Preview lasts 30 minutes in this browser.
        Christmas delivery messaging ends at midnight as 21 December 2026 begins (SAST).
      </p>
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
