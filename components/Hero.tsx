import { Seasonal, Cutoff, Holly } from "./Smeltmas";
import Image from "next/image";
import Button from "./ui/Button";
import styles from "./Hero.module.css";

export default function Hero() {
  return (
    <section id="top" className={styles.hero}>
      <div className={styles.copy}>
        <div className={styles.eyebrow}>
          <Seasonal otherwise="Sauna hats · Warm regards from Cape Town">
            Merry Smeltmas · From Cape Town
          </Seasonal>
        </div>
        <h1 className={styles.h1}>
          <Seasonal otherwise="A hat for people who peak at 90°C.">
            The hottest gift this <em>Christmas.</em>
          </Seasonal>
        </h1>
        <p className={styles.sub}>
          <Seasonal
            otherwise={
              <>
                100% merino wool felt sauna hats in Forest Green or Natural Cream. Embroidered, not
                printed. Shipped nationwide across South Africa from Cape Town.
              </>
            }
          >
            100% merino wool felt sauna hats for the person who has everything. Except, perhaps, a
            sauna hat.
          </Seasonal>
        </p>
        <div className={styles.ctas}>
          <Button href="/product" variant="solid">
            <Seasonal otherwise="Shop the hats">Shop Christmas gifts</Seasonal>{" "}
            <span aria-hidden="true">→</span>
          </Button>
        </div>
        <Cutoff />
      </div>
      <figure className={styles.scene}>
        <Image
          src="/images/MarcTomFront.jpg"
          alt="Two people sitting on a wooden sauna bench wearing Natural Cream and Forest Green Smelt hats"
          width={1086}
          height={1448}
          sizes="(min-width: 1320px) 592px, (min-width: 880px) 47vw, calc(100vw - 40px)"
          className={styles.photo}
          loading="eager"
          fetchPriority="high"
        />
        <Seasonal>
          <Holly />
        </Seasonal>
        <figcaption className={styles.caption}>
          <Seasonal otherwise="A good place to do a whole lot of nothing.">
            Warm regards, Tom &amp; Marc
          </Seasonal>
        </figcaption>
      </figure>
    </section>
  );
}
