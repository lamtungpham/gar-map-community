import Toybox.Application.Properties;
import Toybox.Application.Storage;
import Toybox.Lang;
import Toybox.Position;
import Toybox.System;

//! Quan ly che do dinh vi ve tinh (GNSS) cho Garmin Forerunner 255.
//! - Kiem tra runtime bang `Position has :CONFIGURATION_*` va `Position.hasConfigurationSupport(...)`.
//! - Khong bao gio truyen Symbol thay cho hang so so Position.Configuration.
//! - Luu ben vung trong Application.Storage (doc lap voi RouteStorage.clearLocalRoute()).
class GnssConfig {
    public static const KEY_GNSS_MODE = "gnss_mode";

    public static const MODE_SAT_IQ = 0;
    public static const MODE_GPS_ONLY = 1;
    public static const MODE_ALL_SYSTEMS = 2;
    public static const MODE_MULTIBAND = 3;
    public static const MODE_SAT_IQ_MAX_ACC = 4;
    public static const MODE_SAT_IQ_EXT_BAT = 5;
    public static const MODE_SAT_IQ_MAX_BAT = 6;
    public static const MODE_LEGACY = -1;

    private var _hasConfigApi as Boolean = false;
    private var _supportedModes as Array<Number> = [] as Array<Number>;
    private var _supportedCfgs as Array<Position.Configuration> = [] as Array<Position.Configuration>;
    private var _selectedMode as Number = MODE_LEGACY;
    private var _supportSummary as String = "";

    public function initialize() {
        probeSupport();
    }

    public function probeSupport() as Void {
        _supportedModes = [] as Array<Number>;
        _supportedCfgs = [] as Array<Position.Configuration>;
        _hasConfigApi = (Position has :hasConfigurationSupport);

        var sGps = false;
        var sGlonass = false;
        var sGalileo = false;
        var sBeidou = false;
        var sL1 = false;
        var sL1L5 = false;
        var sSatIq = false;
        var sSatIqNorm = false;
        var sSatIqAcc = false;
        var sSatIqExt = false;
        var sSatIqBat = false;

        if (_hasConfigApi) {
            if (Position has :CONFIGURATION_GPS) {
                sGps = Position.hasConfigurationSupport(Position.CONFIGURATION_GPS);
            }
            if (Position has :CONFIGURATION_GPS_GLONASS) {
                sGlonass = Position.hasConfigurationSupport(Position.CONFIGURATION_GPS_GLONASS);
            }
            if (Position has :CONFIGURATION_GPS_GALILEO) {
                sGalileo = Position.hasConfigurationSupport(Position.CONFIGURATION_GPS_GALILEO);
            }
            if (Position has :CONFIGURATION_GPS_BEIDOU) {
                sBeidou = Position.hasConfigurationSupport(Position.CONFIGURATION_GPS_BEIDOU);
            }
            if (Position has :CONFIGURATION_GPS_GLONASS_GALILEO_BEIDOU_L1) {
                sL1 = Position.hasConfigurationSupport(Position.CONFIGURATION_GPS_GLONASS_GALILEO_BEIDOU_L1);
            }
            if (Position has :CONFIGURATION_GPS_GLONASS_GALILEO_BEIDOU_L1_L5) {
                sL1L5 = Position.hasConfigurationSupport(Position.CONFIGURATION_GPS_GLONASS_GALILEO_BEIDOU_L1_L5);
            }
            if (Position has :CONFIGURATION_SAT_IQ) {
                sSatIq = Position.hasConfigurationSupport(Position.CONFIGURATION_SAT_IQ);
            }
            if (Position has :CONFIGURATION_SAT_IQ_NORMAL) {
                sSatIqNorm = Position.hasConfigurationSupport(Position.CONFIGURATION_SAT_IQ_NORMAL);
            }
            if (Position has :CONFIGURATION_SAT_IQ_MAX_ACCURACY) {
                sSatIqAcc = Position.hasConfigurationSupport(Position.CONFIGURATION_SAT_IQ_MAX_ACCURACY);
            }
            if (Position has :CONFIGURATION_SAT_IQ_EXTENDED_BATTERY) {
                sSatIqExt = Position.hasConfigurationSupport(Position.CONFIGURATION_SAT_IQ_EXTENDED_BATTERY);
            }
            if (Position has :CONFIGURATION_SAT_IQ_MAX_BATTERY) {
                sSatIqBat = Position.hasConfigurationSupport(Position.CONFIGURATION_SAT_IQ_MAX_BATTERY);
            }
        }

        // Xay dung danh sach lua chon CHI gom cac che do thiet bi that su ho tro
        if (sGps && (Position has :CONFIGURATION_GPS)) {
            _supportedModes.add(MODE_GPS_ONLY);
            _supportedCfgs.add(Position.CONFIGURATION_GPS);
        }

        if (sL1 && (Position has :CONFIGURATION_GPS_GLONASS_GALILEO_BEIDOU_L1)) {
            _supportedModes.add(MODE_ALL_SYSTEMS);
            _supportedCfgs.add(Position.CONFIGURATION_GPS_GLONASS_GALILEO_BEIDOU_L1);
        }

        if (sL1L5 && (Position has :CONFIGURATION_GPS_GLONASS_GALILEO_BEIDOU_L1_L5)) {
            _supportedModes.add(MODE_MULTIBAND);
            _supportedCfgs.add(Position.CONFIGURATION_GPS_GLONASS_GALILEO_BEIDOU_L1_L5);
        }

        if (sSatIq && (Position has :CONFIGURATION_SAT_IQ)) {
            _supportedModes.add(MODE_SAT_IQ);
            _supportedCfgs.add(Position.CONFIGURATION_SAT_IQ);
        } else if (sSatIqNorm && (Position has :CONFIGURATION_SAT_IQ_NORMAL)) {
            _supportedModes.add(MODE_SAT_IQ);
            _supportedCfgs.add(Position.CONFIGURATION_SAT_IQ_NORMAL);
        }

        _supportSummary =
            "SI:" + ((sSatIq || sSatIqNorm) ? "1" : "0") +
            " G:" + (sGps ? "1" : "0") +
            " L1:" + (sL1 ? "1" : "0") +
            " L5:" + (sL1L5 ? "1" : "0");

        System.println(
            "[GarMap] GNSS support: hasApi=" + _hasConfigApi +
            " GPS=" + sGps +
            " GLONASS=" + sGlonass +
            " GALILEO=" + sGalileo +
            " BEIDOU=" + sBeidou +
            " L1=" + sL1 +
            " L1_L5=" + sL1L5 +
            " SAT_IQ=" + sSatIq +
            " SAT_IQ_NORM=" + sSatIqNorm +
            " SAT_IQ_ACC=" + sSatIqAcc +
            " SAT_IQ_EXT=" + sSatIqExt +
            " SAT_IQ_BAT=" + sSatIqBat +
            " count=" + _supportedModes.size()
        );

        var defaultMode = _resolveDefaultMode();
        var saved = Storage.getValue(KEY_GNSS_MODE);
        // App Settings may change while the watch app is closed.
        var prop = Properties.getValue("gnssMode");
        if (prop instanceof Number && isModeSupported(prop) && (!(saved instanceof Number) || prop != saved)) {
            saved = prop;
            Storage.setValue(KEY_GNSS_MODE, prop);
        }
        if (saved instanceof Number && isModeSupported(saved as Number)) {
            _selectedMode = saved as Number;
            System.println("[GarMap] GNSS loaded saved mode=" + getModeShort(_selectedMode) + " (" + _selectedMode + ")");
        } else {
            _selectedMode = defaultMode;
            if (saved != null) {
                System.println("[GarMap] GNSS saved mode unsupported -> fallback=" + getModeShort(_selectedMode));
            } else {
                System.println("[GarMap] GNSS default mode=" + getModeShort(_selectedMode) + " (" + _selectedMode + ")");
            }
        }
    }

    private function _resolveDefaultMode() as Number {
        if (isModeSupported(MODE_SAT_IQ)) { return MODE_SAT_IQ; }
        // Do not force L1 when this firmware exposes no automatic configuration.
        return MODE_LEGACY;
    }

    public function isModeSupported(modeId as Number) as Boolean {
        for (var i = 0; i < _supportedModes.size(); i++) {
            if (_supportedModes[i] == modeId) {
                return true;
            }
        }
        return false;
    }

    public function getSupportedModes() as Array<Number> {
        return _supportedModes;
    }

    public function getSelectedMode() as Number {
        return _selectedMode;
    }

    public function getSupportSummary() as String {
        return _supportSummary;
    }

    public function setSelectedMode(modeId as Number) as Boolean {
        if (!isModeSupported(modeId)) {
            System.println("[GarMap] GNSS ignore unsupported mode=" + modeId);
            return false;
        }
        _selectedMode = modeId;
        Storage.setValue(KEY_GNSS_MODE, modeId);
        try {
            var current = Properties.getValue("gnssMode");
            if (!(current instanceof Number) || current != modeId) {
                Properties.setValue("gnssMode", modeId);
            }
        } catch (ex) {
            System.println("[GarMap] GNSS sync prop skip: " + ex.getErrorMessage());
        }
        System.println("[GarMap] GNSS selected mode=" + getModeShort(modeId) + " (" + modeId + ")");
        return true;
    }

    public function getResolvedConfiguration() as Position.Configuration? {
        for (var i = 0; i < _supportedModes.size(); i++) {
            if (_supportedModes[i] == _selectedMode) {
                return _supportedCfgs[i];
            }
        }
        return null;
    }

    public function getModeName(modeId as Number) as String {
        if (modeId == MODE_SAT_IQ) { return "Chọn tự động"; }
        if (modeId == MODE_GPS_ONLY) { return "Chỉ GPS"; }
        if (modeId == MODE_ALL_SYSTEMS) { return "Tất cả các hệ thống"; }
        if (modeId == MODE_MULTIBAND) { return "Tất cả + Đa băng tần"; }
        if (modeId == MODE_SAT_IQ_MAX_ACC) { return "SatIQ Chính xác cao"; }
        if (modeId == MODE_SAT_IQ_EXT_BAT) { return "SatIQ Tiết kiệm pin"; }
        if (modeId == MODE_SAT_IQ_MAX_BAT) { return "SatIQ Pin tối đa"; }
        return "Mặc định hệ thống";
    }

    public function getModeShort(modeId as Number) as String {
        if (modeId == MODE_SAT_IQ) { return "SatIQ"; }
        if (modeId == MODE_GPS_ONLY) { return "GPS"; }
        if (modeId == MODE_ALL_SYSTEMS) { return "Đa hệ"; }
        if (modeId == MODE_MULTIBAND) { return "Đa băng"; }
        if (modeId == MODE_SAT_IQ_MAX_ACC) { return "SatIQ+"; }
        if (modeId == MODE_SAT_IQ_EXT_BAT) { return "SatIQ-Pin"; }
        if (modeId == MODE_SAT_IQ_MAX_BAT) { return "PinMax"; }
        return "Hệ thống";
    }

    public function getModeDesc(modeId as Number) as String {
        if (modeId == MODE_SAT_IQ) { return "Tự chọn theo môi trường"; }
        if (modeId == MODE_GPS_ONLY) { return "Pin tốt, chính xác cao"; }
        if (modeId == MODE_ALL_SYSTEMS) { return "Chính xác cao hơn"; }
        if (modeId == MODE_MULTIBAND) { return "Chính xác cao nhất"; }
        if (modeId == MODE_SAT_IQ_MAX_ACC) { return "Ưu tiên độ chính xác"; }
        if (modeId == MODE_SAT_IQ_EXT_BAT) { return "Ưu tiên thời lượng pin"; }
        if (modeId == MODE_SAT_IQ_MAX_BAT) { return "Kéo dài pin tối đa"; }
        return "Theo thiết lập đồng hồ";
    }
}
