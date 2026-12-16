"use client";
import { usePathname } from "next/navigation";
import { useSmeltmas } from "./Smeltmas";
import StarMark from "./ui/StarMark";
import styles from "./Ticker.module.css";

const ITEMS = [
  "WARM REGARDS",
  "100% WOOL FELT",
  "FREE DELIVERY ON 2+ HATS",
  "EMBROIDERED, NOT PRINTED",
  "MADE TO SWEAT IN",
];

export default function Ticker() {
  const path = usePathname();
  const festive = useSmeltmas().enabled && !path.startsWith("/checkout");
  const items = festive
    ? [
        "MERRY SMELTMAS",
        "WARM REGARDS FROM CAPE TOWN",
        "THE HOTTEST GIFT THIS CHRISTMAS",
        "FREE DELIVERY ON 2+ HATS",
        "100% MERINO WOOL FELT",
        "MADE TO SWEAT IN",
      ]
    : ITEMS;
  const run = [...items, ...items]; // duplicated for seamless -50% loop
  return (
    <div
      className={styles.bar}
      style={festive ? { background: "var(--terracotta)" } : undefined}
      aria-hidden="true"
      data-nosnippet=""
    >
      <div className={styles.track}>
        {run.map((t, i) => (
          <span key={i} className={styles.item}>
            {t}
            <span className={styles.star}>
              {festive && i % 3 !== 0 ? (
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                >
                  <path
                    d={
                      i % 3 === 1
                        ? "M8 1L3 8H5L2 12H14L11 8H13ZM8 12V16"
                        : "M2 6H14V14H2ZM8 6V14M2 9H14M8 6C-2 5 6 -3 8 6C10 -3 18 5 8 6Z"
                    }
                  />
                </svg>
              ) : (
                <StarMark size={12} />
              )}
            </span>
          </span>
        ))}
      </div>
    </div>
  );
}
