# Dražice SMART for Homey Pro

Local Bluetooth LE monitoring and control for Dražice OKHE SMART water heaters. The primary hardware validation target is the OKHE 160 SMART. The driver targets the protocol described in the pinned reference and has automated simulator coverage. Compatibility with specific heater and Homey firmware revisions requires the [hardware checks](docs/testing.md).

Homey reads the two water temperatures, the manual setpoint, the heating state, the operating mode, faults, and energy since reset. See [the protocol field table](docs/protocol.md) for other readings and units.

## Install on a test Homey Pro

Use a BLE-capable Homey Pro with firmware 13.5.0 or later. Use Node.js 24 LTS on the development computer. Homey runs the app on Node.js 22. Use the pinned Homey CLI from the lockfile. Run these commands in Fish.

```fish
npm ci
npm run package
npm run validate
./node_modules/.bin/homey login
./node_modules/.bin/homey select
./node_modules/.bin/homey app install
```

Select the intended test Homey Pro when prompted. The CLI login is part of installation. The running application has no internet or cloud dependency. The install command builds the application again.

To watch the pairing log, run the app in development mode on the selected test Homey Pro.

```fish
./node_modules/.bin/homey app run --remote
```

Keep the terminal open during pairing. Look for lines that contain `pair`. They show the Bluetooth connection, authentication, and which readings arrived. Press Control-C to end the debug session. The CLI removes the debug app when you end the session.

## Release version

Run `npm run publish-app` to publish with the Homey CLI and synchronize the version files. If you update the version outside that command, run `npm run sync-version`. The script takes the version from `.homeycompose/app.json`.

If Homey creates an English release note, add its Czech translation in `.homeychangelog.json`.

## Pair a heater

1. Close the manufacturer app and any other BLE client connected to the heater. Stand within Bluetooth range of Homey and keep the heater display visible.
2. In Homey, add **Dražice SMART → OKHE SMART water heater**. Select the entry for your heater by its name or BLE address. Entries advertising a matching service are marked. Some firmware may omit service UUIDs from advertisements. The app checks the complete GATT signature before writing anything.
3. Choose **Connect**. Enter the PIN from the heater's display immediately if prompted. A new attempt may show a different PIN.
4. Homey creates the device after verifying authentication and initial telemetry. Use **Repair** on that same device if the pairing is lost. The device, its history and its Flow references stay in place.
5. Under advanced device settings, use **Pause monitoring for the manufacturer app** when you need the other BLE client. Resume afterward. The pause setting persists across restart.

## Device and automation

The device shows link state and freshness separately. If data are stale, the freshness field shows their age, for example `5 min old`. The device keeps the last displayed readings. The app’s Flow cards and app-managed history use fresh readings only.

Open the boiler in Insights to chart upper, lower and average temperatures, the manual target, anode voltage, power and other readings. Homey starts these charts when the capabilities report values. Earlier app-managed history remains under Dražice SMART.

In MANUAL or MANUAL HDO mode, set the target from 40 to 80 °C in whole degrees. Use the temperature control in the device or the **Set target temperature** Flow action.

If Bluetooth drops, Homey holds the latest mode and manual temperature chosen on the device screen for up to five minutes each. **BLE connection** shows **Pending change** until the heater confirms the change or the request is dropped. The app checks the mode first. Choosing a mode other than Manual cancels any waiting temperature. Check **Last communication error** if the heater rejects the request or the wait expires.

Pausing monitoring, starting Repair, a PIN challenge or restarting the app clears pending changes. Flow actions and the Quick Action button require a connection. A busy error while connected means the control could not get a turn on the Bluetooth link.

The Quick Action switch in the tile's top-right corner is on in Manual (including Manual HDO) and off in Frost protection. Turning it on again in Manual leaves the mode unchanged. Returning to Manual respects the heater's HDO setting. In other modes, including Smart and Program, the switch shows heating activity. Use the mode selector to leave those modes.

The tile itself lights up only during actual water heating. For example, when a heater in Manual reaches its target, the switch stays on and the tile goes dark. Pending mode changes only affect the switch once the heater confirms them.

The switch replaces the old development button automatically. If the shortcut is missing after updating, choose **Manual / Frost protection** under **Settings → Quick Action**.

The mode picker shows **Frost protection (5 °C)**. Outside Manual and Manual HDO, the temperature control is inactive and its target is blank. The heater keeps the saved manual setpoint. The frost threshold never appears as a manual target in Insights.

Last BLE signal strength shows the most recent measurement from this connection. Enable debug logging to see the sample age in seconds and any RSSI error in communication diagnostics. An old reading can remain visible while temperatures continue to update.

The app updates the average to one decimal place when both probes give fresh readings. The upper and lower readings stay visible as separate values. The device tile uses the current heating state from the heater and requires Homey 13.5.0 or later. The thermostat stays neutral when the heater is idle or the heating state is unknown.

Use Operating mode on the device screen or in Flow to select Manual, Smart, Frost protection, or Program. Use Flow to set HDO, change the two PROG temperatures, or schedule or cancel a holiday. The anti-legionella action requires heater firmware 1.6 or later. The reset action clears the energy counter on the heater.

The device shows the weekday and time, for example `Mon 08:15:00`. In the device settings, turn on Synchronize heater clock. Choose an interval of 1, 6, or 24 hours. The default is 6 hours. Homey compares the clocks after a connection and when the interval passes. It adjusts the heater clock when the clocks differ by more than 30 seconds. If Homey cannot confirm an adjustment, compare the reported time with Homey. Turn synchronization off and back on to resume it.

Use Show program temperatures in the device settings to see the PROG temperatures. The Diagnostics group shows the reported heater model, current heater faults and the last communication error. Use the app’s fault Flow cards if an existing Flow uses the system alarm removed by this update.

Estimated power uses the heating state to select 2,200 W while heating and 1 W in standby. Set both estimates under Power consumption in the device settings. This section also shows the average power between the last two readings of the energy counter.

| Area                   | Details                                                                                                                                                                           |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Temperature            | Upper probe, lower probe, average and manual/HDO target. Current and configured PROG setpoints appear in the device settings.                                                     |
| Heating and schedules  | Heating active, operating mode including both HDO variants, HDO decoder enablement and actual low tariff, holiday status and schedule, anti-legionella enablement where supported |
| Diagnostics            | Reported model, heater faults, anode voltage, configured volume, heater clock, link state, BLE signal and telemetry age                                                           |
| Insights               | Valid numeric readings and selected booleans, including heating. Energy is the resettable device counter in kWh. Use the external meter as the Energy source if fitted            |
| Flow and Advanced Flow | Changes to either probe or the average. Probe thresholds, heating activity, mode, faults, Bluetooth link, freshness and signal strength.                                          |
| Conditions and actions | Heating, temperature thresholds, link availability, freshness, fault and mode. Use actions to change heater settings, refresh telemetry, or reconnect.                            |

Example Flow for commissioning. **Upper sensor crossed above 75 °C → send a notification**. The crossing has a 0.5 °C margin on each side. Use **Telemetry ceased to be fresh → send a separate notification** to distinguish loss of observation from a temperature event. See the [external sensor and actuator examples](docs/safety.md).

- [Architecture](docs/architecture.md)
- [Protocol and compatibility](docs/protocol.md)
- [Tests and first hardware session](docs/testing.md)
- [Troubleshooting and diagnostics](docs/troubleshooting.md)
- [Safety and external device examples](docs/safety.md)

Radovan Kepák maintains this unofficial integration. Contact [Homey app support](mailto:homey@kepakovi.cz) for help. The app source uses the MIT license. Protocol research comes from Luboš Doležel and the ESPHome project contributors. See the [reference and licensing notes](docs/protocol.md#sources-and-licensing).
