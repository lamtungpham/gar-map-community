import Toybox.Application.Storage;
import Toybox.Application.Properties;
import Toybox.Lang;

// 0 follows the sender. A new selection overrides only the next accepted inbox route.
class VehiclePrefs {
    public static var saved as Number = 0;
    public static var pending as Boolean = false;

    public static function mode(n as Number) as String {
        return n == 3 ? "pedestrian" : (n == 2 ? "auto" : "motorcycle");
    }

    public static function indexOf(value as Object?) as Number {
        if (value instanceof String) {
            if (value.equals("auto")) { return 2; }
            if (value.equals("pedestrian")) { return 3; }
            if (value.equals("motorcycle")) { return 1; }
        }
        return 0;
    }

    public static function label(n as Number) as String {
        return n == 0 ? "Theo nguồn" : (n == 3 ? "Đi bộ" : (n == 2 ? "Ô tô" : "Xe máy"));
    }

    public static function restore() as Void {
        var n = Storage.getValue("vehicle");
        if (n instanceof Number && n >= 0 && n <= 3) { saved = n; }
        var once = Storage.getValue("vehicleOnce");
        pending = saved > 0 && once instanceof Boolean && once;
        syncProperty();
    }

    public static function syncProperty() as Void {
        var n = Properties.getValue("vehicle");
        if (n instanceof Number && n >= 0 && n <= 3 && n != saved) { save(n, true); }
    }

    public static function save(n as Number, once as Boolean) as Void {
        saved = n;
        pending = once && n > 0;
        Storage.setValue("vehicle", n);
        Storage.setValue("vehicleOnce", pending);
        var old = Properties.getValue("vehicle");
        if (!(old instanceof Number) || old != n) { Properties.setValue("vehicle", n); }
    }
}
