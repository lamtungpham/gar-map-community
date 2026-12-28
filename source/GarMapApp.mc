import Toybox.Application;
import Toybox.Application.Storage;
import Toybox.Application.Properties;
import Toybox.Lang;
import Toybox.System;
import Toybox.WatchUi;

//! Entry point GarMap Beta 0.5.2:
//! - Dong bo hop thu foreground an toan: khi mo app, khi bam START (neu chua kiem tra duoc trong phien),
//!   khi bam Kiem tra tuyen / Nhan tuyen trong menu, hoac khi doi cai dat. KHONG lap nen.
//! - Bao ve khi dang dan duong: neu co tuyen moi tu web/phim tat luc dang chay, CHI bao cho nhan, khong tu ghi de.
//! - Tu dinh tuyen lai (autoReroute, mac dinh BAT) khi lech duong lien tuc, KHONG chan man hinh ban do.
//! - Giu nguyen tuyen offline cu neu mat mang / loi / bi thu hoi token.
//! - Van ho tro ma tuyen 6 ky tu trong settings lam duong du phong.
class GarMapApp extends Application.AppBase {
    public static const APP_VERSION = "0.5.2";

    private var _route as RouteData?;
    private var _gnss as GnssConfig?;
    private var _tileLoader as TileLoader?;
    private var _sim as NavSimulator?;
    private var _renderer as MapRenderer?;
    private var _sync as RouteSync?;
    private var _decoder as RouteDecoder?;
    private var _lastCode as String = "";
    private var _lastGnssProp as Number = -99;
    private var _lastAutoRrProp as Boolean = true;
    private var _lastBasemapProp as Number = 0;
    private var _pendingNotice as String = "";
    private var _pairBusyMsg as String = "";
    private var _activeBackendUrl as String = "https://garmap.example.com";
    private var _syncFromStaging as Boolean = false;
    private var _inRerouteDecode as Boolean = false;
    private var _inboxCheckedInSession as Boolean = false;
    private var _deferredInboxVer as Number = 0;

    public function initialize() {
        Application.AppBase.initialize();
    }

    public function onStart(state as Dictionary?) as Void {
        _route = new RouteData();
        _gnss = new GnssConfig();
        _tileLoader = new TileLoader();
        _renderer = new MapRenderer(_route as RouteData, _gnss as GnssConfig);
        (_renderer as MapRenderer).setTileLoader(_tileLoader as TileLoader);
        _sim = new NavSimulator(_route as RouteData, _gnss as GnssConfig, method(:onUiUpdate), method(:onRerouteNeeded));
        _decoder = new RouteDecoder(_route as RouteData, method(:onDecodeReady), method(:onDecodeError));
        _sync = new RouteSync(method(:onSyncComplete), method(:onSyncError), method(:onSyncProgress));

        var saved = Storage.getValue("mapDark");
        var dark = _readBoolProp("mapDark", saved instanceof Boolean ? saved : false);
        (_renderer as MapRenderer).applyTheme(dark);
        if (!(saved instanceof Boolean) || saved != dark) { Storage.setValue("mapDark", dark); }
        _lastBasemapProp = _readNumProp("basemapMode", RouteStorage.getBasemapMode());
        (_tileLoader as TileLoader).setBasemapMode(_lastBasemapProp);
        _lastGnssProp = _readNumProp("gnssMode", (_gnss as GnssConfig).getSelectedMode());
        VehiclePrefs.restore();
        RouteSync.restoreStatus();
        var storedRr = RouteStorage.getAutoReroute();
        _lastAutoRrProp = _readBoolProp("autoReroute", storedRr);
        RouteStorage.setAutoReroute(_lastAutoRrProp);
        (_sim as NavSimulator).setAutoRerouteEnabled(_lastAutoRrProp);

        _bootstrapRoute();
    }

    public function onStop(state as Dictionary?) as Void {
        if (_decoder != null) {
            (_decoder as RouteDecoder).stop();
        }
        if (_tileLoader != null) {
            (_tileLoader as TileLoader).reset();
        }
        if (_sim != null) {
            (_sim as NavSimulator).stop();
        }
    }

    public function onSettingsChanged() as Void {
        VehiclePrefs.syncProperty();
        var dark = _readBoolProp("mapDark", (_renderer as MapRenderer).dark);
        if (dark != (_renderer as MapRenderer).dark) {
            setTheme(dark);
        }
        var bmProp = _readNumProp("basemapMode", _lastBasemapProp);
        if (bmProp != _lastBasemapProp) {
            setBasemapMode(bmProp);
        }
        var gnssProp = _readNumProp("gnssMode", _lastGnssProp);
        if (gnssProp != _lastGnssProp && _gnss != null) {
            if ((_gnss as GnssConfig).isModeSupported(gnssProp)) {
                changeGnssMode(gnssProp);
            } else if ((_gnss as GnssConfig).isModeSupported(_lastGnssProp)) {
                Properties.setValue("gnssMode", _lastGnssProp);
            }
        }
        // Chỉ khởi tạo lại điều hướng nếu cấu hình ngoài giao diện thay đổi.
        if (!_lastCode.equals(_readStrProp("routeCode", "").toUpper()) ||
            !_activeBackendUrl.equals(_readStrProp("backendUrl", "https://garmap.example.com")) ||
            _readBoolProp("simMode", false) != (_sim as NavSimulator).simMode ||
            _readBoolProp("autoReroute", _lastAutoRrProp) != _lastAutoRrProp) {
            _bootstrapRoute();
        }
        WatchUi.requestUpdate();
    }

    public function setTheme(dark as Boolean) as Void {
        (_renderer as MapRenderer).applyTheme(dark);
        if (_tileLoader != null) {
            (_tileLoader as TileLoader).reset();
        }
        Storage.setValue("mapDark", dark);
        if (_readBoolProp("mapDark", !dark) != dark) {
            Properties.setValue("mapDark", dark);
        }
        WatchUi.requestUpdate();
    }

    public function getBasemapMode() as Number {
        return (_tileLoader != null) ? (_tileLoader as TileLoader).basemapMode : RouteStorage.getBasemapMode();
    }

    public function setBasemapMode(mode as Number) as Void {
        var clean = (mode == TileLoader.MODE_VECTOR) ? TileLoader.MODE_VECTOR : TileLoader.MODE_AUTO;
        _lastBasemapProp = clean;
        if (_tileLoader != null) {
            (_tileLoader as TileLoader).setBasemapMode(clean);
        } else {
            RouteStorage.setBasemapMode(clean);
        }
        if (_readNumProp("basemapMode", -1) != clean) {
            Properties.setValue("basemapMode", clean);
        }
        WatchUi.requestUpdate();
    }

    public function toggleBasemapMode() as Void {
        setBasemapMode(getBasemapMode() == TileLoader.MODE_VECTOR ? TileLoader.MODE_AUTO : TileLoader.MODE_VECTOR);
    }

    public function retryLoadOrSync() as Void {
        _bootstrapRoute();
    }

    public function getPairBusyMsg() as String {
        return _pairBusyMsg;
    }

    public function getDeferredInboxVer() as Number {
        return _deferredInboxVer;
    }

    public function isActivelyNavigating() as Boolean {
        if (_route == null || _sim == null) {
            return false;
        }
        var route = _route as RouteData;
        var sim = _sim as NavSimulator;
        if (!route.hasRoute || !route.isRealRoute || sim.isPaused) {
            return false;
        }
        var hasMotionSource = sim.hasGpsFix || sim.simMode;
        if (!hasMotionSource) {
            return false;
        }
        return (sim.progressM >= 15.0f || sim.speedKmh >= 5.0f);
    }

    public function onMapStartPressed() as Void {
        if (_sim == null || _renderer == null || _sync == null) {
            return;
        }
        var sim = _sim as NavSimulator;
        var renderer = _renderer as MapRenderer;
        var sync = _sync as RouteSync;

        if (renderer.overview || renderer.focusTurn) {
            renderer.resetView();
            if (!renderer.newRoute) { return; }
        }
        renderer.newRoute = false;
        sim.togglePause();

        if (sim.isPaused && _deferredInboxVer > 0) {
            renderer.showNotice("Giữ UP nhận tuyến mới", 4000);
            WatchUi.requestUpdate();
            return;
        }

        if (!sim.isPaused && !_inboxCheckedInSession && !sync.isSyncing && !sim.isRerouting && !_inRerouteDecode) {
            var watchTok = RouteStorage.getWatchToken();
            var pairState = RouteStorage.getPairState();
            if (watchTok != null && !pairState.equals("REVOKED") && !pairState.equals("NONE")) {
                _startOneShotInboxCheck(false, false);
            }
        }
    }

    private function _startOneShotInboxCheck(forceAccept as Boolean, showFullSyncIfEmpty as Boolean) as Void {
        var watchTok = RouteStorage.getWatchToken();
        if (watchTok == null) {
            _pairBusyMsg = "Chưa ghép nối";
            WatchUi.requestUpdate();
            return;
        }
        var sync = _sync as RouteSync;
        var sim = _sim as NavSimulator;
        var renderer = _renderer as MapRenderer;
        var route = _route as RouteData;
        if (sync.isSyncing || sim.isRerouting || (_decoder as RouteDecoder).isDecoding || _inRerouteDecode) {
            return;
        }

        _activeBackendUrl = _readStrProp("backendUrl", "https://garmap.example.com");
        _lastPoll = System.getTimer();
        var deferDl = (!forceAccept && (isActivelyNavigating() ||
            (_quiet && route.hasRoute && sim.isPaused && !renderer.newRoute)));
        RouteSync.lastCheck = "Đang kiểm tra";
        _pairBusyMsg = "Đang kiểm tra tuyến mới...";
        if (showFullSyncIfEmpty && !route.hasRoute) {
            renderer.isInboxSync = true;
            renderer.appState = "SYNCING";
            renderer.syncCode = "";
            renderer.syncLoaded = 0;
            renderer.syncTotal = 0;
        } else if (route.hasRoute && !_quiet) {
            renderer.showNotice("Đang kiểm tra tuyến mới...", 3500);
        }
        WatchUi.requestUpdate();

        sync.startInboxCheck(
            _activeBackendUrl,
            watchTok,
            RouteStorage.getInboxAckedVersion(),
            deferDl,
            method(:onInboxNoUpdate),
            method(:onInboxRevoked),
            method(:onInboxDeferred)
        );
    }

    public function toggleAutoReroute() as Void {
        var next = !RouteStorage.getAutoReroute();
        RouteStorage.setAutoReroute(next);
        _lastAutoRrProp = next;
        if (_sim != null) {
            (_sim as NavSimulator).setAutoRerouteEnabled(next);
        }
        System.println("[GarMap] AutoReroute=" + (next ? "ON" : "OFF"));
    }

    public function triggerPairingStart() as Void {
        if (RouteStorage.getPairState().equals("PAIRED")) { return; }
        _activeBackendUrl = _readStrProp("backendUrl", "https://garmap.example.com");
        _pairBusyMsg = "Đang tạo mã...";
        WatchUi.requestUpdate();
        (_sync as RouteSync).startPairing(_activeBackendUrl, method(:onPairStarted), method(:onPairError));
    }

    public function onPairStarted(pairCode as String) as Void {
        _pairBusyMsg = "";
        WatchUi.requestUpdate();
    }

    public function onPairError(msg as String) as Void {
        _pairBusyMsg = msg;
        WatchUi.requestUpdate();
    }

    public function triggerInboxCheck(forceAccept as Boolean) as Void {
        var watchTok = RouteStorage.getWatchToken();
        if (watchTok == null) {
            _pairBusyMsg = "Chưa ghép nối";
            WatchUi.requestUpdate();
            return;
        }
        _startOneShotInboxCheck(forceAccept, true);
    }

    public function changeGnssMode(modeId as Number) as Void {
        if (_gnss != null && (_gnss as GnssConfig).setSelectedMode(modeId)) {
            _lastGnssProp = modeId;
            if (_sim != null) {
                (_sim as NavSimulator).applyGnssModeChange();
            }
            WatchUi.requestUpdate();
        }
    }

    public function toggleTrafficOption(bit as Number) as Void {
        RouteStorage.toggleTrafficOption(bit);
        (_sim as NavSimulator).reloadTrafficOptions();
    }

    public function plannedStart() as String {
        var sim = _sim as NavSimulator;
        if (!sim.freshFix()) { return "Chờ định vị"; }
        var dist = Toybox.Math.sqrt(sim.posX * sim.posX + sim.posY * sim.posY).toNumber();
        if (dist >= 1000) { return "Cách đầu " + (dist.toFloat() / 1000.0f).format("%.1f") + " km"; }
        return "Cách đầu " + dist.toString() + " m";
    }

    private var _switchTo as Number = 0;

    public function canSwitch() as Boolean {
        return (_route as RouteData).isRealRoute && (_route as RouteData).hasRoute && (_sim as NavSimulator).freshFix();
    }

    public function chooseVehicle(n as Number) as Void {
        var renderer = _renderer as MapRenderer;
        var sim = _sim as NavSimulator;
        if (sim.isRerouting || (_sync as RouteSync).isSyncing || (_decoder as RouteDecoder).isDecoding) {
            renderer.showNotice("Đang tải, hãy thử lại", 3000);
        } else if (n == 0 || !canSwitch()) {
            VehiclePrefs.save(n, true);
            renderer.showNotice("Sắp dùng: " + VehiclePrefs.label(n), 3500);
        } else {
            _switchTo = n;
            if (!sim.manualReroute()) { _switchTo = 0; }
        }
        WatchUi.requestUpdate();
    }

    public function vehicleLabel() as String {
        var route = _route as RouteData;
        return route.hasRoute ? route.vehicleLabel() : "Trống";
    }

    public function recalculate() as Void {
        var sim = _sim as NavSimulator;
        if (!sim.manualReroute()) {
            (_renderer as MapRenderer).showNotice(sim.freshFix() ? "Đang bận, thử lại" : "Cần GPS ổn định", 3500);
        }
        WatchUi.requestUpdate();
    }

    public function clearRoute() as Void {
        var renderer = _renderer as MapRenderer;
        if ((_sync as RouteSync).isSyncing || (_decoder as RouteDecoder).isDecoding) {
            renderer.showNotice("Đang bận, thử lại", 3000);
            return;
        }
        routeGeneration++;
        RouteStorage.clearLocalRoute();
        if (_tileLoader != null) {
            (_tileLoader as TileLoader).reset();
        }
        (_route as RouteData).hasRoute = false;
        (_sim as NavSimulator).isPaused = false;
        (_sim as NavSimulator).stop();
        (_sim as NavSimulator).start();
        _lastCode = "";
        Properties.setValue("routeCode", "");
        renderer.appState = "NO_ROUTE";
        renderer.newRoute = false;
        renderer.statusMsg = "Đã xóa trên đồng hồ";
        renderer.resetView();
        WatchUi.requestUpdate();
    }

    public function onRerouteNeeded(curLat as Double, curLon as Double) as Void {
        var route = _route as RouteData;
        var sim = _sim as NavSimulator;
        var sync = _sync as RouteSync;
        var renderer = _renderer as MapRenderer;

        if (!route.isRealRoute || !route.hasRoute || sync.isSyncing || (_decoder as RouteDecoder).isDecoding || _inRerouteDecode) {
            return;
        }
        _activeBackendUrl = _readStrProp("backendUrl", "https://garmap.example.com");
        var dest = route.getDestLatLon();
        var remWps = route.getRemainingWaypoints();
        var watchTok = RouteStorage.getWatchToken();
        var fallbackCode = route.routeCode;

        sim.isRerouting = true;
        renderer.rerouteStatus = _switchTo > 0 ? "Tính lại: " + VehiclePrefs.label(_switchTo) : "Đang tính lại tuyến...";
        WatchUi.requestUpdate();

        sync.startReroute(
            _activeBackendUrl,
            watchTok,
            fallbackCode,
            curLat,
            curLon,
            dest[0],
            dest[1],
            remWps,
            route.trafficMask,
            _switchTo > 0 ? VehiclePrefs.mode(_switchTo) : route.vehicleMode
        );
    }

    private function _readNumProp(key as String, fallback as Number) as Number {
        var v = Properties.getValue(key);
        if (v instanceof Number) {
            return v as Number;
        }
        return fallback;
    }

    private function _readStrProp(key as String, fallback as String) as String {
        var v = Properties.getValue(key);
        if (v instanceof String) {
            return v as String;
        }
        return fallback;
    }

    private function _readBoolProp(key as String, fallback as Boolean) as Boolean {
        var v = Properties.getValue(key);
        if (v instanceof Boolean) {
            return v as Boolean;
        }
        return fallback;
    }

    private function _bootstrapRoute() as Void {
        var route = _route as RouteData;
        var sim = _sim as NavSimulator;
        var renderer = _renderer as MapRenderer;
        var sync = _sync as RouteSync;
        var decoder = _decoder as RouteDecoder;

        var cfgCode = _readStrProp("routeCode", "").toUpper();
        _lastCode = cfgCode;
        _activeBackendUrl = _readStrProp("backendUrl", "https://garmap.example.com");
        _syncTileContext();
        var simMode = _readBoolProp("simMode", false);
        var autoRrProp = _readBoolProp("autoReroute", _lastAutoRrProp);
        if (autoRrProp != _lastAutoRrProp) {
            _lastAutoRrProp = autoRrProp;
            RouteStorage.setAutoReroute(autoRrProp);
            sim.setAutoRerouteEnabled(autoRrProp);
        }

        sim.setSimMode(simMode);

        var storedStatus = RouteStorage.checkStoredStatus();
        var meta = RouteStorage.getMeta();
        var storedCode = "";
        if (meta != null) {
            var scObj = meta.get("code");
            if (scObj instanceof String) {
                storedCode = (scObj as String).toUpper();
            }
        }

        // Mã đã dùng không được ghi đè tuyến từ hộp thư hoặc reroute khi mở lại.
        if (storedStatus.equals("ok") && cfgCode.length() >= 3 && cfgCode.equals(storedCode)) {
            _lastCode = "";
            Properties.setValue("routeCode", "");
        }
        // 1) Duong du phong: nguoi dung chu dong nhap ma tuyen 6 ky tu moi
        var paired = RouteStorage.getWatchToken() != null && RouteStorage.getPairState().equals("PAIRED");
        var pairState = RouteStorage.getPairState();
        if (paired || (pairState.equals("PENDING") && RouteStorage.getWatchToken() != null)) {
            // One decoder and one staging area. Never start two decodes during launch.
            _startOneShotInboxCheck(false, true);
            return;
        }
        if (cfgCode.length() >= 3 && !cfgCode.equals(storedCode)) {
            _loadFallback(cfgCode);
            return;
        }

        // 3) Khong ghep noi -> mo tuyen offline da luu neu con han
        if (storedStatus.equals("ok")) {
            _syncFromStaging = false;
            renderer.appState = "DECODING";
            renderer.syncCode = storedCode;
            System.println("[GarMap] Loading stored offline route");
            decoder.startDecode();
            return;
        }

        if (cfgCode.length() >= 3 && storedStatus.equals("expired")) {
            renderer.appState = "ERROR";
            renderer.statusMsg = "Mã tuyến hết hạn";
            System.println("[GarMap] Stored route expired");
            return;
        }

        if (cfgCode.length() >= 3) {
            renderer.isInboxSync = false;
            renderer.appState = "SYNCING";
            renderer.syncCode = cfgCode;
            sync.startSync(_activeBackendUrl, cfgCode);
            return;
        }

        // 4) Khong co ma va chua co tuyen luu: chi nap DEMO khi bat simMode ro rang
        if (simMode) {
            route.loadMockDemo();
            sim.onRouteLoaded();
            renderer.appState = "READY";
            System.println("[GarMap] Loaded separate MOCK DEMO (simMode=true, no real route)");
        } else {
            renderer.appState = "NO_ROUTE";
            renderer.statusMsg = "Ghép nối hoặc nhập mã";
            System.println("[GarMap] No route code, not paired, no stored route");
        }
    }

    private function _loadFallback(cfgCode as String) as Void {
        var renderer = _renderer as MapRenderer;
        var sync = _sync as RouteSync;
        if (sync.isSyncing || _inRerouteDecode) { return; }
        renderer.isInboxSync = false;
        renderer.appState = "SYNCING";
        renderer.syncCode = cfgCode;
        renderer.syncLoaded = 0;
        renderer.syncTotal = 0;
        sync.startSync(_activeBackendUrl, cfgCode);
    }

    public function onInboxNoUpdate(isPaired as Boolean) as Void {
        _inboxCheckedInSession = true;
        _deferredInboxVer = 0;
        _pairBusyMsg = "";
        var renderer = _renderer as MapRenderer;
        var route = _route as RouteData;
        renderer.deferredInboxVer = 0;
        var silent = _quiet;
        _quiet = false;
        if (silent && route.hasRoute) { return; }
        if (route.hasRoute) {
            renderer.appState = "READY";
            renderer.showNotice(isPaired ? "Không có tuyến mới" : "Chưa ghép nối trên web", 2500);
            WatchUi.requestUpdate();
            return;
        }
        if ((_decoder as RouteDecoder).isDecoding) { return; }
        if (RouteStorage.checkStoredStatus().equals("ok")) {
            _syncFromStaging = false;
            renderer.appState = "DECODING";
            (_decoder as RouteDecoder).startDecode();
            WatchUi.requestUpdate();
            return;
        }
        var simMode = _readBoolProp("simMode", false);
        if (simMode) {
            route.loadMockDemo();
            (_sim as NavSimulator).onRouteLoaded();
            renderer.appState = "READY";
        } else {
            renderer.appState = "NO_ROUTE";
            renderer.statusMsg = isPaired ? "Hộp thư trống" : "Chưa ghép nối";
        }
        WatchUi.requestUpdate();
    }

    public function onInboxDeferred(ver as Number) as Void {
        _quiet = false;
        _inboxCheckedInSession = true;
        _deferredInboxVer = ver;
        _pairBusyMsg = "";
        var renderer = _renderer as MapRenderer;
        renderer.deferredInboxVer = ver;
        renderer.deferredVehicle = (_sync as RouteSync).pendingLabel;
        renderer.appState = "READY";
        renderer.showNotice("Tuyến mới: " + renderer.deferredVehicle, 4500);
        WatchUi.requestUpdate();
    }

    public function onInboxRevoked() as Void {
        _quiet = false;
        _inboxCheckedInSession = true;
        _deferredInboxVer = 0;
        (_renderer as MapRenderer).deferredInboxVer = 0;
        _pairBusyMsg = "Cần ghép nối lại";
        _preserveRouteOrShowError("Cần ghép nối lại");
    }

    public function onSyncProgress() as Void {
        _quiet = false;
        var renderer = _renderer as MapRenderer;
        var sync = _sync as RouteSync;
        if (sync.isRerouteMode) {
            // Non-blocking: giu man hinh ban do va chi hien pill trang thai nho
            renderer.rerouteStatus = (sync.totalChunks > 0)
                ? ("Tính lại tuyến " + sync.loadedChunks.toString() + "/" + sync.totalChunks.toString())
                : "Đang tính lại tuyến...";
            WatchUi.requestUpdate();
            return;
        }
        renderer.isInboxSync = sync.isInboxMode;
        renderer.appState = "SYNCING";
        renderer.syncCode = sync.activeCode;
        renderer.syncLoaded = sync.loadedChunks;
        renderer.syncTotal = sync.totalChunks;
        WatchUi.requestUpdate();
    }

    public function onSyncComplete() as Void {
        _pairBusyMsg = "";
        var renderer = _renderer as MapRenderer;
        var decoder = _decoder as RouteDecoder;
        var sync = _sync as RouteSync;
        _syncFromStaging = true;
        _inRerouteDecode = sync.isRerouteMode;
        if (_inRerouteDecode) {
            renderer.rerouteStatus = "Đang áp dụng tuyến mới...";
        } else {
            renderer.appState = "DECODING";
        }
        decoder.startDecodeStaged();
        WatchUi.requestUpdate();
    }

    public function onSyncError(msg as String) as Void {
        _quiet = false;
        var sync = _sync as RouteSync;
        var sim = _sim as NavSimulator;
        var renderer = _renderer as MapRenderer;
        if (sync.isRerouteMode || sim.isRerouting) {
            sync.isRerouteMode = false;
            _switchTo = 0;
            sim.onRerouteFailed();
            renderer.rerouteStatus = "";
            renderer.showNotice("Chưa đổi - Giữ tuyến cũ", 4000);
            WatchUi.requestUpdate();
            return;
        }
        _pairBusyMsg = "";
        _preserveRouteOrShowError(msg);
    }

    private function _preserveRouteOrShowError(msg as String) as Void {
        var renderer = _renderer as MapRenderer;
        var route = _route as RouteData;
        if (route.hasRoute) {
            renderer.appState = "READY";
            renderer.showNotice(msg + " - Giữ tuyến cũ", 4000);
            WatchUi.requestUpdate();
            return;
        }
        if (RouteStorage.checkStoredStatus().equals("ok")) {
            _pendingNotice = msg + " - Giữ tuyến cũ";
            _syncFromStaging = false;
            renderer.appState = "DECODING";
            (_decoder as RouteDecoder).startDecode();
            WatchUi.requestUpdate();
            return;
        }
        renderer.appState = "ERROR";
        renderer.statusMsg = msg;
        WatchUi.requestUpdate();
    }

    public var routeGeneration as Number = 0;

    public function onDecodeReady() as Void {
        routeGeneration++;
        var renderer = _renderer as MapRenderer;
        var sim = _sim as NavSimulator;
        var sync = _sync as RouteSync;
        if (_tileLoader != null) {
            (_tileLoader as TileLoader).reset();
        }
        _syncTileContext();

        if (_inRerouteDecode) {
            _inRerouteDecode = false;
            sync.isRerouteMode = false;
            _syncFromStaging = false;
            renderer.rerouteStatus = "";
            if (_switchTo > 0) {
                VehiclePrefs.save(_switchTo, false);
                _switchTo = 0;
            }
            renderer.resetView();
            sim.onRerouteApplied();
            renderer.appState = "READY";
            renderer.showNotice("Đã tính lại tuyến", 3000);
            WatchUi.requestUpdate();
            return;
        }

        if (_syncFromStaging && _lastCode.length() > 0) {
            _lastCode = "";
            Properties.setValue("routeCode", "");
        }
        if (_syncFromStaging && sync.isInboxMode && sync.pendingInboxVersion > 0) {
            var ver = sync.pendingInboxVersion;
            if (VehiclePrefs.pending && VehiclePrefs.saved == sync.requestedOnce) {
                VehiclePrefs.save(VehiclePrefs.saved, false);
            }
            _inboxCheckedInSession = true;
            _deferredInboxVer = 0;
            renderer.deferredInboxVer = 0;
            RouteStorage.setInboxAckedVersion(ver);
            var watchTok = RouteStorage.getWatchToken();
            if (watchTok != null) {
                sync.sendInboxAck(_activeBackendUrl, watchTok, ver);
            }
            sync.pendingInboxVersion = 0;
            var meta = RouteStorage.getMeta();
            var source = meta != null ? meta.get("vehicleSource") : null;
            var prefix = "Đã nhận: ";
            if (source instanceof String) {
                if (source.equals("google_maps")) { prefix = "Google Maps: "; }
                else if (source.equals("fallback")) { prefix = "Mặc định: "; }
                else if (source.equals("shortcut")) { prefix = "Phím tắt: "; }
                else if (source.equals("watch")) { prefix = "Đồng hồ: "; }
                else if (source.equals("saved")) { prefix = "Đã lưu: "; }
            }
            var hint = meta != null ? meta.get("destinationHint") : null;
            _pendingNotice = hint instanceof String && hint.length() > 0 ? "Đến " + hint : prefix + vehicleLabel();
            renderer.newRoute = true;
            sim.isPaused = true;
        }
        _syncFromStaging = false;

        renderer.resetView();
        sim.onRouteLoaded();
        sim.start();
        renderer.appState = "READY";
        if (_pendingNotice.length() > 0) {
            renderer.showNotice(_pendingNotice, 3500);
            _pendingNotice = "";
        }
        WatchUi.requestUpdate();
    }

    public function onDecodeError(msg as String) as Void {
        RouteSync.lastCheck = "Không đọc được tuyến";
        if (_inRerouteDecode) {
            _inRerouteDecode = false;
            (_sync as RouteSync).isRerouteMode = false;
            _switchTo = 0;
            (_sim as NavSimulator).onRerouteFailed();
            (_renderer as MapRenderer).rerouteStatus = "";
            (_renderer as MapRenderer).showNotice("Lỗi - Giữ tuyến cũ", 3500);
            WatchUi.requestUpdate();
            return;
        }
        _preserveRouteOrShowError(msg);
    }

    public function getInitialView() as [WatchUi.Views] or [WatchUi.Views, WatchUi.InputDelegates] {
        var view = new MapView(_sim as NavSimulator, _renderer as MapRenderer);
        var delegate = new MapInputDelegate(self, _gnss as GnssConfig, _renderer as MapRenderer);
        return [view, delegate];
    }

    private function _syncTileContext() as Void {
        if (_renderer == null) { return; }
        var busy = (_sync != null && (_sync as RouteSync).isSyncing) ||
            (_decoder != null && (_decoder as RouteDecoder).isDecoding) ||
            (_sim != null && (_sim as NavSimulator).isRerouting) ||
            _inRerouteDecode;
        (_renderer as MapRenderer).setTileContext(_activeBackendUrl, busy);
    }

    public function resetPreferences() as Void {
        VehiclePrefs.save(0, false);
        setTheme(false);
        setBasemapMode(TileLoader.MODE_VECTOR);
        var gps = _gnss as GnssConfig;
        if (gps.isModeSupported(0)) { changeGnssMode(0); }
        Storage.setValue(RouteStorage.KEY_TRAFFIC_OPTIONS, 15);
        (_sim as NavSimulator).reloadTrafficOptions();
        if (!RouteStorage.getAutoReroute()) { toggleAutoReroute(); }
        (_renderer as MapRenderer).resetView();
    }

    public function environment() as String {
        return _activeBackendUrl.equals("https://garmap.example.com") ? "Chưa cấu hình" : "Tùy chỉnh";
    }

    public function backendHost() as String {
        var url = _activeBackendUrl;
        var schemeEnd = url.find("://");
        if (schemeEnd != null) {
            url = url.substring(schemeEnd + 3, url.length());
        }
        var pathStart = url.find("/");
        if (pathStart != null) {
            url = url.substring(0, pathStart);
        }
        return url;
    }

    private var _lastPoll as Number = 0;
    private var _quiet as Boolean = false;

    public function onUiUpdate() as Void {
        _syncTileContext();
        // Only in the foreground. No GPS or heading is included in this request.
        if (System.getTimer() - _lastPoll >= 60000 && _deferredInboxVer == 0 &&
            RouteStorage.getPairState().equals("PAIRED") && !(_sync as RouteSync).isSyncing &&
            !(_sim as NavSimulator).isRerouting && !(_decoder as RouteDecoder).isDecoding) {
            _quiet = true;
            _startOneShotInboxCheck(false, false);
        }
        WatchUi.requestUpdate();
    }
}
