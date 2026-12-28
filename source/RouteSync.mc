import Toybox.Application;
import Toybox.Communications;
import Toybox.Lang;
import Toybox.System;
import Toybox.Time;

//! Tai manifest & chunk tuan tu qua Communications.makeWebRequest (dung chung cho ca ma 6 ky tu va hop thu).
//! - Tat ca chunk tai vao vung tam staging de KHONG BAO GIO xoa tuyen cu truoc khi tai & giai ma thanh cong.
//! - Ho tro ghep noi 1 lan (POST /api/pair/start), kiem tra hop thu (GET /api/watch/inbox), ACK (POST /api/watch/inbox/ack).
//! - Tuyet doi KHONG ghi token ra log.
class RouteSync {
    public static const MAX_STREET_BYTES = 36864;
    public static const MAX_ROUTE_VERTS  = 400;
    public static const MAX_STREET_SEGS  = 900;
    public static const MAX_TOTAL_CHUNKS = 24;
    private static const MAX_CHUNK_RETRIES = 2;

    // Trang thai hien thi cho UI
    public var isSyncing as Boolean = false;
    public var isInboxMode as Boolean = false;
    public var isRerouteMode as Boolean = false;
    public static var label as String = "";
    public static var lastCheck as String = "Chưa kiểm tra";
    public static var checkedAt as String = "";

    public static function restoreStatus() as Void {
        var saved = Application.Storage.getValue("boxLabel");
        if (saved instanceof String) { label = saved; }
    }

    public var requestedOnce as Number = 0;
    public var pendingLabel as String = "";
    private var _variant as String = "";
    public var pendingInboxVersion as Number = 0;
    public var loadedChunks as Number = 0;
    public var totalChunks as Number = 0;
    public var currentKind as String = "";
    public var lastError as String = "";
    public var activeCode as String = "";

    private var _baseUrl as String = "";
    private var _watchToken as String = "";
    private var _lastAckedVer as Number = 0;
    private var _routeChunksTotal as Number = 0;
    private var _streetChunksTotal as Number = 0;
    private var _curIdx as Number = 0;
    private var _retryCount as Number = 0;
    private var _tStartMs as Number = 0;
    private var _tChunkMs as Number = 0;

    private var _onComplete as Method;
    private var _onError as Method;
    private var _onProgress as Method;
    private var _onNoUpdate as Method? = null;
    private var _onRevoked as Method? = null;
    private var _onDeferred as Method? = null;
    private var _deferDownload as Boolean = false;
    private var _onPairOk as Method? = null;
    private var _onPairErr as Method? = null;

    public function initialize(onComplete as Method, onError as Method, onProgress as Method) {
        _onComplete = onComplete;
        _onError = onError;
        _onProgress = onProgress;
    }

    //! Bat dau phien ghep noi moi (dong ho nhan pairCode + watchToken mot lan).
    public function startPairing(baseUrl as String, onPairOk as Method, onPairErr as Method) as Void {
        var cleanUrl = _trimTrailingSlash(baseUrl);
        if (cleanUrl.length() < 7) {
            onPairErr.invoke("URL backend không hợp lệ");
            return;
        }
        _baseUrl = cleanUrl;
        _onPairOk = onPairOk;
        _onPairErr = onPairErr;

        var url = _baseUrl + "/api/pair/start";
        System.println("[GarMap] PAIR start request");
        var opts = {
            :method => Communications.HTTP_REQUEST_METHOD_POST,
            :headers => { "Content-Type" => Communications.REQUEST_CONTENT_TYPE_JSON },
            :responseType => Communications.HTTP_RESPONSE_CONTENT_TYPE_JSON
        };
        Communications.makeWebRequest(url, {}, opts, method(:onPairStartResp));
    }

    public function onPairStartResp(responseCode as Number, data as Dictionary or String or Null) as Void {
        if (responseCode != 201 && responseCode != 200) {
            System.println("[GarMap] PAIR start ERR http=" + responseCode);
            if (_onPairErr != null) {
                (_onPairErr as Method).invoke(_mapCommError(responseCode, true));
            }
            return;
        }
        if (!(data instanceof Dictionary)) {
            if (_onPairErr != null) {
                (_onPairErr as Method).invoke("Phản hồi ghép nối lỗi");
            }
            return;
        }
        var d = data as Dictionary;
        var pCode = d.get("pairCode");
        var wTok = d.get("watchToken");
        var exp = _getNum(d, "expiresAt", 0);
        if (!(pCode instanceof String) || !(wTok instanceof String)) {
            if (_onPairErr != null) {
                (_onPairErr as Method).invoke("Thiếu mã ghép nối");
            }
            return;
        }
        RouteStorage.savePairingStart(wTok as String, pCode as String, exp);
        System.println("[GarMap] PAIR start OK");
        if (_onPairOk != null) {
            (_onPairOk as Method).invoke(pCode as String);
        }
    }

    //! Kiem tra hop thu 1 lan (khong lap nen).
    //! Neu deferDownload == true (dang dan duong thuc te) va co phien ban moi -> KHONG tai de tranh ghi de tuyen cu,
    //! chi goi onDeferred(version) de thong bao nguoi dung dung lai roi nhan.
    public function startInboxCheck(
        baseUrl as String,
        watchToken as String,
        lastAckedVer as Number,
        deferDownload as Boolean,
        onNoUpdate as Method,
        onRevoked as Method,
        onDeferred as Method
    ) as Void {
        if (isSyncing) {
            return;
        }
        var cleanUrl = _trimTrailingSlash(baseUrl);
        if (cleanUrl.length() < 7 || watchToken.length() == 0) {
            onNoUpdate.invoke(false);
            return;
        }

        _baseUrl = cleanUrl;
        _watchToken = watchToken;
        _lastAckedVer = lastAckedVer;
        _deferDownload = deferDownload;
        _onNoUpdate = onNoUpdate;
        _onRevoked = onRevoked;
        _onDeferred = onDeferred;
        isSyncing = true;
        isInboxMode = true;
        isRerouteMode = false;
        pendingInboxVersion = 0;
        activeCode = "HOPTHU";
        loadedChunks = 0;
        totalChunks = 0;
        currentKind = "inbox";
        lastError = "";
        _curIdx = 0;
        _retryCount = 0;
        _tStartMs = System.getTimer();
        _tChunkMs = _tStartMs;

        var url = _baseUrl + "/api/watch/inbox";
        System.println("[GarMap] INBOX check defer=" + (deferDownload ? "1" : "0"));
        var opts = {
            :method => Communications.HTTP_REQUEST_METHOD_GET,
            :headers => { "Authorization" => "Bearer " + _watchToken },
            :responseType => Communications.HTTP_RESPONSE_CONTENT_TYPE_JSON
        };
        requestedOnce = VehiclePrefs.pending ? VehiclePrefs.saved : 0;
        if (VehiclePrefs.saved > 0) {
            var prefs = {"savedVehicleMode" => VehiclePrefs.mode(VehiclePrefs.saved), "defer" => deferDownload} as Dictionary<Object, Object>;
            if (requestedOnce > 0) { prefs["nextVehicleMode"] = VehiclePrefs.mode(requestedOnce); }
            Communications.makeWebRequest(url, prefs, {
                :method => Communications.HTTP_REQUEST_METHOD_POST,
                :headers => {"Authorization" => "Bearer " + _watchToken, "Content-Type" => Communications.REQUEST_CONTENT_TYPE_JSON},
                :responseType => Communications.HTTP_RESPONSE_CONTENT_TYPE_JSON
            }, method(:onInboxResp));
        } else {
            Communications.makeWebRequest(url, null, opts, method(:onInboxResp));
        }
    }

    public function onInboxResp(responseCode as Number, data as Dictionary or String or Null) as Void {
        var clock = Toybox.Time.Gregorian.info(Time.now(), Time.FORMAT_SHORT);
        checkedAt = clock.hour.format("%02d") + ":" + clock.min.format("%02d");
        lastCheck = responseCode == 401 ? "Cần ghép lại" : "Lỗi mạng " + responseCode;
        if (!isSyncing || !isInboxMode) {
            return;
        }
        var dt = System.getTimer() - _tChunkMs;
        if (responseCode == 401) {
            isSyncing = false;
            RouteStorage.markPairRevoked();
            System.println("[GarMap] INBOX revoked (401) ms=" + dt);
            if (_onRevoked != null) {
                (_onRevoked as Method).invoke();
            }
            return;
        }
        if (responseCode != 200 || !(data instanceof Dictionary)) {
            System.println("[GarMap] INBOX check ERR http=" + responseCode + " ms=" + dt);
            _fail(_mapCommError(responseCode, true));
            return;
        }

        var d = data as Dictionary;
        var name = d.get("watchLabel");
        if (name instanceof String && !label.equals(name)) {
            label = name;
            Application.Storage.setValue("boxLabel", label);
        }
        var pairedObj = d.get("paired");
        var isPaired = (pairedObj instanceof Boolean) ? (pairedObj as Boolean) : false;
        if (isPaired) {
            RouteStorage.markPaired();
        }
        var hasUpdateObj = d.get("hasUpdate");
        var hasUpdate = (hasUpdateObj instanceof Boolean) ? (hasUpdateObj as Boolean) : false;
        var ver = _getNum(d, "version", 0);
        var manifestObj = d.get("manifest");

        lastCheck = !hasUpdate ? "Không có tuyến mới" : "Đang nhận";
        if (hasUpdate && isPaired && ver > 0 && ver == _lastAckedVer) {
            // Local promotion succeeded but the previous network acknowledgement was lost.
            sendInboxAck(_baseUrl, _watchToken, ver);
            lastCheck = "Đang xác nhận";
        }
        if (!isPaired || !hasUpdate || ver <= _lastAckedVer || !(manifestObj instanceof Dictionary)) {
            isSyncing = false;
            System.println("[GarMap] INBOX no update paired=" + isPaired + " ver=" + ver + " ack=" + _lastAckedVer + " ms=" + dt);
            if (_onNoUpdate != null) {
                (_onNoUpdate as Method).invoke(isPaired);
            }
            return;
        }

        var mode = VehiclePrefs.indexOf(d.get("pendingVehicleMode") as Object?);
        var manifest = manifestObj as Dictionary;
        if (mode == 0) { mode = VehiclePrefs.indexOf(manifest.get("vehicleMode") as Object?); }
        pendingLabel = VehiclePrefs.label(mode);
        var variant = VehiclePrefs.indexOf(manifest.get("variantMode") as Object?);
        _variant = variant > 0 ? "&variant=" + VehiclePrefs.mode(variant) : "";
        if (_deferDownload) {
            lastCheck = "Có tuyến chờ";
            isSyncing = false;
            System.println("[GarMap] INBOX DEFERRED ver=" + ver + " (active nav) ms=" + dt);
            if (_onDeferred != null) {
                (_onDeferred as Method).invoke(ver);
            }
            return;
        }

        pendingInboxVersion = ver;
        activeCode = "v" + ver.toString();
        _acceptManifest(manifestObj as Dictionary, dt);
    }

    //! Gui xac nhan da nhan thanh cong phien ban hop thu.
    public function sendInboxAck(baseUrl as String, watchToken as String, version as Number) as Void {
        if (watchToken.length() == 0 || version <= 0) {
            return;
        }
        var url = _trimTrailingSlash(baseUrl) + "/api/watch/inbox/ack";
        var opts = {
            :method => Communications.HTTP_REQUEST_METHOD_POST,
            :headers => {
                "Content-Type" => Communications.REQUEST_CONTENT_TYPE_JSON,
                "Authorization" => "Bearer " + watchToken
            },
            :responseType => Communications.HTTP_RESPONSE_CONTENT_TYPE_JSON
        };
        System.println("[GarMap] INBOX ACK send ver=" + version);
        var ack = {"version" => version} as Dictionary<Object,Object>;
        var meta = RouteStorage.getMeta();
        if (meta != null && _getNum(meta, "version", 0) == version) {
            var mode = meta.get("vehicleMode");
            if (mode instanceof String) { ack["vehicleMode"] = mode; }
        }
        Communications.makeWebRequest(url, ack, opts, method(:onAckResp));
    }

    public function onAckResp(responseCode as Number, data as Dictionary or String or Null) as Void {
        lastCheck = responseCode == 200 ? "Đã nhận" : "Thử xác nhận lại";
        System.println("[GarMap] INBOX ACK http=" + responseCode);
    }

    //! Tai tuyen theo ma 6 ky tu (duong du phong).
    public function startSync(baseUrl as String, code as String) as Void {
        if (isSyncing) {
            return;
        }
        var cleanUrl = _trimTrailingSlash(baseUrl);
        var cleanCode = code.toUpper();
        if (cleanUrl.length() < 7 || cleanCode.length() < 3) {
            _fail("Mã hoặc URL không hợp lệ");
            return;
        }

        _baseUrl = cleanUrl;
        _watchToken = "";
        isInboxMode = false;
        isRerouteMode = false;
        pendingInboxVersion = 0;
        activeCode = cleanCode;
        isSyncing = true;
        loadedChunks = 0;
        totalChunks = 0;
        currentKind = "manifest";
        lastError = "";
        _curIdx = 0;
        _retryCount = 0;
        _tStartMs = System.getTimer();
        _tChunkMs = _tStartMs;

        var url = _baseUrl + "/api/routes/" + activeCode + "/manifest";
        System.println("[GarMap] SYNC manifest");
        _onProgress.invoke();

        var opts = {
            :method => Communications.HTTP_REQUEST_METHOD_GET,
            :responseType => Communications.HTTP_RESPONSE_CONTENT_TYPE_JSON
        };
        Communications.makeWebRequest(url, null, opts, method(:onManifestResp));
    }

    //! Tu dinh tuyen lai (0.4.1): gui toa do hien tai 1 lan duy nhat qua HTTPS (KHONG ghi log toa do/token).
    //! Tai manifest & chunk vao vung tam staging bang dung giao thuc v1 cua /api/routes/<code>/chunks.
    public function startReroute(
        baseUrl as String,
        watchToken as String?,
        fallbackRouteCode as String,
        curLat as Double,
        curLon as Double,
        destLat as Double,
        destLon as Double,
        remWaypoints as Array<Dictionary>,
        alertMask as Number,
        vehicleMode as String
    ) as Void {
        if (isSyncing) {
            return;
        }
        var cleanUrl = _trimTrailingSlash(baseUrl);
        if (cleanUrl.length() < 7) {
            _fail("URL backend không hợp lệ");
            return;
        }
        _baseUrl = cleanUrl;
        _watchToken = "";
        isSyncing = true;
        isInboxMode = false;
        isRerouteMode = true;
        pendingInboxVersion = 0;
        activeCode = "REROUTE";
        loadedChunks = 0;
        totalChunks = 0;
        currentKind = "reroute";
        lastError = "";
        _curIdx = 0;
        _retryCount = 0;
        _tStartMs = System.getTimer();
        _tChunkMs = _tStartMs;

        var body = {
            "current" => { "lat" => curLat, "lon" => curLon },
            "destination" => { "lat" => destLat, "lon" => destLon },
            "waypoints" => remWaypoints,
            "vehicleMode" => vehicleMode,
            "alertMask" => alertMask
        } as Dictionary;
        var headers = { "Content-Type" => Communications.REQUEST_CONTENT_TYPE_JSON } as Dictionary;
        if (watchToken != null && watchToken.length() > 0) {
            headers["Authorization"] = "Bearer " + watchToken;
        } else if (fallbackRouteCode.length() >= 3) {
            body["routeCode"] = fallbackRouteCode;
        }

        var url = _baseUrl + "/api/reroute";
        System.println("[GarMap] REROUTE start wps=" + remWaypoints.size().toString());
        _onProgress.invoke();

        var opts = {
            :method => Communications.HTTP_REQUEST_METHOD_POST,
            :headers => headers,
            :responseType => Communications.HTTP_RESPONSE_CONTENT_TYPE_JSON
        };
        Communications.makeWebRequest(url, body as Dictionary<Object, Object>, opts, method(:onRerouteResp));
    }

    public function onRerouteResp(responseCode as Number, data as Dictionary or String or Null) as Void {
        if (!isSyncing || !isRerouteMode) {
            return;
        }
        var dt = System.getTimer() - _tChunkMs;
        if ((responseCode != 200 && responseCode != 201) || !(data instanceof Dictionary)) {
            System.println("[GarMap] REROUTE ERR http=" + responseCode + " ms=" + dt);
            _fail(_mapCommError(responseCode, true));
            return;
        }
        var d = data as Dictionary;
        var codeObj = d.get("code");
        var manObj = d.get("manifest");
        if (!(codeObj instanceof String) || !(manObj instanceof Dictionary)) {
            _fail("Phản hồi reroute lỗi");
            return;
        }
        activeCode = (codeObj as String).toUpper();
        System.println("[GarMap] REROUTE manifest OK" + " ms=" + dt);
        _acceptManifest(manObj as Dictionary, dt);
    }

    public function onManifestResp(responseCode as Number, data as Dictionary or String or Null) as Void {
        if (!isSyncing || isInboxMode || isRerouteMode) {
            return;
        }
        var dt = System.getTimer() - _tChunkMs;
        if (responseCode != 200 || !(data instanceof Dictionary)) {
            System.println("[GarMap] SYNC manifest ERR code=" + responseCode + " ms=" + dt);
            _fail(_mapCommError(responseCode, true));
            return;
        }
        _acceptManifest(data as Dictionary, dt);
    }

    private function _acceptManifest(m as Dictionary, dt as Number) as Void {
        var v = m.get("v");
        if (!(v instanceof Number) || (v as Number) != RouteStorage.PROTOCOL_VERSION) {
            _fail("Sai phiên bản gói");
            return;
        }
        var exp = m.get("expiresAt");
        if (exp instanceof Number && (exp as Number) <= Time.now().value()) {
            _fail("Mã tuyến hết hạn");
            return;
        }

        var rVerts = _getNum(m, "routeVerts", 0);
        var sSegs = _getNum(m, "streetSegs", 0);
        var sBytes = _getNum(m, "streetBytes", 0);
        var rChunks = _getNum(m, "routeChunks", 0);
        var sChunks = _getNum(m, "streetChunks", 0);

        if (rVerts <= 1 || rChunks <= 0) {
            _fail("Tuyến không hợp lệ");
            return;
        }
        if (rVerts > MAX_ROUTE_VERTS || sSegs > MAX_STREET_SEGS ||
            sBytes > MAX_STREET_BYTES || (rChunks + sChunks) > MAX_TOTAL_CHUNKS) {
            System.println("[GarMap] SYNC REJECT oversize verts=" + rVerts +
                " segs=" + sSegs + " sBytes=" + sBytes + " chunks=" + (rChunks + sChunks));
            _fail("Gói tuyến quá lớn");
            return;
        }

        // Luu vao vung tam staging -> KHONG xoa tuyen cu dang dung neu mang rot giua chung!
        RouteStorage.clearStaging();
        m.put("receivedAt", Time.now().value());
        RouteStorage.saveStagedMeta(m as Dictionary<Application.Storage.KeyType, Application.Storage.ValueType>);

        _routeChunksTotal = rChunks;
        _streetChunksTotal = sChunks;
        totalChunks = rChunks + sChunks;
        loadedChunks = 0;
        currentKind = "route";
        _curIdx = 0;
        _retryCount = 0;

        System.println("[GarMap] SYNC manifest OK inbox=" + isInboxMode + " ms=" + dt +
            " rChunks=" + rChunks + " sChunks=" + sChunks +
            " verts=" + rVerts + " segs=" + sSegs + " sBytes=" + sBytes);
        _onProgress.invoke();
        _fetchNextChunk();
    }

    private function _fetchNextChunk() as Void {
        if (currentKind.equals("route") && _curIdx >= _routeChunksTotal) {
            currentKind = "streets";
            _curIdx = 0;
        }
        if (currentKind.equals("streets") && _curIdx >= _streetChunksTotal) {
            var totalMs = System.getTimer() - _tStartMs;
            isSyncing = false;
            System.println("[GarMap] SYNC DONE" +
                " inbox=" + isInboxMode +
                " chunks=" + loadedChunks + "/" + totalChunks + " totalMs=" + totalMs);
            _onComplete.invoke();
            return;
        }

        _tChunkMs = System.getTimer();
        var url = "";
        var opts = {
            :method => Communications.HTTP_REQUEST_METHOD_GET,
            :responseType => Communications.HTTP_RESPONSE_CONTENT_TYPE_JSON
        };
        if (isInboxMode) {
            url = _baseUrl + "/api/watch/inbox/chunks/" + currentKind + "/" + _curIdx.toString() +
                "?ver=" + pendingInboxVersion.toString() + _variant;
            opts[:headers] = { "Authorization" => "Bearer " + _watchToken };
        } else {
            url = _baseUrl + "/api/routes/" + activeCode +
                "/chunks/" + currentKind + "/" + _curIdx.toString();
        }
        Communications.makeWebRequest(url, null, opts, method(:onChunkResp));
    }

    public function onChunkResp(responseCode as Number, data as Dictionary or String or Null) as Void {
        if (!isSyncing) {
            return;
        }
        var dt = System.getTimer() - _tChunkMs;

        if (responseCode == 401 && isInboxMode) {
            isSyncing = false;
            RouteStorage.clearStaging();
            RouteStorage.markPairRevoked();
            if (_onRevoked != null) {
                (_onRevoked as Method).invoke();
            }
            return;
        }

        if (responseCode != 200 || !(data instanceof Dictionary)) {
            System.println("[GarMap] SYNC chunk ERR " + currentKind + "[" + _curIdx +
                "] http=" + responseCode + " try=" + _retryCount + " ms=" + dt);
            if (_retryCount < MAX_CHUNK_RETRIES && responseCode != 404 && responseCode != 410) {
                _retryCount++;
                _fetchNextChunk();
                return;
            }
            _fail(_mapCommError(responseCode, false));
            return;
        }

        var env = data as Dictionary;
        var envV = _getNum(env, "v", -1);
        var envIdx = _getNum(env, "idx", -1);
        var envCs = _getNum(env, "cs", -1);
        var payloadObj = env.get("d");
        if (envV != RouteStorage.PROTOCOL_VERSION || envIdx != _curIdx || !(payloadObj instanceof String)) {
            if (_retryCount < MAX_CHUNK_RETRIES) {
                _retryCount++;
                System.println("[GarMap] SYNC chunk BAD_ENV " + currentKind + "[" + _curIdx + "] retry=" + _retryCount);
                _fetchNextChunk();
                return;
            }
            _fail("Dữ liệu không hợp lệ");
            return;
        }

        var payload = payloadObj as String;
        var calcCs = adler31(payload);
        if (calcCs != envCs) {
            System.println("[GarMap] SYNC CHECKSUM FAIL " + currentKind + "[" + _curIdx +
                "] got=" + envCs + " calc=" + calcCs + " try=" + _retryCount + " ms=" + dt);
            if (_retryCount < MAX_CHUNK_RETRIES) {
                _retryCount++;
                _fetchNextChunk();
                return;
            }
            _fail("Dữ liệu lỗi, thử lại chunk");
            return;
        }

        RouteStorage.saveStagedChunk(currentKind, _curIdx, payload);
        loadedChunks++;
        System.println("[GarMap] SYNC chunk OK " + currentKind + "[" + _curIdx +
            "] cs=" + calcCs + " len=" + payload.length() + " ms=" + dt +
            " (" + loadedChunks + "/" + totalChunks + ")");
        _curIdx++;
        _retryCount = 0;
        _onProgress.invoke();
        _fetchNextChunk();
    }

    //! Checksum Adler-31 khop 100% voi planner/src/protocol.mjs
    public static function adler31(str as String) as Number {
        var bytes = str.toUtf8Array();
        var a = 1;
        var b = 0;
        var n = bytes.size();
        for (var i = 0; i < n; i++) {
            a = (a + (bytes[i] & 0xFF)) % 65521;
            b = (b + a) % 65521;
        }
        return ((b & 0x7FFF) << 16) | (a & 0xFFFF);
    }

    private function _fail(msg as String) as Void {
        if (isInboxMode) { lastCheck = msg; }
        isSyncing = false;
        lastError = msg;
        RouteStorage.clearStaging();
        System.println("[GarMap] SYNC FAILED: " + msg);
        _onError.invoke(msg);
    }

    private function _mapCommError(code as Number, isManifest as Boolean) as String {
        if (code == 404) {
            return isManifest ? "Mã tuyến sai" : "Thiếu phần tải";
        }
        if (code == 410) {
            return "Mã tuyến hết hạn";
        }
        if (code == Communications.BLE_CONNECTION_UNAVAILABLE) {
            return "Mất Bluetooth";
        }
        if (code == Communications.NETWORK_REQUEST_TIMED_OUT || code == Communications.BLE_HOST_TIMEOUT) {
            return "Backend không phản hồi";
        }
        if (code == Communications.NETWORK_RESPONSE_OUT_OF_MEMORY) {
            return "Gói tuyến quá lớn";
        }
        if (code < 0) {
            return "Mất kết nối";
        }
        return "Lỗi tải (" + code.toString() + ")";
    }

    private function _getNum(d as Dictionary, key as String, fallback as Number) as Number {
        var v = d.get(key);
        if (v instanceof Number) {
            return v as Number;
        }
        return fallback;
    }

    private function _trimTrailingSlash(s as String) as String {
        var len = s.length();
        while (len > 0) {
            var last = s.substring(len - 1, len);
            if (last != null && last.equals("/")) {
                len--;
            } else {
                break;
            }
        }
        var out = s.substring(0, len);
        return (out != null) ? out : s;
    }
}
