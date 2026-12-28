import Toybox.Lang;
import Toybox.System;
import Toybox.Timer;
import Toybox.WatchUi;

//! Theo dõi giữ nút BACK (KEY_ESC) trên Forerunner 255 để thoát app đáng tin cậy.
//! - Bấm ngắn (< 750 ms): trả false để onBack() xử lý bình thường.
//! - Giữ (>= 750 ms): gọi System.exit() thoát về mặt đồng hồ, không bị nuốt phím.
class BackHoldWatcher {
    public static const HOLD_MS = 750;

    private var _timer as Timer.Timer;
    private var _downMs as Number = -1;
    private var _fired as Boolean = false;

    public function initialize() {
        _timer = new Timer.Timer();
    }

    public function onKeyPressed(keyEvent as WatchUi.KeyEvent) as Boolean {
        return onKeyCodePressed(keyEvent.getKey());
    }

    public function onKeyReleased(keyEvent as WatchUi.KeyEvent) as Boolean {
        return onKeyCodeReleased(keyEvent.getKey());
    }

    public function onKeyCodePressed(key as Number) as Boolean {
        if (key == WatchUi.KEY_ESC) {
            _downMs = System.getTimer();
            _fired = false;
            _timer.stop();
            _timer.start(method(:onHoldTimeout), HOLD_MS, false);
        }
        return false;
    }

    public function onKeyCodeReleased(key as Number) as Boolean {
        if (key == WatchUi.KEY_ESC) {
            _timer.stop();
            var elapsed = (_downMs >= 0) ? (System.getTimer() - _downMs) : 0;
            _downMs = -1;
            if (_fired || elapsed >= HOLD_MS) {
                _fired = false;
                System.println("[GarMap] EXIT (hold release)");
                System.exit();
            }
        }
        return false;
    }

    public function onHoldTimeout() as Void {
        if (_downMs >= 0 && !_fired) {
            _fired = true;
            _downMs = -1;
            System.println("[GarMap] EXIT (hold timeout)");
            System.exit();
        }
    }

    public function consumeIfFired() as Boolean {
        if (_fired) {
            _fired = false;
            return true;
        }
        return false;
    }

    public function cancel() as Void {
        if (_downMs >= 0 || _fired) {
            _timer.stop();
        }
        _downMs = -1;
        _fired = false;
    }
}

//! Anh xa 5 nut vat ly cua Garmin Forerunner 255:
//! - UP: Zoom vao
//! - DOWN: Zoom ra
//! - START: Tam dung / Tiep tuc (hoac Thu lai khi dang o trang thai loi/chua co tuyen)
//! - BACK: Ở tổng quan/điểm rẽ thì về dẫn đường; ở màn chính/chờ/lỗi thì mở xác nhận thoát (mặc định Ở lại)
//! - Giữ BACK: Thoát GarMap về mặt đồng hồ
//! - Giữ UP / MENU: Mở menu cài đặt
class MapInputDelegate extends WatchUi.BehaviorDelegate {
    private var _app as GarMapApp;
    private var _gnss as GnssConfig;
    private var _renderer as MapRenderer;
    private var _backHold as BackHoldWatcher;

    public function initialize(app as GarMapApp, gnss as GnssConfig, renderer as MapRenderer) {
        WatchUi.BehaviorDelegate.initialize();
        _app = app;
        _gnss = gnss;
        _renderer = renderer;
        _backHold = new BackHoldWatcher();
    }

    public function onKeyPressed(keyEvent as WatchUi.KeyEvent) as Boolean {
        return _backHold.onKeyPressed(keyEvent);
    }

    public function onKeyReleased(keyEvent as WatchUi.KeyEvent) as Boolean {
        return _backHold.onKeyReleased(keyEvent);
    }

    public function onPreviousPage() as Boolean {
        _backHold.cancel();
        if (_renderer.zoomIn()) {
            WatchUi.requestUpdate();
        }
        return true;
    }

    public function onNextPage() as Boolean {
        _backHold.cancel();
        if (_renderer.zoomOut()) {
            WatchUi.requestUpdate();
        }
        return true;
    }

    public function onSelect() as Boolean {
        _backHold.cancel();
        if (_renderer.appState.equals("ERROR") || _renderer.appState.equals("NO_ROUTE")) {
            _app.retryLoadOrSync();
        } else {
            _app.onMapStartPressed();
        }
        WatchUi.requestUpdate();
        return true;
    }

    public function onMenu() as Boolean {
        _backHold.cancel();
        SettingsMenuFactory.pushMainMenu(_app, _gnss, _renderer);
        return true;
    }

    public function onBack() as Boolean {
        if (_backHold.consumeIfFired()) {
            return true;
        }
        _backHold.cancel();
        if (_renderer.appState.equals("READY") && (_renderer.overview || _renderer.focusTurn)) {
            _renderer.overview = false;
            _renderer.focusTurn = false;
            WatchUi.requestUpdate();
            return true;
        }
        SettingsMenuFactory.pushExitConfirm(_app, _gnss, _renderer);
        return true;
    }
}
