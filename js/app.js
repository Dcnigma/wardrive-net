/* WARDRIVE//NET — WiGLE CSV viewer for Evil-Cardputer wardrive logs.
 * Everything runs client-side; works from file:// as well as a web server. */
(() => {
  "use strict";

  // ---------------------------------------------------------------- state
  const AUTH = [
    { key: "OPEN", label: "OPEN", color: "#ff2a6d" },
    { key: "WEP",  label: "WEP",  color: "#ff8a00" },
    { key: "WPA",  label: "WPA",  color: "#f3e600" },
    { key: "WPA2", label: "WPA2/3", color: "#00f0ff" },
    { key: "EAP",  label: "EAP",  color: "#b14bff" },
  ];
  const AUTH_BY_KEY = Object.fromEntries(AUTH.map(a => [a.key, a]));
  const STORE_KEY = "wardrive.imports.v1";

  const files = new Map();      // name -> { name, header, rows[], bundled }
  let networks = [];            // deduped by MAC
  let filtered = [];
  let sortKey = "rssi", sortAsc = false;
  const authOn = new Set(AUTH.map(a => a.key));

  const $ = s => document.querySelector(s);
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // ---------------------------------------------------------------- parsing
  function splitCSVLine(line) {
    const out = []; let cur = "", q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) {
        if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; }
        else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === ",") { out.push(cur); cur = ""; }
      else cur += ch;
    }
    out.push(cur);
    return out;
  }

  function classifyAuth(a) {
    const s = (a || "").toUpperCase();
    if (s.includes("EAP")) return "EAP";
    if (s.includes("WPA2") || s.includes("WPA3") || s.includes("SAE") || s.includes("RSN")) return "WPA2";
    if (s.includes("WPA")) return "WPA";
    if (s.includes("WEP")) return "WEP";
    return "OPEN";
  }

  // locally-administered bit set => randomized / virtual MAC
  const isRandomMac = mac => /^.[26AE]/i.test(mac || "");

  // vendor lookup: MA-S (36 bit) > MA-M (28 bit) > MA-L (24 bit) prefixes
  const OUI = window.OUI_DB;
  function vendorOf(mac) {
    if (!OUI) return "";
    const h = (mac || "").replace(/[^0-9A-F]/gi, "").toUpperCase();
    for (const len of [9, 7, 6]) {
      const i = OUI.map[h.slice(0, len)];
      if (i !== undefined) return OUI.names[i];
    }
    return "";
  }

  function parseCSV(text, name) {
    const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter(l => l.trim());
    let header = "", i = 0;
    if (lines[0] && lines[0].startsWith("WigleWifi")) header = lines[i++];
    let cols = splitCSVLine(lines[i] || "").map(c => c.trim());
    if (cols.includes("MAC")) i++;
    else cols = ["MAC","SSID","AuthMode","FirstSeen","Channel","RSSI","CurrentLatitude","CurrentLongitude","AltitudeMeters","AccuracyMeters","Type"];
    const n = cols.length, ssidIdx = cols.indexOf("SSID");

    const rows = [];
    for (; i < lines.length; i++) {
      let f = splitCSVLine(lines[i]);
      // unquoted commas in SSID: glue the overflow back into the SSID column
      if (f.length > n && ssidIdx >= 0) {
        const extra = f.length - n;
        f = [...f.slice(0, ssidIdx), f.slice(ssidIdx, ssidIdx + extra + 1).join(","), ...f.slice(ssidIdx + extra + 1)];
      }
      const r = {}; cols.forEach((c, k) => r[c] = f[k] ?? "");
      const lat = parseFloat(r.CurrentLatitude), lon = parseFloat(r.CurrentLongitude);
      if (!r.MAC) continue;
      rows.push({
        mac: r.MAC.toUpperCase(),
        ssid: r.SSID || "",
        authRaw: r.AuthMode || "",
        auth: classifyAuth(r.AuthMode),
        first: /^0000/.test(r.FirstSeen || "") ? "" : (r.FirstSeen || ""), // no GPS time yet
        channel: parseInt(r.Channel, 10) || 0,
        rssi: parseInt(r.RSSI, 10) || -100,
        lat, lon,
        alt: parseFloat(r.AltitudeMeters) || 0,
        acc: parseFloat(r.AccuracyMeters) || 0,
        type: r.Type || "WIFI",
        vendor: vendorOf(r.MAC),
        file: name,
        hasPos: isFinite(lat) && isFinite(lon) && !(lat === 0 && lon === 0),
      });
    }
    return { name, header, rows };
  }

  // ---------------------------------------------------------------- data mgmt
  function addFile(name, text, { bundled = false, silent = false } = {}) {
    const parsed = parseCSV(text, name);
    parsed.bundled = bundled;
    parsed.text = text;
    files.set(name, parsed);
    if (!bundled) persist();
    if (!silent) toast(`UPLINK OK :: ${name} (${parsed.rows.length} rows)`);
  }

  function persist() {
    try {
      const imp = [...files.values()].filter(f => !f.bundled).map(f => ({ name: f.name, text: f.text }));
      localStorage.setItem(STORE_KEY, JSON.stringify(imp));
    } catch { /* quota or file:// restrictions: ignore */ }
  }

  function rebuild() {
    const byMac = new Map();
    for (const f of files.values()) for (const r of f.rows) {
      const cur = byMac.get(r.mac);
      if (!cur) { byMac.set(r.mac, { ...r, seen: 1, files: new Set([r.file]), sightings: [r] }); continue; }
      cur.seen++; cur.files.add(r.file); cur.sightings.push(r);
      if (r.ssid && !cur.ssid) cur.ssid = r.ssid;
      if (r.first && (!cur.first || r.first < cur.first)) cur.first = r.first;
      // keep location of the strongest sighting
      if (r.hasPos && (!cur.hasPos || r.rssi > cur.rssi)) Object.assign(cur, { rssi: r.rssi, lat: r.lat, lon: r.lon, alt: r.alt, acc: r.acc, hasPos: true, channel: r.channel || cur.channel });
    }
    networks = [...byMac.values()];
    renderFiles();
    renderDevice();
    applyFilters(true);
  }

  // ---------------------------------------------------------------- filtering
  function applyFilters(refit = false) {
    const q = $("#q").value.trim().toLowerCase();
    const minR = +$("#rssi").value;
    const showHidden = $("#fHidden").checked, showRand = $("#fRandom").checked;
    filtered = networks.filter(n =>
      authOn.has(n.auth) &&
      n.rssi >= minR &&
      (showHidden || n.ssid) &&
      (showRand || !isRandomMac(n.mac)) &&
      (!q || n.ssid.toLowerCase().includes(q) || n.mac.toLowerCase().includes(q) || n.vendor.toLowerCase().includes(q) || String(n.channel) === q || n.authRaw.toLowerCase().includes(q))
    );
    renderStats(); renderAuth(); renderChannels(); renderVendors(); renderTable(); renderMap(refit);
  }

  // ---------------------------------------------------------------- map
  const map = L.map("map", { zoomControl: true, preferCanvas: true, worldCopyJump: true }).setView([51.22, 5.31], 4);
  // Esri tiles work from file:// too; CARTO/OSM need an http(s) origin (see serve.sh)
  const esriAttr = "Tiles &copy; Esri";
  const esriLabels = () => L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}", { maxZoom: 16, className: "tile-labels" });
  const bases = {
    "NEON NIGHT": L.layerGroup([
      L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}", { maxZoom: 20, maxNativeZoom: 16, className: "tile-dark", attribution: esriAttr }),
      esriLabels(),
    ]),
    "SATELLITE": L.layerGroup([
      L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", { maxZoom: 20, maxNativeZoom: 19, attribution: esriAttr }),
      L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}", { maxZoom: 20, maxNativeZoom: 19, opacity: .7 }),
      L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", { maxZoom: 20, maxNativeZoom: 19 }),
    ]),
    "STREETS": L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}", { maxZoom: 20, maxNativeZoom: 19, attribution: esriAttr }),
    "CARTO DARK (http only)": L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", {
      maxZoom: 20, subdomains: "abcd",
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OSM</a> &copy; <a href="https://carto.com/">CARTO</a>',
    }),
  };
  bases["NEON NIGHT"].addTo(map);
  L.control.layers(bases, null, { position: "topright" }).addTo(map);
  L.control.scale({ imperial: false }).addTo(map);

  const cluster = L.markerClusterGroup({
    showCoverageOnHover: false, maxClusterRadius: 45, spiderfyOnMaxZoom: true,
    iconCreateFunction(c) {
      const kids = c.getAllChildMarkers();
      const open = kids.some(m => m.options.net.auth === "OPEN" || m.options.net.auth === "WEP");
      const n = c.getChildCount(), size = n < 10 ? 30 : n < 50 ? 38 : n < 200 ? 46 : 54;
      return L.divIcon({ html: `<div class="cl-icon${open ? " hot" : ""}" style="width:${size}px;height:${size}px">${n}</div>`, className: "", iconSize: [size, size] });
    },
  });
  const plain = L.layerGroup();
  let heat = null, route = null;
  const markerByMac = new Map();

  function popupHtml(n) {
    const a = AUTH_BY_KEY[n.auth];
    return `<h3>${n.ssid ? esc(n.ssid) : "&lt;hidden&gt;"}</h3>
      <div class="kv">
        <span>BSSID</span><span>${esc(n.mac)}${isRandomMac(n.mac) ? ' <span class="rnd">RAND</span>' : ""}</span>
        <span>VENDOR</span><span>${n.vendor ? esc(n.vendor) : (isRandomMac(n.mac) ? "randomized MAC" : "unknown")}</span>
        <span>AUTH</span><span style="color:${a.color}">${esc(n.authRaw)}</span>
        <span>CHANNEL</span><span>${n.channel} (${n.channel > 14 ? "5 GHz" : "2.4 GHz"})</span>
        <span>RSSI</span><span>${n.rssi} dBm</span>
        <span>HITS</span><span>${n.seen}</span>
        <span>FIRST</span><span>${esc(n.first)}</span>
        <span>POS</span><span>${n.lat.toFixed(6)}, ${n.lon.toFixed(6)} ±${n.acc}m</span>
      </div>`;
  }

  function radiusFor(rssi) { return Math.max(4, Math.min(11, (rssi + 100) / 6 + 3)); }

  function renderMap(refit) {
    cluster.clearLayers(); plain.clearLayers(); markerByMac.clear();
    const pts = filtered.filter(n => n.hasPos);
    const markers = pts.map(n => {
      const c = AUTH_BY_KEY[n.auth].color;
      const m = L.circleMarker([n.lat, n.lon], {
        net: n, radius: radiusFor(n.rssi), color: c, weight: 1.5, fillColor: c, fillOpacity: .55, opacity: .95,
      }).bindPopup(() => popupHtml(n));
      markerByMac.set(n.mac, m);
      return m;
    });
    const useCluster = $("#tCluster").checked;
    if (useCluster) { cluster.addLayers(markers); map.removeLayer(plain); map.addLayer(cluster); }
    else { markers.forEach(m => plain.addLayer(m)); map.removeLayer(cluster); map.addLayer(plain); }

    if (heat) { map.removeLayer(heat); heat = null; }
    if ($("#tHeat").checked && pts.length) {
      heat = L.heatLayer(pts.map(n => [n.lat, n.lon, (n.rssi + 100) / 70]), {
        radius: 22, blur: 18, maxZoom: 17,
        gradient: { 0.2: "#2a1a6e", 0.45: "#b14bff", 0.7: "#ff2a6d", 0.9: "#f3e600", 1: "#ffffff" },
      }).addTo(map);
    }

    if (route) { map.removeLayer(route); route = null; }
    if ($("#tRoute").checked) {
      const lines = routeLines();
      if (lines.length) {
        route = L.layerGroup(lines.flatMap(ll => [
          L.polyline(ll, { color: "#f3e600", weight: 7, opacity: .15 }),
          L.polyline(ll, { color: "#f3e600", weight: 2, opacity: .85, dashArray: "6 6" }),
        ])).addTo(map);
      }
    }

    if (refit) fit();
  }

  // GPS track per file, ordered by time (uses all raw rows so the route is complete)
  function routeLines() {
    const out = [];
    for (const f of files.values()) {
      const pts = f.rows.filter(r => r.hasPos).sort((a, b) => a.first.localeCompare(b.first));
      const ll = [];
      for (const r of pts) {
        const last = ll[ll.length - 1];
        if (!last || last[0] !== r.lat || last[1] !== r.lon) ll.push([r.lat, r.lon]);
      }
      if (ll.length > 1) out.push(ll);
    }
    return out;
  }

  function fit() {
    const pts = filtered.filter(n => n.hasPos).map(n => [n.lat, n.lon]);
    if (pts.length) map.fitBounds(L.latLngBounds(pts).pad(0.08), { maxZoom: 18 });
  }

  // ---------------------------------------------------------------- stats & charts
  function haversine(a, b) {
    const R = 6371e3, t = Math.PI / 180;
    const dLat = (b[0] - a[0]) * t, dLon = (b[1] - a[1]) * t;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * t) * Math.cos(b[0] * t) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  function renderStats() {
    $("#sTotal").textContent = filtered.length.toLocaleString();
    $("#sSightings").textContent = filtered.reduce((s, n) => s + n.seen, 0).toLocaleString();
    $("#sOpen").textContent = filtered.filter(n => n.auth === "OPEN").length.toLocaleString();
    $("#sHidden").textContent = filtered.filter(n => !n.ssid).length.toLocaleString();
    const best = filtered.reduce((b, n) => (!b || n.rssi > b.rssi ? n : b), null);
    $("#sBest").textContent = best ? `${best.rssi} dBm` : "—";
    $("#sBest").title = best ? (best.ssid || best.mac) : "";

    let d = 0;
    for (const ll of routeLines()) for (let i = 1; i < ll.length; i++) {
      const seg = haversine(ll[i - 1], ll[i]);
      if (seg < 2000) d += seg; // skip GPS jumps
    }
    $("#sDist").textContent = d ? (d > 1000 ? (d / 1000).toFixed(2) + " km" : Math.round(d) + " m") : "—";

    const times = filtered.map(n => n.first).filter(Boolean).sort();
    $("#sTime").innerHTML = times.length ? `${esc(times[0])}<br>${esc(times[times.length - 1])}` : "—";
  }

  function renderAuth() {
    const counts = Object.fromEntries(AUTH.map(a => [a.key, 0]));
    networks.forEach(n => counts[n.auth]++);
    const max = Math.max(1, ...Object.values(counts));
    $("#authBars").innerHTML = AUTH.map(a =>
      `<div class="bar" style="--c:${a.color}"><span>${a.label}</span><div class="t"><div class="f" style="width:${counts[a.key] / max * 100}%"></div></div><span class="n">${counts[a.key]}</span></div>`
    ).join("");
  }

  function renderChannels() {
    const counts = {};
    filtered.forEach(n => { if (n.channel) counts[n.channel] = (counts[n.channel] || 0) + 1; });
    const chans = new Set([1,2,3,4,5,6,7,8,9,10,11,12,13, ...Object.keys(counts).map(Number)]);
    const list = [...chans].sort((a, b) => a - b);
    const max = Math.max(1, ...Object.values(counts));
    $("#chanChart").innerHTML = list.map(c => {
      const v = counts[c] || 0;
      return `<div class="c" title="ch ${c}: ${v}"><div class="b" style="height:${v / max * 100}%">${v ? `<span>${v}</span>` : ""}</div><em>${c}</em></div>`;
    }).join("");
  }

  function renderVendors() {
    const counts = new Map();
    filtered.forEach(n => { const v = n.vendor || (isRandomMac(n.mac) ? "" : "unknown"); if (v) counts.set(v, (counts.get(v) || 0) + 1); });
    const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 10);
    if (!top.length) { $("#vendorBars").innerHTML = '<div class="muted">No vendor data.</div>'; return; }
    const max = top[0][1], q = $("#q").value.trim().toLowerCase();
    const randoms = filtered.filter(n => isRandomMac(n.mac)).length;
    $("#vendorBars").innerHTML = top.map(([v, c], i) =>
      `<div class="bar${q && v.toLowerCase() === q ? " active" : ""}" data-v="${esc(v)}" style="--c:hsl(${185 + i * 16} 100% 55%)" title="${esc(v)}"><span>${esc(v)}</span><div class="t"><div class="f" style="width:${c / max * 100}%"></div></div><span class="n">${c}</span></div>`
    ).join("") + (randoms ? `<div class="muted" style="margin-top:8px">+ ${randoms} randomized MACs (no vendor)</div>` : "");
  }

  function renderFiles() {
    if (!files.size) { $("#fileList").innerHTML = '<div class="muted">No files loaded. Drop CSVs anywhere or hit IMPORT.</div>'; return; }
    $("#fileList").innerHTML = [...files.values()].map(f =>
      `<div class="file${f.rows.length ? "" : " empty"}">
        <span>${f.bundled ? "◆" : "◇"}</span>
        <span class="nm" title="${esc(f.name)}">${esc(f.name)}</span>
        <span class="ct">${f.rows.length}</span>
        <button class="x" data-name="${esc(f.name)}" title="unload">✕</button>
      </div>`).join("") +
      '<div class="muted" style="margin-top:8px">◆ bundled via sync.py · ◇ imported in browser</div>';
  }

  function renderDevice() {
    const f = [...files.values()].find(f => f.header);
    if (!f) { $("#deviceInfo").textContent = "NO SIGNAL"; return; }
    const kv = Object.fromEntries(f.header.split(",").slice(1).map(p => p.split("=")));
    $("#deviceInfo").textContent = `${kv.model || kv.device || "UNKNOWN"} · ${kv.appRelease || ""} · ${kv.board || ""}`.toUpperCase();
  }

  // ---------------------------------------------------------------- table
  function sigBars(rssi, color) {
    const lvl = rssi >= -55 ? 4 : rssi >= -67 ? 3 : rssi >= -78 ? 2 : rssi >= -88 ? 1 : 0;
    return `<span class="sig" style="--c:${color}">${[4, 7, 10, 13].map((h, i) => `<i class="${i < lvl ? "on" : ""}" style="height:${h}px"></i>`).join("")}</span>`;
  }

  function renderTable() {
    const k = sortKey, dir = sortAsc ? 1 : -1;
    const rows = [...filtered].sort((a, b) => {
      const x = k === "file" ? [...a.files].join() : a[k], y = k === "file" ? [...b.files].join() : b[k];
      return (typeof x === "number" ? x - y : String(x).localeCompare(String(y))) * dir;
    });
    const LIMIT = 2000;
    $("#tbl tbody").innerHTML = rows.slice(0, LIMIT).map(n => {
      const a = AUTH_BY_KEY[n.auth];
      return `<tr data-mac="${esc(n.mac)}">
        <td class="ssid${n.ssid ? "" : " hidden"}">${n.ssid ? esc(n.ssid) : "&lt;hidden&gt;"}</td>
        <td class="mac">${esc(n.mac)}${isRandomMac(n.mac) ? '<span class="rnd">RAND</span>' : ""}</td>
        <td class="vendor${n.vendor ? "" : " none"}" title="${esc(n.vendor)}">${n.vendor ? esc(n.vendor) : (isRandomMac(n.mac) ? "random" : "unknown")}</td>
        <td><span class="tag" style="--c:${a.color}" title="${esc(n.authRaw)}">${a.label}</span></td>
        <td class="num">${n.channel}</td>
        <td class="num">${sigBars(n.rssi, a.color)}${n.rssi}</td>
        <td class="num">${n.seen}</td>
        <td>${esc(n.first)}</td>
        <td class="mac">${esc([...n.files].join(", "))}</td>
      </tr>`;
    }).join("");
    $("#rowCount").textContent = `[${filtered.length}${filtered.length > LIMIT ? `, showing ${LIMIT}` : ""}]`;
    document.querySelectorAll("#tbl th").forEach(th => {
      th.classList.toggle("sorted", th.dataset.k === sortKey);
      th.classList.toggle("asc", th.dataset.k === sortKey && sortAsc);
    });
  }

  // ---------------------------------------------------------------- export
  function exportCSV() {
    if (!filtered.length) return toast("NOTHING TO EXPORT");
    const head = [...files.values()].find(f => f.header)?.header || "WigleWifi-1.4,appRelease=wardrive-net,model=Evil-Cardputer,release=1,device=Evil-Cardputer,display=,board=M5Cardputer,brand=M5Stack";
    const q = v => /[",\n]/.test(v) ? `"${String(v).replace(/"/g, '""')}"` : v;
    const lines = [head, "MAC,SSID,AuthMode,FirstSeen,Channel,RSSI,CurrentLatitude,CurrentLongitude,AltitudeMeters,AccuracyMeters,Type"];
    filtered.flatMap(n => n.sightings).filter(r => r.hasPos).forEach(r =>
      lines.push([r.mac, q(r.ssid), r.authRaw, r.first, r.channel, r.rssi, r.lat.toFixed(6), r.lon.toFixed(6), r.alt, r.acc, r.type].join(",")));
    const blob = new Blob([lines.join("\n") + "\n"], { type: "text/csv" });
    const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `wardrive-merged-${new Date().toISOString().slice(0, 10)}.csv` });
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast(`EXPORTED ${lines.length - 2} SIGHTINGS`);
  }

  // ---------------------------------------------------------------- ui wiring
  let toastT;
  function toast(msg) {
    document.querySelector(".toast")?.remove(); clearTimeout(toastT);
    const t = Object.assign(document.createElement("div"), { className: "toast", textContent: msg });
    document.body.appendChild(t); toastT = setTimeout(() => t.remove(), 2600);
  }

  async function readFiles(list) {
    const csvs = [...list].filter(f => /\.csv$/i.test(f.name) || f.type === "text/csv");
    if (!csvs.length) return toast("NO CSV DETECTED");
    for (const f of csvs) addFile(f.name, await f.text(), { silent: csvs.length > 1 });
    if (csvs.length > 1) toast(`UPLINK OK :: ${csvs.length} FILES`);
    rebuild();
  }

  $("#authChips").innerHTML = AUTH.map(a => `<button class="chip on" data-k="${a.key}" style="--c:${a.color}">${a.label}</button>`).join("");
  $("#authChips").addEventListener("click", e => {
    const b = e.target.closest(".chip"); if (!b) return;
    authOn.has(b.dataset.k) ? authOn.delete(b.dataset.k) : authOn.add(b.dataset.k);
    b.classList.toggle("on"); applyFilters();
  });

  let qT; $("#q").addEventListener("input", () => { clearTimeout(qT); qT = setTimeout(() => applyFilters(), 150); });
  $("#rssi").addEventListener("input", e => { $("#rssiVal").textContent = e.target.value; clearTimeout(qT); qT = setTimeout(() => applyFilters(), 100); });
  ["#fHidden", "#fRandom", "#tCluster", "#tHeat", "#tRoute"].forEach(s => $(s).addEventListener("change", () => applyFilters()));
  $("#fitBtn").addEventListener("click", fit);
  $("#resetFilters").addEventListener("click", () => {
    $("#q").value = ""; $("#rssi").value = -100; $("#rssiVal").textContent = "-100";
    $("#fHidden").checked = $("#fRandom").checked = true;
    AUTH.forEach(a => authOn.add(a.key)); document.querySelectorAll(".chip").forEach(c => c.classList.add("on"));
    applyFilters(true);
  });

  $("#tbl thead").addEventListener("click", e => {
    const th = e.target.closest("th"); if (!th) return;
    if (sortKey === th.dataset.k) sortAsc = !sortAsc;
    else { sortKey = th.dataset.k; sortAsc = ["ssid", "mac", "vendor", "auth", "first", "file"].includes(sortKey); }
    renderTable();
  });
  $("#tbl tbody").addEventListener("click", e => {
    const tr = e.target.closest("tr"); if (!tr) return;
    const m = markerByMac.get(tr.dataset.mac);
    if (!m) return toast("NO GPS FIX FOR THIS NETWORK");
    document.getElementById("map").scrollIntoView({ behavior: "smooth", block: "center" });
    if ($("#tCluster").checked) cluster.zoomToShowLayer(m, () => m.openPopup());
    else { map.flyTo(m.getLatLng(), 18); m.openPopup(); }
  });

  $("#vendorBars").addEventListener("click", e => {
    const b = e.target.closest(".bar"); if (!b || b.dataset.v === "unknown") return;
    $("#q").value = $("#q").value.trim().toLowerCase() === b.dataset.v.toLowerCase() ? "" : b.dataset.v;
    applyFilters(true);
  });

  $("#fileInput").addEventListener("change", e => { readFiles(e.target.files); e.target.value = ""; });
  $("#exportBtn").addEventListener("click", exportCSV);
  $("#clearBtn").addEventListener("click", () => {
    if (!confirm("Purge all loaded data from this view? (your CSV files on disk are untouched)")) return;
    files.clear(); localStorage.removeItem(STORE_KEY); rebuild(); toast("MEMORY WIPED");
  });
  $("#fileList").addEventListener("click", e => {
    const b = e.target.closest(".x"); if (!b) return;
    files.delete(b.dataset.name); persist(); rebuild();
  });

  // drag & drop anywhere
  const dz = $("#dropzone"); let dragDepth = 0;
  window.addEventListener("dragenter", e => { e.preventDefault(); dragDepth++; dz.classList.add("on"); });
  window.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; dz.classList.remove("on"); } });
  window.addEventListener("dragover", e => e.preventDefault());
  window.addEventListener("drop", e => { e.preventDefault(); dragDepth = 0; dz.classList.remove("on"); readFiles(e.dataTransfer.files); });

  // ---------------------------------------------------------------- boot
  (window.BUNDLED_CSVS || []).forEach(f => addFile(f.name, f.text, { bundled: true, silent: true }));
  try { (JSON.parse(localStorage.getItem(STORE_KEY) || "[]")).forEach(f => { if (!files.has(f.name)) addFile(f.name, f.text, { silent: true }); }); } catch {}
  rebuild();
})();
