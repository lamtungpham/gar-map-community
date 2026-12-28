import Toybox.Graphics;
import Toybox.Lang;
import Toybox.Time;
import Toybox.Time.Gregorian;
import Toybox.Timer;
import Toybox.WatchUi;

//! Menu cuộn bốn dòng, điều khiển bằng nút vật lý.
class SettingsMenuFactory {
    public static function pushMainMenu(app as GarMapApp, gnss as GnssConfig, renderer as MapRenderer) as Void {
        var view = new SettingsListView(SettingsListView.MAIN, app, gnss, renderer);
        var delegate = new SettingsListDelegate(SettingsListView.MAIN, app, gnss, renderer, view);
        WatchUi.pushView(view, delegate, WatchUi.SLIDE_UP);
    }

    public static function pushGnssMenu(app as GarMapApp, gnss as GnssConfig, renderer as MapRenderer) as Void {
        var view = new SettingsListView(SettingsListView.GNSS, app, gnss, renderer);
        var delegate = new SettingsListDelegate(SettingsListView.GNSS, app, gnss, renderer, view);
        WatchUi.pushView(view, delegate, WatchUi.SLIDE_LEFT);
    }

    public static function pushTrafficMenu(app as GarMapApp, gnss as GnssConfig, renderer as MapRenderer) as Void {
        var view = new SettingsListView(SettingsListView.TRAFFIC, app, gnss, renderer);
        var delegate = new SettingsListDelegate(SettingsListView.TRAFFIC, app, gnss, renderer, view);
        WatchUi.pushView(view, delegate, WatchUi.SLIDE_LEFT);
    }

    public static function pushPairingView(app as GarMapApp) as Void {
        var view = new PairingView(app);
        var delegate = new PairingDelegate(app);
        WatchUi.pushView(view, delegate, WatchUi.SLIDE_LEFT);
    }

    public static function pushExitConfirm(app as GarMapApp, gnss as GnssConfig, renderer as MapRenderer) as Void {
        var view = new SettingsListView(SettingsListView.EXIT_APP, app, gnss, renderer);
        var delegate = new SettingsListDelegate(SettingsListView.EXIT_APP, app, gnss, renderer, view);
        WatchUi.pushView(view, delegate, WatchUi.SLIDE_LEFT);
    }
}

class SettingsListView extends WatchUi.View {
    public static const MAIN = 0;
    public static const GNSS = 1;
    public static const TRAFFIC = 2;
    public static const THEME = 3;
    public static const INFO = 4;
    public static const VEHICLE = 5;
    public static const DELETE_ROUTE = 6;
    public static const RESET = 7;
    public static const CONFIRM_RESET = 8;
    public static const EXIT_APP = 9;
    private static const MAIN_COUNT = 16;

    private var COL_LAND as Graphics.ColorType = 0xAAAAAA;
    private var COL_CARD as Graphics.ColorType = 0xFFFFFF;
    private var COL_BLUE as Graphics.ColorType = 0x0055FF;
    private var COL_DARK as Graphics.ColorType = 0x000000;
    private var COL_MUTED as Graphics.ColorType = 0x555555;
    private static const MAX_VISIBLE = 4;

    private var _mode as Number;
    private var _app as GarMapApp;
    private var _gnss as GnssConfig;
    private var _renderer as MapRenderer;
    private var _viFont as Graphics.FontType;
    public var selectedIdx as Number = 0;
    public var openedRoute as Number = 0;

    public function initialize(mode as Number, app as GarMapApp, gnss as GnssConfig, renderer as MapRenderer) {
        WatchUi.View.initialize();
        _mode = mode;
        openedRoute = app.routeGeneration;
        _app = app;
        _gnss = gnss;
        _renderer = renderer;
        _viFont = WatchUi.loadResource(Rez.Fonts.ViUiFont) as Graphics.FontType;

        if (_mode == VEHICLE) { selectedIdx = (VehiclePrefs.saved + 3) % 4; }
        if (_mode == THEME) { selectedIdx = renderer.dark ? 1 : 0; }
        if (_mode == GNSS) {
            var modes = _gnss.getSupportedModes();
            var cur = _gnss.getSelectedMode();
            for (var i = 0; i < modes.size(); i++) {
                if (modes[i] == cur) {
                    selectedIdx = i;
                    break;
                }
            }
        }
    }

    public function getItemCount() as Number {
        if (_mode == EXIT_APP || _mode == RESET || _mode == CONFIRM_RESET || _mode == DELETE_ROUTE || _mode == THEME || _mode == INFO) { return 2; }
        if (_mode == MAIN) { return MAIN_COUNT; }
        if (_mode == VEHICLE || _mode == TRAFFIC) { return 4; }
        var modes = _gnss.getSupportedModes();
        return (modes.size() > 0) ? modes.size() : 1;
    }

    public function moveSelection(delta as Number) as Void {
        var cnt = getItemCount();
        if (cnt <= 0) { return; }
        selectedIdx = (selectedIdx + delta + cnt) % cnt;
        WatchUi.requestUpdate();
    }

    public function onUpdate(dc as Graphics.Dc) as Void {
        COL_LAND = _renderer.dark ? 0x000000 : 0xFFFFFF;
        COL_CARD = _renderer.dark ? 0x000055 : 0xFFFFFF;
        COL_DARK = _renderer.dark ? 0xFFFFFF : 0x000000;
        COL_MUTED = _renderer.dark ? 0xAAAAAA : 0x555555;
        COL_BLUE = _renderer.dark ? 0x00FFFF : 0x0000AA;
        dc.setColor(COL_LAND, COL_LAND);
        dc.clear();

        if (_mode == VEHICLE) {
            dc.setColor(COL_DARK, Graphics.COLOR_TRANSPARENT);
            dc.drawText(130, 14, _viFont, "Phương tiện", Graphics.TEXT_JUSTIFY_CENTER);
            for (var j = 0; j < 4; j++) {
                var n = (j + 1) % 4;
                _drawCompactRow(dc, 40 + j * 33, 31, selectedIdx == j, n == VehiclePrefs.saved, VehiclePrefs.label(n));
            }
            dc.setColor(COL_DARK, Graphics.COLOR_TRANSPARENT);
            dc.drawText(130, 174, _viFont, "Đồng hồ > Phím tắt > Maps", Graphics.TEXT_JUSTIFY_CENTER);
            dc.drawText(130, 195, _viFont, "> Đã lưu > Xe máy", Graphics.TEXT_JUSTIFY_CENTER);
            dc.drawText(130, 217, _viFont, selectedIdx == 3 ? "START: Bỏ chọn" : (_app.canSwitch() ? "START: Tính lại" : "START: Tuyến tới"), Graphics.TEXT_JUSTIFY_CENTER);
            return;
        }
        if (_mode == EXIT_APP) {
            dc.setColor(COL_DARK, Graphics.COLOR_TRANSPARENT);
            dc.drawText(130, 34, _viFont, "Thoát GarMap?", Graphics.TEXT_JUSTIFY_CENTER);
            dc.drawText(130, 64, _viFont,
                _renderer.appState.equals("READY") ? "Dừng dẫn về mặt đồng hồ" : "Đóng app về mặt đồng hồ",
                Graphics.TEXT_JUSTIFY_CENTER);
            dc.drawText(130, 88, _viFont, "Tuyến lưu và ghép nối giữ", Graphics.TEXT_JUSTIFY_CENTER);
            _drawCompactRow(dc, 126, 36, selectedIdx == 0, false, "Ở lại");
            _drawCompactRow(dc, 169, 36, selectedIdx == 1, false, "Thoát GarMap");
            dc.setColor(COL_MUTED, Graphics.COLOR_TRANSPARENT);
            dc.drawText(130, 216, _viFont, "START: Chọn", Graphics.TEXT_JUSTIFY_CENTER);
            return;
        }
        if (_mode == RESET || _mode == CONFIRM_RESET) {
            dc.setColor(COL_DARK, Graphics.COLOR_TRANSPARENT);
            dc.drawText(130, 42, _viFont, "Đặt lại cài đặt?", Graphics.TEXT_JUSTIFY_CENTER);
            dc.drawText(130, 70, _viFont, "Giữ tuyến và ghép nối", Graphics.TEXT_JUSTIFY_CENTER);
            dc.drawText(130, 93, _viFont, "Đặt lại GPS, xe, màu, báo", Graphics.TEXT_JUSTIFY_CENTER);
            _drawCompactRow(dc, 130, 36, selectedIdx == 0, false, "Hủy");
            _drawCompactRow(dc, 173, 36, selectedIdx == 1, false, _mode == RESET ? "Tiếp tục" : "Xác nhận đặt lại");
            return;
        }
        if (_mode == DELETE_ROUTE) {
            dc.setColor(COL_DARK, Graphics.COLOR_TRANSPARENT);
            dc.drawText(130, 30, _viFont, "Xóa tuyến trên máy?", Graphics.TEXT_JUSTIFY_CENTER);
            dc.drawText(130, 58, _viFont, "Dừng dẫn và xóa tuyến lưu", Graphics.TEXT_JUSTIFY_CENTER);
            dc.drawText(130, 80, _viFont, "Giữ ghép nối và hộp thư", Graphics.TEXT_JUSTIFY_CENTER);
            dc.drawText(130, 102, _viFont, "Vẫn nhận được tuyến mới", Graphics.TEXT_JUSTIFY_CENTER);
            _drawCompactRow(dc, 130, 36, selectedIdx == 0, false, "Không xóa");
            _drawCompactRow(dc, 173, 36, selectedIdx == 1, false, "Dừng và xóa");
            return;
        }
        if (_mode == INFO) {
            _drawRouteInfo(dc);
            return;
        }
        var cx = 130;
        var title = _mode == MAIN ? ("Cài đặt v" + GarMapApp.APP_VERSION) :
            (_mode == THEME ? "Giao diện" : _mode == GNSS ? "Định vị vệ tinh" : "Cảnh báo giao thông");
        dc.setColor(COL_DARK, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, 15, _viFont, title, Graphics.TEXT_JUSTIFY_CENTER);

        if (_mode == MAIN) {
            var scrollTop = 0;
            if (selectedIdx >= MAX_VISIBLE) {
                scrollTop = selectedIdx - MAX_VISIBLE + 1;
            }
            var deferredVer = _app.getDeferredInboxVer();
            for (var slot = 0; slot < MAX_VISIBLE; slot++) {
                var itemIdx = scrollTop + slot;
                if (itemIdx >= MAIN_COUNT) { break; }
                var y = 44 + slot * 44;
                var focused = (selectedIdx == itemIdx);
                if (itemIdx == 0) {
                    if (deferredVer > 0) {
                        _drawCompactMenuRow(dc, y, 40, focused, "Nhận tuyến", VehiclePrefs.pending ? VehiclePrefs.label(VehiclePrefs.saved) : _renderer.deferredVehicle);
                    } else {
                        _drawCompactMenuRow(dc, y, 40, focused, "Kiểm tra tuyến", _getInboxCheckShort());
                    }
                } else if (itemIdx == 1) {
                    _drawCompactMenuRow(dc, y, 40, focused, "Ghép nối", _getPairShort());
                } else if (itemIdx == 2) {
                    _drawCompactMenuRow(dc, y, 40, focused, "Định vị", _gnss.getModeShort(_gnss.getSelectedMode()));
                } else if (itemIdx == 3) {
                    _drawCompactMenuRow(dc, y, 40, focused, "Tự tính lại", RouteStorage.getAutoReroute() ? "BẬT" : "TẮT");
                } else if (itemIdx == 4) {
                    _drawCompactMenuRow(dc, y, 40, focused, "Cảnh báo giao thông", ">");
                } else if (itemIdx == 5) {
                    _drawCompactMenuRow(dc, y, 40, focused, "Giao diện", _renderer.dark ? "Tối" : "Sáng");
                } else if (itemIdx == 6) {
                    _drawCompactMenuRow(dc, y, 40, focused, "Bản đồ nền", _app.getBasemapMode() == TileLoader.MODE_VECTOR ? "Vector" : "Ảnh nền");
                } else if (itemIdx == 7) {
                    _drawCompactMenuRow(dc, y, 40, focused, "Gỡ lỗi", _renderer.isDebugEnabled() ? "BẬT" : "TẮT");
                } else if (itemIdx == 8) {
                    _drawCompactMenuRow(dc, y, 40, focused, "Tuyến lưu", _app.vehicleLabel());
                } else if (itemIdx == 9) {
                    _drawCompactMenuRow(dc, y, 40, focused, "Phương tiện", VehiclePrefs.saved == 0 ? "Tự động" : VehiclePrefs.label(VehiclePrefs.saved));
                } else if (itemIdx >= 10 && itemIdx < 15) {
                    var items = ["Toàn tuyến", "Vị trí / Zoom tự động", "Điểm rẽ tiếp", "Thoát GarMap", "Đặt lại cài đặt"] as Array<String>;
                    _drawCompactMenuRow(dc, y, 40, focused, items[itemIdx - 10], ">");
                } else {
                    _drawCompactMenuRow(dc, y, 40, focused, "Tính lại ngay", ">");
                }
            }

            // Chi bao cuon nhe khi con muc phia tren / duoi
            dc.setColor(COL_DARK, Graphics.COLOR_TRANSPARENT);
            if (scrollTop > 0) {
                dc.fillPolygon([[cx, 37], [cx - 5, 42], [cx + 5, 42]] as Array<[Numeric, Numeric]>);
            }
            if (scrollTop + MAX_VISIBLE < MAIN_COUNT) {
                dc.fillPolygon([[cx, 222], [cx - 5, 217], [cx + 5, 217]] as Array<[Numeric, Numeric]>);
            }
        } else if (_mode == THEME) {
            _drawCompactRow(dc, 76, 40, selectedIdx == 0, !_renderer.dark, "Sáng tương phản");
            _drawCompactRow(dc, 128, 40, selectedIdx == 1, _renderer.dark, "Tối tương phản");
        } else if (_mode == TRAFFIC) {
            var labels = ["Camera OSM thưa", "Giới hạn tốc độ", "Âm thanh", "Rung"] as Array<String>;
            var options = RouteStorage.getTrafficOptions();
            for (var i = 0; i < labels.size(); i++) {
                var enabled = (options & (1 << i)) != 0;
                _drawCompactMenuRow(dc, 44 + i * 44, 40, selectedIdx == i, labels[i], enabled ? "BẬT" : "TẮT");
            }
        } else {
            var modes = _gnss.getSupportedModes();
            var cur = _gnss.getSelectedMode();
            if (modes.size() == 0) {
                _drawCompactRow(dc, 94, 52, true, true, "Mặc định hệ thống");
                return;
            }
            // All selectable modes fit on one FR255 screen. The tick marks
            // the saved mode independently of the cursor moved by UP/DOWN.
            var startY = 44 + (4 - modes.size()) * 16;
            for (var k = 0; k < modes.size(); k++) {
                var m = modes[k];
                var rowY = startY + k * 33;
                var focused = selectedIdx == k;
                var active = m == cur;
                dc.setColor(COL_CARD, Graphics.COLOR_TRANSPARENT);
                dc.fillRoundedRectangle(32, rowY, 196, 29, 8);
                if (focused) {
                    dc.setColor(COL_BLUE, Graphics.COLOR_TRANSPARENT);
                    dc.setPenWidth(2);
                    dc.drawRoundedRectangle(32, rowY, 196, 29, 8);
                }
                dc.setColor(active ? COL_BLUE : COL_DARK, Graphics.COLOR_TRANSPARENT);
                dc.drawText(122, rowY + 4, _viFont, _gnss.getModeName(m), Graphics.TEXT_JUSTIFY_CENTER);
                if (active) {
                    dc.setPenWidth(3);
                    dc.drawLine(207,rowY+14,211,rowY+18);
                    dc.drawLine(211,rowY+18,219,rowY+9);
                }
            }
            dc.setColor(COL_DARK, Graphics.COLOR_TRANSPARENT);
            dc.drawText(130, 179, _viFont, _gnss.getModeDesc(modes[selectedIdx]), Graphics.TEXT_JUSTIFY_CENTER);
            dc.drawText(130, 205, _viFont, "START: Chọn", Graphics.TEXT_JUSTIFY_CENTER);
            return;
        }

        dc.setColor(COL_MUTED, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, 224, _viFont, "START: Chọn", Graphics.TEXT_JUSTIFY_CENTER);
    }

    private function _drawRouteInfo(dc as Graphics.Dc) as Void {
        var meta = RouteStorage.getMeta();
        var line = "Chưa có tuyến";
        var origin = "Điểm đi dự kiến";
        var received = "Chưa rõ giờ nhận";
        if (meta != null) {
            var km = meta.get("totalDistM");
            line = _app.vehicleLabel();
            if (km instanceof Number) { line += " - " + (km.toFloat() / 1000.0f).format("%.1f") + " km"; }
            var src = meta.get("originSource");
            if (src instanceof String) {
                if (src.equals("gps")) { origin = "Từ GPS đồng hồ"; }
                else if (src.equals("shortcut_current_location")) { origin = "Từ vị trí iPhone"; }
                else if (src.equals("embedded")) { origin = "Từ liên kết"; }
                else if (src.equals("geocoded_confirmed")) { origin = "Từ địa chỉ"; }
                else { origin = "Từ web"; }
            }
            var stamp = meta.get("receivedAt");
            if (stamp instanceof Number) {
                var t = Gregorian.info(new Time.Moment(stamp), Time.FORMAT_SHORT);
                received = "Nhận " + t.day + "/" + t.month + " " + t.hour + ":" + t.min.format("%02d");
            }
        }
        dc.setColor(COL_DARK, Graphics.COLOR_TRANSPARENT);
        dc.drawText(130, 27, _viFont, line, Graphics.TEXT_JUSTIFY_CENTER);
        dc.drawText(130, 54, _viFont, origin, Graphics.TEXT_JUSTIFY_CENTER);
        dc.drawText(130, 79, _viFont, received, Graphics.TEXT_JUSTIFY_CENTER);
        if (meta != null) {
            var hint = meta.get("destinationHint");
            dc.drawText(130, 103, _viFont, hint instanceof String && hint.length() > 0 ? "Đến " + hint : _app.plannedStart(), Graphics.TEXT_JUSTIFY_CENTER);
        }
        _drawCompactRow(dc, 130, 36, selectedIdx == 0, false, "Quay lại");
        _drawCompactRow(dc, 172, 36, selectedIdx == 1, false, "Xóa tuyến lưu");
    }

    private function _getInboxCheckShort() as String {
        var st = RouteStorage.getPairState();
        if (st.equals("PAIRED") || st.equals("PENDING")) {
            return "Xem";
        }
        if (st.equals("REVOKED")) {
            return "Ghép lại";
        }
        return "Chưa";
    }

    private function _getPairShort() as String {
        var st = RouteStorage.getPairState();
        if (st.equals("PAIRED")) {
            return "Đã ghép";
        }
        if (st.equals("PENDING")) {
            var pExp = RouteStorage.getPairExpiresAt();
            if (pExp > 0 && pExp <= Time.now().value()) {
                return "Hết hạn";
            }
            return "Chờ";
        }
        if (st.equals("REVOKED")) {
            return "Ghép lại";
        }
        return "Chưa";
    }

    private function _drawCompactMenuRow(
        dc as Graphics.Dc,
        y as Number,
        h as Number,
        focused as Boolean,
        label as String,
        val as String
    ) as Void {
        var rx = 30;
        var rw = 200;
        dc.setColor(COL_CARD, Graphics.COLOR_TRANSPARENT);
        dc.fillRoundedRectangle(rx, y, rw, h, 10);
        dc.setColor(focused ? COL_BLUE : COL_MUTED, Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(focused ? 3 : 1);
        dc.drawRoundedRectangle(rx, y, rw, h, 10);

        dc.setColor(focused ? COL_BLUE : COL_DARK, Graphics.COLOR_TRANSPARENT);
        dc.drawText(rx + 12, y + 10, _viFont, label, Graphics.TEXT_JUSTIFY_LEFT);
        dc.setColor(focused ? COL_BLUE : COL_MUTED, Graphics.COLOR_TRANSPARENT);
        dc.drawText(rx + rw - 12, y + 10, _viFont, val, Graphics.TEXT_JUSTIFY_RIGHT);
    }

    private function _drawCompactRow(
        dc as Graphics.Dc,
        y as Number,
        h as Number,
        focused as Boolean,
        active as Boolean,
        label as String
    ) as Void {
        var rx = 28;
        var rw = 204;
        dc.setColor(COL_CARD, Graphics.COLOR_TRANSPARENT);
        dc.fillRoundedRectangle(rx, y, rw, h, 10);
        dc.setColor(focused ? COL_BLUE : (active ? 0x00AA00 : COL_MUTED), Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(focused ? 3 : (active ? 2 : 1));
        dc.drawRoundedRectangle(rx, y, rw, h, 10);

        dc.setColor(focused ? COL_BLUE : COL_DARK, Graphics.COLOR_TRANSPARENT);
        dc.drawText(130, y + (h - 21) / 2, _viFont, label, Graphics.TEXT_JUSTIFY_CENTER);
    }
}

class SettingsListDelegate extends WatchUi.BehaviorDelegate {
    private var _mode as Number;
    private var _app as GarMapApp;
    private var _gnss as GnssConfig;
    private var _renderer as MapRenderer;
    private var _view as SettingsListView;
    private var _backHold as BackHoldWatcher;

    public function initialize(
        mode as Number,
        app as GarMapApp,
        gnss as GnssConfig,
        renderer as MapRenderer,
        view as SettingsListView
    ) {
        WatchUi.BehaviorDelegate.initialize();
        _mode = mode;
        _app = app;
        _gnss = gnss;
        _renderer = renderer;
        _view = view;
        _backHold = new BackHoldWatcher();
    }

    public function onKeyPressed(keyEvent as WatchUi.KeyEvent) as Boolean {
        return _backHold.onKeyPressed(keyEvent);
    }

    public function onKeyReleased(keyEvent as WatchUi.KeyEvent) as Boolean {
        return _backHold.onKeyReleased(keyEvent);
    }

    private function _pushReset(mode as Number) as Void {
        var view = new SettingsListView(mode, _app, _gnss, _renderer);
        WatchUi.pushView(view, new SettingsListDelegate(mode, _app, _gnss, _renderer, view), WatchUi.SLIDE_LEFT);
    }

    public function onPreviousPage() as Boolean {
        _view.moveSelection(-1);
        return true;
    }

    public function onNextPage() as Boolean {
        _view.moveSelection(1);
        return true;
    }

    public function onSelect() as Boolean {
        _backHold.cancel();
        if (_mode == SettingsListView.EXIT_APP) {
            if (_view.selectedIdx == 1) {
                Toybox.System.exit();
            } else {
                WatchUi.popView(WatchUi.SLIDE_RIGHT);
            }
            return true;
        }
        if (_mode == SettingsListView.MAIN) {
            if (_view.selectedIdx == 0) {
                var st = RouteStorage.getPairState();
                var hasTok = (RouteStorage.getWatchToken() != null);
                if (!hasTok || st.equals("NONE") || st.equals("REVOKED")) {
                    SettingsMenuFactory.pushPairingView(_app);
                } else {
                    _app.triggerInboxCheck(_app.getDeferredInboxVer() > 0);
                    WatchUi.popView(WatchUi.SLIDE_DOWN);
                    WatchUi.requestUpdate();
                }
            } else if (_view.selectedIdx == 1) {
                SettingsMenuFactory.pushPairingView(_app);
            } else if (_view.selectedIdx == 2) {
                SettingsMenuFactory.pushGnssMenu(_app, _gnss, _renderer);
            } else if (_view.selectedIdx == 3) {
                _app.toggleAutoReroute();
                WatchUi.requestUpdate();
            } else if (_view.selectedIdx == 4) {
                SettingsMenuFactory.pushTrafficMenu(_app, _gnss, _renderer);
            } else if (_view.selectedIdx == 6) {
                _app.toggleBasemapMode();
                WatchUi.requestUpdate();
            } else if (_view.selectedIdx == 14) {
                _pushReset(SettingsListView.RESET);
            } else if (_view.selectedIdx == 13) {
                Toybox.System.exit();
            } else if (_view.selectedIdx >= 10 && _view.selectedIdx <= 12) {
                _renderer.resetView();
                _renderer.overview = _view.selectedIdx == 10;
                _renderer.focusTurn = _view.selectedIdx == 12;
                WatchUi.popView(WatchUi.SLIDE_DOWN);
            } else if (_view.selectedIdx == 15) {
                WatchUi.popView(WatchUi.SLIDE_DOWN);
                _app.recalculate();
            } else if (_view.selectedIdx == 5 || _view.selectedIdx == 8 || _view.selectedIdx == 9) {
                var theme = _view.selectedIdx == 9 ? SettingsListView.VEHICLE : _view.selectedIdx == 5 ? SettingsListView.THEME : SettingsListView.INFO;
                var view = new SettingsListView(theme, _app, _gnss, _renderer);
                WatchUi.pushView(view, new SettingsListDelegate(theme, _app, _gnss, _renderer, view), WatchUi.SLIDE_LEFT);
            } else {
                _renderer.toggleDebug();
                WatchUi.popView(WatchUi.SLIDE_DOWN);
                WatchUi.requestUpdate();
            }
            return true;
        }

        if (_mode == SettingsListView.RESET || _mode == SettingsListView.CONFIRM_RESET) {
            if (_view.selectedIdx == 0) { WatchUi.popView(WatchUi.SLIDE_RIGHT); }
            else if (_mode == SettingsListView.RESET) { _pushReset(SettingsListView.CONFIRM_RESET); }
            else {
                _app.resetPreferences();
                WatchUi.popView(WatchUi.SLIDE_RIGHT);
                WatchUi.popView(WatchUi.SLIDE_RIGHT);
                WatchUi.popView(WatchUi.SLIDE_DOWN);
            }
            return true;
        }
        if (_mode == SettingsListView.INFO && _view.selectedIdx == 1) {
            if (_view.openedRoute != _app.routeGeneration) {
                WatchUi.popView(WatchUi.SLIDE_RIGHT);
                return true;
            }
            var mode = SettingsListView.DELETE_ROUTE;
            var confirm = new SettingsListView(mode, _app, _gnss, _renderer);
            WatchUi.pushView(confirm, new SettingsListDelegate(mode, _app, _gnss, _renderer, confirm), WatchUi.SLIDE_LEFT);
            return true;
        }
        if (_mode == SettingsListView.INFO || _mode == SettingsListView.DELETE_ROUTE) {
            WatchUi.popView(WatchUi.SLIDE_RIGHT);
            if (_view.selectedIdx == 1) {
                WatchUi.popView(WatchUi.SLIDE_DOWN);
                WatchUi.popView(WatchUi.SLIDE_DOWN);
                if (_view.openedRoute == _app.routeGeneration) { _app.clearRoute(); }
                else { _renderer.showNotice("Tuyến đã thay đổi", 3500); }
            }
            return true;
        }
        if (_mode == SettingsListView.VEHICLE) {
            _app.chooseVehicle((_view.selectedIdx + 1) % 4);
            WatchUi.popView(WatchUi.SLIDE_RIGHT);
            WatchUi.popView(WatchUi.SLIDE_DOWN);
            return true;
        }
        if (_mode == SettingsListView.THEME) {
            _app.setTheme(_view.selectedIdx == 1);
            WatchUi.popView(WatchUi.SLIDE_RIGHT);
            WatchUi.popView(WatchUi.SLIDE_DOWN);
            return true;
        }
        if (_mode == SettingsListView.TRAFFIC) {
            _app.toggleTrafficOption(1 << _view.selectedIdx);
            WatchUi.requestUpdate();
            return true;
        }

        var modes = _gnss.getSupportedModes();
        if (modes.size() > 0 && _view.selectedIdx >= 0 && _view.selectedIdx < modes.size()) {
            _app.changeGnssMode(modes[_view.selectedIdx]);
        }
        WatchUi.popView(WatchUi.SLIDE_RIGHT);
        WatchUi.popView(WatchUi.SLIDE_DOWN);
        WatchUi.requestUpdate();
        return true;
    }

    public function onBack() as Boolean {
        if (_backHold.consumeIfFired()) {
            return true;
        }
        _backHold.cancel();
        WatchUi.popView(_mode == SettingsListView.MAIN ? WatchUi.SLIDE_DOWN : WatchUi.SLIDE_RIGHT);
        return true;
    }
}

//! Man hinh ghep noi v0.4.1: hien phien ban, dem nguoc thoi gian het han, tu xoa ma het han,
//! ghi ro ngu canh nut START (o man nay START tao ma / kiem tra ghep, khong phai tam dung).
class PairingView extends WatchUi.View {
    private static const COL_LAND   = 0xAAAAAA;
    private static const COL_CARD   = 0xFFFFFF;
    private static const COL_BLUE   = 0x0055FF;
    private static const COL_GREEN  = 0x00AA00;
    private static const COL_ORANGE = 0xFF5500;
    private static const COL_DARK   = 0x000000;
    private static const COL_MUTED  = 0x555555;

    private var _app as GarMapApp;
    private var _viFont as Graphics.FontType;
    private var _tickTimer as Timer.Timer;
    private var _timerRunning as Boolean = false;

    public function initialize(app as GarMapApp) {
        WatchUi.View.initialize();
        _app = app;
        _viFont = WatchUi.loadResource(Rez.Fonts.ViUiFont) as Graphics.FontType;
        _tickTimer = new Timer.Timer();
    }

    public function onShow() as Void {
        if (!_timerRunning) {
            _timerRunning = true;
            _tickTimer.start(method(:onTick), 1000, true);
        }
    }

    public function onHide() as Void {
        if (_timerRunning) {
            _tickTimer.stop();
            _timerRunning = false;
        }
    }

    public function onTick() as Void {
        if (RouteStorage.getPairState().equals("PENDING")) {
            WatchUi.requestUpdate();
        }
    }

    public function onUpdate(dc as Graphics.Dc) as Void {
        dc.setColor(COL_LAND, COL_LAND);
        dc.clear();

        var cx = 130;
        dc.setColor(COL_DARK, Graphics.COLOR_TRANSPARENT);
        dc.drawText(cx, 16, _viFont, "Ghép nối v" + GarMapApp.APP_VERSION, Graphics.TEXT_JUSTIFY_CENTER);

        dc.setColor(COL_CARD, Graphics.COLOR_TRANSPARENT);
        dc.fillRoundedRectangle(22, 46, 216, 158, 14);
        dc.setColor(COL_MUTED, Graphics.COLOR_TRANSPARENT);
        dc.setPenWidth(2);
        dc.drawRoundedRectangle(22, 46, 216, 158, 14);

        var st = RouteStorage.getPairState();
        var busy = _app.getPairBusyMsg();
        var nowSec = Time.now().value();
        var pExp = RouteStorage.getPairExpiresAt();
        var remSec = pExp - nowSec;
        var codeExpired = st.equals("PENDING") && pExp > 0 && remSec <= 0;
        if (codeExpired) {
            RouteStorage.clearPairCode();
        }

        if (st.equals("PAIRED")) {
            var defVer = _app.getDeferredInboxVer();
            dc.setColor(COL_GREEN, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, 62, _viFont, "Đã ghép nối", Graphics.TEXT_JUSTIFY_CENTER);
            dc.setColor(COL_DARK, Graphics.COLOR_TRANSPARENT);
            var name = RouteSync.label;
            if (name.length() > 18) { name = name.substring(0, 17) + "..."; }
            dc.drawText(cx, 84, _viFont, name, Graphics.TEXT_JUSTIFY_CENTER);
            dc.drawText(cx, 108, _viFont, RouteSync.checkedAt + " " + RouteSync.lastCheck, Graphics.TEXT_JUSTIFY_CENTER);
            dc.setColor(COL_BLUE, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, 139, _viFont, defVer > 0 ? "START: Nhận tuyến" : "START: Kiểm tra lại", Graphics.TEXT_JUSTIFY_CENTER);
            dc.setColor(COL_MUTED, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, 168, _viFont, _app.environment() + " " + GarMapApp.APP_VERSION, Graphics.TEXT_JUSTIFY_CENTER);
        } else if (st.equals("PENDING") && !codeExpired && RouteStorage.getPairCode().length() > 0) {
            var code = RouteStorage.getPairCode();
            var mins = (remSec > 0) ? (remSec / 60) : 0;
            var secs = (remSec > 0) ? (remSec % 60) : 0;
            var countdown = (pExp > 0) ? ("Còn " + mins.toString() + "p " + secs.toString() + "s") : "Mã 1 lần";

            dc.setColor(COL_BLUE, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, 54, _viFont, "Nhập mã ở garmap", Graphics.TEXT_JUSTIFY_CENTER);
            dc.setColor(COL_DARK, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, 78, Graphics.FONT_LARGE, code, Graphics.TEXT_JUSTIFY_CENTER);
            dc.setColor(COL_ORANGE, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, 118, _viFont, countdown, Graphics.TEXT_JUSTIFY_CENTER);
            dc.setColor(COL_BLUE, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, 144, _viFont, "START: Kiểm tra ghép", Graphics.TEXT_JUSTIFY_CENTER);
            dc.setColor(COL_MUTED, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, 169, _viFont, "DOWN: Mã mới", Graphics.TEXT_JUSTIFY_CENTER);
        } else {
            var label = st.equals("REVOKED") ? "Cần ghép nối lại" : (codeExpired ? "Mã ghép nối hết hạn" : "Chưa ghép nối");
            dc.setColor(st.equals("REVOKED") || codeExpired ? COL_ORANGE : COL_DARK, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, 62, _viFont, label, Graphics.TEXT_JUSTIFY_CENTER);
            dc.setColor(COL_MUTED, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, 92, _viFont, "Mã ghép khác mã tuyến", Graphics.TEXT_JUSTIFY_CENTER);
            dc.setColor(COL_MUTED, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, 116, _viFont, _app.backendHost(), Graphics.TEXT_JUSTIFY_CENTER);
            dc.setColor(COL_BLUE, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, 150, _viFont, "START: Tạo mã ghép mới", Graphics.TEXT_JUSTIFY_CENTER);
        }

        if (busy.length() > 0) {
            dc.setColor(COL_DARK, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, 214, _viFont, busy, Graphics.TEXT_JUSTIFY_CENTER);
        } else {
            dc.setColor(COL_MUTED, Graphics.COLOR_TRANSPARENT);
            dc.drawText(cx, 216, _viFont, "BACK: Quay lại", Graphics.TEXT_JUSTIFY_CENTER);
        }
    }
}

class PairingDelegate extends WatchUi.BehaviorDelegate {
    private var _app as GarMapApp;
    private var _backHold as BackHoldWatcher;

    public function initialize(app as GarMapApp) {
        WatchUi.BehaviorDelegate.initialize();
        _app = app;
        _backHold = new BackHoldWatcher();
    }

    public function onKeyPressed(keyEvent as WatchUi.KeyEvent) as Boolean {
        return _backHold.onKeyPressed(keyEvent);
    }

    public function onKeyReleased(keyEvent as WatchUi.KeyEvent) as Boolean {
        return _backHold.onKeyReleased(keyEvent);
    }

    public function onSelect() as Boolean {
        _backHold.cancel();
        var st = RouteStorage.getPairState();
        var nowSec = Time.now().value();
        var pExp = RouteStorage.getPairExpiresAt();
        var codeValid = st.equals("PENDING") && RouteStorage.getPairCode().length() > 0 && (pExp <= 0 || pExp > nowSec);

        if (st.equals("PAIRED") || codeValid) {
            _app.triggerInboxCheck(_app.getDeferredInboxVer() > 0);
            WatchUi.popView(WatchUi.SLIDE_RIGHT);
            WatchUi.popView(WatchUi.SLIDE_DOWN);
        } else {
            _app.triggerPairingStart();
        }
        return true;
    }

    public function onNextPage() as Boolean {
        _backHold.cancel();
        _app.triggerPairingStart();
        return true;
    }

    public function onBack() as Boolean {
        if (_backHold.consumeIfFired()) {
            return true;
        }
        _backHold.cancel();
        WatchUi.popView(WatchUi.SLIDE_RIGHT);
        return true;
    }
}
