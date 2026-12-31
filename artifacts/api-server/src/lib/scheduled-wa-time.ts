/** Earliest scheduled dispatch in Jakarta (UTC+7), independent of host TZ. */
export function isScheduledWaTime(now = new Date()): boolean {
  return (now.getUTCHours() + 7) % 24 >= 8;
}
export function jakartaDayKey(now: Date): string {
  return new Date(now.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
