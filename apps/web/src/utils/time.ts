/**
 * 时间展示工具：把 ISO-8601（通常 UTC，如 2026-09-04T02:57:02.399Z）统一转成
 * **浏览器本地时区** 的可读字符串，避免把 UTC 原样贴到 UI 造成"凌晨执行"误读。
 */

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** ISO → 'YYYY-MM-DD HH:mm:ss'（本地时区）；空/非法输入返回 '-'（或原样，见 options）。 */
export function fmtLocalTime(iso?: string, fallbackToRaw = false): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return fallbackToRaw ? iso : '-';
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

/** 紧凑版本：'MM-DD HH:mm'（同一时间段内长列表更省宽度）。 */
export function fmtLocalTimeShort(iso?: string, fallbackToRaw = false): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return fallbackToRaw ? iso : '-';
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 追加时区后缀的说明性文案（如 tooltip / 说明用）：'YYYY-MM-DD HH:mm:ss（本地时间）'。 */
export function fmtLocalTimeLabeled(iso?: string): string {
  const v = fmtLocalTime(iso);
  return v === '-' ? v : `${v}（本地时间）`;
}
