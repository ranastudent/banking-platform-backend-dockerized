import { ensureRedisConnected, redis } from "../config/redis";

/** Mail to a demo address is kept here for a short time instead of being sent. */
const key = (email: string) => `demo:inbox:${email.trim().toLowerCase()}`;
const KEEP = 5;
const TTL_SECONDS = 15 * 60;

export type DemoMail = { subject: string; code: string | null; text: string; sentAt: string };

export const storeDemoMail = async (to: string, subject: string, html: string): Promise<void> => {
  const mail: DemoMail = {
    subject,
    code: /<h1>\s*(\d{6})\s*<\/h1>/.exec(html)?.[1] ?? null,
    text: html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
    sentAt: new Date().toISOString(),
  };
  await ensureRedisConnected();
  await redis.multi().lPush(key(to), JSON.stringify(mail)).lTrim(key(to), 0, KEEP - 1).expire(key(to), TTL_SECONDS).exec();
};

export const readDemoMail = async (email: string): Promise<DemoMail[]> => {
  await ensureRedisConnected();
  return (await redis.lRange(key(email), 0, KEEP - 1)).map((entry) => JSON.parse(String(entry)) as DemoMail);
};
