import { escapeHtml, marketingEmailUrl } from "./theme";

export function christmasCutoffEmail(firstName = "there") {
  const name = firstName.trim().split(/\s+/)[0] || "there";
  const url = marketingEmailUrl("https://smelt.co.za/", "christmas_2026", "shop_hats");
  const lines = [
    `hey ${name}!`,
    "it's tom from Smelt sauna hats :))",
    "i hope you're doing well!",
    "i know you've ordered your own hat from us already but i wanted to let you know that if you're planning on ordering a hat for someone as a christmas gift then make sure you place your order before the 21st of december to make sure it arrives before christmas!",
    `here is a link to the store ${url} for your convenience!`,
    "otherwise have an amazing christmas and thanks for supporting Smelt!",
    "cheers\ntom",
  ];
  return {
    subject: "Order before 21 December for delivery before Christmas",
    text: lines.join("\n\n"),
    html: lines
      .map(escapeHtml)
      .join("\n\n")
      .replaceAll("\n", "<br>\n")
      .replace(escapeHtml(url), `<a href="${escapeHtml(url)}">smelt.co.za</a>`),
  };
}
