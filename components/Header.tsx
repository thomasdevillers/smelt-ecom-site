"use client";
import { SantaHat, useSmeltmas } from "./Smeltmas";
import Link from "next/link";
import { useState } from "react";
import { useCart } from "@/lib/cart";
import styles from "./Header.module.css";

const NAV = [
  { href: "/product", label: "Shop" },
  { href: "/our-story", label: "Our story" },
  { href: "/articles", label: "Articles" },
  { href: "/policies", label: "Policies" },
  { href: "/contact", label: "Contact" },
];

export default function Header() {
  const { enabled } = useSmeltmas();
  const { count, openCart } = useCart();
  const [menuOpen, setMenuOpen] = useState(false);

  return (
    <header className={styles.header}>
      <nav className={styles.nav}>
        <button
          className={styles.burger}
          aria-label="Open menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((v) => !v)}
        >
          <span />
          <span />
          <span />
        </button>

        <Link href="/" className={styles.logo}>
          {enabled && <SantaHat />}Smelt
        </Link>

        <div className={styles.links}>
          {NAV.map((n) => (
            <Link key={n.href} href={n.href} className={styles.link}>
              {n.label}
            </Link>
          ))}
        </div>

        <button className={styles.bag} onClick={openCart}>
          {enabled ? (
            <svg
              aria-hidden="true"
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
            >
              <path d="M2 8h20v4H2zM4 12v10h16V12M12 8v14M12 8C-3 8 7 -5 12 8C17 -5 27 8 12 8Z" />
            </svg>
          ) : (
            <svg
              aria-hidden="true"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M6 2 3 6v13a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1V6l-3-4Z" />
              <path d="M3 6h18" />
              <path d="M16 10a4 4 0 0 1-8 0" />
            </svg>
          )}
          Bag · {count}
        </button>
      </nav>

      {menuOpen && (
        <div className={styles.drawer}>
          {NAV.map((n) => (
            <Link
              key={n.href}
              href={n.href}
              className={styles.drawerLink}
              onClick={() => setMenuOpen(false)}
            >
              {n.label}
            </Link>
          ))}
        </div>
      )}
    </header>
  );
}
