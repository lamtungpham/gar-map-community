import Toybox.Test;
import Toybox.Lang;

(:test)
function vehicleMenuTest(logger as Test.Logger) as Boolean {
    var app = Toybox.Application.getApp() as GarMapApp;
    var gps = new GnssConfig();
    var renderer = new MapRenderer(new RouteData(), gps);
    VehiclePrefs.restore();
    var previous = VehiclePrefs.saved;
    var pending = VehiclePrefs.pending;
    try {
        VehiclePrefs.save(0, false);
        var view = new SettingsListView(SettingsListView.VEHICLE, app, gps, renderer);
        Test.assertEqual(4, view.getItemCount());
        for (var i = 1; i <= 3; i++) {
            view.moveSelection(1);
            Test.assertEqual(i - 1, view.selectedIdx);
            Test.assertEqual(i - 1, VehiclePrefs.saved);
            VehiclePrefs.save(i, true);
            VehiclePrefs.saved = 0;
            VehiclePrefs.pending = false;
            VehiclePrefs.restore();
            Test.assertEqual(i, VehiclePrefs.saved);
            Test.assert(VehiclePrefs.pending);
            Test.assertEqual(i, VehiclePrefs.indexOf(VehiclePrefs.mode(i)));
            VehiclePrefs.save(i, false);
            VehiclePrefs.restore();
            Test.assert(!VehiclePrefs.pending);
        }
    } finally {
        VehiclePrefs.save(previous, pending);
    }
    return true;
}
