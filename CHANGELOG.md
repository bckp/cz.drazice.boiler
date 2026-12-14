# Changelog

## Unreleased

- Add translations for all 13 Homey languages and keep Czech translations.
- Reuse the Bluetooth connection after pairing and repair. Keep valid readings when an individual reply times out.
- Give controls priority over polling. Add a quick action for Manual and Frost protection.
- Add an optional five-minute queue for device screen changes during a disconnection. The queue defaults to off.
- Refresh the signal strength during monitoring and limit diagnostic updates.

Thanks to [@shaarkys](https://github.com/shaarkys) for the Bluetooth and control improvements and regression tests in [PR #1](https://github.com/bckp/cz.drazice.boiler/pull/1).

## 1.0.0

- Pair a Dražice OKHE SMART heater over Bluetooth and read both water temperatures, heating activity, faults and energy use.
- Set the manual target temperature from the device screen or a Flow. Use Flow to change the mode, HDO, program temperatures, holiday and anti-legionella settings.
- Schedule clock synchronization from device settings. Pause Bluetooth monitoring when you want to use the manufacturer app.
- See the average water temperature and the age of the last readings. Use Flow cards and Insights to track fresh readings.
- Use the app in English or Czech.
