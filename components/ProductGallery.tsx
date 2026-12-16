"use client";

import { GiftTag, useSmeltmas } from "./Smeltmas";
import Image from "next/image";
import { useState } from "react";
import { COLOURS, PRODUCT, type Colour } from "@/lib/product";
import styles from "./ProductGallery.module.css";

export default function ProductGallery({
  colour,
  onColourChange,
}: {
  colour: Colour;
  onColourChange: (colour: Colour) => void;
}) {
  const { enabled } = useSmeltmas();
  const [selected, setSelected] = useState(0);
  const variant = PRODUCT.variants[colour];
  const media = [
    {
      id: "front",
      label: "Front",
      src: `/images/product-gallery-${colour}front.webp`,
      alt: `${variant.name} Smelt sauna hat, front embroidery`,
      width: 1254,
      height: 1254,
      lifestyle: false,
    },
    {
      id: "back",
      label: "Back",
      src: `/images/product-gallery-${colour}back.webp`,
      alt: `${variant.name} Smelt sauna hat, back embroidery`,
      width: 1254,
      height: 1254,
      lifestyle: false,
    },
    {
      id: "sauna",
      label: "In the sauna",
      src: "/images/MarcTomFront.jpg",
      alt: "Forest Green and Natural Cream Smelt sauna hats being worn in a sauna",
      width: 800,
      height: 1000,
      lifestyle: true,
    },
    {
      id: "fit",
      label: "Fit",
      src: "/images/TomSide.jpeg",
      alt: "Natural Cream Smelt sauna hat shown from the side while being worn",
      width: 800,
      height: 1000,
      lifestyle: true,
    },
    {
      id: "worn",
      label: "Worn",
      src: "/images/cream-hat-sauna-closeup.webp",
      alt: "Woman wearing a Natural Cream Smelt sauna hat in a wooden sauna",
      width: 1086,
      height: 1448,
      lifestyle: true,
      objectPosition: "center top",
    },
  ];
  const active = media[selected] ?? media[0];

  return (
    <div className={styles.wrap}>
      <div className={styles.main} data-gift={enabled && !active.lifestyle ? colour : undefined}>
        {enabled && !active.lifestyle && (
          <>
            <svg aria-hidden="true" className={styles.ornaments} viewBox="0 0 400 400" fill="none">
              <g stroke="#91652d" strokeWidth="1.3">
                <path d="M42 0v75M88 0v38M126 0v55" />
                <path d="M37 73h10v8H37zM84 37h8v6h-8z" fill="#dca847" />
              </g>
              <circle cx="42" cy="100" r="21" fill="#b83232" />
              <path d="M23 94q19 9 38 0M23 105q19 9 38 0" stroke="#fbefce" strokeWidth="2.5" />
              <circle cx="88" cy="56" r="14" fill="#dba545" />
              <path
                d="M88 43v26M88 43q-15 14 0 26M88 43q15 14 0 26"
                stroke="#fff3c9"
                strokeWidth="1.6"
              />
              <path d="M126 51l4 9 10 1-8 7 2 10-8-5-9 5 2-10-8-7 11-1Z" fill="#b83232" />
              <g stroke="#cc922c" strokeLinecap="round" strokeWidth="2">
                {[
                  [41, 212, 1],
                  [80, 151, 0.6],
                  [342, 144, 1],
                  [367, 235, 0.55],
                  [329, 351, 0.75],
                  [58, 299, 0.65],
                ].map(([x, y, k]) => (
                  <path
                    key={x}
                    transform={`translate(${x} ${y}) scale(${k})`}
                    d="M0 -10V10M-9 0H9M-5 -5L5 5M-5 5L5 -5"
                  />
                ))}
              </g>
            </svg>
            <GiftTag label="For you" />
          </>
        )}

        <Image
          key={`${active.id}-${active.src}`}
          src={active.src}
          alt={active.alt}
          width={active.width}
          height={active.height}
          className={`${styles.mainImage} ${active.lifestyle ? styles.cover : ""}`}
          style={{ objectPosition: active.objectPosition }}
          sizes="(max-width: 879px) calc(100vw - 40px), 50vw"
          loading="eager"
          fetchPriority={selected === 0 ? "high" : "auto"}
        />
        <span className={styles.caption}>{active.label}</span>
      </div>

      <div className={styles.colourChoices} role="group" aria-label="Hat colour">
        {COLOURS.map((choice) => (
          <button
            key={choice}
            type="button"
            className={`${styles.colourChoice} ${colour === choice ? styles.colourChoiceOn : ""}`}
            aria-pressed={colour === choice}
            onClick={() => onColourChange(choice)}
          >
            <span
              className={styles.swatch}
              style={{ backgroundColor: PRODUCT.variants[choice].swatch }}
              aria-hidden="true"
            />
            <span>{PRODUCT.variants[choice].name}</span>
          </button>
        ))}
      </div>

      <div className={styles.thumbnails} aria-label="Product images">
        {media.map((item, index) => (
          <button
            key={item.id}
            type="button"
            className={`${styles.thumbnail} ${selected === index ? styles.thumbnailActive : ""}`}
            onClick={() => setSelected(index)}
            aria-label={`Show ${item.label.toLowerCase()} image`}
            aria-pressed={selected === index}
          >
            <Image
              src={item.src}
              alt=""
              width={item.width}
              height={item.height}
              className={`${styles.thumbnailImage} ${item.lifestyle ? styles.cover : ""}`}
              style={{ objectPosition: item.objectPosition }}
              sizes="72px"
            />
            <span>{item.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
