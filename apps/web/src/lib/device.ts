/** The browser a user agent names, on any system; "" when it's none of these. */
function browserOf(ua: string): string {
  if (/Edg(?:A|iOS)?\//.test(ua)) return "Edge";
  if (/OPR\//.test(ua)) return "Opera";
  if (/SamsungBrowser\//.test(ua)) return "Samsung Internet";
  if (/(?:Firefox|FxiOS)\//.test(ua)) return "Firefox";
  if (/(?:Chrome|CriOS)\//.test(ua)) return "Chrome";
  return /Safari\//.test(ua) ? "Safari" : "";
}

/**
 * The browser and system a person signed in on, from its user agent alone, as their list of browsers
 * names it: "Safari on iPhone", "Chrome on Windows". An iPad asks for pages as a Mac does, so Safari
 * on either is said as both. A program that isn't a browser is named as it names itself.
 */
export function browserWords(ua: string | null): string {
  if (ua === null) return "A browser";
  if (!ua.startsWith("Mozilla/")) {
    const program = /^[\w.-]{1,40}/.exec(ua)?.[0];
    return program === undefined ? "A program" : `A program (${program})`;
  }
  const browser = browserOf(ua);
  const system = /iPhone|iPod/.test(ua)
    ? "iPhone"
    : ua.includes("iPad")
      ? "iPad"
      : ua.includes("Android")
        ? "Android"
        : ua.includes("Macintosh")
          ? browser === "Safari"
            ? "Mac or iPad"
            : "Mac"
          : ua.includes("Windows")
            ? "Windows"
            : ua.includes("CrOS")
              ? "a Chromebook"
              : ua.includes("Linux")
                ? "Linux"
                : "";
  const named = browser === "" ? "A browser" : browser;
  return system === "" ? named : `${named} on ${system}`;
}

/** Whether a user agent is a phone's or a tablet's, for the mark beside it. */
export const isHandheld = (ua: string | null): boolean =>
  ua !== null && /iPhone|iPod|iPad|Android/.test(ua);

/** A city and country's code as people read them: "Portland, US" is "Portland, United States". */
export function nearWords(near: string): string {
  const at = near.lastIndexOf(", ");
  const code = near.slice(at === -1 ? 0 : at + 2);
  if (!/^[A-Z]{2}$/.test(code)) return near;
  const country =
    new Intl.DisplayNames(["en"], { type: "region", fallback: "code" }).of(
      code,
    ) ?? code;
  return at === -1 ? country : `${near.slice(0, at)}, ${country}`;
}

/**
 * A name a person recognizes for the device they're on, offered (editable) when it turns on
 * notifications, and shown in Settings › Notifications' list: "iPhone", "iPad", "Android phone",
 * "Mac · Safari". From the user agent and whether the screen is touch (iPadOS asks for desktop
 * pages, so a Mac with touch is an iPad). An installed web app reports its browser's agent.
 */
export function deviceName(ua: string, touch: boolean): string {
  if (/iPhone|iPod/.test(ua)) return "iPhone";
  if (/iPad/.test(ua) || (ua.includes("Macintosh") && touch)) return "iPad";
  const browser = browserOf(ua);
  if (/Android/.test(ua)) {
    // Chrome is Android's own browser: naming it says nothing; another is worth saying.
    const device = /Mobile/.test(ua) ? "Android phone" : "Android tablet";
    return browser !== "" && browser !== "Chrome"
      ? `${device} · ${browser}`
      : device;
  }
  const device = ua.includes("Macintosh")
    ? "Mac"
    : ua.includes("Windows")
      ? "Windows"
      : ua.includes("CrOS")
        ? "Chromebook"
        : "Linux";
  return browser !== "" ? `${device} · ${browser}` : device;
}
