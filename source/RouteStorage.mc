import Toybox.Application;
import Toybox.Application.Storage;
import Toybox.Lang;
import Toybox.Time;

//! Luu tru goi tuyen theo tung chunk nho trong Application.Storage de dung offline.
//! - Ho tro vung tam (staging) de tai & kiem tra tuyen moi ma KHONG xoa tuyen cu khi loi.
//! - Luu rieng token dong ho, trang thai ghep noi va phien ban hop thu da ACK (khong bi clearLocalRoute xoa).
class RouteStorage {
    public static const KEY_META = "m2_meta";
    public static const KEY_ROUTE_PREFIX = "m2_r_";
    public static const KEY_STREET_PREFIX = "m2_s_";

    // Vung tam atomic staging cho goi tuyen dang tai (Moc 4)
    public static const KEY_STG_META = "m4_stg_meta";
    public static const KEY_STG_ROUTE_PREFIX = "m4_stg_r_";
    public static const KEY_STG_STREET_PREFIX = "m4_stg_s_";

    // Khóa ghep noi & hop thu tach biet hoan toan voi goi tuyen
    public static const KEY_WATCH_TOKEN = "m4_w_tok";
    public static const KEY_PAIR_STATE = "m4_p_st"; // "NONE" | "PENDING" | "PAIRED" | "REVOKED"
    public static const KEY_PAIR_CODE = "m4_p_code";
    public static const KEY_PAIR_EXP = "m4_p_exp";
    public static const KEY_INBOX_ACK_VER = "m4_ack_v";
    public static const KEY_AUTO_REROUTE = "m4_auto_rr";

    public static const KEY_TRAFFIC_OPTIONS = "m4_traffic";
    public static const KEY_BASEMAP_MODE = "m5_basemap";

    public static const PROTOCOL_VERSION = 1;

    // --- Active offline route storage ---

    public static function saveMeta(meta as Dictionary<Storage.KeyType, Storage.ValueType>) as Void {
        Storage.setValue(KEY_META, meta);
    }

    public static function getMeta() as Dictionary? {
        var val = Storage.getValue(KEY_META);
        if (val instanceof Dictionary) {
            return val as Dictionary;
        }
        return null;
    }

    public static function saveChunk(kind as String, idx as Number, payload as String) as Void {
        var key = (kind.equals("route") ? KEY_ROUTE_PREFIX : KEY_STREET_PREFIX) + idx.toString();
        Storage.setValue(key, payload);
    }

    public static function getChunk(kind as String, idx as Number) as String? {
        var key = (kind.equals("route") ? KEY_ROUTE_PREFIX : KEY_STREET_PREFIX) + idx.toString();
        var val = Storage.getValue(key);
        if (val instanceof String) {
            return val as String;
        }
        return null;
    }

    // --- Atomic staging storage ---

    public static function saveStagedMeta(meta as Dictionary<Storage.KeyType, Storage.ValueType>) as Void {
        Storage.setValue(KEY_STG_META, meta);
    }

    public static function getStagedMeta() as Dictionary? {
        var val = Storage.getValue(KEY_STG_META);
        if (val instanceof Dictionary) {
            return val as Dictionary;
        }
        return null;
    }

    public static function saveStagedChunk(kind as String, idx as Number, payload as String) as Void {
        var key = (kind.equals("route") ? KEY_STG_ROUTE_PREFIX : KEY_STG_STREET_PREFIX) + idx.toString();
        Storage.setValue(key, payload);
    }

    public static function getStagedChunk(kind as String, idx as Number) as String? {
        var key = (kind.equals("route") ? KEY_STG_ROUTE_PREFIX : KEY_STG_STREET_PREFIX) + idx.toString();
        var val = Storage.getValue(key);
        if (val instanceof String) {
            return val as String;
        }
        return null;
    }

    public static function clearStaging() as Void {
        var meta = getStagedMeta();
        if (meta != null) {
            var rCount = _getCount(meta, "routeChunks");
            var sCount = _getCount(meta, "streetChunks");
            for (var i = 0; i < rCount; i++) {
                Storage.deleteValue(KEY_STG_ROUTE_PREFIX + i.toString());
            }
            for (var j = 0; j < sCount; j++) {
                Storage.deleteValue(KEY_STG_STREET_PREFIX + j.toString());
            }
        }
        Storage.deleteValue(KEY_STG_META);
    }

    //! Chi goi SAU KHI goi moi da tai du chunk, dung checksum VA giai ma thanh cong.
    public static function promoteStagingToActive() as Boolean {
        var stgMeta = getStagedMeta();
        if (stgMeta == null) {
            return false;
        }
        var newR = _getCount(stgMeta, "routeChunks");
        var newS = _getCount(stgMeta, "streetChunks");
        if (newR <= 0) {
            return false;
        }
        for (var i = 0; i < newR; i++) {
            var rc = getStagedChunk("route", i);
            if (rc == null) {
                return false;
            }
        }

        var oldMeta = getMeta();
        var oldR = (oldMeta != null) ? _getCount(oldMeta, "routeChunks") : 0;
        var oldS = (oldMeta != null) ? _getCount(oldMeta, "streetChunks") : 0;

        for (var i = 0; i < newR; i++) {
            var rPayload = getStagedChunk("route", i);
            if (rPayload != null) {
                saveChunk("route", i, rPayload);
            }
        }
        for (var j = 0; j < newS; j++) {
            var sPayload = getStagedChunk("streets", j);
            if (sPayload != null) {
                saveChunk("streets", j, sPayload);
            }
        }
        saveMeta(stgMeta as Dictionary<Storage.KeyType, Storage.ValueType>);

        // Xoa chunk thua cua tuyen cu neu tuyen moi ngan hon
        for (var i = newR; i < oldR; i++) {
            Storage.deleteValue(KEY_ROUTE_PREFIX + i.toString());
        }
        for (var j = newS; j < oldS; j++) {
            Storage.deleteValue(KEY_STREET_PREFIX + j.toString());
        }

        clearStaging();
        return true;
    }

    //! Kiem tra trang thai goi tuyen da luu: "ok", "missing", "expired", "incomplete".
    public static function checkStoredStatus() as String {
        var meta = getMeta();
        if (meta == null) {
            return "missing";
        }
        var v = meta.get("v");
        if (!(v instanceof Number) || (v as Number) != PROTOCOL_VERSION) {
            return "missing";
        }
        var exp = meta.get("expiresAt");
        if (exp instanceof Number) {
            var nowSec = Time.now().value();
            if ((exp as Number) <= nowSec) {
                return "expired";
            }
        }
        var rCount = _getCount(meta, "routeChunks");
        var sCount = _getCount(meta, "streetChunks");
        if (rCount <= 0) {
            return "incomplete";
        }
        for (var i = 0; i < rCount; i++) {
            if (getChunk("route", i) == null) {
                return "incomplete";
            }
        }
        for (var j = 0; j < sCount; j++) {
            if (getChunk("streets", j) == null) {
                return "incomplete";
            }
        }
        return "ok";
    }

    public static function clearLocalRoute() as Void {
        var meta = getMeta();
        if (meta != null) {
            var rCount = _getCount(meta, "routeChunks");
            var sCount = _getCount(meta, "streetChunks");
            for (var i = 0; i < rCount; i++) {
                Storage.deleteValue(KEY_ROUTE_PREFIX + i.toString());
            }
            for (var j = 0; j < sCount; j++) {
                Storage.deleteValue(KEY_STREET_PREFIX + j.toString());
            }
        }
        Storage.deleteValue(KEY_META);
    }

    // --- Pairing & Inbox persistence (NEVER cleared by clearLocalRoute) ---

    public static function savePairingStart(token as String, pairCode as String, expiresAt as Number) as Void {
        Storage.setValue(KEY_WATCH_TOKEN, token);
        Storage.setValue(KEY_PAIR_CODE, pairCode);
        Storage.setValue(KEY_PAIR_EXP, expiresAt);
        Storage.setValue(KEY_PAIR_STATE, "PENDING");
        Storage.setValue(KEY_INBOX_ACK_VER, 0);
    }

    public static function markPaired() as Void {
        Storage.setValue(KEY_PAIR_STATE, "PAIRED");
        Storage.deleteValue(KEY_PAIR_CODE);
        Storage.deleteValue(KEY_PAIR_EXP);
    }

    public static function markPairRevoked() as Void {
        Storage.setValue(KEY_PAIR_STATE, "REVOKED");
        Storage.deleteValue(KEY_PAIR_CODE);
        Storage.deleteValue(KEY_PAIR_EXP);
    }

    public static function getWatchToken() as String? {
        var val = Storage.getValue(KEY_WATCH_TOKEN);
        if (val instanceof String && (val as String).length() > 0) {
            return val as String;
        }
        return null;
    }

    public static function getPairState() as String {
        var val = Storage.getValue(KEY_PAIR_STATE);
        if (val instanceof String) {
            return val as String;
        }
        return "NONE";
    }

    public static function getPairCode() as String {
        var val = Storage.getValue(KEY_PAIR_CODE);
        if (val instanceof String) {
            return val as String;
        }
        return "";
    }

    public static function getPairExpiresAt() as Number {
        var val = Storage.getValue(KEY_PAIR_EXP);
        if (val instanceof Number) {
            return val as Number;
        }
        return 0;
    }

    public static function getInboxAckedVersion() as Number {
        var val = Storage.getValue(KEY_INBOX_ACK_VER);
        if (val instanceof Number) {
            return val as Number;
        }
        return 0;
    }

    public static function setInboxAckedVersion(ver as Number) as Void {
        Storage.setValue(KEY_INBOX_ACK_VER, ver);
    }

    public static function clearPairCode() as Void {
        Storage.deleteValue(KEY_PAIR_CODE);
        Storage.deleteValue(KEY_PAIR_EXP);
    }

    public static function getAutoReroute() as Boolean {
        var val = Storage.getValue(KEY_AUTO_REROUTE);
        if (val instanceof Boolean) {
            return val as Boolean;
        }
        return true; // default ON
    }

    public static function setAutoReroute(enabled as Boolean) as Void {
        Storage.setValue(KEY_AUTO_REROUTE, enabled);
    }

    public static function getTrafficOptions() as Number {
        var val = Storage.getValue(KEY_TRAFFIC_OPTIONS);
        return val instanceof Number ? val as Number : 15;
    }

    public static function toggleTrafficOption(bit as Number) as Void {
        Storage.setValue(KEY_TRAFFIC_OPTIONS, getTrafficOptions() ^ bit);
    }

    public static function getBasemapMode() as Number {
        var val = Storage.getValue(KEY_BASEMAP_MODE);
        if (val instanceof Number && (val as Number) == 0) {
            return 0;
        }
        return 1; // 1 = Vector sắc nét (mặc định), 0 = Ảnh nền (thử nghiệm)
    }

    public static function setBasemapMode(mode as Number) as Void {
        Storage.setValue(KEY_BASEMAP_MODE, mode == 1 ? 1 : 0);
    }

    private static function _getCount(meta as Dictionary, key as String) as Number {
        var obj = meta.get(key);
        return (obj instanceof Number) ? (obj as Number) : 0;
    }
}
