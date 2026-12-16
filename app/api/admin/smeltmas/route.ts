import { cookies } from "next/headers";
import { requireAdmin } from "@/lib/admin/auth";
import {
  adminStore,
  AdminError,
  adminJson,
  adminFailure,
  readAdminBody,
  requireSameOrigin,
} from "@/lib/admin/store";
import { isTheme, season } from "@/lib/smeltmas";
import { previewCookie, readTheme, themeKey } from "@/lib/smeltmasStore";

export async function GET() {
  try {
    await requireAdmin();
    const settings = await readTheme();
    return adminJson({ ...settings, enabled: season(settings, Date.now()).enabled });
  } catch (error) {
    return adminFailure(error);
  }
}

export async function POST(request: Request) {
  try {
    requireSameOrigin(request);
    await requireAdmin();
    const body = await readAdminBody(request);
    if (typeof body.preview === "boolean") {
      const jar = await cookies();
      if (body.preview)
        jar.set(previewCookie, "1", {
          httpOnly: true,
          secure: process.env.NODE_ENV === "production",
          sameSite: "strict",
          maxAge: 1800,
          path: "/",
        });
      else jar.delete(previewCookie);
      return adminJson({ preview: body.preview });
    }
    if (!isTheme(body)) throw new AdminError("Invalid Christmas settings.");
    const { enabled, snow, autoEnd } = body;
    if (enabled && !season(body, Date.now()).enabled)
      throw new AdminError(
        "The Christmas period has ended. Disable automatic expiry to turn the theme on.",
      );
    const settings = { enabled, snow, autoEnd };
    await adminStore().set(themeKey, settings);
    return adminJson(settings);
  } catch (error) {
    return adminFailure(error);
  }
}
