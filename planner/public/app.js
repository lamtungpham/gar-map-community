// GarMap Web Planner 0.5.2 (mobile-first, MapLibre GL JS + OpenFreeMap + Google Maps parser + Watch Inbox)

const PRESET_START = { name: "Nhà Hát Lớn Hà Nội", lat: 21.0242, lon: 105.8576 };
const PRESET_END = { name: "Văn Miếu - Quốc Tử Giám", lat: 21.0277, lon: 105.8355 };
const SENDER_TOKEN_KEY = "garmap_sender_token";

const TURN_LABEL = {
  1: "Rẽ trái",
  2: "Rẽ phải",
  3: "Đi thẳng",
  4: "Đích",
  5: "Quay đầu",
};

let startPt = null;
let endPt = null;
let waypoints = [];
let lastWarnings = [];
let pendingConfirmRoles = new Set(); // blocks accidental send until user confirms mismatched/approx Google Maps point
let pickMode = null; // "start" | "end" | null
let currentCode = null;
let startMarker = null;
let endMarker = null;
let waypointMarkers = [];
let maneuverMarkers = [];
let senderToken = localStorage.getItem(SENDER_TOKEN_KEY) || "";
let isPaired = false;
let watchLabel = "";

const DEFAULT_MAP_STYLE = "https://tiles.openfreemap.org/styles/liberty";
const map = new maplibregl.Map({
  container: "map",
  style: DEFAULT_MAP_STYLE,
  center: [105.847, 21.0265],
  zoom: 14,
  attributionControl: true,
});
map.addControl(new maplibregl.NavigationControl(), "top-right");
let mapReady = false;
let vietmapStyleActive = false;
let vietmapFallbackDone = false;
let lastCorridorGeojson = null;
let lastManeuvers = null;
map.once("load", () => { mapReady = true; });
let lastGeojson = null;
let lastTraffic = null;
let routePreviewRevision = 0;

function fallbackToOpenFreeMap() {
  if (vietmapFallbackDone) return;
  vietmapFallbackDone = true;
  vietmapStyleActive = false;
  map.setStyle(DEFAULT_MAP_STYLE);
}

map.on("error", (ev) => {
  if (!vietmapStyleActive || vietmapFallbackDone) return;
  const status = ev?.error?.status || ev?.status || 0;
  const url = String(ev?.error?.url || ev?.sourceId || "");
  if (
    [401, 403, 423, 429].includes(status) ||
    /vietmap\.vn/i.test(url) ||
    /401|403|423|429/.test(String(ev?.error?.message || ""))
  ) {
    fallbackToOpenFreeMap();
  }
});

map.on("style.load", () => {
  if (lastGeojson) {
    renderRouteOnMap(lastGeojson, lastCorridorGeojson, lastManeuvers, lastTraffic);
  }
});

(async function initDynamicWebMapStyle() {
  try {
    const res = await fetch("/api/map/web-style", { cache: "no-store" });
    if (!res.ok) return;
    const cfg = await res.json();
    if (cfg && cfg.provider === "vietmap-tilemap" && cfg.styleUrl) {
      vietmapStyleActive = true;
      map.setStyle(cfg.styleUrl);
    }
  } catch {
    // Keep OpenFreeMap default silently
  }
})();

// Core planner DOM
const startInput = document.getElementById("startInput");
const endInput = document.getElementById("endInput");
const startSug = document.getElementById("startSug");
const endSug = document.getElementById("endSug");
const waypointsBox = document.getElementById("waypointsBox");
const pickStartBtn = document.getElementById("pickStartBtn");
const pickEndBtn = document.getElementById("pickEndBtn");
const sendInboxBtn = document.getElementById("sendInboxBtn");
const promptPairBtn = document.getElementById("promptPairBtn");
const fallbackCodeDetails = document.getElementById("fallbackCodeDetails");
const routeBtn = document.getElementById("routeBtn");
const previewRouteBtn = document.getElementById("previewRouteBtn");
const trafficOptions = document.getElementById("trafficOptions");
const trafficSummary = document.getElementById("trafficSummary");
const trafficList = document.getElementById("trafficList");

const TRAFFIC_LABELS = {
  1: "Camera tốc độ", 2: "Camera đèn đỏ", 3: "Giới hạn tốc độ",
  4: "Giao cắt đường sắt", 5: "Trạm thu phí", 6: "Khu dân cư", 7: "Cấm vượt",
};

let vehicleSource = localStorage.getItem("garMapVehicle") ? "saved" : "fallback";
const vehicle = document.getElementById("vehicleMode");
vehicle.value = localStorage.getItem("garMapVehicle") || "motorcycle";
if (!vehicle.value) vehicle.value = "motorcycle";
function updateVehicleOptions() {
  document.querySelectorAll("#trafficOptions input").forEach(input => {
    input.disabled = vehicle.value === "pedestrian" && input.value !== "4";
  });
}
updateVehicleOptions();
vehicle.addEventListener("change", () => {
  vehicleSource = "web";
  document.getElementById("vehicleSource").textContent = "Bạn vừa chọn";
  localStorage.setItem("garMapVehicle", vehicle.value);
  updateVehicleOptions();
  invalidatePreview();
  setStatus("Đã đổi phương tiện. Xem trước và gửi lại để thay tuyến trên đồng hồ.");
});

function alertMask() {
  return Array.from(trafficOptions.querySelectorAll("input:checked"))
    .reduce((mask, input) => mask | (1 << (Number(input.value) - 1)), 0);
}

const presetBtn = document.getElementById("presetBtn");
const statusMsg = document.getElementById("statusMsg");
const mapHint = document.getElementById("mapHint");
const resultSection = document.getElementById("resultSection");
const codeCard = document.getElementById("codeCard");
const routeCodeEl = document.getElementById("routeCode");
const copyCodeBtn = document.getElementById("copyCodeBtn");
const deleteBtn = document.getElementById("deleteBtn");

// Pairing & Inbox DOM
const pairBadge = document.getElementById("pairBadge");
const pairUnpairedArea = document.getElementById("pairUnpairedArea");
const pairCodeInput = document.getElementById("pairCodeInput");
const claimPairBtn = document.getElementById("claimPairBtn");
const pairTokenReveal = document.getElementById("pairTokenReveal");
const revealedToken = document.getElementById("revealedToken");
const copyTokenBtn = document.getElementById("copyTokenBtn");
const hideTokenBtn = document.getElementById("hideTokenBtn");
const pairPairedArea = document.getElementById("pairPairedArea");
const watchLabelText = document.getElementById("watchLabelText");
const renameWatchBtn = document.getElementById("renameWatchBtn");
const watchLabelForm = document.getElementById("watchLabelForm");
const watchLabelInput = document.getElementById("watchLabelInput");
const saveWatchLabelBtn = document.getElementById("saveWatchLabelBtn");
const cancelWatchLabelBtn = document.getElementById("cancelWatchLabelBtn");
const inboxSummaryText = document.getElementById("inboxSummaryText");
const refreshInboxBtn = document.getElementById("refreshInboxBtn");
const clearInboxBtn = document.getElementById("clearInboxBtn");
const rotateTokenBtn = document.getElementById("rotateTokenBtn");
const unpairBtn = document.getElementById("unpairBtn");
const pairStatus = document.getElementById("pairStatus");

// Google Maps link DOM
const gmapsInput = document.getElementById("gmapsInput");
const parseGmapsBtn = document.getElementById("parseGmapsBtn");
const gmapsWarnings = document.getElementById("gmapsWarnings");
const gmapsPoints = document.getElementById("gmapsPoints");

function setStatus(msg, isErr = false) {
  statusMsg.textContent = msg;
  statusMsg.classList.toggle("err", isErr);
}

function setPairStatus(msg, isErr = false) {
  pairStatus.textContent = msg;
  pairStatus.classList.toggle("err", isErr);
}

function updateSendButtonsGate() {
  const blocked = pendingConfirmRoles.size > 0;
  sendInboxBtn.disabled = blocked;
  routeBtn.disabled = blocked;
  previewRouteBtn.disabled = blocked;
  if (blocked) {
    sendInboxBtn.title = "Hãy xác nhận điểm gần đúng/mơ hồ trước khi gửi";
    routeBtn.title = "Hãy xác nhận điểm gần đúng/mơ hồ trước khi tạo mã";
  } else {
    sendInboxBtn.title = "";
    routeBtn.title = "";
  }
}

function clearConfirmRole(roleKey) {
  pendingConfirmRoles.delete(roleKey);
  updateSendButtonsGate();
}

function parseCoords(text) {
  const m = String(text || "").trim().match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85 || Math.abs(lon) > 180) return null;
  return { name: `${lat.toFixed(5)}, ${lon.toFixed(5)}`, lat, lon };
}

function renderWaypointsUi() {
  for (const mk of waypointMarkers) mk.remove();
  waypointMarkers = [];

  if (waypoints.length === 0) {
    waypointsBox.classList.add("hidden");
    waypointsBox.innerHTML = "";
    return;
  }

  waypointsBox.classList.remove("hidden");
  waypointsBox.innerHTML = "";
  waypoints.forEach((wp, idx) => {
    const row = document.createElement("div");
    row.className = "wp-item";
    const span = document.createElement("span");
    const located = Number.isFinite(wp.lat) && Number.isFinite(wp.lon);
    span.textContent = `Điểm dừng ${idx + 1}: ${wp.originalLabel || wp.label || wp.name ||
      (located ? `${wp.lat.toFixed(4)}, ${wp.lon.toFixed(4)}` : "Chưa xác định")}`;
    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "mini-btn danger";
    rm.textContent = "Bỏ";
    rm.addEventListener("click", () => {
      waypoints.splice(idx, 1);
      document.getElementById(`gmaps-${wp.roleKey}`)?.remove();
      clearConfirmRole(wp.roleKey);
      invalidatePreview();
      renderWaypointsUi();
    });
    row.appendChild(span);
    row.appendChild(rm);
    waypointsBox.appendChild(row);

    const el = document.createElement("div");
    el.style.cssText =
      "width:14px;height:14px;border-radius:50%;background:#f59e0b;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,0.3);";
    waypointMarkers.push(new maplibregl.Marker({ element: el }).setLngLat([wp.lon, wp.lat]).addTo(map));
  });
}

const originSourceLabels = {
  data_coord: "Tọa độ trong liên kết",
  url_coord: "Tọa độ trong liên kết",
  current_location: "Vị trí hiện tại từ phím tắt",
  photon_exact: "Địa chỉ tra cứu qua Photon",
  photon_approx: "Địa chỉ tra cứu qua Photon",
  missing_origin: "Chọn điểm đi trên bản đồ",
  map: "Bạn chọn trên bản đồ",
  manual: "Bạn chọn điểm đi",
};
let originPreview = null;

function invalidatePreview() {
  routePreviewRevision++;
  currentCode = null;
  codeCard.classList.add("hidden");
  clearLayers();
  resultSection.classList.add("hidden");
}

function setPoint(which, pt, confirmed = false) {
  if (confirmed) invalidatePreview();
  if (which === "start") {
    startPt = pt;
    startInput.value = pt.name || pt.label || `${pt.lat.toFixed(5)}, ${pt.lon.toFixed(5)}`;
    startSug.innerHTML = "";
    if (!startMarker) {
      startMarker = new maplibregl.Marker({ color: "#16a34a" }).setLngLat([pt.lon, pt.lat]).addTo(map);
    } else {
      startMarker.setLngLat([pt.lon, pt.lat]);
    }
    if (confirmed) {
      if (originPreview) {
        const point = { ...pt, originalLabel: originPreview.originalLabel,
          resolvedLabel: pt.name || pt.label, source: pt.source || "manual" };
        document.getElementById("gmapsStartCard")?.replaceWith(
          renderCompareCard({ roleKey: "start", roleLabel: "Điểm đi", point })
        );
      }
      clearConfirmRole("start");
    }
  } else {
    endPt = pt;
    endInput.value = pt.name || pt.label || `${pt.lat.toFixed(5)}, ${pt.lon.toFixed(5)}`;
    endSug.innerHTML = "";
    if (!endMarker) {
      endMarker = new maplibregl.Marker({ color: "#dc2626" }).setLngLat([pt.lon, pt.lat]).addTo(map);
    } else {
      endMarker.setLngLat([pt.lon, pt.lat]);
    }
    if (confirmed) clearConfirmRole("end");
  }
}

function setPickMode(mode) {
  pickMode = pickMode === mode ? null : mode;
  pickStartBtn.classList.toggle("active", pickMode === "start");
  pickEndBtn.classList.toggle("active", pickMode === "end");
  mapHint.classList.toggle("hidden", !pickMode);
  if (pickMode) {
    mapHint.textContent = pickMode === "start" ? "Chạm bản đồ chọn điểm bắt đầu" : "Chạm bản đồ chọn điểm đến";
  }
}

pickStartBtn.addEventListener("click", () => setPickMode("start"));
pickEndBtn.addEventListener("click", () => setPickMode("end"));

map.on("click", (e) => {
  if (!pickMode) return;
  const { lat, lng } = e.lngLat;
  setPoint(pickMode, { name: `${lat.toFixed(5)}, ${lng.toFixed(5)}`, lat, lon: lng, source: "map" }, true);
  setStatus(`Đã đặt ${pickMode === "start" ? "điểm bắt đầu" : "điểm đến"} bằng chạm bản đồ.`);
  setPickMode(null);
});

let searchTimer = null;
function attachSearch(inputEl, sugEl, which) {
  inputEl.addEventListener("input", () => {
    invalidatePreview();
    if (which === "start") { startPt = null; startMarker?.remove(); startMarker = null; }
    else { endPt = null; endMarker?.remove(); endMarker = null; }
    pendingConfirmRoles.add(which);
    updateSendButtonsGate();
    clearTimeout(searchTimer);
    sugEl.innerHTML = "";
    const val = inputEl.value.trim();
    const coords = parseCoords(val);
    if (coords) {
      setPoint(which, coords, true);
      return;
    }
    clearTimeout(searchTimer);
    if (val.length < 2) {
      sugEl.innerHTML = "";
      return;
    }
    searchTimer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/geocode?q=${encodeURIComponent(val)}`);
        if (!res.ok) return;
        const data = await res.json();
        if (inputEl.value.trim() !== val) return;
        sugEl.innerHTML = "";
        for (const r of data.results || []) {
          const li = document.createElement("li");
          li.textContent = r.label;
          li.addEventListener("click", () => setPoint(which, r, true));
          sugEl.appendChild(li);
        }
      } catch {
        // ignore search errors silently
      }
    }, 300);
  });
}

attachSearch(startInput, startSug, "start");
attachSearch(endInput, endSug, "end");

function clearLayers() {
  for (const mk of maneuverMarkers) mk.remove();
  maneuverMarkers = [];
  lastTraffic = null;
  if (map.getLayer("garmap-traffic")) map.removeLayer("garmap-traffic");
  if (map.getSource("garmap-traffic")) map.removeSource("garmap-traffic");
  if (map.getLayer("garmap-route")) map.removeLayer("garmap-route");
  if (map.getLayer("garmap-route-casing")) map.removeLayer("garmap-route-casing");
  if (map.getLayer("garmap-corridor")) map.removeLayer("garmap-corridor");
  if (map.getSource("garmap-route")) map.removeSource("garmap-route");
  if (map.getSource("garmap-corridor")) map.removeSource("garmap-corridor");
}

function renderRouteOnMap(geojson, corridorGeojson, maneuvers, alerts) {
  clearLayers();

  if (corridorGeojson && Array.isArray(corridorGeojson.features) && corridorGeojson.features.length > 0) {
    map.addSource("garmap-corridor", { type: "geojson", data: corridorGeojson });
    map.addLayer({
      id: "garmap-corridor",
      type: "line",
      source: "garmap-corridor",
      paint: {
        "line-color": "#64748b",
        "line-width": ["match", ["get", "cls"], 3, 2.5, 2, 1.8, 1.2],
        "line-opacity": 0.75,
      },
    });
  }

  map.addSource("garmap-route", { type: "geojson", data: geojson });
  map.addLayer({
    id: "garmap-route-casing",
    type: "line",
    source: "garmap-route",
    paint: { "line-color": "#0f172a", "line-width": 7 },
    layout: { "line-cap": "round", "line-join": "round" },
  });
  map.addLayer({
    id: "garmap-route",
    type: "line",
    source: "garmap-route",
    paint: { "line-color": "#0284c7", "line-width": 4.5 },
    layout: { "line-cap": "round", "line-join": "round" },
  });

  for (let i = 0; i < (maneuvers || []).length; i++) {
    const m = maneuvers[i];
    const el = document.createElement("div");
    el.style.cssText =
      "width:16px;height:16px;border-radius:50%;background:#ef4444;color:#fff;font-size:10px;font-weight:700;display:flex;align-items:center;justify-content:center;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,0.3);";
    el.textContent = String(i + 1);
    const mk = new maplibregl.Marker({ element: el }).setLngLat([m.lon, m.lat]).addTo(map);
    maneuverMarkers.push(mk);
  }

  lastTraffic = alerts;
  renderTraffic();
  lastCorridorGeojson = corridorGeojson;
  lastManeuvers = maneuvers;
  lastGeojson = geojson;
  const coords = geojson.geometry.coordinates;
  const bounds = coords.reduce(
    (b, c) => b.extend(c),
    new maplibregl.LngLatBounds(coords[0], coords[0])
  );
  map.fitBounds(bounds, { padding: 48, duration: 500 });
}

function renderTraffic() {
  const mask = alertMask();
  const visible = (lastTraffic?.items || []).filter((item) => mask & (1 << (item.type - 1)));
  trafficList.replaceChildren();

  const date = lastTraffic?.updatedAt ? new Date(lastTraffic.updatedAt).toLocaleDateString("vi-VN") : "";
  const cap = lastTraffic?.truncated ? " · Đã giới hạn số điểm gửi" : "";
  trafficSummary.textContent = `OpenStreetMap · ${visible.length} cảnh báo hiển thị${date ? ` · Bản trích xuất ${date}` : ""}${cap}`;
  for (const item of visible) {
    const row = document.createElement("li");
    const distance = item.distanceM >= 1000 ? `${(item.distanceM / 1000).toFixed(1)} km` : `${item.distanceM} m`;
    const limit = item.limit ? ` · ${item.limit} km/h` : "";
    const kind = item.confidence >= 2 ? "Có quan hệ theo chiều" : "Khớp theo vị trí";
    const source = document.createElement("a");
    source.href = `https://www.openstreetmap.org/${item.osmType}/${item.osmId}`;
    source.textContent = "OSM";
    row.append(`${distance} · ${TRAFFIC_LABELS[item.type]}${limit} · ${kind} · `, source);
    trafficList.appendChild(row);
  }

  const data = {
    type: "FeatureCollection",
    features: visible.map((item) => ({
      type: "Feature", properties: { type: item.type },
      geometry: { type: "Point", coordinates: [item.lon, item.lat] },
    })),
  };
  const source = map.getSource("garmap-traffic");
  if (source) {
    source.setData(data);
  } else if (visible.length) {
    map.addSource("garmap-traffic", { type: "geojson", data, attribution: "© OpenStreetMap contributors" });
    map.addLayer({
      id: "garmap-traffic",
      source: "garmap-traffic",
      type: "circle",
      paint: {
        "circle-radius": 6,
        "circle-color": ["match", ["get", "type"], 1, "#b91c1c", 2, "#9f1239", 3, "#1d4ed8", "#a16207"],
        "circle-stroke-width": 2,
        "circle-stroke-color": "#fff",
      },
    });
  }
}

function showRoutePreview(preview) {
  document.getElementById("statDist").textContent = `${(preview.totalDistM / 1000).toFixed(2)} km`;
  document.getElementById("statDur").textContent = `${Math.max(1, Math.round(preview.durationSec / 60))} phút`;
  document.getElementById("statMan").textContent = `${preview.maneuverCount}`;
  document.getElementById("statRouteBytes").textContent = "Xem trước";
  document.getElementById("statStreetBytes").textContent = "—";
  document.getElementById("statChunks").textContent = "—";
  renderManeuverList(preview.maneuvers);
  codeCard.classList.add("hidden");
  resultSection.classList.remove("hidden");

  const revision = routePreviewRevision;
  const draw = () => {
    if (revision === routePreviewRevision) renderRouteOnMap(preview.geojson, null, preview.maneuvers, preview.alerts);
  };
  if (mapReady) draw();
  else map.once("load", draw);
}

trafficOptions.addEventListener("change", () => {
  if (lastTraffic) renderTraffic();
});

previewRouteBtn.addEventListener("click", async () => {
  const start = parseCoords(startInput.value) || startPt;
  const end = parseCoords(endInput.value) || endPt;
  if (!start || !end) {
    setStatus("Hãy chọn đủ điểm bắt đầu và điểm đến.", true);
    return;
  }
  const revision = ++routePreviewRevision;
  previewRouteBtn.disabled = true;
  setStatus("Đang tính tuyến xem trước…");
  try {
    const res = await fetch("/api/routes/preview", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ start, end, waypoints, vehicleMode: vehicle.value, alertMask: alertMask() }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || data.error);
    if (revision !== routePreviewRevision) return;
    showRoutePreview(data);
    setStatus("Đã xem trước tuyến. Bạn có thể chọn loại cảnh báo trước khi gửi.");
  } catch (err) {
    setStatus(`Lỗi: ${err.message}`, true);
  } finally {
    updateSendButtonsGate();
  }
});

function renderManeuverList(maneuvers) {
  const list = document.getElementById("maneuverList");
  list.innerHTML = "";
  (maneuvers || []).forEach((mv, idx) => {
    const li = document.createElement("li");
    const strong = document.createElement("strong");
    strong.textContent = TURN_LABEL[mv.turnType] || "Đi thẳng";
    li.appendChild(strong);
    li.appendChild(document.createTextNode(` → ${mv.streetName || "Không có tên từ nguồn OSM"}`));
    const meta = document.createElement("div");
    meta.className = "m-meta";
    meta.textContent = `#${idx + 1} · Tích lũy ${mv.cumDistM} m · Tới điểm kế ${mv.nextDistM} m · Hướng ra ${mv.exitBearingDeg}°`;
    li.appendChild(meta);
    list.appendChild(li);
  });
}

window.addEventListener("resize", () => {
  map.resize();
  if (lastGeojson) {
    const coords = lastGeojson.geometry.coordinates;
    const bounds = coords.reduce(
      (b, c) => b.extend(c),
      new maplibregl.LngLatBounds(coords[0], coords[0])
    );
    map.fitBounds(bounds, { padding: 36, duration: 0 });
  }
});

// ============================================================================
// Pairing & Inbox state (never display stored raw khóa gửi after initial reveal)
// ============================================================================

function updatePairUi(paired, inbox = null, label = "") {
  isPaired = paired;
  if (label) {
    watchLabel = label;
  } else if (!paired) {
    watchLabel = "";
  }
  const displayLabel = watchLabel || "FR255";

  pairBadge.textContent = paired ? `Đã ghép · ${displayLabel}` : "Chưa ghép";
  pairBadge.classList.toggle("ok", paired);
  pairUnpairedArea.classList.toggle("hidden", paired);
  pairPairedArea.classList.toggle("hidden", !paired);
  sendInboxBtn.classList.toggle("hidden", !paired);
  promptPairBtn.classList.toggle("hidden", paired);
  fallbackCodeDetails.open = !paired;
  fallbackCodeDetails.hidden = paired;
  clearInboxBtn.disabled = !inbox || inbox.expired || inbox.acked;

  if (paired) {
    watchLabelText.textContent = displayLabel;
    sendInboxBtn.textContent = `Gửi tới ${displayLabel}`;
  } else {
    watchLabelForm.classList.add("hidden");
    sendInboxBtn.textContent = "Gửi tới đồng hồ";
    inboxSummaryText.textContent = "Hộp thư trống.";
    return;
  }

  if (!inbox || inbox.expired) {
    inboxSummaryText.textContent = "Hộp thư trống (chưa có tuyến chờ đồng hồ nhận).";
  } else {
    const km = (Number(inbox.totalDistM || 0) / 1000).toFixed(2);
    const min = Math.max(1, Math.round(Number(inbox.durationSec || 0) / 60));
    const state = inbox.acked
      ? "Đồng hồ đã nhận · Không còn tuyến chờ"
      : "Đã vào hộp thư · Mở GarMap trên đồng hồ để nhận";
    const dest = inbox.destinationLabel ? inbox.destinationLabel.slice(0, 8) + "…" : "Điểm đến đã chọn";
    const time = t => new Date(t * 1000).toLocaleString("vi-VN");
    const mode = {motorcycle:"Xe máy",auto:"Ô tô",pedestrian:"Đi bộ"}[inbox.vehicleMode] || "";
    const source = {web:"Web",shortcut:"Phím tắt"}[inbox.source] || "Tuyến cũ";
    inboxSummaryText.textContent = "";
    const strong = document.createElement("strong");
    strong.textContent = inbox.acked ? "Lần nhận gần nhất" : "Tuyến mới";
    inboxSummaryText.appendChild(strong);
    inboxSummaryText.appendChild(document.createTextNode(` · ${state}`));
    inboxSummaryText.appendChild(document.createElement("br"));
    inboxSummaryText.appendChild(document.createTextNode(`${source} · ${mode} · ${dest} · ${km} km · ~${min} phút · Gửi ${time(inbox.createdAt)}${inbox.ackedAt ? " · Nhận "+time(inbox.ackedAt) : ""}`));
  }
}

function showTokenOnce(token) {
  senderToken = token;
  localStorage.setItem(SENDER_TOKEN_KEY, token);
  revealedToken.textContent = token;
  pairTokenReveal.classList.remove("hidden");
}

function hideTokenReveal() {
  revealedToken.textContent = "";
  pairTokenReveal.classList.add("hidden");
}

async function refreshInboxStatus() {
  const requestedWith = senderToken;
  if (!senderToken) {
    updatePairUi(false);
    return;
  }
  try {
    const res = await fetch("/api/inbox/status", {
      headers: { Authorization: `Bearer ${senderToken}` },
    });
    if (requestedWith !== senderToken) return;
    if (res.status === 401) {
      senderToken = "";
      localStorage.removeItem(SENDER_TOKEN_KEY);
      hideTokenReveal();
      updatePairUi(false);
      setPairStatus("Khóa gửi cũ đã bị thu hồi hoặc hủy ghép nối.", true);
      return;
    }
    const data = await res.json();
    if (!res.ok) throw new Error("Máy chủ chưa phản hồi. Thử lại.");
    updatePairUi(Boolean(data.paired), data.inbox || null, data.watchLabel || "");
    return data.inbox;
  } catch (err) {
    setPairStatus(`Không kiểm tra được hộp thư: ${err.message}`, true);
  }
}

promptPairBtn.addEventListener("click", () => {
  pairCodeInput.scrollIntoView({ behavior: "smooth", block: "center" });
  pairCodeInput.focus();
});

renameWatchBtn.addEventListener("click", () => {
  watchLabelInput.value = watchLabel || "";
  watchLabelForm.classList.remove("hidden");
  watchLabelInput.focus();
});

cancelWatchLabelBtn.addEventListener("click", () => {
  watchLabelForm.classList.add("hidden");
});

saveWatchLabelBtn.addEventListener("click", async () => {
  if (!senderToken) return;
  const nextLabel = watchLabelInput.value.trim();
  if (!nextLabel || nextLabel.length > 32) {
    setPairStatus("Tên hiển thị phải từ 1 đến 32 ký tự.", true);
    return;
  }
  saveWatchLabelBtn.disabled = true;
  try {
    const res = await fetch("/api/pair/label", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${senderToken}`,
      },
      body: JSON.stringify({ label: nextLabel }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || "Không đổi tên được.");
    watchLabelForm.classList.add("hidden");
    await refreshInboxStatus();
    setPairStatus(`Đã đổi tên hiển thị thành "${data.watchLabel}" (không phải mật khẩu).`);
  } catch (err) {
    setPairStatus(err.message, true);
  } finally {
    saveWatchLabelBtn.disabled = false;
  }
});

claimPairBtn.addEventListener("click", async () => {
  const pairCode = pairCodeInput.value.trim().toUpperCase();
  if (pairCode.length < 4) {
    setPairStatus("Nhập mã ghép nối 6 ký tự từ menu Ghép nối trên GarMap Community 0.4.1+ (khuyến nghị 0.4.2).", true);
    return;
  }
  claimPairBtn.disabled = true;
  setPairStatus("Đang ghép nối với đồng hồ...");
  try {
    const res = await fetch("/api/pair/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pairCode }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(
        data.message ||
          "Mã ghép nối sai hoặc đã hết hạn. Kiểm tra đồng hồ đã lên GarMap Community 0.4.1+, mở Giữ UP → Ghép nối → START."
      );
    }
    pairCodeInput.value = "";
    showTokenOnce(data.senderToken);
    updatePairUi(true, null, data.watchLabel || "");
    setPairStatus("Ghép nối thành công! Hãy sao chép khóa gửi phím tắt bên trên trước khi ẩn. Lần sau không cần mở Connect IQ.");
  } catch (err) {
    setPairStatus(err.message, true);
  } finally {
    claimPairBtn.disabled = false;
  }
});

copyTokenBtn.addEventListener("click", async () => {
  const val = revealedToken.textContent || "";
  if (!val) return;
  try {
    await navigator.clipboard.writeText(val);
    setPairStatus("Đã sao chép khóa gửi phím tắt vào bộ nhớ tạm.");
  } catch {
    setPairStatus("Hãy chọn và sao chép khóa gửi thủ công.");
  }
});

hideTokenBtn.addEventListener("click", () => {
  hideTokenReveal();
  setPairStatus("Đã ẩn khóa gửi khỏi màn hình.");
});

refreshInboxBtn.addEventListener("click", () => {
  setPairStatus("Đang làm mới hộp thư...");
  refreshInboxStatus();
});

clearInboxBtn.addEventListener("click", async () => {
  if (!senderToken) return;
  if (!confirm("Xóa tuyến chờ trên máy chủ? Tuyến trên đồng hồ và ghép nối vẫn giữ nguyên.")) return;
  const res = await fetch("/api/inbox/pending", {
    method: "DELETE",
    headers: { Authorization: `Bearer ${senderToken}` },
  });
  if (res.ok) {
    await refreshInboxStatus();
    setPairStatus("Đã xóa tuyến đang chờ trong hộp thư.");
  } else {
    setPairStatus("Không xóa được tuyến chờ.", true);
  }
});

rotateTokenBtn.addEventListener("click", async () => {
  if (!senderToken) return;
  if (!confirm("Đổi khóa gửi? Web này tự cập nhật. Dán khóa mới vào phím tắt iPhone. Khóa cũ hết hiệu lực, tuyến chờ và ghép nối vẫn còn.")) return;
  const res = await fetch("/api/pair/rotate-sender", {
    method: "POST",
    headers: { Authorization: `Bearer ${senderToken}` },
  });
  const data = await res.json();
  if (res.ok && data.senderToken) {
    showTokenOnce(data.senderToken);
    setPairStatus("Đã cấp khóa gửi mới. Hãy cập nhật lại phím tắt iPhone.");
  } else {
    setPairStatus(data.message || "Không cấp lại được khóa gửi.", true);
  }
});

unpairBtn.addEventListener("click", async () => {
  if (!senderToken) return;
  if (!confirm("Hủy ghép nối? Đồng hồ và phím tắt sẽ cần ghép nối lại.")) return;
  if (!confirm("Xác nhận ngắt cả web và phím tắt, xóa hộp thư?")) return;
  const res = await fetch("/api/pair/unpair", {
    method: "POST",
    headers: { Authorization: `Bearer ${senderToken}` },
  });
  if (res.ok) {
    senderToken = "";
    localStorage.removeItem(SENDER_TOKEN_KEY);
    hideTokenReveal();
    updatePairUi(false);
    setPairStatus("Đã hủy ghép nối và xóa hộp thư.");
  } else {
    setPairStatus("Không hủy ghép nối được.", true);
  }
});

// ============================================================================
// Google Maps link preview (shows originalLabel vs resolvedLabel + confirmation)
// ============================================================================

function renderCompareCard({ roleKey, roleLabel, point, onPickCandidate }) {
  const card = document.createElement("div");
  card.id = roleKey === "start" ? "gmapsStartCard" : `gmaps-${roleKey}`;
  card.className = "pt-compare-card" + (point.needsConfirmation ? " needs-confirm" : "");

  const head = document.createElement("div");
  head.className = "pt-role";
  head.appendChild(document.createTextNode(roleLabel));

  const badge = document.createElement("span");
  if (point.labelMismatch) {
    badge.className = "pt-badge-warn";
    badge.textContent = "Khác nhãn gốc · Cần chọn lại";
  } else if (point.approximate || point.ambiguous || point.unresolved) {
    badge.className = "pt-badge-warn";
    badge.textContent = "Gần đúng · Cần xác nhận";
  } else {
    badge.className = "pt-badge-ok";
    badge.textContent = point.source === "data_coord" || point.source === "url_coord" ? "Tọa độ gốc" : "Khớp";
  }
  if (roleKey === "start") badge.textContent = originSourceLabels[point.source] || badge.textContent;
  head.appendChild(badge);
  card.appendChild(head);

  const origLine = document.createElement("div");
  origLine.className = "pt-line";
  const origB = document.createElement("strong");
  origB.textContent = "Gốc Google Maps: ";
  origLine.appendChild(origB);
  origLine.appendChild(document.createTextNode(point.originalLabel || point.label || "—"));
  card.appendChild(origLine);

  const resLine = document.createElement("div");
  resLine.className = "pt-line";
  const resB = document.createElement("strong");
  resB.textContent = "GarMap dự kiến dùng: ";
  resLine.appendChild(resB);
  const coordTxt =
    typeof point.lat === "number" && typeof point.lon === "number"
      ? ` (${point.lat.toFixed(5)}, ${point.lon.toFixed(5)})`
      : "";
  resLine.appendChild(document.createTextNode((point.resolvedLabel || "Chưa xác định") + coordTxt));
  card.appendChild(resLine);

  if (point.needsConfirmation && Array.isArray(point.candidates) && point.candidates.length > 0) {
    const list = document.createElement("div");
    list.className = "cand-list";
    point.candidates.forEach((c) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cand-btn";
      const distTxt = typeof c.distFromContextM === "number" ? ` · ~${c.distFromContextM} m` : "";
      const tag = c.exactAddress ? " [Khớp số nhà]" : c.isPoiMismatch ? " [POI khác nhãn]" : "";
      btn.textContent = `${c.label}${distTxt}${tag}`;
      btn.addEventListener("click", () => {
        list.querySelectorAll(".cand-btn").forEach((el) => el.classList.remove("selected"));
        btn.classList.add("selected");
        badge.className = "pt-badge-ok";
        badge.textContent = "Đã chọn";
        card.classList.remove("needs-confirm");
        onPickCandidate(c);
        clearConfirmRole(roleKey);
      });
      list.appendChild(btn);
    });
    card.appendChild(list);
  }

  return card;
}

gmapsInput.addEventListener("input", () => {
  invalidatePreview();
  pendingConfirmRoles.add("start");
  updateSendButtonsGate();
});
parseGmapsBtn.addEventListener("click", async () => {
  const rawInput = gmapsInput.value.trim();
  const urlMatch = rawInput.match(/https?:\/\/\S+/);
  const rawUrl = urlMatch ? urlMatch[0] : rawInput;
  if (!rawUrl) {
    setStatus("Hãy dán liên kết Google Maps trước khi bấm Phân tích.", true);
    return;
  }
  const revisionAtParse = ++routePreviewRevision;
  pendingConfirmRoles.add("start");
  updateSendButtonsGate();
  parseGmapsBtn.disabled = true;
  gmapsWarnings.classList.add("hidden");
  gmapsWarnings.classList.remove("is-error");
  gmapsPoints.classList.add("hidden");
  setStatus("Đang phân tích liên kết Google Maps & tính lại tuyến...");
  try {
    const res = await fetch("/api/gmaps/parse", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: rawUrl, previewRoute: true, savedVehicleMode: localStorage.getItem("garMapVehicle") || undefined, alertMask: alertMask() }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || data.error || "Không phân tích được liên kết");

    if (revisionAtParse !== routePreviewRevision) return;
    vehicle.value = data.vehicleMode;
    vehicleSource = data.vehicleSource;
    document.getElementById("vehicleSource").textContent = data.vehicleNotice;
    updateVehicleOptions();
    pendingConfirmRoles.clear();
    originPreview = data.origin;
    clearLayers();
    resultSection.classList.add("hidden");
    lastWarnings = Array.isArray(data.warnings) ? data.warnings : [];
    if (lastWarnings.length > 0) {
      gmapsWarnings.innerHTML = "";
      for (const w of lastWarnings) {
        const p = document.createElement("p");
        p.textContent = w;
        gmapsWarnings.appendChild(p);
      }
      gmapsWarnings.classList.remove("hidden");
    }

    waypoints = (data.waypoints || []).map((wp, idx) => ({ ...wp, roleKey: `wp-${idx}` }));
    renderWaypointsUi();

    if (data.origin && typeof data.origin.lat === "number" && typeof data.origin.lon === "number") {
      setPoint("start", { name: data.origin.resolvedLabel || data.origin.label, lat: data.origin.lat, lon: data.origin.lon });
    } else {
      startPt = null;
      startInput.value = "";
      startSug.innerHTML = "";
      startMarker?.remove();
      startMarker = null;
      startInput.focus();
    }
    if (data.origin?.needsConfirmation) pendingConfirmRoles.add("start");

    if (data.destination && typeof data.destination.lat === "number" && typeof data.destination.lon === "number") {
      setPoint("end", { name: data.destination.originalLabel || data.destination.label, lat: data.destination.lat, lon: data.destination.lon });
      if (data.destination.needsConfirmation) pendingConfirmRoles.add("end");
    } else if (data.destination && data.destination.unresolved) {
      endPt = null;
      endInput.value = "";
      endMarker?.remove();
      endMarker = null;
      pendingConfirmRoles.add("end");
    }

    gmapsPoints.innerHTML = "";
    if (data.origin) {
      gmapsPoints.appendChild(
        renderCompareCard({
          roleKey: "start",
          roleLabel: "Điểm đi",
          point: data.origin,
          onPickCandidate: (c) => setPoint("start", { name: c.label, lat: c.lat, lon: c.lon }, true),
        })
      );
    }

    waypoints.forEach((wp, idx) => {
      if (wp.needsConfirmation) pendingConfirmRoles.add(wp.roleKey);
      gmapsPoints.appendChild(
        renderCompareCard({
          roleKey: wp.roleKey,
          roleLabel: `Điểm dừng ${idx + 1}`,
          point: wp,
          onPickCandidate: (c) => {
            Object.assign(wp, { lat: c.lat, lon: c.lon, label: c.label });
            invalidatePreview();
            renderWaypointsUi();
          },
        })
      );
    });

    if (data.destination) {
      gmapsPoints.appendChild(
        renderCompareCard({
          roleKey: "end",
          roleLabel: "Điểm đến",
          point: data.destination,
          onPickCandidate: (c) => setPoint("end", { name: c.label, lat: c.lat, lon: c.lon }, true),
        })
      );
    }
    gmapsPoints.classList.remove("hidden");
    updateSendButtonsGate();

    routePreviewRevision++;
    if (data.routePreview?.geojson) showRoutePreview(data.routePreview);

    if (data.missingOrigin) {
      setStatus("Hãy chọn điểm bắt đầu trên bản đồ để gửi tuyến.", true);
    } else if (pendingConfirmRoles.size > 0) {
      setStatus(
        "Chưa thể gửi ngay: có địa điểm gần đúng/mơ hồ hoặc khác nhãn gốc Google Maps. Hãy chọn đúng ứng viên hoặc chạm bản đồ để xác nhận.",
        true
      );
    } else {
      setStatus("Đã xem trước tuyến (chưa gửi). Kiểm tra điểm rồi bấm Gửi tới đồng hồ.");
    }
  } catch (err) {
    const msg = `Lỗi liên kết: ${err.message}`;
    gmapsWarnings.innerHTML = "";
    const p = document.createElement("p");
    p.textContent = msg;
    gmapsWarnings.appendChild(p);
    gmapsWarnings.classList.add("is-error");
    gmapsWarnings.classList.remove("hidden");
    setStatus(msg, true);
  } finally {
    parseGmapsBtn.disabled = false;
  }
});

// ============================================================================
// Send confirmed route to Watch Inbox OR create 6-char fallback code
// ============================================================================

sendInboxBtn.addEventListener("click", async () => {
  if (pendingConfirmRoles.size > 0) {
    setStatus("Hãy xác nhận các điểm gần đúng/khác nhãn trước khi gửi.", true);
    return;
  }
  if (!senderToken) {
    setStatus("Hãy ghép nối đồng hồ trước khi gửi vào hộp thư.", true);
    return;
  }
  const s = parseCoords(startInput.value) || startPt;
  const e = parseCoords(endInput.value) || endPt;
  if (!s || !e) {
    setStatus("Hãy chọn đủ điểm bắt đầu và điểm đến.", true);
    return;
  }
  const revision = ++routePreviewRevision;
  sendInboxBtn.disabled = true;
  setStatus("Đang đóng gói và gửi tuyến vào hộp thư đồng hồ...");
  try {
    const res = await fetch("/api/inbox/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${senderToken}`,
      },
      body: JSON.stringify({
        start: { lat: s.lat, lon: s.lon },
        end: { lat: e.lat, lon: e.lon },
        waypoints: waypoints.map((w) => ({ lat: w.lat, lon: w.lon })),
        startLabel: s.name || s.label || "",
        endLabel: e.name || e.label || "",
        expectedWatchLabel: watchLabel,
        vehicleSource,
        vehicleMode: vehicle.value,
        alertMask: alertMask(),
        warnings: lastWarnings,
        includePreview: true,
      }),
    });
    const data = await res.json();
    if (res.status === 401) {
      await refreshInboxStatus();
      throw new Error("Khóa gửi đã bị thu hồi — hãy ghép nối lại.");
    }
    if (!res.ok) throw new Error(data.message || data.error || "Gửi hộp thư thất bại");

    if (revision === routePreviewRevision && data.manifest && data.geojson) {
      const m = data.manifest;
      currentCode = null;
      codeCard.classList.add("hidden");
      document.getElementById("statDist").textContent = `${(m.totalDistM / 1000).toFixed(2)} km`;
      document.getElementById("statDur").textContent = `${Math.max(1, Math.round(m.durationSec / 60))} phút`;
      document.getElementById("statMan").textContent = `${m.maneuverCount}`;
      document.getElementById("statRouteBytes").textContent = `${m.routeBytes}`;
      document.getElementById("statStreetBytes").textContent = `${m.streetBytes}`;
      document.getElementById("statChunks").textContent = `${m.routeChunks} + ${m.streetChunks}`;
      renderManeuverList(data.maneuvers || []);
      resultSection.classList.remove("hidden");
      const draw = () => revision === routePreviewRevision && renderRouteOnMap(data.geojson, data.corridorGeojson, data.maneuvers || [], data.alerts);
      if (mapReady) draw();
      else map.once("load", draw);
    }

    await refreshInboxStatus();
    // Stop polling after receipt, replacement or two minutes.
    let retries = 12;
    const poll = async () => {
      if (!senderToken || !retries--) return;
      const current = await refreshInboxStatus();
      if (current?.version !== data.version) return;
      if (current.acked) {
        if (revision === routePreviewRevision) setStatus("Đồng hồ đã nhận tuyến.");
      } else setTimeout(poll, 10000);
    };
    setTimeout(poll, 5000);
    if (revision !== routePreviewRevision) {
      setStatus("Đã gửi lựa chọn trước. Hãy gửi lại nếu muốn dùng thay đổi mới.");
      return;
    }
    const targetName = data.watchLabel || watchLabel || "FR255";
    setStatus(
      `Đã vào hộp thư của ${targetName}.  ` +
      `Mở GarMap trên đồng hồ để tự nhận — không cần mở Connect IQ.`
    );
  } catch (err) {
    setStatus(`Lỗi: ${err.message}`, true);
  } finally {
    updateSendButtonsGate();
  }
});

async function createRoute() {
  if (pendingConfirmRoles.size > 0) {
    setStatus("Hãy xác nhận các điểm gần đúng/khác nhãn trước khi tạo mã tuyến.", true);
    return;
  }
  const s = parseCoords(startInput.value) || startPt;
  const e = parseCoords(endInput.value) || endPt;
  if (!s || !e) {
    setStatus("Hãy chọn đủ điểm bắt đầu và điểm đến.", true);
    return;
  }
  const revision = ++routePreviewRevision;
  routeBtn.disabled = true;
  setStatus("Đang lấy tuyến (Valhalla) & hành lang đường OSM (OpenFreeMap)...");
  try {
    const res = await fetch("/api/routes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        start: { lat: s.lat, lon: s.lon },
        end: { lat: e.lat, lon: e.lon },
        waypoints: waypoints.map((w) => ({ lat: w.lat, lon: w.lon })),
        startLabel: s.name || s.label || "",
        endLabel: e.name || e.label || "",
        vehicleSource,
        vehicleMode: vehicle.value,
        alertMask: alertMask(),
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || data.error || "Tạo tuyến thất bại");

    if (revision !== routePreviewRevision) return;
    currentCode = data.code;
    const m = data.manifest;
    routeCodeEl.textContent = data.code;
    codeCard.classList.remove("hidden");
    document.getElementById("statDist").textContent = `${(m.totalDistM / 1000).toFixed(2)} km`;
    document.getElementById("statDur").textContent = `${Math.max(1, Math.round(m.durationSec / 60))} phút`;
    document.getElementById("statMan").textContent = `${m.maneuverCount}`;
    document.getElementById("statRouteBytes").textContent = `${m.routeBytes}`;
    document.getElementById("statStreetBytes").textContent = `${m.streetBytes}`;
    document.getElementById("statChunks").textContent = `${m.routeChunks} + ${m.streetChunks}`;
    renderManeuverList(data.maneuvers);

    resultSection.classList.remove("hidden");
    const draw = () => revision === routePreviewRevision && renderRouteOnMap(data.geojson, data.corridorGeojson, data.maneuvers, data.alerts);
    if (mapReady) draw();
    else map.once("load", draw);

    setStatus(`Đã tạo mã tuyến ${data.code} (${m.streetSegs} đoạn đường OSM trong hành lang 125 m).`);
  } catch (err) {
    setStatus(`Lỗi: ${err.message}`, true);
  } finally {
    updateSendButtonsGate();
  }
}

routeBtn.addEventListener("click", createRoute);
presetBtn.addEventListener("click", () => {
  waypoints = [];
  originPreview = null;
  gmapsPoints.classList.add("hidden");
  gmapsWarnings.classList.add("hidden");
  lastWarnings = [];
  pendingConfirmRoles.clear();
  updateSendButtonsGate();
  renderWaypointsUi();
  setPoint("start", PRESET_START, true);
  setPoint("end", PRESET_END, true);
  setStatus("Đã điền tuyến mẫu. Hãy kiểm tra hai điểm trước khi gửi.");
});

copyCodeBtn.addEventListener("click", async () => {
  if (!currentCode) return;
  try {
    await navigator.clipboard.writeText(currentCode);
    setStatus(`Đã sao chép mã ${currentCode}.`);
  } catch {
    setStatus(`Mã tuyến: ${currentCode}`);
  }
});

deleteBtn.addEventListener("click", async () => {
  if (!currentCode) return;
  try {
    await fetch(`/api/routes/${currentCode}`, { method: "DELETE" });
    setStatus(`Đã xóa gói tuyến ${currentCode}.`);
    currentCode = null;
    codeCard.classList.add("hidden");
    clearLayers();
  } catch (err) {
    setStatus(`Lỗi xóa: ${err.message}`, true);
  }
});

// Initialize pairing status on load
refreshInboxStatus();
