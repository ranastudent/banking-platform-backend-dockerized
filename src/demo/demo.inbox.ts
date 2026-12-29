import { ensureRedisConnected, redis } from "../config/redis";

/** Mail to a demo address is kept here for a short time instead of being sent. */
const key = (email: string) => `demo:inbox:${email.trim().toLowerCase()}`;
const KEEP = 5;
const TTL_SECONDS = 15 * 60;

// The inbox shows plain text (never HTML), so entities like &amp; become the characters.
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decodeEntities = (text: string) =>
  text.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (whole, code: string) =>
    code[0] === "#" ? String.fromCodePoint(Number.parseInt(code.slice(code[1] === "x" || code[1] === "X" ? 2 : 1), code[1] === "x" || code[1] === "X" ? 16 : 10)) : NAMED[code.toLowerCase()] ?? whole);

export type DemoMail = { subject: string; code: string | null; text: string; sentAt: string };

export const storeDemoMail = async (to: string, subject: string, html: string): Promise<void> => {
  const mail: DemoMail = {
    subject,
    code: /<h1>\s*(\d{6})\s*<\/h1>/.exec(html)?.[1] ?? null,
    text: decodeEntities(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim(),
    sentAt: new Date().toISOString(),
  };
  await ensureRedisConnected();
  await redis.multi().lPush(key(to), JSON.stringify(mail)).lTrim(key(to), 0, KEEP - 1).expire(key(to), TTL_SECONDS).exec();
};

export const readDemoMail = async (email: string): Promise<DemoMail[]> => {
  await ensureRedisConnected();
  return (await redis.lRange(key(email), 0, KEEP - 1)).map((entry) => JSON.parse(String(entry)) as DemoMail);
};
