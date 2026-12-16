import { cookies } from "next/headers";
import { hasAdminSession } from "@/lib/admin/auth";
import { defaultTheme } from "@/lib/smeltmas";
import { readTheme, previewCookie } from "@/lib/smeltmasStore";
import { StoreTheme, Lights } from "@/components/Smeltmas";
import { CartProvider } from "@/lib/cart";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import Ticker from "@/components/Ticker";
import CartDrawer from "@/components/CartDrawer";

async function storefrontTheme() {
  const requested = (await cookies()).get(previewCookie)?.value === "1";
  const [settings, preview] = await Promise.all([
    readTheme(750).catch(() => defaultTheme),
    requested ? hasAdminSession().catch(() => false) : false,
  ]);
  return { settings, preview, now: Date.now() };
}

export default async function ShopLayout({ children }: { children: React.ReactNode }) {
  const theme = await storefrontTheme();
  return (
    <CartProvider>
      <StoreTheme {...theme}>
        <Ticker />
        <Header />
        <Lights />
        {children}
        <Footer />
        <CartDrawer />
      </StoreTheme>
    </CartProvider>
  );
}
