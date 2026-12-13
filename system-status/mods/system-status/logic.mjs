/** @param {string} text */
export function cpuSample(text) {
  const line = text.split("\n").find(line => /^cpu\s/.test(line));
  if (!line) return null;
  const values = line.trim().split(/\s+/).slice(1, 9).map(Number);
  if (values.length < 4 || values.some(n => !Number.isFinite(n) || n < 0)) return null;
  return {total: values.reduce((sum, n) => sum + n, 0), idle: values[3] + (values[4] ?? 0)};
}

/** @param {{total: number, idle: number} | null} previous @param {{total: number, idle: number} | null} current */
export function cpuUsage(previous, current) {
  if (!previous || !current) return null;
  const total = current.total - previous.total;
  const idle = current.idle - previous.idle;
  if (total <= 0 || idle < 0 || idle > total) return null;
  return 100 * (1 - idle / total);
}

/** @param {string} text */
export function memorySample(text) {
  const total = Number(text.match(/^MemTotal:\s+(\d+) kB/m)?.[1]) * 1024;
  const available = Number(text.match(/^MemAvailable:\s+(\d+) kB/m)?.[1]) * 1024;
  return total > 0 && available >= 0 && available <= total ? {used: total - available, total} : null;
}

/** @param {string} text */
export function gpuSample(text) {
  const fields = text.trim().split("\n")[0].split(",");
  if (fields.length !== 3) return null;
  const numbers = fields.map(field => field.trim() === "" ? NaN : Number(field.trim()));
  const [load, used, total] = numbers;
  const validTotal = Number.isFinite(total) && total > 0;
  return {
    load: Number.isFinite(load) && load >= 0 && load <= 100 ? load : null,
    used: validTotal && Number.isFinite(used) && used >= 0 && used <= total ? used * 1048576 : null,
    total: validTotal ? total * 1048576 : null,
  };
}

/** @param {number | null | undefined} value */
export function formatPercent(value) {
  return Number.isFinite(value) ? `${Math.round(value)}%` : "—";
}

/** @param {number | null | undefined} bytes */
export function formatGB(bytes) {
  return Number.isFinite(bytes) ? `${(bytes / 1e9).toFixed(1)} GB` : "—";
}

// macOS: last line of `iostat -C -n 0 -c 2 -w 1` → busy % = 100 - idle.
/** @param {string} text */
export function macCpuUsage(text) {
  const fields = text.trim().split("\n").pop().trim().split(/\s+/).map(Number);
  return fields.length >= 3 && Number.isFinite(fields[2]) ? 100 - fields[2] : null;
}

// macOS: Activity Monitor "Memory Used" = app (anonymous - purgeable) + wired + compressed.
/** @param {string} text @param {number} total */
export function macMemorySample(text, total) {
  const page = Number(text.match(/page size of (\d+) bytes/)?.[1]);
  /** @param {string} name */
  const pages = name => Number(text.match(new RegExp(`^${name}:\\s+(\\d+)\\.`, "m"))?.[1]);
  const used = (pages("Anonymous pages") - pages("Pages purgeable") + pages("Pages wired down") + pages("Pages occupied by compressor")) * page;
  return total > 0 && used >= 0 && used <= total ? {used, total} : null;
}

// macOS: Apple GPU from `ioreg -r -d 1 -c IOAccelerator`; memory is unified, so total = RAM.
/** @param {string} text @param {number} total */
export function macGpuSample(text, total) {
  const load = Number(text.match(/"Device Utilization %"=(\d+)/)?.[1]);
  const used = Number(text.match(/"In use system memory"=(\d+)/)?.[1]);
  return {
    load: Number.isFinite(load) && load <= 100 ? load : null,
    used: Number.isFinite(used) && used <= total ? used : null,
    total: total > 0 ? total : null,
  };
}

// `df -Pk <path>` (POSIX, both OSes): percent = used / (used + available), as df's Capacity.
/** @param {string} text */
export function diskSample(text) {
  const m = text.trim().split("\n").pop().match(/\s(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(\S.*)$/);
  if (!m) return null;
  const [used, available] = [Number(m[2]) * 1024, Number(m[3]) * 1024];
  return used + available > 0 ? {used, total: used + available, percent: 100 * used / (used + available), mount: m[4]} : null;
}
