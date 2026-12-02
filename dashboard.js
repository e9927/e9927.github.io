"use strict";

const rawBase = "https://gist.githubusercontent.com/e9927/c15e064b037d02be8b85fa0f5bf7f5c9/raw/";
const latestGistApiUrl = "https://api.github.com/gists/9e781135392bf6738cea717cac214110";
const latestNoteUrl = "https://gist.githubusercontent.com/e9927/9e781135392bf6738cea717cac214110/raw/latest.log";
const DAY = 86400000;
const HOUR = 3600000;
const byId = id => document.getElementById(id);
const isoDay = time => new Date(time).toISOString().slice(0, 10);
const utcTime = time => new Date(time).toISOString().slice(11, 16);
const rawUrl = name => rawBase + encodeURIComponent(name);
const numbers = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const showValue = value => value === null ? "Missing" : numbers.format(value) + " MiB";
const countLabel = (count, noun) => count + " " + noun + (count === 1 ? "" : "s");

function amount(text) {
  if (text === "NA") return null;
  if (!/^\d+(\.\d+)?$/.test(text) || !Number.isFinite(Number(text))) {
    throw new Error("Invalid traffic value in the log");
  }
  return Number(text);
}

function lines(text) {
  return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

function parseDays(text) {
  return lines(text).map(line => {
    const fields = line.split(",").map(value => value.trim());
    const [day, file, tx, rx] = fields;
    const t = Date.parse(day + "T00:00:00Z");
    if (fields.length !== 4 || !Number.isFinite(t) || isoDay(t) !== day ||
        !/^net-traffic-[\w.:-]+\.log$/.test(file)) {
      throw new Error("Invalid daily summary format");
    }
    return { t, day, file, tx: amount(tx), rx: amount(rx) };
  }).sort((a, b) => a.t - b.t);
}

function parseHours(text) {
  return lines(text).map(line => {
    const fields = Object.fromEntries(line.split(/\s+/).map(field => field.split("=")));
    const t = Date.parse(fields.start);
    const end = Date.parse(fields.end);
    if (!Number.isFinite(t) || !Number.isFinite(end) || end <= t) {
      throw new Error("Invalid sample time in the hourly log");
    }
    const mib = key => {
      if (fields.status === "unavailable") return null;
      if (fields[key + "_bytes"] !== undefined) {
        const bytes = amount(fields[key + "_bytes"]);
        return bytes === null ? null : bytes / 1048576;
      }
      return amount(fields[key + "_MiB"]);
    };
    return { t, end, tx: mib("tx"), rx: mib("rx") };
  }).sort((a, b) => a.t - b.t);
}

// Cache the promise too, so rapid switches share one request. Failed loads can be retried.
const files = new Map();
function loadFile(name, parse) {
  if (!files.has(name)) {
    const pending = fetch(rawUrl(name)).then(async response => {
      if (!response.ok) throw new Error("HTTP " + response.status);
      return parse(await response.text());
    }).catch(error => {
      files.delete(name);
      throw error;
    });
    files.set(name, pending);
  }
  return files.get(name);
}

function windowFor(rows, period, page) {
  const first = rows[0].t;
  const end = rows[rows.length - 1].t + DAY;
  if (period === "all") return { first, last: end - DAY };
  // Derive both boundaries from the same anchor, including across leap years and short months.
  function boundary(n) {
    if (period === "week") return end - 7 * DAY * n;
    const anchor = new Date(end);
    const month = anchor.getUTCMonth() - Number(period) * n;
    const year = anchor.getUTCFullYear();
    const days = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    return Date.UTC(year, month, Math.min(days, anchor.getUTCDate()));
  }
  return { first: Math.max(first, boundary(page + 1)), last: boundary(page) - DAY };
}

function notice(id, message = "", retry) {
  const box = byId(id);
  box.replaceChildren(message);
  if (retry) {
    const button = document.createElement("button");
    button.textContent = "Retry";
    button.onclick = retry;
    box.append(button);
  }
}

// Both charts use a real time axis. A missing date or measurement starts a new line segment.
class TrafficChart {
  constructor(id, hourly, onSelect) {
    this.box = byId(id);
    this.canvas = this.box.querySelector("canvas");
    this.tip = this.box.querySelector("output");
    this.hourly = hourly;
    this.onSelect = onSelect;
    this.rows = [];
    this.active = -1;
    this.readout = this.box.querySelector(".selection");
    this.selection = null;
    this.gesture = null;
    this.readout.querySelector(".clear-range").onclick = () => {
      this.clearRange();
      this.canvas.focus();
    };
    this.canvas.addEventListener("pointerdown", event => this.startGesture(event));
    this.canvas.addEventListener("pointermove", event => {
      if (this.gesture) this.trackGesture(event);
      else this.show(this.hit(event));
    });
    this.canvas.addEventListener("pointerup", event => this.finishGesture(event));
    this.canvas.addEventListener("lostpointercapture", event => this.cancelGesture(event));
    this.canvas.addEventListener("pointercancel", event => this.cancelGesture(event));
    this.canvas.addEventListener("pointerleave", () => { if (!this.gesture) this.show(-1); });
    this.canvas.addEventListener("blur", () => this.show(-1));
    this.canvas.addEventListener("keydown", event => {
      if (!this.rows.length) return;
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        const step = event.key === "ArrowLeft" ? -1 : 1;
        const current = this.active < 0 ? 0 : this.active;
        const next = Math.max(0, Math.min(current + step, this.rows.length - 1));
        if (event.shiftKey) {
          const anchor = this.selection && this.selection.end === current ? this.selection.start : current;
          this.updateRange(anchor, next);
        }
        this.show(this.active < 0 && !event.shiftKey ? 0 : next);
      } else if (event.key === "Escape") {
        this.clearRange();
      } else if (event.key === "Enter" && this.onSelect && this.active >= 0) {
        this.onSelect(this.rows[this.active]);
      }
    });
    new ResizeObserver(() => this.draw()).observe(this.canvas);
    this.set([]);
  }

  set(rows, first, last) {
    this.releaseGesture();
    this.selection = null;
    this.readout.hidden = true;
    this.rows = rows;
    this.active = -1;
    this.tip.hidden = true;
    this.box.hidden = !rows.length;
    if (!rows.length) return;
    this.first = first ?? rows[0].t;
    this.last = last ?? rows[rows.length - 1].t;
    this.singleTick = this.first === this.last;
    if (this.singleTick) {
      const half = (this.hourly ? HOUR : DAY) / 2;
      this.first -= half;
      this.last += half;
    }
    this.draw();
  }

  timeAt(clientX) {
    const x = clientX - this.canvas.getBoundingClientRect().left;
    const { left, right } = this.plot;
    const fraction = Math.max(0, Math.min(1, (x - left) / (right - left)));
    return this.first + fraction * (this.last - this.first);
  }

  nearest(t) {
    let lo = 0, hi = this.rows.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.rows[mid].t < t) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && t - this.rows[lo - 1].t < this.rows[lo].t - t) lo--;
    return lo;
  }

  insidePlot(event) {
    if (!this.rows.length || !this.plot) return false;
    const rect = this.canvas.getBoundingClientRect();
    const x = event.clientX - rect.left, y = event.clientY - rect.top;
    const { left, right, top, bottom } = this.plot;
    return x >= left && x <= right && y >= top && y <= bottom;
  }

  hit(event) {
    if (!this.insidePlot(event)) return -1;
    const t = this.timeAt(event.clientX);
    const lo = this.nearest(t);
    const row = this.rows[lo];
    const radius = this.hourly ? (row.end - row.t) / 2 : DAY / 2;
    return Math.abs(row.t - t) <= radius ? lo : -1;
  }

  startGesture(event) {
    if (event.button !== 0 || this.gesture || !this.insidePlot(event)) return;
    this.gesture = {
      id: event.pointerId, x: event.clientX, start: this.nearest(this.timeAt(event.clientX)),
      previous: this.selection, dragged: false
    };
    this.canvas.setPointerCapture(event.pointerId);
  }

  trackGesture(event) {
    const gesture = this.gesture;
    if (event.pointerId !== gesture.id) return;
    if (!gesture.dragged && Math.abs(event.clientX - gesture.x) < 5) return;
    if (!gesture.dragged) this.show(-1);
    gesture.dragged = true;
    this.updateRange(gesture.start, this.nearest(this.timeAt(event.clientX)));
  }

  finishGesture(event) {
    if (this.gesture?.id !== event.pointerId) return;
    this.trackGesture(event);
    const { dragged } = this.gesture;
    this.releaseGesture();
    if (!dragged) {
      const index = this.hit(event);
      this.show(index);
      if (index >= 0 && this.onSelect) this.onSelect(this.rows[index]);
    }
  }

  releaseGesture() {
    if (!this.gesture) return;
    const { id } = this.gesture;
    this.gesture = null;
    if (this.canvas.hasPointerCapture(id)) this.canvas.releasePointerCapture(id);
  }

  cancelGesture(event) {
    if (this.gesture?.id !== event.pointerId) return;
    const { previous } = this.gesture;
    this.clearRange();
    if (previous) this.updateRange(previous.start, previous.end);
  }

  clearRange() {
    this.releaseGesture();
    this.selection = null;
    this.active = -1;
    this.readout.hidden = true;
    this.draw();
  }

  updateRange(start, end) {
    if (this.selection?.start === start && this.selection.end === end) return;
    this.selection = { start, end };
    const lo = Math.min(start, end), hi = Math.max(start, end);
    const first = this.rows[lo], last = this.rows[hi];
    const stop = last.end ?? last.t;
    const label = this.hourly
      ? isoDay(first.t) + " " + utcTime(first.t) + " to " +
        (isoDay(first.t) === isoDay(stop) ? "" : isoDay(stop) + " ") + utcTime(stop) + " UTC"
      : first.day === last.day ? first.day : first.day + " to " + last.day;
    let tx = 0, rx = 0, sent = 0, received = 0, hasGap = false;
    for (let i = lo; i <= hi; i++) {
      const row = this.rows[i];
      if (row.tx !== null) { tx += row.tx; sent++; }
      if (row.rx !== null) { rx += row.rx; received++; }
      if (i > lo) {
        const prev = this.rows[i - 1];
        if (row.t > (prev.end ?? prev.t + DAY)) hasGap = true;
      }
    }
    const count = hi - lo + 1;
    const partial = hasGap || sent < count || received < count;
    this.readout.querySelector(".range-label").textContent = label;
    this.readout.querySelector(".sum-tx").textContent = showValue(sent ? tx : null);
    this.readout.querySelector(".sum-rx").textContent = showValue(received ? rx : null);
    this.readout.querySelector(".sum-total").textContent = showValue(sent || received ? tx + rx : null);
    this.readout.querySelector(".coverage").textContent = countLabel(count, this.hourly ? "sample" : "day")
      + (partial ? " selected. Partial totals include available readings only." : " selected.");
    this.readout.hidden = false;
    this.draw();
  }

  show(index) {
    if (index === this.active) return;
    this.active = index;
    this.draw();
  }

  draw() {
    const rows = this.rows;
    const canvas = this.canvas;
    if (!rows.length || !canvas.clientWidth) return;
    const w = canvas.clientWidth, h = canvas.clientHeight, dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.font = '12px system-ui, sans-serif';
    let max = 0;
    for (const row of rows) max = Math.max(max, row.tx ?? 0, row.rx ?? 0);
    const base = 10 ** Math.floor(Math.log10((max || 1) / 4));
    const step = [1, 2, 2.5, 5, 10].find(n => n * base >= max / 4) * base;
    const ceiling = Math.max(step, Math.ceil(max / step) * step);
    const left = Math.ceil(ctx.measureText(numbers.format(ceiling)).width) + 15;
    const right = w - 13, top = 28, bottom = h - 33;
    this.plot = { left, right, top, bottom };
    const x = t => left + (right - left) * (t - this.first) / (this.last - this.first);
    const y = v => bottom - (bottom - top) * v / ceiling;
    const stroke = (x1, y1, x2, y2) => {
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    };
    ctx.fillStyle = "#53657a";
    ctx.fillText("MiB", 3, 15);
    ctx.textAlign = "right";
    ctx.lineWidth = 1;
    ctx.strokeStyle = "rgba(71, 97, 121, 0.20)";
    for (let i = 0; i <= Math.round(ceiling / step); i++) {
      const v = i * step;
      ctx.fillText(numbers.format(v), left - 8, y(v) + 4);
      stroke(left, y(v), right, y(v));
    }
    const unit = this.hourly ? HOUR : DAY;
    const span = this.last - this.first;
    const ticks = Math.max(1, Math.min(Math.floor((right - left) / 78), Math.floor(span / unit)));
    for (let i = 0; i <= ticks; i++) {
      if (this.singleTick && i > 0) break;
      const offset = span * i / ticks;
      const t = this.singleTick ? rows[0].t : this.first + (this.hourly ? offset : Math.round(offset / DAY) * DAY);
      const label = this.hourly ? utcTime(t) : span > 250 * DAY ? isoDay(t) : isoDay(t).slice(5);
      ctx.textAlign = this.singleTick ? "center" : i === 0 ? "left" : i === ticks ? "right" : "center";
      ctx.fillText(label, x(t), bottom + 22);
    }
    if (this.selection) {
      const { start, end } = this.selection;
      const a = x(rows[Math.min(start, end)].t), b = x(rows[Math.max(start, end)].t);
      ctx.fillStyle = "rgba(36, 83, 132, 0.15)";
      ctx.fillRect(a, top, Math.max(2, b - a), bottom - top);
      ctx.strokeStyle = "#426c94";
      stroke(a, top, a, bottom);
      stroke(b, top, b, bottom);
    }
    for (const [key, color] of [["tx", "#2263c4"], ["rx", "#b95115"]]) {
      ctx.strokeStyle = ctx.fillStyle = color;
      ctx.lineWidth = 2;
      ctx.setLineDash(key === "rx" ? [6, 3] : []);
      ctx.beginPath();
      rows.forEach((row, i) => {
        if (row[key] === null) return;
        const prev = rows[i - 1];
        const gap = !prev || (this.hourly ? row.t > prev.end : row.t - prev.t > DAY);
        if (gap || prev[key] === null) ctx.moveTo(x(row.t), y(row[key]));
        else ctx.lineTo(x(row.t), y(row[key]));
      });
      ctx.stroke();
      ctx.setLineDash([]);
      for (const row of rows) {
        if (row[key] === null) continue;
        ctx.beginPath();
        ctx.arc(x(row.t), y(row[key]), rows.length > 100 ? 1.2 : 2.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    this.tip.hidden = this.active < 0;
    if (this.active < 0) return;
    const row = rows[this.active];
    const px = x(row.t);
    ctx.lineWidth = 1;
    ctx.strokeStyle = "#61758b";
    stroke(px, top, px, bottom);
    const title = this.hourly ? isoDay(row.t) + " " + utcTime(row.t) + "–" + utcTime(row.end) + " UTC" : row.day;
    this.tip.textContent = title + "\nTX  " + showValue(row.tx) + "\nRX  " + showValue(row.rx);
    const width = this.tip.offsetWidth;
    this.tip.style.left = Math.max(0, Math.min(w - width, px + width + 12 <= w ? px + 10 : px - width - 10)) + "px";
    this.tip.style.top = "18px";
  }
}

const daily = new TrafficChart("daily-chart", false, openDay);
const hourly = new TrafficChart("hour-chart", true);
let mode;
let period = "all";
let page = 0;
let days = [];
let visibleDays = [];
let selectedFile = null;

function closeDetail() {
  selectedFile = null;
  byId("day").value = "";
  byId("detail").hidden = true;
  hourly.set([]);
}

async function openDay(row) {
  selectedFile = row.file;
  byId("day").value = row.file;
  byId("detail").hidden = false;
  byId("hour-title").textContent = "Hourly traffic · " + row.day;
  byId("hour-range").textContent = "Sample times in UTC";
  byId("raw-link").href = rawUrl(row.file);
  hourly.set([]);
  notice("hour-status", "Loading hourly records…");
  try {
    const hours = await loadFile(row.file, parseHours);
    if (selectedFile !== row.file) return;
    hourly.set(hours);
    byId("hour-range").textContent = "UTC · " + countLabel(hours.length, "sample");
    notice("hour-status", hours.length ? "" : "No hourly records for this day.");
  } catch (error) {
    if (selectedFile === row.file) notice("hour-status", "Could not load hourly records (" + error.message + ").", () => openDay(row));
  }
}

function renderDays() {
  closeDetail();
  const history = mode === "all";
  byId("history-tools").hidden = !history || !days.length;
  document.querySelectorAll("[data-period]").forEach(button => {
    button.setAttribute("aria-pressed", String(button.dataset.period === period));
  });
  if (!days.length) {
    daily.set([]);
    notice("daily-status", "No daily records yet.");
    return;
  }
  const range = windowFor(days, history ? period : "all", history ? page : 0);
  visibleDays = days.filter(row => row.t >= range.first && row.t <= range.last);
  byId("older").disabled = range.first <= days[0].t;
  byId("newer").disabled = page === 0;
  byId("daily-range").textContent = isoDay(range.first) + " to " + isoDay(range.last) + " · " + countLabel(visibleDays.length, "recorded day");
  const select = byId("day");
  select.replaceChildren(new Option("Choose a date", ""));
  for (let i = visibleDays.length - 1; i >= 0; i--) {
    const row = visibleDays[i];
    select.add(new Option(row.day, row.file));
  }
  byId("day-picker").hidden = !visibleDays.length;
  daily.set(visibleDays, range.first, range.last);
  notice("daily-status", visibleDays.length ? "" : "No records in this period.");
}

async function selectMode(nextMode) {
  mode = nextMode;
  closeDetail();
  days = [];
  visibleDays = [];
  daily.set([]);
  byId("daily-range").textContent = "";
  byId("history-tools").hidden = byId("day-picker").hidden = true;
  document.querySelectorAll("[data-mode]").forEach(button => {
    button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
  });
  const latest = nextMode === "latest";
  const file = latest ? "latest.log" : "summary.log";
  notice("daily-status", latest ? "Loading recent records…" : "Loading all records…");
  try {
    const records = await loadFile(file, parseDays);
    if (mode !== nextMode) return;
    days = latest ? records.slice(-100) : records;
    renderDays();
  } catch (error) {
    if (mode === nextMode) notice("daily-status", "Could not load " + file + " (" + error.message + ").", () => selectMode(nextMode));
  }
}

function formatUtc(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toISOString().replace("T", " ").slice(0, 19) + " UTC" : "";
}

async function loadLatestNote() {
  notice("latest-note", "Loading latest status…");
  try {
    let text = "";
    let committedAt = "";
    try {
      const apiResp = await fetch(latestGistApiUrl, { cache: "no-store" });
      if (!apiResp.ok) throw new Error("HTTP " + apiResp.status);
      const gist = await apiResp.json();
      const file = gist.files && gist.files["latest.log"];
      if (!file) throw new Error("latest.log not found");
      if (file.truncated && file.raw_url) {
        const rawResp = await fetch(file.raw_url, { cache: "no-store" });
        if (!rawResp.ok) throw new Error("HTTP " + rawResp.status);
        text = (await rawResp.text()).trim();
      } else {
        text = String(file.content || "").trim();
      }
      committedAt = formatUtc(gist.history?.[0]?.committed_at || gist.updated_at);
    } catch {
      const response = await fetch(latestNoteUrl + "?_=" + Date.now(), { cache: "no-store" });
      if (!response.ok) throw new Error("HTTP " + response.status);
      text = (await response.text()).trim();
    }
    if (!text) {
      notice("latest-note", "No latest status yet.");
      return;
    }
    notice("latest-note", committedAt ? text + "\nCommitted: " + committedAt : text);
  } catch (error) {
    notice("latest-note", "Could not load latest status (" + error.message + ").", loadLatestNote);
  }
}

document.querySelectorAll("[data-mode]").forEach(button => {
  button.onclick = () => { if (button.dataset.mode !== mode) selectMode(button.dataset.mode); };
});
document.querySelectorAll("[data-period]").forEach(button => {
  button.onclick = () => {
    period = button.dataset.period;
    page = 0;
    renderDays();
  };
});
byId("older").onclick = () => { page++; renderDays(); };
byId("newer").onclick = () => { page--; renderDays(); };
byId("day").onchange = event => {
  const row = visibleDays.find(item => item.file === event.target.value);
  if (row) openDay(row);
  else closeDetail();
};
byId("close-detail").onclick = () => { closeDetail(); byId("day").focus(); };
selectMode("latest");
loadLatestNote();
