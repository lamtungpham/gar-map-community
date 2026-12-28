import Toybox.Application.Storage;
import Toybox.Lang;
import Toybox.Test;
import Toybox.WatchUi;

(:test)
function themeLayoutTest(logger as Test.Logger) as Boolean {
    var gps = new GnssConfig();
    var route = new RouteData();
    route.loadMockDemo();
    Test.assertEqual(2, route.trafficCount);
    Test.assert(route.limitsFresh);
    Test.assertEqual(5, route.nearby.size());
    Test.assertEqual(0, route.bgPolys.size());

    var renderer = new MapRenderer(route, gps);
    renderer.applyTheme(true);
    Test.assert(renderer.dark);
    renderer.applyTheme(false);
    Test.assert(!renderer.dark);
    renderer.applyTheme(true);
    Test.assert(renderer.dark);
    return true;
}

(:test)
function zoomStressTest(logger as Test.Logger) as Boolean {
    var gps = new GnssConfig();
    var route = new RouteData();
    var renderer = new MapRenderer(route, gps);
    for (var i = 0; i < 12; i++) {
        renderer.zoomOut();
    }
    Test.assertEqual(400, renderer.getZoomRadiusM());
    Test.assert(!renderer.zoomOut());
    for (var j = 0; j < 12; j++) {
        renderer.zoomIn();
    }
    Test.assertEqual(100, renderer.getZoomRadiusM());
    Test.assert(!renderer.zoomIn());
    return true;
}

(:test)
function exitFlowTest(logger as Test.Logger) as Boolean {
    var app = Toybox.Application.getApp() as GarMapApp;
    var gps = new GnssConfig();
    var route = new RouteData();
    var renderer = new MapRenderer(route, gps);

    // 1) Exit confirmation defaults to "Ở lại" (0), wraps between 0 and 1
    var exitView = new SettingsListView(SettingsListView.EXIT_APP, app, gps, renderer);
    Test.assertEqual(2, exitView.getItemCount());
    Test.assertEqual(0, exitView.selectedIdx);
    exitView.moveSelection(1);
    Test.assertEqual(1, exitView.selectedIdx);
    exitView.moveSelection(1);
    Test.assertEqual(0, exitView.selectedIdx);

    // 2) BACK in overview/focusTurn returns to navigation instead of looping
    var delegate = new MapInputDelegate(app, gps, renderer);
    renderer.appState = "READY";
    renderer.overview = true;
    Test.assert(delegate.onBack());
    Test.assert(!renderer.overview);

    renderer.focusTurn = true;
    Test.assert(delegate.onBack());
    Test.assert(!renderer.focusTurn);

    // 3) BACK on main map opens exit confirm and NEVER flips overview back on
    Test.assert(delegate.onBack());
    Test.assert(!renderer.overview);
    WatchUi.popView(WatchUi.SLIDE_IMMEDIATE);

    // 4) Short ESC key press/release must NOT fire hold exit
    var watcher = new BackHoldWatcher();
    Test.assert(!watcher.onKeyCodePressed(WatchUi.KEY_ESC));
    Test.assert(!watcher.onKeyCodeReleased(WatchUi.KEY_ESC));
    Test.assert(!watcher.consumeIfFired());
    watcher.cancel();
    return true;
}

(:test)
function jumpGate(logger as Test.Logger) as Boolean {
    Test.assert(NavSimulator.excessiveJump(100.0f, 30.0f, 1000));
    Test.assert(!NavSimulator.excessiveJump(18.0f, 1.0f, 1000));
    Test.assert(!NavSimulator.excessiveJump(300.0f, 10.0f, 10000));
    return true;
}

(:test)
function navigationMenus(logger as Test.Logger) as Boolean {
    var app = Toybox.Application.getApp() as GarMapApp;
    var gps = new GnssConfig();
    var route = new RouteData();
    var renderer = new MapRenderer(route, gps);
    var view = new SettingsListView(SettingsListView.DELETE_ROUTE, app, gps, renderer);
    Test.assertEqual(0, view.selectedIdx);
    view.moveSelection(1);
    Test.assertEqual(1, view.selectedIdx);
    var modes = gps.getSupportedModes();
    var gnss = new SettingsListView(SettingsListView.GNSS, app, gps, renderer);
    Test.assertEqual(modes.size() == 0 ? 1 : modes.size(), gnss.getItemCount());
    var expected = [GnssConfig.MODE_GPS_ONLY, GnssConfig.MODE_ALL_SYSTEMS,
                    GnssConfig.MODE_MULTIBAND, GnssConfig.MODE_SAT_IQ] as Array<Number>;
    var idx = 0;
    for (var i = 0; i < expected.size(); i++) {
        if (gps.isModeSupported(expected[i])) {
            Test.assertEqual(expected[i], modes[idx]);
            idx++;
        }
    }
    Test.assertEqual(idx, modes.size());
    if (modes.size() > 0 && gps.isModeSupported(gps.getSelectedMode())) {
        Test.assertEqual(gps.getSelectedMode(), modes[gnss.selectedIdx]);
    }
    Test.assert(!gps.setSelectedMode(99));
    gnss.selectedIdx = 0;
    gnss.moveSelection(-1);
    Test.assertEqual(gnss.getItemCount()-1, gnss.selectedIdx);
    gnss.moveSelection(1);
    Test.assertEqual(0, gnss.selectedIdx);
    renderer.overview = true;
    renderer.zoomIn();
    Test.assert(renderer.manualZoom && !renderer.overview);
    renderer.resetView();
    Test.assert(!renderer.manualZoom);
    return true;
}

(:test)
function hybridBasemapFallbackTest(logger as Test.Logger) as Boolean {
    Test.assertEqual(17, TileLoader.targetZ(100));
    Test.assertEqual(16, TileLoader.targetZ(150));
    Test.assertEqual(16, TileLoader.targetZ(250));
    Test.assertEqual(15, TileLoader.targetZ(400));

    var prevMode = RouteStorage.getBasemapMode();
    try {
        Storage.deleteValue(RouteStorage.KEY_BASEMAP_MODE);
        Test.assertEqual(TileLoader.MODE_VECTOR, RouteStorage.getBasemapMode());
        var loader = new TileLoader();
        loader.setBasemapMode(TileLoader.MODE_AUTO);
        // Without a loaded bitmap, must fall back to clean offline vector
        Test.assert(!loader.isUsableFor(0.0f, 0.0f, 250, false));
        Test.assert(loader.needsEdgeVectorFallback(0.0f, 0.0f, 250));

        // Switching to Vector-only persists and resets tile state
        loader.setBasemapMode(TileLoader.MODE_VECTOR);
        Test.assertEqual(TileLoader.MODE_VECTOR, RouteStorage.getBasemapMode());
        Test.assert(!loader.isUsableFor(0.0f, 0.0f, 250, false));
        loader.setBasemapMode(TileLoader.MODE_AUTO);
        Test.assertEqual(TileLoader.MODE_AUTO, RouteStorage.getBasemapMode());
    } finally {
        RouteStorage.setBasemapMode(prevMode);
    }

    // Label angle normalization keeps text upright in (-PI/2, PI/2]
    var a1 = MapRenderer.normalizeLabelAngle(3.1415926f);
    Test.assert(a1 <= 1.5708f && a1 >= -1.5708f);
    var a2 = MapRenderer.normalizeLabelAngle(-2.5f);
    Test.assert(a2 <= 1.5708f && a2 >= -1.5708f);
    Test.assertEqual("Đinh Lễ", MapRenderer.stripStreetPrefix("Phố Đinh Lễ"));
    Test.assertEqual("Trần Quang Khải", MapRenderer.stripStreetPrefix("Đường Trần Quang Khải"));
    Test.assertEqual("Ngõ 39 Tràng Tiền", MapRenderer.stripStreetPrefix("Ngõ 39 Phố Tràng Tiền"));
    Test.assertEqual("Phố Huế", MapRenderer.stripStreetPrefix("Phố Huế"));
    Test.assertEqual("Đường Láng", MapRenderer.stripStreetPrefix("Đường Láng"));
    Test.assertEqual("Đường tỉnh 743A", MapRenderer.stripStreetPrefix("Đường tỉnh 743A"));
    var route = new RouteData();
    route.loadMockDemo();
    var first = route.nearby[0] as Array;
    Test.assertEqual(5, first.size());
    Test.assertEqual(0, first[4] as Number);
    return true;
}

// Only seed an empty test installation. Never replace existing credentials or a route.
(:test)
function localDeleteIsolation(logger as Test.Logger) as Boolean {
    if (RouteStorage.getMeta() != null || RouteStorage.getWatchToken() != null ||
        Storage.getValue(RouteStorage.KEY_PAIR_STATE) != null ||
        Storage.getValue(RouteStorage.KEY_INBOX_ACK_VER) != null ||
        RouteStorage.getChunk("route", 0) != null) {
        logger.debug("Requires isolated simulator storage");
        return false;
    }
    try {
        Storage.setValue(RouteStorage.KEY_PAIR_STATE, "PAIRED");
        Storage.setValue(RouteStorage.KEY_WATCH_TOKEN, "test-only");
        RouteStorage.setInboxAckedVersion(7);
        var options = RouteStorage.getTrafficOptions();
        for (var i = 0; i < 2; i++) {
            Storage.setValue(RouteStorage.KEY_META, {"routeChunks"=>1, "streetChunks"=>0});
            Storage.setValue(RouteStorage.KEY_ROUTE_PREFIX + "0", "test");
            RouteStorage.clearLocalRoute();
            Test.assert(RouteStorage.getMeta() == null);
            Test.assert(RouteStorage.getChunk("route",0) == null);
            Test.assert(RouteStorage.getPairState().equals("PAIRED"));
            Test.assertEqual("test-only", RouteStorage.getWatchToken());
            Test.assertEqual(7, RouteStorage.getInboxAckedVersion());
            Test.assertEqual(options, RouteStorage.getTrafficOptions());
        }
    } finally {
        Storage.deleteValue(RouteStorage.KEY_PAIR_STATE);
        Storage.deleteValue(RouteStorage.KEY_WATCH_TOKEN);
        Storage.deleteValue(RouteStorage.KEY_INBOX_ACK_VER);
        Storage.deleteValue(RouteStorage.KEY_META);
        Storage.deleteValue(RouteStorage.KEY_ROUTE_PREFIX + "0");
    }
    return true;
}
