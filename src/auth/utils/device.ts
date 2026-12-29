import { createHash } from "crypto";

/**
 * A short, readable name for a browser, such as "Chrome on Windows". Only the
 * common browsers and systems are told apart; anything else is "Unknown browser".
 */
export const describeDevice = (userAgent?: string | null): string => {
  const ua = userAgent ?? "";
  const browser =
    /Edg(e|A|iOS)?\//.test(ua) ? "Edge"
    : /OPR\/|Opera/.test(ua) ? "Opera"
    : /SamsungBrowser\//.test(ua) ? "Samsung Internet"
    : /Firefox\/|FxiOS\//.test(ua) ? "Firefox"
    : /Chrome\/|CriOS\//.test(ua) ? "Chrome"
    : /Safari\//.test(ua) && /Version\//.test(ua) ? "Safari"
    : /curl|Postman|axios|node-fetch|undici|okhttp/i.test(ua) ? "API client"
    : "Unknown browser";
  const system =
    /iPhone/.test(ua) ? "iPhone"
    : /iPad/.test(ua) ? "iPad"
    : /Android/.test(ua) ? "Android"
    : /Windows/.test(ua) ? "Windows"
    : /CrOS/.test(ua) ? "ChromeOS"
    : /Mac OS X|Macintosh/.test(ua) ? "macOS"
    : /Linux/.test(ua) ? "Linux"
    : "";
  return system ? `${browser} on ${system}` : browser;
};

/**
 * What makes two sign-ins "the same device". The web app keeps a random id in
 * the browser and sends it as X-Device-Id; without it the user agent is used.
 * Only a hash is stored.
 */
export const deviceKeyOf = (deviceId?: string | null, userAgent?: string | null): string => {
  const id = deviceId?.trim();
  const source = id && /^[A-Za-z0-9_-]{16,100}$/.test(id) ? `id:${id}` : `ua:${userAgent ?? ""}`;
  return createHash("sha256").update(source).digest("hex");
};
