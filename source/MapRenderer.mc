import Toybox.Graphics;
import Toybox.Lang;
import Toybox.Math;
import Toybox.System;
import Toybox.WatchUi;

//! Bản đồ track-up FR255. RGB mỗi kênh chỉ dùng 00, 55, AA, FF.
class MapRenderer {
    public static const SCREEN_SIZE = 260;
    public static const CENTER_X = 130;
    public static const RIDER_Y = 142;

    public static const ZOOM_DEFAULT_IDX = 2; // 250 m
    public static const MAX_POINTS_PER_FRAME = 1000;
    private static const MAX_VIS_SEGS = 320;
    private static const MAX_TRAFFIC_MARKERS = 6;
    private static const MAX_MAP_LABELS = 5;
    private static const VIS_STRIDE = 5; // [sx0, sy0, sx1, sy1, roadClass]

    // Bảng màu ARGB2222 tối ưu cho màn MIP FR255 thật (mỗi kênh chỉ dùng 00, 55, AA, FF).
    private var COL_LAND as Graphics.ColorType = 0xFFFFFF;
    private var COL_ROAD_CASE_MINOR as Graphics.ColorType = 0x555555;
    private var COL_ROAD_MINOR as Graphics.ColorType = 0xFFFFFF;
    private var COL_ROAD_CASE_SEC as Graphics.ColorType = 0xAA5500;
    private var COL_ROAD_SEC as Graphics.ColorType = 0xFFFF55;
    private var COL_ROAD_CASE_PRI as Graphics.ColorType = 0xAA5500;
    private var COL_ROAD_PRI as Graphics.ColorType = 0xFFAA00;

    private var COL_ROUTE_PAST as Graphics.ColorType = 0x55AAFF;
    private var COL_ROUTE_CASE as Graphics.ColorType = 0x000055;
    private var COL_ROUTE_CORE as Graphics.ColorType = 0x0055FF;
    private var COL_CHEVRON as Graphics.ColorType = 0xFFFFFF;

    private var COL_MAP_LABEL as Graphics.ColorType = 0x000000;
    private var COL_MAP_LABEL_HALO as Graphics.ColorType = 0xFFFFFF;
    private var COL_RIDER_RING as Graphics.ColorType = 0x000000;

    private var COL_TEXT as Graphics.ColorType = 0x000000;
    private var COL_HALO as Graphics.ColorType = 0xFFFFFF;
    private var COL_MUTED as Graphics.ColorType = 0x555555;
    private var COL_CARD_BG as Graphics.ColorType = 0xFFFFFF;
    private var COL_CARD_BORDER as Graphics.ColorType = 0x555555;

    private var COL_ALERT_PREP as Graphics.ColorType = 0x0055AA;
    private var COL_ALERT_NEAR as Graphics.ColorType = 0xAA5500;
    private var COL_ALERT_IMM as Graphics.ColorType = 0xAA0000;

    private static const COL_HUD_BG     = 0x000000;
    private static const COL_HUD_BORDER = 0xAAAAAA;
    private static const COL_HUD_TEXT   = 0xFFFFFF;
    private static const COL_HUD_MUTED  = 0xAAFFFF;
    private static const COL_HUD_DIST   = 0xFFFF00;
    private static const COL_SPEED_BLUE = 0x0055FF;
    private static const COL_SPEED_RED  = 0xAA0000;
    private static const COL_SIGN_RED   = 0xFF0000;
    private static const COL_POI_PURPLE = 0xAA00FF;

    private static const COL_PLAY_GREEN       = 0x00AA00;
    private static const COL_PAUSE_ORANGE     = 0xFF5500;

    // Bố cục HUD 12h / 9h / 3h / 6h trong màn tròn 260x260
    private static const TOP_PILL_Y = 6;
    private static const TRANSIENT_Y = 32;
    private static const BOTTOM_ARC_CY = 342;
    private static const BOTTOM_ARC_R = 168;
    private static const TURN_ROW_Y = 179;
    private static const STREET_LINE_Y = 209;
    private static const ETA_LINE_Y = 229;
    private static const MAX_STREET_W = 162;

    // Thoi gian hien tam thoi
    private static const ZOOM_TOAST_MS = 2500;
    private static const PLAY_ICON_MS = 2000;

    private var _route as RouteData;
    private var _gnss as GnssConfig;
    private var _tileLoader as TileLoader? = null;
    private var _tileXform as Graphics.AffineTransform? = null;
    private var _backendUrl as String = "https://garmap.example.com";
    private var _busySync as Boolean = false;
    private var _lastBasemapTag as String = "VEC";
    private var _viFont as Graphics.FontType;
    private var _mapFont as Graphics.FontType;
    private var _labelBmpRef as Graphics.BufferedBitmapReference? = null;
    private static const LABEL_BUF_W = 116;
    private static const LABEL_BUF_H = 24;
    private var _zoomRadii as Array<Number>;
    private var _zoomIdx as Number = ZOOM_DEFAULT_IDX;
    private var _showDebug as Boolean = false;

    private var _zoomToastUntilMs as Number = 0;
    private var _zoomToastDir as Number = 0;
    private var _lastZoomTapMs as Number = -1000;
    private var _noticeMsg as String = "";
    private var _noticeUntilMs as Number = 0;

    // Trang thai ung dung (SYNCING, DECODING, ERROR, NO_ROUTE, READY)
    public var appState as String = "READY";
    public var isInboxSync as Boolean = false;
    public var deferredVehicle as String = "";
    public var deferredInboxVer as Number = 0;
    public var rerouteStatus as String = "";
    public var statusMsg as String = "";
    public var syncLoaded as Number = 0;
    public var syncTotal as Number = 0;
    public var syncCode as String = "";

    // Mang cap phat san (tranh Array.add trong vong lap ve)
    private var _visSegs as Array<Number>;
    private var _labelBoxes as Array<Number>;
    private var _riderArrow as Array<[Numeric, Numeric]>;
    private var _arrowPoly as Array<[Numeric, Numeric]>;
    private var _playPoly as Array<[Numeric, Numeric]>;
    private var _routeScrPts as Array<Number>;
    private static const MAX_ROUTE_SCR = 128;

    public var lastPointsEval as Number = 0;
    public var lastRoadsDrawn as Number = 0;
    public var lastRenderMs as Number = 0;

    public function initialize(route as RouteData, gnss as GnssConfig) {
        _route = route;
        _gnss = gnss;
        _viFont = WatchUi.loadResource(Rez.Fonts.ViUiFont) as Graphics.FontType;
        _mapFont = WatchUi.loadResource(Rez.Fonts.ViMapFont) as Graphics.FontType;
        if (Graphics has :AffineTransform) {
            _tileXform = new Graphics.AffineTransform();
        }
        _rebuildLabelBuffer();
        _zoomRadii = [100, 150, 250, 400] as Array<Number>;

        _visSegs = new [MAX_VIS_SEGS * VIS_STRIDE] as Array<Number>;
        _labelBoxes = new [MAX_MAP_LABELS * 4] as Array<Number>;
        _routeScrPts = new [MAX_ROUTE_SCR * 2] as Array<Number>;

        // Mũi tên hướng đi xanh dương bên trong vòng tròn vị trí trắng.
        _riderArrow = [
            [CENTER_X, RIDER_Y - 9],
            [CENTER_X + 7, RIDER_Y + 6],
            [CENTER_X, RIDER_Y + 3],
            [CENTER_X - 7, RIDER_Y + 6]
        ] as Array<[Numeric, Numeric]>;

        _arrowPoly = [[0, 0], [0, 0], [0, 0]] as Array<[Numeric, Numeric]>;
        _playPoly = [[0, 0], [0, 0], [0, 0]] as Array<[Numeric, Numeric]>;
    }

    public var newRoute as Boolean = false;
    public var remainingOnly as Boolean = false;
    public var overview as Boolean = false;
    public var focusTurn as Boolean = false;
    public var manualZoom as Boolean = false;

    public function resetView() as Void {
        overview = false;
        remainingOnly = false;
        focusTurn = false;
        manualZoom = false;
    }

    private function _summary(dc as Graphics.Dc, sim as NavSimulator) as Void {
        if (dc has :setAntiAlias) {
            dc.setAntiAlias(true);
        }
        var pts = _route.routePts;
        var end = _route.routeVertexCount * 2 - 2;
        var remaining = remainingOnly && sim.hasGpsFix && !sim.isOffRoute && sim.currentSegIdx > 0;
        var start = remaining ? sim.currentSegIdx * 2 : 0;
        var xMin = pts[start]; var xMax = xMin;
        var yMin = pts[start+1]; var yMax = yMin;
        for (var i = start; i <= end; i += 2) {
            if (pts[i] < xMin) { xMin = pts[i]; }
            if (pts[i] > xMax) { xMax = pts[i]; }
            if (pts[i+1] < yMin) { yMin = pts[i+1]; }
            if (pts[i+1] > yMax) { yMax = pts[i+1]; }
        }
        var x = (xMin+xMax)/2.0f;
        var y = (yMin+yMax)/2.0f;
        var dx = (xMax-xMin).toFloat();
        var dy = (yMax-yMin).toFloat();
        var scale = 156.0f / (Math.sqrt(dx*dx+dy*dy).toFloat()+1);
        dc.setColor(COL_LAND, COL_LAND);
        dc.clear();
        dc.setColor(COL_ROAD_CASE_MINOR, Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(2);
        var roads = _route.roadSegs;
        for (var j = 0; j < roads.size() && j < 1000; j += 5) {
            if (roads[j+4] < 3) { continue; }
            dc.drawLine(130+(roads[j]-x)*scale,125-(roads[j+1]-y)*scale,
                130+(roads[j+2]-x)*scale,125-(roads[j+3]-y)*scale);
        }
        for (var k = 0; k < 2; k++) {
            dc.setPenWidth(k == 0 ? 8 : 5);
            dc.setColor(k == 0 ? COL_ROUTE_CASE : COL_ROUTE_CORE, Graphics.COLOR_TRANSPARENT);
            for (var a = start; a < end; a += 2) {
                dc.drawLine(130+(pts[a]-x)*scale,125-(pts[a+1]-y)*scale,
                    130+(pts[a+2]-x)*scale,125-(pts[a+3]-y)*scale);
            }
        }
        dc.setColor(COL_TEXT, Graphics.COLOR_TRANSPARENT);
        dc.fillCircle(130+(pts[start]-x)*scale,125-(pts[start+1]-y)*scale,10);
        for (var w = 0; w < _route.wpCount; w++) {
            if (remaining && _route.wpVisited[w]) { continue; }
            dc.fillCircle(130+(_route.wpX[w]-x)*scale,125-(_route.wpY[w]-y)*scale,5);
        }
        dc.setColor(0xFF0000, Graphics.COLOR_TRANSPARENT);
        dc.fillCircle(130+(pts[end]-x)*scale,125-(pts[end+1]-y)*scale,7);
        dc.setColor(COL_CARD_BG, Graphics.COLOR_TRANSPARENT);
        dc.fillRectangle(0,0,260,39);
        dc.fillRectangle(0,211,260,49);
        dc.setColor(COL_TEXT, Graphics.COLOR_TRANSPARENT);
        dc.drawText(130,15,_viFont,"Bắc  " + _route.vehicleLabel(),Graphics.TEXT_JUSTIFY_CENTER);
        var mins = remaining ? sim.etaMin : (_route.durationSec+59)/60;
        dc.drawText(130,211,_viFont,_formatDistComma(remaining ? sim.remDistM : _route.totalDistM)+"  "+mins+" phút",Graphics.TEXT_JUSTIFY_CENTER);
        dc.drawText(130,231,_viFont,"BACK: Về / Giữ: Thoát",Graphics.TEXT_JUSTIFY_CENTER);
        lastPointsEval = pts.size()/2 + (_route.roadSegCount < 200 ? _route.roadSegCount : 200)*2;
    }

    public var dark as Boolean = false;

    public function applyTheme(useDark as Boolean) as Void {
        dark = useDark;
        if (dark) {
            COL_LAND = 0x000055;
            COL_ROAD_CASE_MINOR = 0x000000;
            COL_ROAD_MINOR = 0x5555AA;
            COL_ROAD_CASE_SEC = 0x0055AA;
            COL_ROAD_SEC = 0x55AAFF;
            COL_ROAD_CASE_PRI = 0xAA5500;
            COL_ROAD_PRI = 0xFFAA00;
            COL_ROUTE_CASE = 0x000000;
            COL_ROUTE_CORE = 0x00FFFF;
            COL_ROUTE_PAST = 0x55AAAA;
            COL_CHEVRON = 0x000000;
            COL_MAP_LABEL = 0xFFFFFF;
            COL_MAP_LABEL_HALO = 0x000055;
            COL_RIDER_RING = 0x000000;
            COL_TEXT = 0xFFFFFF;
            COL_HALO = 0x000000;
            COL_MUTED = 0xAAFFFF;
            COL_CARD_BG = 0x000000;
            COL_CARD_BORDER = 0xAAAAAA;
            COL_ALERT_PREP = 0x00AAFF;
            COL_ALERT_NEAR = 0xFFAA00;
            COL_ALERT_IMM = 0xFF5555;
        } else {
            COL_LAND = 0xFFFFFF;
            COL_ROAD_CASE_MINOR = 0x555555;
            COL_ROAD_MINOR = 0xFFFFFF;
            COL_ROAD_CASE_SEC = 0xAA5500;
            COL_ROAD_SEC = 0xFFFF55;
            COL_ROAD_CASE_PRI = 0xAA5500;
            COL_ROAD_PRI = 0xFFAA00;
            COL_ROUTE_CASE = 0x000055;
            COL_ROUTE_CORE = 0x0055FF;
            COL_ROUTE_PAST = 0x55AAFF;
            COL_CHEVRON = 0xFFFFFF;
            COL_MAP_LABEL = 0x000000;
            COL_MAP_LABEL_HALO = 0xFFFFFF;
            COL_RIDER_RING = 0x000000;
            COL_TEXT = 0x000000;
            COL_HALO = 0xFFFFFF;
            COL_MUTED = 0x555555;
            COL_CARD_BG = 0xFFFFFF;
            COL_CARD_BORDER = 0x555555;
            COL_ALERT_PREP = 0x0055AA;
            COL_ALERT_NEAR = 0xAA5500;
            COL_ALERT_IMM = 0xAA0000;
        }
        _rebuildLabelBuffer();
    }

    private function _rebuildLabelBuffer() as Void {
        if (!(Graphics has :createBufferedBitmap) || !(dcHasDrawBitmap2Static())) {
            _labelBmpRef = null;
            return;
        }
        try {
            _labelBmpRef = Graphics.createBufferedBitmap({
                :width => LABEL_BUF_W,
                :height => LABEL_BUF_H,
                :alphaBlending => Graphics.ALPHA_BLENDING_PARTIAL
            });
        } catch (ex) {
            _labelBmpRef = null;
        }
    }

    private function dcHasDrawBitmap2Static() as Boolean {
        return (Graphics has :AffineTransform);
    }

    public static function normalizeLabelAngle(theta as Float) as Float {
        var halfPi = 1.5707963f;
        var pi = 3.1415926f;
        var a = theta;
        while (a > halfPi) { a -= pi; }
        while (a <= -halfPi) { a += pi; }
        return a;
    }

    public function zoomIn() as Boolean {
        var now = System.getTimer();
        var prev = _zoomIdx;
        var wasOverview = overview;
        overview = false; manualZoom = true;
        if (_zoomIdx > 0) {
            _zoomIdx--;
        }
        var changed = (wasOverview || _zoomIdx != prev);
        if (!changed && (now - _lastZoomTapMs) < 180) {
            return false;
        }
        _lastZoomTapMs = now;
        _zoomToastDir = 1;
        _zoomToastUntilMs = now + ZOOM_TOAST_MS;
        System.println("[GarMap] Zoom IN -> " + getZoomRadiusM() + "m");
        return true;
    }

    public function zoomOut() as Boolean {
        var now = System.getTimer();
        var prev = _zoomIdx;
        var wasOverview = overview;
        overview = false; manualZoom = true;
        if (_zoomIdx < _zoomRadii.size() - 1) {
            _zoomIdx++;
        }
        var changed = (wasOverview || _zoomIdx != prev);
        if (!changed && (now - _lastZoomTapMs) < 180) {
            return false;
        }
        _lastZoomTapMs = now;
        _zoomToastDir = -1;
        _zoomToastUntilMs = now + ZOOM_TOAST_MS;
        System.println("[GarMap] Zoom OUT -> " + getZoomRadiusM() + "m");
        return true;
    }

    public function getZoomRadiusM() as Number {
        return _zoomRadii[_zoomIdx];
    }

    public function isDebugEnabled() as Boolean {
        return _showDebug;
    }

    public function toggleDebug() as Void {
        _showDebug = !_showDebug;
        System.println("[GarMap] Debug overlay=" + (_showDebug ? "ON" : "OFF"));
    }

    public function setTileLoader(loader as TileLoader) as Void {
        _tileLoader = loader;
    }

    public function setTileContext(backendUrl as String, busySync as Boolean) as Void {
        _backendUrl = backendUrl;
        _busySync = busySync;
    }

    public function getLastBasemapTag() as String {
        return _lastBasemapTag;
    }

    public function showNotice(msg as String, durationMs as Number) as Void {
        _noticeMsg = msg;
        _noticeUntilMs = System.getTimer() + durationMs;
    }

    public function render(dc as Graphics.Dc, sim as NavSimulator) as Void {
        var t0 = System.getTimer();

        if (appState.equals("SYNCING") || appState.equals("DECODING")) {
            _drawSyncScreen(dc);
            lastRenderMs = System.getTimer() - t0;
            return;
        }
        if (appState.equals("ERROR") || appState.equals("NO_ROUTE") || !_route.hasRoute) {
            _drawStatusScreen(dc);
            lastRenderMs = System.getTimer() - t0;
            return;
        }

        if (overview) {
            _summary(dc, sim);
            lastRenderMs = System.getTimer() - t0;
            sim.lastRenderMs = lastRenderMs;
            sim.lastPointsEval = lastPointsEval;
            return;
        }
        if (!manualZoom && (sim.simMode || sim.hasGpsFix)) {
            _zoomIdx = sim.distToTurnM < 70 ? 0 : (sim.distToTurnM < 155 || _route.vehicleMode.equals("pedestrian") ? 1 : (sim.speedKmh > 55 ? 3 : 2));
        }
        var zoomM = _zoomRadii[_zoomIdx];
        var scale = 130.0f / zoomM.toFloat();
        var sinH = Math.sin(sim.headingRad).toFloat();
        var cosH = Math.cos(sim.headingRad).toFloat();
        var px = sim.posX;
        var py = sim.posY;
        if (focusTurn && _route.maneuverCount > 0 && sim.nextManeuverIdx >= 0 && sim.nextManeuverIdx < _route.maneuverCount) {
            var v = 2 * _route.maneuverVertex[sim.nextManeuverIdx];
            if (v >= 0 && v + 1 < _route.routePts.size()) {
                px = _route.routePts[v].toFloat();
                py = _route.routePts[v+1].toFloat();
            }
        }
        var cullM = zoomM.toFloat() * 1.15f;
        var maxVis = (zoomM >= 400) ? 160 : 220;
        var ptsEval = 0;
        var pointBudget = MAX_POINTS_PER_FRAME - (_route.trafficCount > 0 ? MAX_TRAFFIC_MARKERS : 0);
        var reserve = (_route.routeVertexCount < 128 ? _route.routeVertexCount : 128) * 2;
        var visCount = 0;

        // 1. Nền bản đồ Hybrid: Vector khử răng cưa sắc nét (mặc định) hoặc ảnh nền raster (thử nghiệm).
        if (dc has :setAntiAlias) {
            dc.setAntiAlias(true);
        }
        dc.setColor(COL_LAND, COL_LAND);
        dc.clear();

        var loader = _tileLoader;
        if (!focusTurn && loader != null && appState.equals("READY")) {
            loader.maybeRequest(_backendUrl, _route, px, py, zoomM, dark, _busySync);
        }
        var useRaster = (!focusTurn && loader != null && loader.isUsableFor(px, py, zoomM, dark));
        var drawVectorBg = (!useRaster || (loader != null && loader.needsEdgeVectorFallback(px, py, zoomM)));

        if (drawVectorBg) {
            var vecStats = _drawVectorStreets(dc, px, py, sinH, cosH, scale, zoomM, cullM, maxVis, pointBudget - reserve);
            ptsEval += vecStats[0];
            visCount = vecStats[1];
        }

        var rasterDrawn = false;
        if (useRaster && loader != null) {
            rasterDrawn = _drawRasterTile(dc, loader, px, py, sinH, cosH, scale);
            if (!rasterDrawn && !drawVectorBg) {
                var fbStats = _drawVectorStreets(dc, px, py, sinH, cosH, scale, zoomM, cullM, maxVis, pointBudget - reserve);
                ptsEval += fbStats[0];
                visCount = fbStats[1];
            }
        }
        _lastBasemapTag = (rasterDrawn && loader != null) ? ("IMG z" + loader.tileZ.toString()) : "VEC";

        // 3. Đoạn đã qua mảnh hơn tuyến sắp đi.
        var rPts = _route.routePts;
        var rPtsSize = rPts.size();
        var vCount = _route.routeVertexCount;
        var curSeg = sim.currentSegIdx;

        // 3a. Doan da qua
        dc.setColor(COL_ROUTE_PAST, Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(6);
        // Vẽ cả phần đã đi trên đoạn hiện tại, tránh nối ra vị trí GPS khi lệch tuyến.
        var includePartial = !focusTurn && curSeg + 1 < vCount && (sim.simMode || (sim.hasGpsFix && sim.distFromRouteM <= 24.0f));
        var pastCount = curSeg + (includePartial ? 1 : 0);
        for (var i = pastCount - 1; i >= 0; i--) {
            if (ptsEval + 2 > pointBudget - reserve) { break; }
            var idx = i * RouteData.ROUTE_STRIDE;
            if (idx < 0 || idx + 3 >= rPtsSize) { continue; }
            _drawWorldLine(dc,
                rPts[idx].toFloat(), rPts[idx + 1].toFloat(),
                i == curSeg ? px : rPts[idx + 2].toFloat(), i == curSeg ? py : rPts[idx + 3].toFloat(),
                px, py, sinH, cosH, scale);
            ptsEval += 2;
        }

        // 3b. Chieu cac dinh tuyen sap di ra toa do man hinh (bat dau tu vi tri xe)
        var rScrCount = 0;
        if (curSeg >= 0 && curSeg + 1 < vCount) {
            _routeScrPts[0] = CENTER_X;
            _routeScrPts[1] = RIDER_Y;
            // Never draw an invented connecting line from an off-route GPS fix.
            rScrCount = focusTurn || (!sim.simMode && sim.distFromRouteM > 24) ? 0 : 1;
            for (var v = rScrCount == 0 ? curSeg : curSeg + 1; v < vCount && rScrCount < MAX_ROUTE_SCR; v++) {
                var vi = v * RouteData.ROUTE_STRIDE;
                if (vi < 0 || vi + 1 >= rPtsSize) { break; }
                var ddx = rPts[vi].toFloat() - px;
                var ddy = rPts[vi + 1].toFloat() - py;
                _routeScrPts[rScrCount * 2]     = (CENTER_X + (ddx * cosH - ddy * sinH) * scale).toNumber();
                _routeScrPts[rScrCount * 2 + 1] = (RIDER_Y  - (ddx * sinH + ddy * cosH) * scale).toNumber();
                rScrCount++;
            }
        }

        // Ve vien tuyen sap di
        if (rScrCount >= 2) {
            dc.setColor(COL_ROUTE_CASE, Graphics.COLOR_TRANSPARENT);
            dc.setPenWidth(13);
            for (var k = 0; k < rScrCount - 1; k++) {
                if (ptsEval + 2 > pointBudget) { break; }
                var bi = k * 2;
                dc.drawLine(_routeScrPts[bi], _routeScrPts[bi + 1], _routeScrPts[bi + 2], _routeScrPts[bi + 3]);
                ptsEval += 2;
            }
            // Lõi tuyến sắp đi.
            dc.setColor(COL_ROUTE_CORE, Graphics.COLOR_TRANSPARENT);
            dc.setPenWidth(dark ? 7 : 8);
            for (var k = 0; k < rScrCount - 1; k++) {
                var bi = k * 2;
                dc.drawLine(_routeScrPts[bi], _routeScrPts[bi + 1], _routeScrPts[bi + 2], _routeScrPts[bi + 3]);
            }
        }

        // 4. Toa do diem re tiep theo tren man hinh
        var tsx = -999;
        var tsy = -999;
        if (_route.maneuverCount > 0) {
            var turnV = _route.maneuverVertex[sim.nextManeuverIdx];
            if (turnV >= 0 && turnV < vCount) {
                var tBase = turnV * RouteData.ROUTE_STRIDE;
                var tdx = rPts[tBase].toFloat() - px;
                var tdy = rPts[tBase + 1].toFloat() - py;
                tsx = (CENTER_X + (tdx * cosH - tdy * sinH) * scale).toNumber();
                tsy = (RIDER_Y  - (tdx * sinH + tdy * cosH) * scale).toNumber();
            }
        }

        // 4a. Chevron cách đều, tránh xe và điểm rẽ.
        if (rScrCount >= 2) {
            _drawRouteChevrons(dc, rScrCount, tsx, tsy);
        }

        // 4b. Cham diem re tiep theo (khong che ten duong o duoi)
        if (tsx > 10 && tsx < SCREEN_SIZE - 10 && tsy > 30 && tsy < TURN_ROW_Y - 12) {
            var pinCol = _turnAccentColor(sim.alertStage);
            dc.setPenWidth(1);
            dc.setColor(COL_HALO, Graphics.COLOR_TRANSPARENT);
            dc.fillCircle(tsx, tsy, 7);
            dc.setColor(pinCol, Graphics.COLOR_TRANSPARENT);
            dc.fillCircle(tsx, tsy, 5);
            dc.setColor(COL_HALO, Graphics.COLOR_TRANSPARENT);
            dc.fillCircle(tsx, tsy, 2);
        }

        var waiting = !sim.simMode && !sim.hasGpsFix;
        var hasRightBadge = (!waiting && !sim.isPaused && sim.trafficAlertIdx >= 0);
        if (!focusTurn) {
            ptsEval += _drawTrafficMarkers(dc, sim, sinH, cosH, scale, tsx, tsy);
            if (!rasterDrawn && !(zoomM >= 400 && visCount > 120)) {
                _drawMapRoadLabels(dc, px, py, sim.headingRad, sinH, cosH, scale, tsx, tsy, hasRightBadge);
            }
        }

        if (!focusTurn) {
            // 5. Con trỏ vị trí xe: vòng tròn trắng + mũi tên xanh dương (hiện cả lúc chờ GPS tại điểm xuất phát).
            dc.setPenWidth(1);
            dc.setColor(COL_RIDER_RING, Graphics.COLOR_TRANSPARENT);
            dc.fillCircle(CENTER_X, RIDER_Y, 14);
            dc.setColor(COL_HUD_TEXT, Graphics.COLOR_TRANSPARENT);
            dc.fillCircle(CENTER_X, RIDER_Y, 13);
            dc.setColor(COL_SPEED_BLUE, Graphics.COLOR_TRANSPARENT);
            dc.fillPolygon(_riderArrow);
        }

        // 6. HUD 12h (giờ/chờ GPS), 9h (biển tốc độ + tốc độ), 3h (camera/cảnh báo)
        _drawTopClockPill(dc, sim);
        _drawLeftSpeedCapsule(dc, sim, waiting);
        _drawRightTrafficBadge(dc, sim, waiting);

        // 7. Chi bao tam thoi nho (reroute status, zoom toast, pause/resume icon, lech tuyen)
        var nowMs = System.getTimer();
        if (rerouteStatus.length() > 0) {
            _drawTransientPill(dc, TRANSIENT_Y, _truncateText(dc, rerouteStatus, _viFont, 152), COL_ALERT_PREP);
        } else if (_noticeMsg.length() > 0 && (_noticeUntilMs - nowMs) > 0) {
            _drawTransientPill(dc, TRANSIENT_Y, _truncateText(dc, _noticeMsg, _viFont, 156), COL_SPEED_BLUE);
        } else if (focusTurn) {
            _drawTransientPill(dc, TRANSIENT_Y, "Điểm rẽ - BACK: Về", COL_SPEED_BLUE);
        } else if (!waiting && sim.wrongWay && !sim.isPaused) {
            _drawTransientPill(dc, TRANSIENT_Y, "Ngược hướng", COL_ALERT_IMM);
        } else if (!sim.simMode && sim.hasGpsFix && sim.isTooFarFromRoute) {
            _drawTransientPill(dc, TRANSIENT_Y, "Xa tuyến - Giữ UP", COL_ALERT_IMM);
        } else if (!sim.simMode && sim.hasGpsFix && sim.isOffRoute) {
            _drawTransientPill(dc, TRANSIENT_Y, "Lệch tuyến " + sim.distFromRouteM.toNumber() + "m", COL_ALERT_NEAR);
        } else if (_zoomToastDir != 0 && (_zoomToastUntilMs - nowMs) > 0) {
            _drawZoomToast(dc, zoomM);
        } else if (newRoute) {
            _drawTransientPill(dc, TRANSIENT_Y, "START: Dẫn đường", COL_SPEED_BLUE);
        } else if (sim.isPaused && deferredInboxVer > 0) {
            _drawTransientPill(dc, TRANSIENT_Y, "Tuyến chờ: " + (VehiclePrefs.pending ? VehiclePrefs.label(VehiclePrefs.saved) : deferredVehicle), COL_SPEED_BLUE);
        } else if (sim.isPaused) {
            _drawTransientPill(dc, TRANSIENT_Y, "Đang tạm dừng", COL_PAUSE_ORANGE);
            _zoomToastDir = 0;
        } else if ((nowMs - sim.lastToggleMs) >= 0 && (nowMs - sim.lastToggleMs) < PLAY_ICON_MS) {
            _drawPausePlayBadge(dc, false);
            _zoomToastDir = 0;
        } else if (deferredInboxVer > 0) {
            _zoomToastDir = 0;
            _drawTransientPill(dc, TRANSIENT_Y, "Tuyến mới - Giữ UP", COL_SPEED_BLUE);
        } else {
            _zoomToastDir = 0;
        }

        // 8. HUD 6h: cung tròn đáy tối ôm viền màn hình
        _drawBottomArcPanel(dc, sim, waiting);

        lastPointsEval = ptsEval;
        lastRoadsDrawn = visCount;
        sim.lastPointsEval = ptsEval;
        sim.lastZoomM = zoomM;

        if (_showDebug) {
            _drawDebugOverlay(dc, sim, zoomM, ptsEval, visCount);
        }

        lastRenderMs = System.getTimer() - t0;
        sim.lastRenderMs = lastRenderMs;
    }

    private function _drawTrafficMarkers(
        dc as Graphics.Dc, sim as NavSimulator, sinH as Float, cosH as Float, scale as Float,
        turnX as Number, turnY as Number
    ) as Number {
        var alerts = _route.trafficAlerts;
        var drawn = 0;
        var lastX = -100;
        var lastY = -100;
        for (var i = 0; i < _route.trafficCount && drawn < MAX_TRAFFIC_MARKERS; i++) {
            var a = i * RouteData.ALERT_STRIDE;
            var kind = alerts[a];
            if (!sim.isTrafficTypeEnabled(kind)) { continue; }
            var dx = alerts[a + 3].toFloat() - sim.posX;
            var dy = alerts[a + 4].toFloat() - sim.posY;
            var x = CENTER_X + ((dx * cosH - dy * sinH) * scale).toNumber();
            var y = RIDER_Y - ((dx * sinH + dy * cosH) * scale).toNumber();
            // Offset the glyph from the alert position and keep it outside the rider and turn symbols.
            x += x >= CENTER_X ? 17 : -17;
            if (y < 72 || y > TURN_ROW_Y - 14 || (x - CENTER_X) * (x - CENTER_X) +
                (y - CENTER_X) * (y - CENTER_X) > 119 * 119) {
                continue;
            }
            var riderDx = x - CENTER_X, riderDy = y - RIDER_Y;
            var turnDx = x - turnX, turnDy = y - turnY;
            var iconDx = x - lastX, iconDy = y - lastY;
            if (riderDx * riderDx + riderDy * riderDy < 26 * 26 ||
                turnDx * turnDx + turnDy * turnDy < 19 * 19 ||
                iconDx * iconDx + iconDy * iconDy < 19 * 19) {
                continue;
            }
            dc.setColor(COL_HALO, Graphics.COLOR_TRANSPARENT);
            dc.fillCircle(x, y, 9);
            dc.setColor(kind <= RouteData.ALERT_SPEED_LIMIT ? COL_ALERT_IMM : COL_ALERT_NEAR, Graphics.COLOR_TRANSPARENT);
            dc.fillCircle(x, y, 7);
            dc.setPenWidth(1);
            dc.setColor(COL_HALO, Graphics.COLOR_TRANSPARENT);
            if (kind <= 2) {
                dc.drawRectangle(x - 3, y - 2, 7, 5);
                dc.fillCircle(x, y, 1);
            } else {
                dc.drawLine(x, y - 3, x, y);
                dc.fillCircle(x, y + 3, 1);
            }
            lastX = x;
            lastY = y;
            drawn++;
        }
        return drawn;
    }

    private function _drawRouteChevrons(dc as Graphics.Dc, count as Number, tsx as Number, tsy as Number) as Void {
        var spacing = 32.0f;
        var carry = 18.0f;
        dc.setColor(COL_CHEVRON, Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(2);

        for (var k = 0; k < count - 1; k++) {
            var bi = k * 2;
            var ax = _routeScrPts[bi].toFloat();
            var ay = _routeScrPts[bi + 1].toFloat();
            var bx = _routeScrPts[bi + 2].toFloat();
            var by = _routeScrPts[bi + 3].toFloat();
            var vx = bx - ax;
            var vy = by - ay;
            var len = Math.sqrt(vx * vx + vy * vy).toFloat();
            if (len < 6.0f) { continue; }
            var ux = vx / len;
            var uy = vy / len;
            var nx = -uy;
            var ny = ux;

            var d = carry;
            while (d < len - 6.0f) {
                var cx = ax + ux * d;
                var cy = ay + uy * d;
                if (cx > 12 && cx < SCREEN_SIZE - 12 && cy > 34 && cy < TURN_ROW_Y - 12) {
                    var drx = cx - CENTER_X;
                    var dry = cy - RIDER_Y;
                    var dtx = cx - tsx;
                    var dty = cy - tsy;
                    if ((drx * drx + dry * dry) > 400.0f && (dtx * dtx + dty * dty) > 256.0f) {
                        var tipX = (cx + ux * 3.0f).toNumber();
                        var tipY = (cy + uy * 3.0f).toNumber();
                        var lx = (cx - ux * 2.5f + nx * 3.5f).toNumber();
                        var ly = (cy - uy * 2.5f + ny * 3.5f).toNumber();
                        var rx = (cx - ux * 2.5f - nx * 3.5f).toNumber();
                        var ry = (cy - uy * 2.5f - ny * 3.5f).toNumber();
                        dc.drawLine(lx, ly, tipX, tipY);
                        dc.drawLine(rx, ry, tipX, tipY);
                    }
                }
                d += spacing;
            }
            carry = d - len;
            if (carry < 8.0f) { carry = spacing; }
        }
    }

    private function _drawHaloText(
        targetDc as Graphics.Dc,
        x as Number, y as Number,
        font as Graphics.FontType,
        txt as String,
        haloCol as Graphics.ColorType,
        textCol as Graphics.ColorType
    ) as Void {
        targetDc.setColor(haloCol, Graphics.COLOR_TRANSPARENT);
        targetDc.drawText(x - 1, y - 1, font, txt, Graphics.TEXT_JUSTIFY_CENTER);
        targetDc.drawText(x,     y - 1, font, txt, Graphics.TEXT_JUSTIFY_CENTER);
        targetDc.drawText(x + 1, y - 1, font, txt, Graphics.TEXT_JUSTIFY_CENTER);
        targetDc.drawText(x - 1, y,     font, txt, Graphics.TEXT_JUSTIFY_CENTER);
        targetDc.drawText(x + 1, y,     font, txt, Graphics.TEXT_JUSTIFY_CENTER);
        targetDc.drawText(x - 1, y + 1, font, txt, Graphics.TEXT_JUSTIFY_CENTER);
        targetDc.drawText(x,     y + 1, font, txt, Graphics.TEXT_JUSTIFY_CENTER);
        targetDc.drawText(x + 1, y + 1, font, txt, Graphics.TEXT_JUSTIFY_CENTER);
        targetDc.setColor(textCol, Graphics.COLOR_TRANSPARENT);
        targetDc.drawText(x, y, font, txt, Graphics.TEXT_JUSTIFY_CENTER);
    }

    private static function _canStripRoadRest(isDuong as Boolean, rest as String) as Boolean {
        if (rest.length() == 0) {
            return false;
        }
        var spIdx = rest.find(" ");
        if (spIdx == null || spIdx <= 0) {
            return false;
        }
        var c0 = rest.substring(0, 1);
        if (c0 != null) {
            var ch = c0.toCharArray()[0];
            if (ch >= '0' && ch <= '9') {
                return false;
            }
        }
        if (isDuong) {
            var firstRaw = rest.substring(0, spIdx);
            if (firstRaw == null) {
                return false;
            }
            var w = firstRaw.toLower();
            if (w.equals("số") || w.equals("tỉnh") || w.equals("huyện") || w.equals("xã") ||
                w.equals("vành") || w.equals("cao") || w.equals("gom") || w.equals("tránh") ||
                w.equals("ven") || w.equals("đôi") || w.equals("nội") || w.equals("trục") ||
                w.equals("liên") || w.equals("quốc") || w.equals("bờ") || w.equals("đê") ||
                w.equals("sắt") || w.equals("bộ") || w.equals("ống") || w.equals("hầm") ||
                w.equals("cầu") || w.equals("nhánh") || w.equals("dẫn")) {
                return false;
            }
        }
        return true;
    }

    public static function stripStreetPrefix(name as String) as String {
        var s = name;
        var len = s.length();
        if (len == 0) {
            return s;
        }
        var low = s.toLower();
        var phoTag = "phố ";
        var duongTag = "đường ";
        if (low.find(phoTag) == 0) {
            var rest = s.substring(phoTag.length(), len);
            if (rest != null && _canStripRoadRest(false, rest)) {
                return rest;
            }
            return s;
        }
        if (low.find(duongTag) == 0) {
            var restD = s.substring(duongTag.length(), len);
            if (restD != null && _canStripRoadRest(true, restD)) {
                return restD;
            }
            return s;
        }
        if (low.find("ngõ ") == 0 || low.find("ngách ") == 0 || low.find("hẻm ") == 0) {
            var pMid = low.find(" phố ");
            if (pMid != null && pMid > 0) {
                var head = s.substring(0, pMid);
                var tail = s.substring(pMid + 5, len);
                if (head != null && tail != null && _canStripRoadRest(false, tail)) {
                    return head + " " + tail;
                }
            }
            var dMid = low.find(" đường ");
            if (dMid != null && dMid > 0) {
                var headD = s.substring(0, dMid);
                var tailD = s.substring(dMid + 7, len);
                if (headD != null && tailD != null && _canStripRoadRest(true, tailD)) {
                    return headD + " " + tailD;
                }
            }
        }
        return s;
    }

    private function _compactRoadLabel(dc as Graphics.Dc, name as String, maxPx as Number) as String {
        var clean = stripStreetPrefix(name);
        if (dc.getTextWidthInPixels(clean, _mapFont) <= maxPx) {
            return clean;
        }
        return _truncateText(dc, clean, _mapFont, maxPx);
    }

    //! Vẽ nhãn tên đường xoay dọc theo chiều đường (viền halo 8 hướng rõ nét) và nhãn POI/hồ nằm ngang.
    private function _drawMapRoadLabels(
        dc as Graphics.Dc,
        px as Float, py as Float,
        headingRad as Float,
        sinH as Float, cosH as Float,
        scale as Float,
        turnX as Number, turnY as Number,
        hasRightBadge as Boolean
    ) as Void {
        var rows = _route.nearby;
        var count = rows.size();
        if (count <= 0) { return; }

        var drawn = 0;
        for (var i = 0; i < count && drawn < MAX_MAP_LABELS; i++) {
            var row = rows[i] as Array;
            if (row.size() < 3) { continue; }
            var name = row[2] as String;
            if (name.length() == 0) { continue; }
            var dx = (row[0] as Number).toFloat() - px;
            var dy = (row[1] as Number).toFloat() - py;
            var sx = (CENTER_X + (dx * cosH - dy * sinH) * scale).toNumber();
            var sy = (RIDER_Y - (dx * sinH + dy * cosH) * scale).toNumber();
            if (sy < 28 || sy > 166) {
                continue;
            }
            var cdx = sx - CENTER_X;
            var cdy = sy - CENTER_X;
            if (cdx * cdx + cdy * cdy > 104 * 104) {
                continue;
            }
            if (sx < 62 && sy >= 62 && sy <= 166) {
                continue;
            }
            if (hasRightBadge && sx > 192 && sy >= 70 && sy <= 162) {
                continue;
            }
            var rdx = sx - CENTER_X;
            var rdy = sy - RIDER_Y;
            var tdx = sx - turnX;
            var tdy = sy - turnY;
            if (rdx * rdx + rdy * rdy < 28 * 28 || tdx * tdx + tdy * tdy < 22 * 22) {
                continue;
            }

            var kind = (row.size() >= 4 && (row[3] instanceof Number)) ? (row[3] as Number) : 0;
            var bearingDeg = (row.size() >= 5 && (row[4] instanceof Number)) ? (row[4] as Number) : -1;
            var shortName = (kind == 0)
                ? _compactRoadLabel(dc, name, 96)
                : _truncateText(dc, name, _mapFont, 88);
            var tw = dc.getTextWidthInPixels(shortName, _mapFont);
            var theta = 0.0f;
            var useRotated = false;
            if (kind == 0 && bearingDeg >= 0 && _labelBmpRef != null && _tileXform != null && (dc has :drawBitmap2)) {
                var rawTheta = (bearingDeg.toFloat() * 0.01745329f) - headingRad - 1.5707963f;
                theta = normalizeLabelAngle(rawTheta);
                if (theta <= -0.16f || theta >= 0.16f) {
                    useRotated = true;
                }
            }

            if (useRotated) {
                var drawW = tw + 8;
                if (drawW > LABEL_BUF_W) { drawW = LABEL_BUF_W; }
                var cosT = Math.cos(theta).toFloat();
                var sinT = Math.sin(theta).toFloat();
                var absCos = (cosT < 0.0f) ? -cosT : cosT;
                var absSin = (sinT < 0.0f) ? -sinT : sinT;
                var halfW = (drawW.toFloat() * absCos + LABEL_BUF_H.toFloat() * absSin) * 0.5f;
                var halfH = (drawW.toFloat() * absSin + LABEL_BUF_H.toFloat() * absCos) * 0.5f;
                var bx0 = sx - halfW.toNumber() - 1;
                var bx1 = sx + halfW.toNumber() + 1;
                var by0 = sy - halfH.toNumber() - 1;
                var by1 = sy + halfH.toNumber() + 1;

                if (bx0 < 14 || bx1 > 246 || by0 < 24 || by1 > 172) {
                    continue;
                }
                if (bx0 < 58 && by1 >= 64 && by0 <= 164) {
                    continue;
                }
                if (hasRightBadge && bx1 > 192 && by1 >= 70 && by0 <= 162) {
                    continue;
                }

                var overlapRot = false;
                for (var j = 0; j < drawn; j++) {
                    var jb = j * 4;
                    if (bx0 < _labelBoxes[jb + 2] && bx1 > _labelBoxes[jb] &&
                        by0 < _labelBoxes[jb + 3] && by1 > _labelBoxes[jb + 1]) {
                        overlapRot = true;
                        break;
                    }
                }
                if (overlapRot) { continue; }

                var ref = _labelBmpRef as Graphics.BufferedBitmapReference;
                var bmp = ref.get();
                if (bmp instanceof Graphics.BufferedBitmap) {
                    var bbm = bmp as Graphics.BufferedBitmap;
                    var ldc = bbm.getDc();
                    ldc.setColor(Graphics.COLOR_TRANSPARENT, Graphics.COLOR_TRANSPARENT);
                    ldc.clear();
                    _drawHaloText(ldc, drawW / 2, 2, _mapFont, shortName, COL_MAP_LABEL_HALO, COL_MAP_LABEL);

                    var uC = drawW.toFloat() * 0.5f;
                    var vC = LABEL_BUF_H.toFloat() * 0.5f;
                    var m02 = sx.toFloat() - (cosT * uC - sinT * vC);
                    var m12 = sy.toFloat() - (sinT * uC + cosT * vC);
                    var xf = _tileXform as Graphics.AffineTransform;
                    xf.setMatrix([cosT, -sinT, m02, sinT, cosT, m12] as [Float, Float, Float, Float, Float, Float]);
                    try {
                        dc.drawBitmap2(0, 0, bbm, {
                            :bitmapX => 0,
                            :bitmapY => 0,
                            :bitmapWidth => drawW,
                            :bitmapHeight => LABEL_BUF_H,
                            :transform => xf,
                            :filterMode => Graphics.FILTER_MODE_POINT
                        });
                        var nb = drawn * 4;
                        _labelBoxes[nb] = bx0;
                        _labelBoxes[nb + 1] = by0;
                        _labelBoxes[nb + 2] = bx1;
                        _labelBoxes[nb + 3] = by1;
                        drawn++;
                        continue;
                    } catch (ex) {
                        // Fall back to horizontal halo label below
                    }
                }
            }

            var ty = (kind == 0) ? (sy - 8) : (sy + 3);
            if (ty + 16 > 168) { ty = sy - 18; }
            if (ty < 26) { ty = 26; }
            var minTx = (ty + 16 >= 64) ? 60 : 24;
            var maxTx = (hasRightBadge && ty + 16 >= 70) ? 190 : 236;
            var tx = sx;
            if (tx - tw / 2 < minTx) { tx = minTx + tw / 2; }
            else if (tx + tw / 2 > maxTx) { tx = maxTx - tw / 2; }
            if (tx - tw / 2 < minTx || tx + tw / 2 > maxTx) { continue; }
            var hbx0 = tx - tw / 2 - 2;
            var hbx1 = tx + tw / 2 + 2;
            var hby0 = ty;
            var hby1 = ty + 16;

            var overlap = false;
            for (var j = 0; j < drawn; j++) {
                var jb = j * 4;
                if (hbx0 < _labelBoxes[jb + 2] && hbx1 > _labelBoxes[jb] &&
                    hby0 < _labelBoxes[jb + 3] && hby1 > _labelBoxes[jb + 1]) {
                    overlap = true;
                    break;
                }
            }
            if (overlap) { continue; }

            var hnb = drawn * 4;
            _labelBoxes[hnb] = hbx0;
            _labelBoxes[hnb + 1] = hby0;
            _labelBoxes[hnb + 2] = hbx1;
            _labelBoxes[hnb + 3] = hby1;

            if (kind == 1 || kind == 2) {
                var dotCol = (kind == 2) ? COL_SPEED_BLUE : COL_POI_PURPLE;
                dc.setColor(COL_MAP_LABEL_HALO, Graphics.COLOR_TRANSPARENT);
                dc.fillCircle(sx, sy, 3);
                dc.setColor(dotCol, Graphics.COLOR_TRANSPARENT);
                dc.fillCircle(sx, sy, 2);
            }

            _drawHaloText(dc, tx, ty, _mapFont, shortName, COL_MAP_LABEL_HALO, COL_MAP_LABEL);
            drawn++;
        }
    }

    //! Vẽ nền đường Vector sạch (Hướng B offline fallback hoặc đệm mép ảnh raster).
    private function _drawVectorStreets(
        dc as Graphics.Dc,
        px as Float, py as Float,
        sinH as Float, cosH as Float,
        scale as Float,
        zoomM as Number,
        cullM as Float,
        maxVis as Number,
        maxPts as Number
    ) as [Number, Number] {
        var ptsEval = 0;
        var visCount = 0;
        var segs = _route.roadSegs;
        var segsSize = segs.size();
        var segTotal = _route.roadSegCount;
        for (var i = 0; i < segTotal; i++) {
            if (ptsEval + 2 > maxPts || visCount >= maxVis || visCount >= MAX_VIS_SEGS) {
                break;
            }
            var base = i * RouteData.ROAD_STRIDE;
            if (base + 4 >= segsSize) {
                break;
            }
            var x0 = segs[base].toFloat();
            var y0 = segs[base + 1].toFloat();
            var x1 = segs[base + 2].toFloat();
            var y1 = segs[base + 3].toFloat();
            var roadClass = segs[base + 4];
            ptsEval += 2;

            var minX = (x0 < x1) ? x0 : x1;
            var maxX = (x0 > x1) ? x0 : x1;
            var minY = (y0 < y1) ? y0 : y1;
            var maxY = (y0 > y1) ? y0 : y1;
            if (maxX < px - cullM || minX > px + cullM || maxY < py - cullM || minY > py + cullM) {
                continue;
            }

            var dx0 = x0 - px;
            var dy0 = y0 - py;
            var dx1 = x1 - px;
            var dy1 = y1 - py;

            var sx0 = (CENTER_X + (dx0 * cosH - dy0 * sinH) * scale).toNumber();
            var sy0 = (RIDER_Y  - (dx0 * sinH + dy0 * cosH) * scale).toNumber();
            var sx1 = (CENTER_X + (dx1 * cosH - dy1 * sinH) * scale).toNumber();
            var sy1 = (RIDER_Y  - (dx1 * sinH + dy1 * cosH) * scale).toNumber();
            if ((sx0 < -14 && sx1 < -14) || (sx0 > 274 && sx1 > 274) ||
                (sy0 < -14 && sy1 < -14) || (sy0 > 274 && sy1 > 274)) {
                continue;
            }
            if (zoomM >= 400 && roadClass < 2) {
                var sdx = sx1 - sx0;
                var sdy = sy1 - sy0;
                if (sdx * sdx + sdy * sdy < 9) {
                    continue;
                }
            }

            var vBase = visCount * VIS_STRIDE;
            _visSegs[vBase]     = sx0;
            _visSegs[vBase + 1] = sy0;
            _visSegs[vBase + 2] = sx1;
            _visSegs[vBase + 3] = sy1;
            _visSegs[vBase + 4] = roadClass;
            visCount++;
        }

        var extra = zoomM == 400 ? 0 : (zoomM == 250 ? 1 : 2);
        for (var i = 0; i < visCount; i++) {
            var vb = i * VIS_STRIDE;
            var cls = _visSegs[vb + 4];
            if (cls >= 3) {
                dc.setColor(COL_ROAD_CASE_PRI, Graphics.COLOR_TRANSPARENT);
                dc.setPenWidth(10 + extra);
            } else if (cls == 2) {
                dc.setColor(COL_ROAD_CASE_SEC, Graphics.COLOR_TRANSPARENT);
                dc.setPenWidth(8 + extra);
            } else {
                dc.setColor(COL_ROAD_CASE_MINOR, Graphics.COLOR_TRANSPARENT);
                dc.setPenWidth(5 + extra);
            }
            dc.drawLine(_visSegs[vb], _visSegs[vb + 1], _visSegs[vb + 2], _visSegs[vb + 3]);
        }

        dc.setColor(COL_ROAD_MINOR, Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(3 + extra);
        for (var i = 0; i < visCount; i++) {
            var vb = i * VIS_STRIDE;
            if (_visSegs[vb + 4] < 2) {
                dc.drawLine(_visSegs[vb], _visSegs[vb + 1], _visSegs[vb + 2], _visSegs[vb + 3]);
            }
        }
        dc.setColor(COL_ROAD_SEC, Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(5 + extra);
        for (var i = 0; i < visCount; i++) {
            var vb = i * VIS_STRIDE;
            if (_visSegs[vb + 4] == 2) {
                dc.drawLine(_visSegs[vb], _visSegs[vb + 1], _visSegs[vb + 2], _visSegs[vb + 3]);
            }
        }
        dc.setColor(COL_ROAD_PRI, Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(7 + extra);
        for (var i = 0; i < visCount; i++) {
            var vb = i * VIS_STRIDE;
            if (_visSegs[vb + 4] >= 3) {
                dc.drawLine(_visSegs[vb], _visSegs[vb + 1], _visSegs[vb + 2], _visSegs[vb + 3]);
            }
        }
        return [ptsEval, visCount];
    }

    //! Vẽ ảnh nền bản đồ raster (Hướng A) xoay track-up khớp chính xác phép chiếu vector.
    private function _drawRasterTile(
        dc as Graphics.Dc,
        loader as TileLoader,
        px as Float, py as Float,
        sinH as Float, cosH as Float,
        scale as Float
    ) as Boolean {
        var bmp = loader.bitmap;
        var xfRaw = _tileXform;
        if (bmp == null || xfRaw == null || !(dc has :drawBitmap2)) {
            return false;
        }
        var xf = xfRaw as Graphics.AffineTransform;
        var tdx = loader.tileCx - px;
        var tdy = loader.tileCy - py;
        var tileSx = CENTER_X.toFloat() + (tdx * cosH - tdy * sinH) * scale;
        var tileSy = RIDER_Y.toFloat() - (tdx * sinH + tdy * cosH) * scale;
        var k = loader.tileMPerPx * scale;
        var uC = loader.tileW.toFloat() * 0.5f;
        var vC = loader.tileH.toFloat() * 0.5f;
        var m00 = k * cosH;
        var m01 = k * sinH;
        var m10 = -k * sinH;
        var m11 = k * cosH;
        var m02 = tileSx - (m00 * uC + m01 * vC);
        var m12 = tileSy - (m10 * uC + m11 * vC);
        xf.setMatrix([m00, m01, m02, m10, m11, m12] as [Float, Float, Float, Float, Float, Float]);
        try {
            dc.drawBitmap2(0, 0, bmp as Graphics.BitmapType, {
                :transform => xf,
                :filterMode => Graphics.FILTER_MODE_POINT
            });
            return true;
        } catch (ex) {
            System.println("[GarMap] drawBitmap2 fallback: " + ex.getErrorMessage());
            return false;
        }
    }

    //! HUD 12h: viên thuốc đồng hồ gọn (hoặc "Chờ Xs" ngắn gọn không tràn viền).
    private function _drawTopClockPill(dc as Graphics.Dc, sim as NavSimulator) as Void {
        var waiting = !sim.simMode && !sim.hasGpsFix;
        var pillTxt = "";
        if (waiting) {
            pillTxt = sim.fixSeen ? "GPS yếu" : "Chờ " + ((System.getTimer() - sim.searchingSince) / 1000) + "s";
        } else {
            var clk = System.getClockTime();
            var hr = clk.hour;
            if (!System.getDeviceSettings().is24Hour) {
                hr = hr % 12;
                if (hr == 0) { hr = 12; }
            }
            pillTxt = hr.toString() + ":" + clk.min.format("%02d");
        }
        var cw = dc.getTextWidthInPixels(pillTxt, _viFont) + 16;
        if (cw < 48) { cw = 48; }
        if (cw > 96) { cw = 96; }
        var cx = CENTER_X - cw / 2;
        dc.setColor(COL_HUD_BG, Graphics.COLOR_TRANSPARENT);
        dc.fillRoundedRectangle(cx, TOP_PILL_Y, cw, 20, 10);
        dc.setColor(COL_HUD_BORDER, Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(1);
        dc.drawRoundedRectangle(cx, TOP_PILL_Y, cw, 20, 10);
        dc.setColor(COL_HUD_TEXT, Graphics.COLOR_TRANSPARENT);
        dc.drawText(CENTER_X, TOP_PILL_Y - 1, _viFont, pillTxt, Graphics.TEXT_JUSTIFY_CENTER);
    }

    //! HUD 9h: cụm viên thuốc dọc (biển giới hạn tốc độ đỏ-trắng + tốc độ hiện tại xanh dương).
    private function _drawLeftSpeedCapsule(dc as Graphics.Dc, sim as NavSimulator, waiting as Boolean) as Void {
        var limit = (waiting || sim.isPaused) ? 0 : sim.activeSpeedLimit;
        if (limit == 0 && !waiting && !sim.isPaused && sim.trafficAlertIdx >= 0 &&
            _route.limitsFresh && sim.isTrafficTypeEnabled(RouteData.ALERT_SPEED_LIMIT)) {
            var camBase = sim.trafficAlertIdx * RouteData.ALERT_STRIDE;
            if (camBase + 5 < _route.trafficAlerts.size()) {
                var camLim = _route.trafficAlerts[camBase + 5];
                if (camLim > 0) { limit = camLim; }
            }
        }
        var over = (limit > 0 && sim.speedKmh > limit.toFloat());
        var valStr = (waiting || (!sim.simMode && !sim.speedKnown))
            ? "--"
            : Math.round(sim.speedKmh).toNumber().toString();
        var cx = 30;

        if (limit > 0) {
            // Vỏ viên thuốc dọc tối bao quanh biển tốc độ và ô tốc độ
            dc.setColor(COL_HUD_BG, Graphics.COLOR_TRANSPARENT);
            dc.fillRoundedRectangle(8, 76, 44, 88, 20);
            dc.setColor(over ? COL_SIGN_RED : COL_HUD_BORDER, Graphics.COLOR_TRANSPARENT);
            dc.setPenWidth(2);
            dc.drawRoundedRectangle(8, 76, 44, 88, 20);

            // Vòng trên: biển giới hạn tốc độ
            dc.setColor(COL_SIGN_RED, Graphics.COLOR_TRANSPARENT);
            dc.fillCircle(cx, 98, 17);
            dc.setColor(COL_HUD_TEXT, Graphics.COLOR_TRANSPARENT);
            dc.fillCircle(cx, 98, 13);
            dc.setColor(COL_HUD_BG, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, 88, _viFont, limit.toString(), Graphics.TEXT_JUSTIFY_CENTER);

            // Ô dưới: tốc độ hiện tại bo tròn rộng rãi để "km/h" thoáng đẹp
            dc.setColor(over ? COL_SPEED_RED : COL_SPEED_BLUE, Graphics.COLOR_TRANSPARENT);
            dc.fillRoundedRectangle(11, 121, 38, 38, 11);
            dc.setColor(COL_HUD_TEXT, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, 121, _viFont, valStr, Graphics.TEXT_JUSTIFY_CENTER);
            dc.drawText(cx, 140, Graphics.FONT_XTINY, "km/h", Graphics.TEXT_JUSTIFY_CENTER);
        } else {
            var cy = 128;
            dc.setColor(COL_HUD_BG, Graphics.COLOR_TRANSPARENT);
            dc.fillRoundedRectangle(9, cy - 20, 42, 42, 13);
            dc.setColor(COL_HUD_BORDER, Graphics.COLOR_TRANSPARENT);
            dc.setPenWidth(1);
            dc.drawRoundedRectangle(9, cy - 20, 42, 42, 13);
            dc.setColor(over ? COL_SPEED_RED : COL_SPEED_BLUE, Graphics.COLOR_TRANSPARENT);
            dc.fillRoundedRectangle(11, cy - 18, 38, 38, 11);
            dc.setColor(COL_HUD_TEXT, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, cy - 18, _viFont, valStr, Graphics.TEXT_JUSTIFY_CENTER);
            dc.drawText(cx, cy + 1, Graphics.FONT_XTINY, "km/h", Graphics.TEXT_JUSTIFY_CENTER);
        }
    }

    //! HUD 3h: biểu tượng camera / cảnh báo giao thông bên phải + khoảng cách đếm ngược.
    private function _drawRightTrafficBadge(dc as Graphics.Dc, sim as NavSimulator, waiting as Boolean) as Void {
        if (waiting || sim.isPaused || sim.trafficAlertIdx < 0 ||
            (!sim.simMode && (!sim.hasGpsFix || sim.distFromRouteM > 24.0f))) {
            return;
        }
        var a = sim.trafficAlertIdx * RouteData.ALERT_STRIDE;
        if (a + 5 >= _route.trafficAlerts.size()) { return; }
        var kind = _route.trafficAlerts[a];
        var distM = (_route.trafficAlerts[a + 1].toFloat() - sim.progressM).toNumber();
        if (distM < 0) { distM = 0; }

        var cx = 228;
        var cy = 108;
        var ringCol = (kind <= 2) ? COL_SIGN_RED : COL_ALERT_NEAR;
        dc.setColor(COL_HUD_BG, Graphics.COLOR_TRANSPARENT);
        dc.fillCircle(cx, cy, 17);
        dc.setColor(ringCol, Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(2);
        dc.drawCircle(cx, cy, 17);

        if (kind <= 2) {
            // Biểu tượng camera CCTV trắng hướng sang trái
            dc.setColor(COL_HUD_TEXT, Graphics.COLOR_TRANSPARENT);
            dc.fillRoundedRectangle(cx - 5, cy - 5, 13, 8, 2);
            dc.fillRectangle(cx - 10, cy - 3, 5, 4);
            dc.setPenWidth(2);
            dc.drawLine(cx + 4, cy + 3, cx + 8, cy + 8);
            dc.drawLine(cx + 5, cy + 8, cx + 10, cy + 8);
            if (kind == 2) {
                dc.setColor(COL_SIGN_RED, Graphics.COLOR_TRANSPARENT);
                dc.fillCircle(cx - 8, cy - 1, 2);
            }
        } else {
            // Dấu cảnh báo cho đường sắt / thu phí / khu dân cư / cấm vượt
            dc.setColor(COL_HUD_TEXT, Graphics.COLOR_TRANSPARENT);
            dc.fillRectangle(cx - 2, cy - 8, 4, 10);
            dc.fillCircle(cx, cy + 6, 2);
        }

        // Pill khoảng cách bên dưới icon
        var dStr = _formatDistShort(distM);
        var tw = dc.getTextWidthInPixels(dStr, _viFont) + 10;
        if (tw < 40) { tw = 40; }
        if (tw > 50) { tw = 50; }
        var bx = cx - tw / 2;
        if (bx + tw > 249) { bx = 249 - tw; }
        dc.setColor(COL_HUD_BG, Graphics.COLOR_TRANSPARENT);
        dc.fillRoundedRectangle(bx, 128, tw, 19, 8);
        dc.setColor(COL_HUD_BORDER, Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(1);
        dc.drawRoundedRectangle(bx, 128, tw, 19, 8);
        dc.setColor((distM <= 100) ? COL_HUD_DIST : COL_HUD_TEXT, Graphics.COLOR_TRANSPARENT);
        dc.drawText(bx + tw / 2, 127, _viFont, dStr, Graphics.TEXT_JUSTIFY_CENTER);
    }

    //! Ve "left · right" bang cham tron vector (vi vi_ui_15.fnt khong chua U+00B7)
    private function _drawDotSeparatedColored(
        dc as Graphics.Dc, leftTxt as String, rightTxt as String, y as Number, color as Graphics.ColorType
    ) as Void {
        var lw = dc.getTextWidthInPixels(leftTxt, _viFont);
        var rw = dc.getTextWidthInPixels(rightTxt, _viFont);
        var dotGap = 13;
        var totalW = lw + dotGap + rw;
        var startX = CENTER_X - totalW / 2;

        dc.setColor(color, Graphics.COLOR_TRANSPARENT);
        dc.drawText(startX, y, _viFont, leftTxt, Graphics.TEXT_JUSTIFY_LEFT);
        var dotX = startX + lw + dotGap / 2;
        var dotY = y + 11;
        dc.fillCircle(dotX, dotY, 2);
        dc.drawText(startX + lw + dotGap, y, _viFont, rightTxt, Graphics.TEXT_JUSTIFY_LEFT);
    }

    //! HUD 6h: cung tròn đáy tối ôm viền màn hình cho cả trạng thái chờ GPS và đang dẫn.
    private function _drawBottomArcPanel(dc as Graphics.Dc, sim as NavSimulator, waiting as Boolean) as Void {
        dc.setColor(COL_HUD_BG, Graphics.COLOR_TRANSPARENT);
        dc.fillCircle(CENTER_X, BOTTOM_ARC_CY, BOTTOM_ARC_R);

        var rimCol = (!waiting && sim.alertStage >= NavSimulator.ALERT_PREPARE)
            ? _turnAccentColor(sim.alertStage)
            : COL_HUD_BORDER;
        dc.setPenWidth((!waiting && sim.alertStage >= NavSimulator.ALERT_NEAR) ? 3 : 2);
        dc.setColor(rimCol, Graphics.COLOR_TRANSPARENT);
        dc.drawCircle(CENTER_X, BOTTOM_ARC_CY, BOTTOM_ARC_R);

        var mIdx = waiting ? 0 : sim.nextManeuverIdx;
        var validM = (_route.maneuverCount > 0 && mIdx >= 0 && mIdx < _route.maneuverCount);
        var mType = validM ? _route.maneuverType[mIdx] : RouteData.TURN_STRAIGHT;
        var street = validM ? _route.maneuverStreet[mIdx] : "";
        if (street.length() == 0) {
            street = (mType == RouteData.TURN_ARRIVE) ? "Điểm đến" : "Đi tiếp";
        }

        // Hàng 1: mũi tên rẽ trắng + khoảng cách vàng FONT_MEDIUM (dùng cả khi chờ GPS để thấy ngay điểm rẽ đầu!)
        var turnDist = waiting ? _route.getManeuverDistM(0) : sim.distToTurnM;
        var distStr = _formatDistComma(turnDist);
        var flashRed = !waiting && (sim.alertStage == NavSimulator.ALERT_IMMINENT) && (sim.alertFlashTicks % 2 == 1);
        var distCol = flashRed ? COL_ALERT_IMM : COL_HUD_DIST;
        var iconCol = (!waiting && sim.alertStage == NavSimulator.ALERT_IMMINENT) ? COL_ALERT_IMM : COL_HUD_TEXT;
        var iconW = 24;
        var gap = 6;
        var distW = dc.getTextWidthInPixels(distStr, Graphics.FONT_MEDIUM);
        var rowW = iconW + gap + distW;
        var rowX = CENTER_X - rowW / 2;

        _drawLargeTurnIcon(dc, mType, rowX + iconW / 2, TURN_ROW_Y + 13, iconCol);
        dc.setColor(distCol, Graphics.COLOR_TRANSPARENT);
        dc.drawText(rowX + iconW + gap, TURN_ROW_Y, Graphics.FONT_MEDIUM, distStr, Graphics.TEXT_JUSTIFY_LEFT);

        // Hàng 2: tên đường tiếng Việt 1 dòng gọn màu trắng
        street = stripStreetPrefix(street);
        var safeStreet = _truncateText(dc, street, _viFont, MAX_STREET_W);
        dc.setColor(COL_HUD_TEXT, Graphics.COLOR_TRANSPARENT);
        dc.drawText(CENTER_X, STREET_LINE_Y, _viFont, safeStreet, Graphics.TEXT_JUSTIFY_CENTER);

        // Hàng 3: thông tin tổng quãng đường & ETA (sáng rõ trên MIP thật)
        if (waiting) {
            var waitSub = VehiclePrefs.pending
                ? ("Sắp dùng: " + VehiclePrefs.label(VehiclePrefs.saved))
                : (_route.vehicleLabel() + " · " + _formatDistComma(_route.totalDistM) + " · " + ((_route.durationSec + 59) / 60) + "p");
            var leftWait = VehiclePrefs.pending ? "Sắp dùng" : _route.vehicleLabel();
            var rightWait = VehiclePrefs.pending
                ? VehiclePrefs.label(VehiclePrefs.saved)
                : (_formatDistComma(_route.totalDistM) + " " + ((_route.durationSec + 59) / 60) + "p");
            if (dc.getTextWidthInPixels(waitSub, _viFont) > 134) {
                leftWait = _route.vehicleMode.equals("motorcycle") ? "Máy" : (_route.vehicleMode.equals("auto") ? "Ô tô" : "Bộ");
            }
            _drawDotSeparatedColored(dc, leftWait, rightWait, ETA_LINE_Y, COL_HUD_MUTED);
            return;
        }
        var remStr = _formatDistComma(sim.remDistM);
        if (sim.etaMin >= 0) {
            var etaLong = sim.etaMin.toString() + " phút";
            if (dc.getTextWidthInPixels(etaLong + "   " + remStr, _viFont) > 118) {
                etaLong = sim.etaMin.toString() + "p";
            }
            _drawDotSeparatedColored(dc, etaLong, remStr, ETA_LINE_Y, COL_HUD_MUTED);
        } else {
            dc.setColor(COL_HUD_MUTED, Graphics.COLOR_TRANSPARENT);
            dc.drawText(CENTER_X, ETA_LINE_Y, _viFont, remStr, Graphics.TEXT_JUSTIFY_CENTER);
        }
    }

    private function _turnAccentColor(stage as Number) as Graphics.ColorType {
        if (stage == NavSimulator.ALERT_IMMINENT) { return COL_ALERT_IMM; }
        if (stage == NavSimulator.ALERT_NEAR) { return COL_ALERT_NEAR; }
        if (stage == NavSimulator.ALERT_PREPARE) { return COL_ALERT_PREP; }
        return COL_ROUTE_CORE;
    }

    private function _drawLargeTurnIcon(
        dc as Graphics.Dc,
        mType as Number,
        cx as Number,
        cy as Number,
        color as Graphics.ColorType
    ) as Void {
        // Vẽ biểu tượng rẽ sắc nét trên nền cung đáy tối.
        _drawTurnShape(dc, mType, cx, cy, COL_HUD_BG, 7, 2);
        _drawTurnShape(dc, mType, cx, cy, color, 4, 0);
    }

    private function _drawTurnShape(
        dc as Graphics.Dc,
        mType as Number,
        cx as Number,
        cy as Number,
        color as Graphics.ColorType,
        penW as Number,
        pad as Number
    ) as Void {
        dc.setColor(color, Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(penW);

        if (mType == RouteData.TURN_LEFT) {
            dc.drawLine(cx + 6, cy + 10 + pad / 2, cx + 6, cy - 3);
            dc.drawLine(cx + 6, cy - 3, cx - 4, cy - 3);
            _arrowPoly[0][0] = cx - 12 - pad; _arrowPoly[0][1] = cy - 3;
            _arrowPoly[1][0] = cx - 2;       _arrowPoly[1][1] = cy - 10 - pad;
            _arrowPoly[2][0] = cx - 2;       _arrowPoly[2][1] = cy + 4 + pad;
            dc.setPenWidth(1);
            dc.fillPolygon(_arrowPoly);
        } else if (mType == RouteData.TURN_RIGHT) {
            dc.drawLine(cx - 6, cy + 10 + pad / 2, cx - 6, cy - 3);
            dc.drawLine(cx - 6, cy - 3, cx + 4, cy - 3);
            _arrowPoly[0][0] = cx + 12 + pad; _arrowPoly[0][1] = cy - 3;
            _arrowPoly[1][0] = cx + 2;       _arrowPoly[1][1] = cy - 10 - pad;
            _arrowPoly[2][0] = cx + 2;       _arrowPoly[2][1] = cy + 4 + pad;
            dc.setPenWidth(1);
            dc.fillPolygon(_arrowPoly);
        } else if (mType == RouteData.TURN_UTURN) {
            dc.drawLine(cx + 5, cy + 10 + pad / 2, cx + 5, cy - 6);
            dc.drawLine(cx + 5, cy - 6, cx - 5, cy - 6);
            dc.drawLine(cx - 5, cy - 6, cx - 5, cy + 2);
            _arrowPoly[0][0] = cx - 5;        _arrowPoly[0][1] = cy + 9 + pad;
            _arrowPoly[1][0] = cx - 12 - pad; _arrowPoly[1][1] = cy + 1;
            _arrowPoly[2][0] = cx + 2 + pad;  _arrowPoly[2][1] = cy + 1;
            dc.setPenWidth(1);
            dc.fillPolygon(_arrowPoly);
        } else if (mType == RouteData.TURN_STRAIGHT) {
            dc.drawLine(cx, cy + 11 + pad / 2, cx, cy - 3);
            _arrowPoly[0][0] = cx;           _arrowPoly[0][1] = cy - 11 - pad;
            _arrowPoly[1][0] = cx - 8 - pad; _arrowPoly[1][1] = cy - 1 + pad / 2;
            _arrowPoly[2][0] = cx + 8 + pad; _arrowPoly[2][1] = cy - 1 + pad / 2;
            dc.setPenWidth(1);
            dc.fillPolygon(_arrowPoly);
        } else {
            dc.drawLine(cx - 5, cy + 10 + pad / 2, cx - 5, cy - 9);
            _arrowPoly[0][0] = cx - 5;       _arrowPoly[0][1] = cy - 9 - pad;
            _arrowPoly[1][0] = cx + 10 + pad; _arrowPoly[1][1] = cy - 4;
            _arrowPoly[2][0] = cx - 5;       _arrowPoly[2][1] = cy + 1 + pad;
            dc.setPenWidth(1);
            dc.fillPolygon(_arrowPoly);
        }
    }

    // Thông báo thay đổi mức thu phóng.
    private function _drawZoomToast(dc as Graphics.Dc, zoomM as Number) as Void {
        var tw = 84;
        var th = 22;
        var tx = CENTER_X - tw / 2;
        var ty = TRANSIENT_Y;

        dc.setColor(COL_HUD_BG, Graphics.COLOR_TRANSPARENT);
        dc.fillRoundedRectangle(tx, ty, tw, th, 9);
        dc.setColor(COL_SPEED_BLUE, Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(2);
        dc.drawRoundedRectangle(tx, ty, tw, th, 9);

        var gx = tx + 15;
        var gy = ty + 11;
        dc.setPenWidth(2);
        dc.drawCircle(gx, gy, 5);
        dc.drawLine(gx + 3, gy + 3, gx + 7, gy + 7);
        dc.setPenWidth(1);
        dc.drawLine(gx - 2, gy, gx + 2, gy);
        if (_zoomToastDir > 0) {
            dc.drawLine(gx, gy - 2, gx, gy + 2);
        }

        dc.setColor(COL_HUD_TEXT, Graphics.COLOR_TRANSPARENT);
        dc.drawText(tx + 28, ty + 1, _viFont, zoomM.toString() + "m", Graphics.TEXT_JUSTIFY_LEFT);
    }

    private function _drawPausePlayBadge(dc as Graphics.Dc, paused as Boolean) as Void {
        var bw = 28;
        var bh = 20;
        var bx = CENTER_X - bw / 2;
        var by = TRANSIENT_Y;
        var col = paused ? COL_PAUSE_ORANGE : COL_PLAY_GREEN;

        dc.setColor(COL_HUD_BG, Graphics.COLOR_TRANSPARENT);
        dc.fillRoundedRectangle(bx, by, bw, bh, 9);
        dc.setColor(col, Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(2);
        dc.drawRoundedRectangle(bx, by, bw, bh, 9);

        var cy = by + bh / 2;
        if (paused) {
            dc.fillRectangle(CENTER_X - 5, cy - 5, 3, 10);
            dc.fillRectangle(CENTER_X + 2, cy - 5, 3, 10);
        } else {
            _playPoly[0][0] = CENTER_X - 4; _playPoly[0][1] = cy - 5;
            _playPoly[1][0] = CENTER_X + 5; _playPoly[1][1] = cy;
            _playPoly[2][0] = CENTER_X - 4; _playPoly[2][1] = cy + 5;
            dc.fillPolygon(_playPoly);
        }
    }

    private function _drawTransientPill(dc as Graphics.Dc, y as Number, text as String, borderColor as Graphics.ColorType) as Void {
        var tw = dc.getTextWidthInPixels(text, _viFont) + 18;
        if (tw > 164) { tw = 164; }
        var bx = CENTER_X - tw / 2;
        dc.setColor(COL_HUD_BG, Graphics.COLOR_TRANSPARENT);
        dc.fillRoundedRectangle(bx, y, tw, 22, 9);
        dc.setColor(borderColor, Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(2);
        dc.drawRoundedRectangle(bx, y, tw, 22, 9);
        dc.setColor(COL_HUD_TEXT, Graphics.COLOR_TRANSPARENT);
        dc.drawText(CENTER_X, y + 1, _viFont, text, Graphics.TEXT_JUSTIFY_CENTER);
    }

    // Màn hình tải và giải mã.
    private function _drawSyncScreen(dc as Graphics.Dc) as Void {
        dc.setColor(COL_LAND, COL_LAND);
        dc.clear();

        var cx = 28;
        var cy = 58;
        var cw = 204;
        var ch = 144;
        dc.setColor(COL_CARD_BG, Graphics.COLOR_TRANSPARENT);
        dc.fillRoundedRectangle(cx, cy, cw, ch, 14);
        dc.setColor(COL_CARD_BORDER, Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(2);
        dc.drawRoundedRectangle(cx, cy, cw, ch, 14);

        var title = appState.equals("DECODING")
            ? "Đang kiểm tra tuyến"
            : (isInboxSync ? "Đang nhận tuyến mới" : "Đang tải tuyến...");
        dc.setColor(COL_TEXT, Graphics.COLOR_TRANSPARENT);
        dc.drawText(CENTER_X, 74, _viFont, title, Graphics.TEXT_JUSTIFY_CENTER);

        var bx = 46;
        var by = 138;
        var bw = 168;
        var bh = 14;
        dc.setColor(COL_LAND, Graphics.COLOR_TRANSPARENT);
        dc.fillRoundedRectangle(bx, by, bw, bh, 6);

        var pct = 0.0f;
        if (syncTotal > 0) {
            pct = syncLoaded.toFloat() / syncTotal.toFloat();
            if (pct > 1.0f) { pct = 1.0f; }
        }
        var fillW = ((bw - 4) * pct).toNumber();
        if (fillW > 0) {
            dc.setColor(COL_ROUTE_CORE, Graphics.COLOR_TRANSPARENT);
            dc.fillRoundedRectangle(bx + 2, by + 2, fillW, bh - 4, 4);
        }

        var detail = appState.equals("DECODING") ? "Vui lòng chờ" : (syncTotal > 0)
            ? ("Đang tải phần " + syncLoaded.toString() + "/" + syncTotal.toString())
            : "Đang kiểm tra...";
        dc.setColor(COL_MUTED, Graphics.COLOR_TRANSPARENT);
        dc.drawText(CENTER_X, 162, _viFont, detail, Graphics.TEXT_JUSTIFY_CENTER);
        dc.drawText(CENTER_X, 216, _viFont, "BACK: Thoát", Graphics.TEXT_JUSTIFY_CENTER);
    }

    // Màn hình lỗi hoặc chưa có tuyến.
    private function _drawStatusScreen(dc as Graphics.Dc) as Void {
        dc.setColor(COL_LAND, COL_LAND);
        dc.clear();

        var cx = 24;
        var cy = 44;
        var cw = 212;
        var ch = 172;
        dc.setColor(COL_CARD_BG, Graphics.COLOR_TRANSPARENT);
        dc.fillRoundedRectangle(cx, cy, cw, ch, 14);
        dc.setColor(COL_CARD_BORDER, Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(2);
        dc.drawRoundedRectangle(cx, cy, cw, ch, 14);

        var paired = RouteStorage.getPairState().equals("PAIRED");
        var isErr = appState.equals("ERROR");
        dc.setColor(isErr ? COL_ALERT_NEAR : COL_ROUTE_CORE, Graphics.COLOR_TRANSPARENT);
        dc.drawText(CENTER_X, 62, _viFont, isErr ? "Không tải được" : (paired ? "Đã ghép nối" : "Chưa có tuyến"), Graphics.TEXT_JUSTIFY_CENTER);

        var msg = (statusMsg.length() > 0) ? statusMsg : (paired ? "Chờ tuyến mới" : "Nhập mã tuyến ở Cài đặt");
        var safeMsg = _truncateText(dc, msg, _viFont, 188);
        dc.setColor(COL_TEXT, Graphics.COLOR_TRANSPARENT);
        dc.drawText(CENTER_X, 96, _viFont, safeMsg, Graphics.TEXT_JUSTIFY_CENTER);

        dc.setColor(COL_ROUTE_CORE, Graphics.COLOR_TRANSPARENT);
        dc.drawText(CENTER_X, 130, _viFont, "START: Thử lại", Graphics.TEXT_JUSTIFY_CENTER);
        dc.setColor(COL_MUTED, Graphics.COLOR_TRANSPARENT);
        dc.drawText(CENTER_X, 154, _viFont, paired ? "Gửi tuyến rồi nhấn START" : "Giữ UP: Ghép nối", Graphics.TEXT_JUSTIFY_CENTER);
        dc.drawText(CENTER_X, 178, _viFont, (VehiclePrefs.pending ? "Sắp dùng: " : "Dự kiến: ") + VehiclePrefs.label(VehiclePrefs.saved == 0 ? 1 : VehiclePrefs.saved), Graphics.TEXT_JUSTIFY_CENTER);
        dc.drawText(CENTER_X, 224, _viFont, "BACK: Thoát", Graphics.TEXT_JUSTIFY_CENTER);
    }

    private function _drawWorldLine(
        dc as Graphics.Dc,
        x0 as Float, y0 as Float,
        x1 as Float, y1 as Float,
        px as Float, py as Float,
        sinH as Float, cosH as Float,
        scale as Float
    ) as Void {
        var dx0 = x0 - px;
        var dy0 = y0 - py;
        var sx0 = (CENTER_X + (dx0 * cosH - dy0 * sinH) * scale).toNumber();
        var sy0 = (RIDER_Y  - (dx0 * sinH + dy0 * cosH) * scale).toNumber();

        var dx1 = x1 - px;
        var dy1 = y1 - py;
        var sx1 = (CENTER_X + (dx1 * cosH - dy1 * sinH) * scale).toNumber();
        var sy1 = (RIDER_Y  - (dx1 * sinH + dy1 * cosH) * scale).toNumber();

        dc.drawLine(sx0, sy0, sx1, sy1);
    }

    private function _drawDebugOverlay(
        dc as Graphics.Dc,
        sim as NavSimulator,
        zoomM as Number,
        ptsEval as Number,
        roadsDrawn as Number
    ) as Void {
        var bx = 24;
        var by = 52;
        var bw = 212;
        var bh = 122;

        dc.setColor(COL_CARD_BG, COL_CARD_BG);
        dc.fillRectangle(bx, by, bw, bh);
        dc.setColor(COL_ROUTE_CORE, Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(2);
        dc.drawRectangle(bx, by, bw, bh);

        var stats = System.getSystemStats();
        var freeKb = stats.freeMemory / 1024;
        var totalKb = stats.totalMemory / 1024;

        dc.setColor(COL_TEXT, Graphics.COLOR_TRANSPARENT);
        dc.drawText(bx + 7, by + 5, Graphics.FONT_XTINY,
            "Mem: " + freeKb + "/" + totalKb + " KB", Graphics.TEXT_JUSTIFY_LEFT);
        dc.drawText(bx + 7, by + 23, Graphics.FONT_XTINY,
            "Pts: " + ptsEval + "/" + MAX_POINTS_PER_FRAME + " (" + roadsDrawn + " seg)", Graphics.TEXT_JUSTIFY_LEFT);
        dc.drawText(bx + 7, by + 41, Graphics.FONT_XTINY,
            "Draw: " + lastRenderMs + "ms BM:" + _lastBasemapTag, Graphics.TEXT_JUSTIFY_LEFT);
        dc.drawText(bx + 7, by + 59, Graphics.FONT_XTINY,
            "Z:" + zoomM + "m " + (sim.simMode ? "SIM" : "GPS") + " " + (sim.isPaused ? "PAUSE" : "RUN"), Graphics.TEXT_JUSTIFY_LEFT);
        dc.drawText(bx + 7, by + 77, Graphics.FONT_XTINY,
            "GNSS:" + _gnss.getModeShort(_gnss.getSelectedMode()) + " " + _gnss.getSupportSummary(), Graphics.TEXT_JUSTIFY_LEFT);
        dc.drawText(bx + 7, by + 95, Graphics.FONT_XTINY,
            "T#" + sim.nextManeuverIdx + " " + sim.distToTurnM.toNumber() + "m S" + sim.alertStage + " RR:" + (sim.autoRerouteEnabled ? "1" : "0"), Graphics.TEXT_JUSTIFY_LEFT);
    }

    private function _formatDistShort(distM as Number) as String {
        if (distM < 0) { distM = 0; }
        if (distM >= 1000) {
            return (distM / 1000).toString() + "," + ((distM % 1000) / 100).toString() + "km";
        }
        return distM.toString() + "m";
    }

    //! Dinh dang khoang cach theo dau phay tieng Viet (vd: "1,1 km", "80 m")
    private function _formatDistComma(distM as Float) as String {
        var d = distM.toNumber();
        if (d < 0) { d = 0; }
        if (d >= 1000) {
            var kmInt = d / 1000;
            var kmDec = (d % 1000) / 100;
            return kmInt.toString() + "," + kmDec.toString() + " km";
        }
        return d.toString() + " m";
    }

    private function _truncateText(dc as Graphics.Dc, text as String, font as Graphics.FontType, maxW as Number) as String {
        if (dc.getTextWidthInPixels(text, font) <= maxW) {
            return text;
        }
        var len = text.length();
        while (len > 4) {
            len--;
            var sub = text.substring(0, len);
            if (sub != null) {
                var candidate = sub + "...";
                if (dc.getTextWidthInPixels(candidate, font) <= maxW) {
                    return candidate;
                }
            }
        }
        return "...";
    }
}
