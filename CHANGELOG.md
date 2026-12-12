# Changelog

## Unreleased

- Pin BLE discovery to the normalized address, cache the SDK peripheral UUID and retain the shared scan deadline. Retry settled GATT discovery timeouts on the connected peripheral. Serialize cleanup of late SDK operations before reconnecting.
- Persist the verified client ID in the pairing result. Transfer the authenticated session and initial readings to the device once, and close unclaimed sessions on timeout or shutdown. Distinguish PIN submission, authentication and telemetry collection in pairing and repair.
- Let polling yield between reads. Bound the wait for a control slot, serialize writes and reconcile mode and target readbacks independently of SDK completion. Preserve partial samples when individual reads time out.
- Coalesce disconnected device-screen writes by field for five minutes. Reconcile mode before target, recheck expiry before dispatch and cancel on pause, repair, authentication failure or shutdown. Flow actions and Quick Action bypass this queue.
- Replace the development-only press action with the stateful `drazice_manual` capability. Validate the requested state against a fresh mode read and preserve HDO. Keep tile state on `drazice_heating`. Enforce 40–80 °C for manual targets and keep 5 °C in the frost mode label.
- Migrate device Insights options, clean up app-managed logs on deletion and retain the last connected RSSI for display. Limit Flow and history updates to fresh samples.

## 1.0.0

- Pair a Dražice OKHE SMART heater over Bluetooth and read both water temperatures, heating activity, faults and energy use.
- Set the manual target temperature from the device screen or a Flow. Use Flow to change the mode, HDO, program temperatures, holiday and anti-legionella settings.
- Schedule clock synchronization from device settings. Pause Bluetooth monitoring when you want to use the manufacturer app.
- See the average water temperature and the age of the last readings. Use Flow cards and Insights to track fresh readings.
- Use the app in English or Czech.
