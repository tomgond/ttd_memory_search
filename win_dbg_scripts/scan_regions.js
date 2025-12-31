// scan_regions.js — TTD-aware, max-telemetry build (v3)
// Purpose:
//   1) Aggressively log every decision so we can isolate why regions aren’t added.
//   2) Seek to usable TTD slices (end-of-trace, first ModLoad, first memory access).
//   3) Harvest regions from: user JSON, loaded modules, alloc/mapping calls.
//   4) Read memory robustly at valid slices.
//
// Notes:
//   - Keep DEBUG=true while diagnosing. Flip to false for normal runs.
//   - This file is self-contained. Drop-in replace your current JS.
//
// Usage in WinDbg Preview:
//   .scriptunload scan_regions.js
//   .scriptload   C:\path\scan_regions.js
//   !scan_regions_fromFiles "C:\path\regions.json" "DE AD BE EF"
//   !scan_regions_run "{\"regions\":[...]}" "11 22 33 44 55 66 77 88"

"use strict";

/* ----------------------------- debug control --------------------------- */
let DEBUG = true;                 // master switch
let DEBUG_CHUNKS = false;         // per-chunk memory read logs
let DEBUG_CALLS = true;           // verbose logs for TTD.Calls()
let DEBUG_MODULES = true;         // verbose logs for modules enumeration
let DEBUG_SEEK = true;            // verbose logs for TTD seeking

function dbg(msg) { if (DEBUG) host.diagnostics.debugLog(`[scan_regions] ${msg}\n`); }
function dd(obj, label) { if (DEBUG) { try { dbg(`${label || ""}${JSON.stringify(obj)}`); } catch (_) { } } }
function info(msg) { host.diagnostics.debugLog(`[scan_regions] ${msg}\n`); }

/* ------------------------------ utilities ----------------------------- */
function _ctl() { return host.namespace.Debugger.Utility.Control; }
function _fs() { return host.namespace.Debugger.Utility.FileSystem; }

function safeNum(x, dflt) {
  const n = Number(x);
  return Number.isFinite(n) ? n : (dflt || 0);
}

function toNumberOrNull(x) {
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
}

function pickNumber() {
  // returns first finite number from args
  for (let i = 0; i < arguments.length; i++) {
    const n = Number(arguments[i]);
    if (Number.isFinite(n) && n !== 0) return n;
  }
  return 0;
}

function hex(n) { try { return "0x" + Number(n).toString(16); } catch (_) { return String(n); } }

function posStr() {
  try {
    const p = host.currentThread.TTD.Position;
    return `${p.Sequence.toString(16).toUpperCase()}:${p.Steps.toString(16).toUpperCase()} (${p.Percent}%)`;
  } catch (_) { return "(pos N/A)"; }
}

function formatPercent(p) {
  if (!Number.isFinite(p)) return "N/A";
  return `${Math.round(p)}%`;
}

function getCurrentPercent() {
  try {
    const p = host.currentThread.TTD.Position;
    const val = Number(p.Percent);
    return Number.isFinite(val) ? val : NaN;
  } catch (_) { return NaN; }
}

function setPositionPercent(percent) {
  if (!Number.isFinite(percent)) return false;
  try {
    if (DEBUG_SEEK) dbg(`SetPosition(${percent}) requested from ${posStr()}`);
    host.currentProcess.TTD.SetPosition(percent);
    if (DEBUG_SEEK) dbg(`SetPosition(${percent}) now at ${posStr()}`);
    return true;
  } catch (e) {
    info(`SetPosition(${percent}) failed: ${e.message}`);
    return false;
  }
}

function computeTimeslots(count) {
  const c = Math.max(1, Math.floor(Number(count) || 0));
  if (c === 1) {
    const curr = getCurrentPercent();
    const percent = Number.isFinite(curr) ? curr : 0;
    return [{
      index: 1,
      count: 1,
      percent: percent,
      label: `slot 1/1 (${formatPercent(percent)})`
    }];
  }
  const slots = [];
  const step = 100 / (c - 1);
  for (let i = 0; i < c; i++) {
    const pct = Math.max(0, Math.min(100, Math.round(i * step)));
    slots.push({
      index: i + 1,
      count: c,
      percent: pct,
      label: `slot ${i + 1}/${c} (${formatPercent(pct)})`
    });
  }
  // dedupe consecutive duplicates due to rounding
  const unique = [];
  let lastPercent = null;
  for (const slot of slots) {
    if (lastPercent === slot.percent) continue;
    unique.push(slot);
    lastPercent = slot.percent;
  }
  return unique;
}

/* ------------------------------ runner helpers ------------------------ */
function _exec(cmd) { try { for (const _ of _ctl().ExecuteCommand(cmd)) { } } catch (e) { dbg(`exec err: ${e.message}`); } }

function ensureSymbols() {
  try {
    dbg("ensureSymbols: .symfix/.sympath/.reload");
    _exec(".symfix");
    _exec(".sympath+ srv*C:\\Symbols*https://msdl.microsoft.com/download/symbols");
    _exec(".reload /f");
  } catch (e) { dbg(`ensureSymbols err: ${e.message}`); }
}

/* ------------------------- robust file/JSON helpers -------------------- */
function _readAll(reader) {
  if (reader && typeof reader.ReadToEnd === "function") {
    try { return reader.ReadToEnd(); } catch (_) { }
  }
  let buf = "";
  if (reader && typeof reader.ReadLine === "function") {
    while (true) {
      try {
        const ln = reader.ReadLine();
        if (ln === undefined || ln === null) break;
        buf += ln;
      } catch (e) {
        const m = (e.message || "").toLowerCase();
        if (m.includes("end of file")) break;
        dbg(`ReadLine error: ${e.message}`);
        break;
      }
    }
    return buf;
  }
  try { for (const ln of reader) buf += ln; } catch (_) { }
  return buf;
}

function readJson(path) {
  const fs = _fs();
  dbg(`readJson: ${path}`);
  if (!fs.FileExists(path)) { dbg(`readJson: not found`); return null; }
  let file = null;
  try {
    file = fs.CreateFile(path, "OpenExisting");
    const reader = fs.CreateTextReader(file, "Utf8");
    const t0 = Date.now();
    const txt = _readAll(reader).trim();
    dbg(`readJson: read ${txt.length} bytes in ${Date.now() - t0} ms`);
    if (!txt) return null;
    const obj = JSON.parse(txt);
    dbg(`readJson: JSON parsed OK`);
    return obj;
  } catch (e) {
    dbg(`readJson error: ${e.message}`);
    return null;
  } finally { if (file) try { file.Close(); } catch (_) { } }
}

/* --------------------------- hex/pattern utils ------------------------- */
function parseHexPattern(s) {
  const t0 = Date.now();
  const norm = String(s || "").trim().toLowerCase().replace(/0x/g, "").replace(/\s+/g, " ");
  let parts = norm.split(" ").filter(Boolean);
  if (parts.length === 1 && parts[0].length > 2) {
    const h = parts[0];
    if (h.length % 2) throw new Error("Odd-length hex");
    parts = [];
    for (let i = 0; i < h.length; i += 2) parts.push(h.substr(i, 2));
  }
  const out = parts.map(b => {
    if (!/^[0-9a-f]{2}$/.test(b)) throw new Error(`Bad byte: ${b}`);
    return parseInt(b, 16);
  });
  dbg(`parseHexPattern: len=${out.length} in ${Date.now() - t0} ms`);
  return out;
}

function formatPatternBytes(bytes) {
  return (bytes || []).map(b => b.toString(16).padStart(2, "0").toUpperCase()).join(" ");
}

function parseAddressValue(value) {
  if (value === undefined || value === null) return NaN;
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return NaN;
    const lower = trimmed.toLowerCase();
    const hexStr = lower.startsWith("0x") ? lower.slice(2) : lower;
    const parsed = Number.parseInt(hexStr, 16);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  try {
    const n = Number(value);
    return Number.isFinite(n) ? n : NaN;
  } catch (_) {
    return NaN;
  }
}

/* ------------------------------ ptr helpers ---------------------------- */
function u64At(ptr) {
  try { return Number(host.memory.readPointer(ptr)); } catch (_) { return 0; }
}

/* ------------------------- TTD positioning helpers -------------------- */
const SEEK_TO_END = false; // set true to jump to end before doing anything

function seekToRunEndIfEnabled() {
  if (!SEEK_TO_END) return;
  try {
    if (DEBUG_SEEK) dbg("seek: end of trace via SetPosition(100)");
    host.currentProcess.TTD.SetPosition(100);
    if (DEBUG_SEEK) dbg(`seek: now at ${posStr()}`);
  } catch (e) { dbg(`seekToRunEndIfEnabled err: ${e.message}`); }
}

function seekToFirstModuleLoadIfNeeded() {
  try {
    const proc = host.currentProcess;
    if (!proc) { dbg("seekToFirstModuleLoadIfNeeded: no currentProcess"); return; }

    // quick check for any module
    let haveMods = false;
    try { for (const _ of proc.Modules) { haveMods = true; break; } } catch (_) { }
    if (haveMods) { if (DEBUG_SEEK) dbg(`seekToFirstModuleLoadIfNeeded: modules already visible at ${posStr()}`); return; }

    if (!proc.TTD || !proc.TTD.Events) { dbg("seekToFirstModuleLoadIfNeeded: no TTD.Events"); return; }

    if (DEBUG_SEEK) dbg("seekToFirstModuleLoadIfNeeded: searching first ModLoad");
    let ev = null;
    try { ev = proc.TTD.Events.Where(e => e.Type == "ModLoad").First(); }
    catch (e) { dbg(`  ModLoad query err: ${e.message}`); }
    if (ev && ev.Position) {
      if (DEBUG_SEEK) dbg("seekToFirstModuleLoadIfNeeded: seeking to first ModLoad");
      ev.Position.SeekTo();
      if (DEBUG_SEEK) dbg(`seekToFirstModuleLoadIfNeeded: now at ${posStr()}`);
    } else {
      dbg("seekToFirstModuleLoadIfNeeded: no ModLoad event found");
    }
  } catch (e) { dbg(`seekToFirstModuleLoadIfNeeded err: ${e.message}`); }
}

/* ------------- TTD memory validity probing and auto-seek -------------- */
// Allowed masks: 'r','w','rw','e','rwe','ec'. 'c' only with 'e'.
const _MEM_MASKS = ["rw", "r", "w", "e", "ec"];
function seekToValidMemoryIfNeeded(addr, len) {
  // fast probe at current timeslice
  try { host.memory.readMemoryValues(addr, Math.min(len, 1), 1); return true; } catch (_) { }
  const sess = host.currentSession;
  if (!sess || !sess.TTD) return false;
  for (let i = 0; i < _MEM_MASKS.length; i++) {
    const mask = _MEM_MASKS[i];
    try {
      const rng = sess.TTD.Memory(addr, addr + Math.max(1, len), mask);
      const first = (rng && (typeof rng.First === "function" ? rng.First() : rng[0])) || null;
      if (first && first.TimeStart) {
        if (DEBUG_SEEK) dbg(`seekToValidMemoryIfNeeded: mask=${mask} seeking to TimeStart for ${hex(addr)}`);
        first.TimeStart.SeekTo();
        // confirm after seek
        host.memory.readMemoryValues(addr, Math.min(len, 1), 1);
        if (DEBUG_SEEK) dbg(`seekToValidMemoryIfNeeded: success at ${posStr()}`);
        return true;
      }
    } catch (e) {
      if (DEBUG_SEEK) dbg(`seekToValidMemoryIfNeeded: mask=${mask} err: ${e.message}`);
      // continue trying other masks
    }
  }
  if (DEBUG_SEEK) dbg(`seekToValidMemoryIfNeeded: no memory interval for ${hex(addr)} len=${hex(len)}`);
  return false;
}

/* ------------------------------ regions I/O ---------------------------- */
function regionsFromJsonObject(obj) {
  const t0 = Date.now();
  if (!obj || !Array.isArray(obj.regions)) throw new Error("Bad regions JSON");
  const regs = obj.regions
    .map(r => ({ start: safeNum(r.start), end: safeNum(r.end), tag: String(r.tag || "") }))
    .filter(r => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end >= r.start);
  dbg(`regionsFromJsonObject: ${regs.length} user regions in ${Date.now() - t0} ms`);
  if (DEBUG) {
    for (let i = 0; i < regs.length; i++) {
      const r = regs[i];
      dbg(`  [user ${i + 1}/${regs.length}] ${r.tag} ${hex(r.start)}..${hex(r.end)} (${hex(r.end - r.start + 1)})`);
    }
  }
  return regs;
}

function mergeRegions(regs) {
  const t0 = Date.now();
  const a = regs.slice().sort((x, y) => (x.start - y.start) || (x.end - y.end));
  const out = [];
  for (const r of a) {
    if (!out.length) { out.push({ start: r.start, end: r.end, tag: r.tag }); continue; }
    const last = out[out.length - 1];
    if (r.start <= last.end + 1) {
      last.end = Math.max(last.end, r.end);
      // keep earliest tag but we can append for visibility
      if (DEBUG) last.tag = last.tag || r.tag;
    } else {
      out.push({ start: r.start, end: r.end, tag: r.tag });
    }
  }
  dbg(`mergeRegions: in=${regs.length} out=${out.length} took ${Date.now() - t0} ms`);
  return out;
}

/* ------------------------- extra region providers ---------------------- */
function _modulesCount() {
  let n = 0; try { for (const _ of host.currentProcess.Modules) n++; } catch (_) { }
  return n;
}

function regionsFromModules() {
  const t0 = Date.now();
  const out = [];
  const mods = (host.currentProcess && host.currentProcess.Modules) ? host.currentProcess.Modules : [];
  let n = 0, emitted = 0;
  for (const m of mods) {
    n++;
    // Different WinDbg builds expose different field names; check several
    const base = pickNumber(m.BaseAddress, m.ImageBase, m.Address);
    const size = pickNumber(m.Size, m.ImageSize, m.ModuleSize);
    const name = (m.Name !== undefined) ? String(m.Name) : String(m.ModuleName || "?");
    if (DEBUG_MODULES) dbg(`  [mod] #${n} name=${name} base=${hex(base)} size=${hex(size)}`);
    if (base && size > 0) { out.push({ start: base, end: base + size - 1, tag: `mod:${name}` }); emitted++; }
  }
  dbg(`regionsFromModules: ${out.length} regions from ${n} modules in ${Date.now() - t0} ms (modsVisible=${_modulesCount()}) at ${posStr()}`);
  return out;
}

function moduleForAddress(addr) {
  const proc = host.currentProcess;
  if (!proc || !proc.Modules) return null;
  if (!Number.isFinite(addr)) return null;
  try {
    for (const m of proc.Modules) {
      const base = pickNumber(m.BaseAddress, m.ImageBase, m.Address);
      const size = pickNumber(m.Size, m.ImageSize, m.ModuleSize);
      if (!Number.isFinite(base) || !Number.isFinite(size) || size <= 0) continue;
      if (addr >= base && addr < base + size) {
        const name = (m.Name !== undefined) ? String(m.Name) : String(m.ModuleName || "?");
        const offset = addr - base;
        return {
          name: name,
          base: base,
          size: size,
          offset: offset,
          offsetHex: "0x" + offset.toString(16),
          baseHex: hex(base)
        };
      }
    }
  } catch (e) {
    dbg(`moduleForAddress err: ${e.message}`);
  }
  return null;
}

/* ------------------------ Calls() helpers and mapping ------------------ */
function _p(c, i) {
  // robust parameter getter: prefer GetValueAt, fall back to indexer
  try { return Number(c.Parameters.GetValueAt(i)); } catch (_) {
    try { return Number(c.Parameters[i]); } catch (_) { return 0; }
  }
}

function _callsCount(name) {
  try { return Number(host.currentSession.TTD.Calls(name).Count()); } catch (e) { dbg(`callsCount(${name}) err: ${e.message}`); return -1; }
}

function regionsFromTtdAllocCalls() {
  const sess = host.currentSession;
  if (!sess || !sess.TTD) { dbg("regionsFromTtdAllocCalls: no TTD"); return []; }
  const out = [];

  if (DEBUG_CALLS) {
    dbg(`calls present @${posStr()} → KBase!VirtualAlloc=${_callsCount("kernelbase!VirtualAlloc")} NtAlloc=${_callsCount("ntdll!NtAllocateVirtualMemory")} NtMap=${_callsCount("ntdll!NtMapViewOfSection")} RtlAlloc=${_callsCount("ntdll!RtlAllocateHeap")}`);
  }

  // kernelbase!VirtualAlloc: size param = p1, base from return
  try {
    const calls = sess.TTD.Calls("kernelbase!VirtualAlloc");
    let i = 0;
    for (const c of calls) {
      i++;
      const base = safeNum(c.ReturnValue);
      const sz = _p(c, 1);
      if (DEBUG_CALLS) dbg(`  [KBase!VirtualAlloc #${i}] retBase=${hex(base)} size=${hex(sz)} t=${String(c.TimeStart || "")}`);
      if (base && sz > 0) out.push({ start: base, end: base + sz - 1, tag: "alloc:VirtualAlloc" });
    }
  } catch (e) { dbg(`Calls(kernelbase!VirtualAlloc) err: ${e.message}`); }

  // ntdll!NtAllocateVirtualMemory: *BaseAddr = p1, *RegionSize = p3
  try {
    const calls = sess.TTD.Calls("ntdll!NtAllocateVirtualMemory");
    let i = 0;
    for (const c of calls) {
      i++;
      const pBase = _p(c, 1), pSz = _p(c, 3);
      const outBase = pBase ? u64At(pBase) : 0;
      const sz = pSz ? u64At(pSz) : 0;
      if (DEBUG_CALLS) dbg(`  [NtAllocateVirtualMemory #${i}] *Base=${hex(outBase)} *Size=${hex(sz)} pBase=${hex(pBase)} pSize=${hex(pSz)} t=${String(c.TimeStart || "")}`);
      if (outBase && sz > 0) out.push({ start: outBase, end: outBase + sz - 1, tag: "alloc:NtAllocVirt" });
    }
  } catch (e) { dbg(`Calls(ntdll!NtAllocateVirtualMemory) err: ${e.message}`); }

  // ntdll!NtMapViewOfSection: *BaseAddr = p2, *ViewSize = p6
  try {
    const calls = sess.TTD.Calls("ntdll!NtMapViewOfSection");
    let i = 0;
    for (const c of calls) {
      i++;
      const pBase = _p(c, 2), pSz = _p(c, 6);
      const outBase = pBase ? u64At(pBase) : 0;
      const sz = pSz ? u64At(pSz) : 0;
      if (DEBUG_CALLS) dbg(`  [NtMapViewOfSection #${i}] *Base=${hex(outBase)} *Size=${hex(sz)} pBase=${hex(pBase)} pSize=${hex(pSz)} t=${String(c.TimeStart || "")}`);
      if (outBase && sz > 0) out.push({ start: outBase, end: outBase + sz - 1, tag: "map:NtMapView" });
    }
  } catch (e) { dbg(`Calls(ntdll!NtMapViewOfSection) err: ${e.message}`); }

  // ntdll!RtlAllocateHeap: ret=base, size=p2 (optional but common)
  try {
    const calls = sess.TTD.Calls("ntdll!RtlAllocateHeap");
    let i = 0;
    for (const c of calls) {
      i++;
      const base = safeNum(c.ReturnValue);
      const sz = _p(c, 2);
      if (DEBUG_CALLS) dbg(`  [RtlAllocateHeap #${i}] retBase=${hex(base)} size=${hex(sz)} t=${String(c.TimeStart || "")}`);
      if (base && sz > 0) out.push({ start: base, end: base + sz - 1, tag: "alloc:RtlAllocateHeap" });
    }
  } catch (e) { dbg(`Calls(ntdll!RtlAllocateHeap) err: ${e.message}`); }

  dbg(`regionsFromTtdAllocCalls: total=${out.length}`);
  return out;
}

/* ------------------------------ scanning ------------------------------- */
function tryReadAtValidTime(addr, len) {
  try { return host.memory.readMemoryValues(addr, len, 1); } catch (_) { }
  const ok = seekToValidMemoryIfNeeded(addr, len);
  if (!ok) throw new Error(`no valid timeslice for ${hex(addr)} len=${hex(len)}`);
  return host.memory.readMemoryValues(addr, len, 1);
}

function readRegionBytesChunked(addr, size, chunkSize) {
  const res = new Array(size);
  let off = 0, chunks = 0;
  const t0 = Date.now();
  while (off < size) {
    const take = Math.min(chunkSize, size - off);
    if (DEBUG_CHUNKS) dbg(`    read: va=${hex(addr + off)} len=${hex(take)} at ${posStr()}`);
    const arr = tryReadAtValidTime(addr + off, take);
    for (let i = 0; i < arr.length; i++) res[off + i] = Number(arr[i]);
    if (arr.length !== take) {
      dbg(`    partial read at ${hex(addr + off)} got=${arr.length} wanted=${take}`);
      break;
    }
    off += take; chunks++;
  }
  dbg(`    read total=${off}/${size} bytes in ${Date.now() - t0} ms chunks=${chunks}`);
  return res;
}

function searchBytes(buf, pat) {
  const hits = [];
  const n = pat.length;
  const t0 = Date.now();
  outer:
  for (let i = 0; i + n <= buf.length; i++) {
    for (let j = 0; j < n; j++) if (buf[i + j] !== pat[j]) continue outer;
    hits.push(i);
  }
  dbg(`    search: len=${buf.length} pat=${n} hits=${hits.length} (${Date.now() - t0} ms)`);
  return hits;
}

/* ------------------------- hit enrichment helpers --------------------- */
function disassembleAround(ip, before, after) {
  if (!Number.isFinite(ip)) return null;
  const ctl = _ctl();
  const pre = Math.max(1, Number(before) || 0);
  const post = Math.max(1, Number(after) || 0);
  const spanBytes = Math.max(0x20, (pre + post + 1) * 6);
  const start = Math.max(0, ip - spanBytes);
  const totalInstr = Math.max(pre + post + 8, pre + post + 1);
  const cmd = `u ${hex(start)} L${totalInstr}`;
  const lines = [];
  try {
    for (const ln of ctl.ExecuteCommand(cmd)) {
      const s = String(ln || "").trimEnd();
      if (s) lines.push(s);
    }
  } catch (e) {
    dbg(`disassembleAround: cmd failed (${cmd}) err=${e.message}`);
    return null;
  }
  if (!lines.length) return null;
  const ipHex = hex(ip).toLowerCase();
  const ipNoPrefix = ip.toString(16).toLowerCase();
  let focus = -1;
  for (let i = 0; i < lines.length; i++) {
    const lower = lines[i].toLowerCase();
    if (lower.startsWith(ipHex) || lower.includes(` ${ipHex}`) || lower.startsWith(ipNoPrefix) || lower.includes(` ${ipNoPrefix}`)) {
      focus = i;
      break;
    }
  }
  if (focus >= 0) {
    const begin = Math.max(0, focus - pre);
    const end = Math.min(lines.length, focus + post + 1);
    return { lines: lines.slice(begin, end), focusIndex: focus - begin };
  }
  const take = Math.min(lines.length, pre + post + 1);
  return { lines: lines.slice(0, take), focusIndex: -1 };
}

function extractPositionInfo(source) {
  if (!source) return null;
  let pos = null;
  try {
    if (source.Position) pos = source.Position;
    else if (source.Time) pos = source.Time;
    else if (source.TimeEnd) pos = source.TimeEnd;
    else if (source.TimeStart) pos = source.TimeStart;
    else pos = source;
  } catch (_) {
    pos = source;
  }
  if (!pos) return null;
  const seq = toNumberOrNull(pos.Sequence || pos.SequenceNumber);
  const steps = toNumberOrNull(pos.Steps || pos.StepCount);
  const percent = toNumberOrNull(pos.Percent || (source.Percent !== undefined ? source.Percent : undefined));
  let label = "";
  if (seq !== null || steps !== null) {
    const seqStr = seq !== null ? seq.toString(16).toUpperCase() : "?";
    const stepStr = steps !== null ? steps.toString(16).toUpperCase() : "?";
    label = `${seqStr}:${stepStr}`;
  }
  if (percent !== null) {
    const pctStr = percent.toFixed(2);
    label = label ? `${label} (${pctStr}%)` : `${pctStr}%`;
  }
  return {
    sequence: seq,
    steps: steps,
    percent: percent,
    label: label || null,
    position: pos
  };
}

function findWriteDetailsForAddress(addr, size) {
  const sess = host.currentSession;
  if (!sess || !sess.TTD || typeof sess.TTD.Memory !== "function") return null;
  if (!Number.isFinite(addr)) return null;
  const span = Math.max(1, Number(size) || 1);
  try {
    const range = sess.TTD.Memory(addr, addr + span, "w");
    if (!range) return null;
    let interval = null;
    for (const entry of range) {
      if (entry) interval = entry;
    }
    if (!interval) return null;
    let access = null;
    try { if (interval.LastAccess) access = interval.LastAccess; } catch (_) { }
    if (!access) {
      try {
        const writeAccesses = interval.WriteAccesses || interval.Accesses;
        if (writeAccesses && typeof writeAccesses.Last === "function") {
          access = writeAccesses.Last();
        }
      } catch (_) { }
    }
    const posInfo = extractPositionInfo(access || interval.TimeEnd || interval.TimeStart);
    let ip = null;
    if (access) {
      ip = toNumberOrNull(access.InstructionPointer || access.InstructionAddress || access.ProgramCounter);
      if (ip === null && access.Instruction && access.Instruction.Address !== undefined) {
        ip = toNumberOrNull(access.Instruction.Address);
      }
    }
    const moduleInfo = ip !== null ? moduleForAddress(ip) : null;
    const disasm = ip !== null ? disassembleAround(ip, 5, 5) : null;
    return {
      positionLabel: posInfo ? posInfo.label : null,
      percent: posInfo ? posInfo.percent : null,
      instructionPointer: ip,
      module: moduleInfo,
      disassemblyLines: disasm ? disasm.lines : null
    };
  } catch (e) {
    dbg(`findWriteDetailsForAddress(${hex(addr)}) err: ${e.message}`);
    return null;
  }
}

function augmentHitsWithWriteDetails(hits, options) {
  if (!Array.isArray(hits) || hits.length === 0) return hits;
  const opts = options || {};
  const patternLength = Math.max(1, Number(opts.patternLength) || 1);
  for (const hit of hits) {
    const addrNum = parseAddressValue(hit && hit.address);
    if (!Number.isFinite(addrNum)) continue;
    const writeDetails = findWriteDetailsForAddress(addrNum, patternLength);
    if (writeDetails) hit.writeDetails = writeDetails;
    if (!hit.module) {
      const memModule = moduleForAddress(addrNum);
      if (memModule) hit.module = memModule;
    }
  }
  return hits;
}

/* ------------------------------ region set ----------------------------- */
function buildRegionSet(userRegions) {
  dbg(`buildRegionSet: user=${userRegions.length}  startPos=${posStr()}`);
  const t0 = Date.now();

  ensureSymbols();                 // improves Calls() stability
  seekToRunEndIfEnabled();         // optional
  seekToFirstModuleLoadIfNeeded(); // ensure module list is visible

  dbg(`telemetry: after seek → pos=${posStr()} modsVisible=${_modulesCount()}`);

  let regs = userRegions.slice();

  dbg("buildRegionSet: +modules …");
  const modRegs = regionsFromModules();
  regs = regs.concat(modRegs);

  dbg("buildRegionSet: +allocs …");
  const callRegs = regionsFromTtdAllocCalls();
  regs = regs.concat(callRegs);

  // final merge + log
  regs = regs.filter(r => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end >= r.start);
  const merged = mergeRegions(regs);

  dbg(`buildRegionSet: totals in=${regs.length} merged=${merged.length} user=${userRegions.length} mods=${modRegs.length} calls=${callRegs.length} (${Date.now() - t0} ms)`);
  if (DEBUG) {
    for (let i = 0; i < merged.length; i++) {
      const r = merged[i];
      dbg(`  [final ${i + 1}/${merged.length}] ${r.tag} ${hex(r.start)}..${hex(r.end)} (${hex(r.end - r.start + 1)})`);
    }
  }
  return merged;
}

function scan(regions, patternBytes, chunkSize, options) {
  const opts = options || {};
  const hits = [];
  const patternStr = opts.patternStr || formatPatternBytes(patternBytes);
  const slot = opts.timeslot || null;
  const slotPrefix = slot ? `${slot.label} ` : "";
  dbg(`scan: regions=${regions.length} patternLen=${patternBytes.length} chunk=${hex(chunkSize)} at ${posStr()}`);
  const t0 = Date.now();

  let idx = 0;
  for (const r of regions) {
    idx++;
    const size = r.end - r.start + 1;
    dbg(`[region ${idx}/${regions.length}] ${r.tag} ${hex(r.start)}..${hex(r.end)} (${hex(size)})`);
    if (size <= 0) continue;
    try {
      const buf = readRegionBytesChunked(r.start, size, chunkSize);
      const offs = searchBytes(buf, patternBytes);
      for (const o of offs) {
        const va = r.start + o;
        const position = posStr();
        const hit = {
          address: "0x" + va.toString(16),
          tag: r.tag,
          position: position,
          pattern: patternStr
        };
        if (slot) hit.timeslot = slot;
        info(`hit ${slotPrefix}address=${hex(va)} value=${patternStr} region=${r.tag} position=${position}`);
        hits.push(hit);
      }
    } catch (e) {
      dbg(`  [SKIP] read error @ ${hex(r.start)}: ${e.message}`);
    }
  }
  dbg(`scan: done. hits=${hits.length} totalMs=${Date.now() - t0}`);
  return hits;
}

function renderHitReport(hits) {
  if (!hits || hits.length === 0) {
    info("hits: 0");
    return "hits: 0";
  }
  info(`hits: ${hits.length}`);
  const lines = [];
  for (let i = 0; i < hits.length; i++) {
    const hit = hits[i];
    const slotLabel = hit && hit.timeslot ? hit.timeslot.label : "current";
    const posLabel = hit && hit.position ? hit.position : posStr();
    const slotStart = hit && hit.timeslot && hit.timeslot.startPosition ? ` start=${hit.timeslot.startPosition}` : "";
    const tagLabel = hit && hit.tag ? ` ${hit.tag}` : "";
    const moduleLabel = (hit && hit.module) ? ` module=${hit.module.name}+${hit.module.offsetHex}` : "";
    const line = `${i + 1}. ${slotLabel}${slotStart} position=${posLabel} address=${hit.address}${tagLabel}${moduleLabel} value=${hit.pattern}`;
    info(line);
    lines.push(line);
    if (hit && hit.writeDetails) {
      const wd = hit.writeDetails;
      const percentLabel = Number.isFinite(wd.percent) ? `${wd.percent.toFixed(2)}%` : "N/A";
      const ipLabel = Number.isFinite(wd.instructionPointer) ? hex(wd.instructionPointer) : "unknown";
      const modLabel = (wd.module) ? `${wd.module.name}+${wd.module.offsetHex}` : "unknown";
      const writeLine = `   write time=${wd.positionLabel || "unknown"} percent=${percentLabel} ip=${ipLabel} module=${modLabel}`;
      info(writeLine);
      lines.push(writeLine);
      if (wd.disassemblyLines && wd.disassemblyLines.length) {
        info("   write disassembly:");
        lines.push("   write disassembly:");
        for (const d of wd.disassemblyLines) {
          const disLine = `     ${d}`;
          info(disLine);
          lines.push(disLine);
        }
      }
    }
  }
  return lines.join("\n");
}

/* ------------------------------- public API ---------------------------- */
function scan_regions_fromFiles(regionsPath, hexPattern, optChunkSize) {
  info(`scan_regions_fromFiles: regions="${regionsPath}" pattern="${hexPattern}" chunk="${optChunkSize || ""}"`);
  const obj = readJson(regionsPath);
  if (!obj) throw new Error("Failed to read regions JSON");
  const userRegs = regionsFromJsonObject(obj);
  const regions = buildRegionSet(userRegs);
  const pat = parseHexPattern(hexPattern);
  const patternStr = formatPatternBytes(pat);
  const chunk = Number(optChunkSize) || 0x40000; // 256 KiB
  const slot = computeTimeslots(1)[0];
  const hits = scan(regions, pat, chunk, { patternStr, timeslot: slot });
  augmentHitsWithWriteDetails(hits, { patternLength: pat.length });
  return renderHitReport(hits);
}

function scan_regions_fromFiles_timeslots(regionsPath, hexPattern, timeslots, optChunkSize) {
  info(`scan_regions_fromFiles_timeslots: regions="${regionsPath}" pattern="${hexPattern}" timeslots="${timeslots}" chunk="${optChunkSize || ""}"`);
  const obj = readJson(regionsPath);
  if (!obj) throw new Error("Failed to read regions JSON");
  const userRegs = regionsFromJsonObject(obj);
  const regions = buildRegionSet(userRegs);
  const pat = parseHexPattern(hexPattern);
  const patternStr = formatPatternBytes(pat);
  const chunk = Number(optChunkSize) || 0x40000;
  const slots = computeTimeslots(timeslots);
  info(`timeslots: ${slots.map(s => s.label).join(", ")}`);
  const allHits = [];
  for (const slot of slots) {
    if (Number.isFinite(slot.percent)) {
      setPositionPercent(slot.percent);
    }
    const slotContext = Object.assign({}, slot);
    slotContext.startPosition = posStr();
    info(`scanning ${slotContext.label} starting at ${slotContext.startPosition}`);
    const slotHits = scan(regions, pat, chunk, { patternStr, timeslot: slotContext });
    for (const h of slotHits) allHits.push(h);
  }
  return renderHitReport(allHits);
}

function scan_regions_run(regionsJsonString, hexPattern, optChunkSize) {
  info(`scan_regions_run: inlineJSON bytes=${(regionsJsonString || "").length} pattern="${hexPattern}" chunk="${optChunkSize || ""}"`);
  const userRegs = regionsFromJsonObject(JSON.parse(regionsJsonString));
  const regions = buildRegionSet(userRegs);
  const pat = parseHexPattern(hexPattern);
  const chunk = Number(optChunkSize) || 0x40000;
  const patternStr = formatPatternBytes(pat);
  const slot = computeTimeslots(1)[0];
  const hits = scan(regions, pat, chunk, { patternStr, timeslot: slot });
  return renderHitReport(hits);
}

/* --------------------------- registration/hooks ------------------------ */
function initializeScript() {
  dbg("initializeScript - registering aliases: scan_regions_fromFiles, scan_regions_fromFiles_timeslots, scan_regions_run");
  return [
    new host.apiVersionSupport(1, 7),
    new host.functionAlias(scan_regions_fromFiles, "scan_regions_fromFiles"),
    new host.functionAlias(scan_regions_fromFiles_timeslots, "scan_regions_fromFiles_timeslots"),
    new host.functionAlias(scan_regions_run, "scan_regions_run")
  ];
}

function printUsage() {
  info('usage: !scan_regions_fromFiles("C:\\\\Projects\\\\ttd_memory_search-1\\\\output\\\\regions.json","1122334455667788"[, chunkSize])');
  info('  regionsPath : "C:\\\\Projects\\\\ttd_memory_search-1\\\\output\\\\regions.json"');
  info('  hexPattern  : "1122334455667788" (1-8 bytes as hex)');
  info('  chunkSize   : optional bytes per read (default 0x40000)');
  info('usage: !scan_regions_fromFiles_timeslots("C:\\\\Projects\\\\ttd_memory_search-1\\\\output\\\\regions.json","1122334455667788", timeslots[, chunkSize])');
  info('  timeslots   : number of equally divided points to scan across the trace');
  info('usage: !scan_regions_run("{\\"regions\\":[...]}", "1122334455667788"[, chunkSize])');
}

function invokeScript() {
  info("scan_regions.js loaded.");
  printUsage();
  return initializeScript();
}

invokeScript();
