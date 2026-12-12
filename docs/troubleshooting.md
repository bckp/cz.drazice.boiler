# Troubleshooting and diagnostics

| Symptom                           | Checks                                                                                                                                                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No device appears                 | Close all connected BLE clients, including the manufacturer app. Confirm the heater is powered and visibly advertising with a passive scanner if needed. Move the Homey Pro closer and rescan           |
| GATT mismatch                     | Confirm the selected BLE address and model. The expected request and notification characteristic pairs are listed in [the protocol](protocol.md)                                                        |
| Authentication failed             | Open Repair on the existing Homey device. Wait for the new PIN on the heater and submit immediately. The old PIN cannot be reused after the display times out                                           |
| Manufacturer app cannot connect   | Pause monitoring in the heater's Homey advanced settings. Wait for the Homey session to disconnect, then open the manufacturer app. Close it before resuming Homey                                      |
| Telemetry is partial              | Check the fault mask and the type of parsing or reply error. Firmware and model can limit optional fields. A probe fault hides the affected temperature                                                 |
| BLE signal is missing or outdated | Enable debug logging and check communication diagnostics for the sample age and RSSI errors. The last value stays visible until disconnect. A blank means no valid sample for this connection.          |
| History has gaps                  | Check connection and freshness, polling settings and Insights under the app name. Only fresh observations are logged and repeated unchanged observations are rate-limited                               |
| The app keeps retrying            | Note the last error and connection state. If a BLE SDK operation never completes, restart the app, then Homey if needed. The app blocks overlapping operations against a heater until cleanup completes |
| Czech labels are missing          | Homey may fall back to English on clients that do not expose Czech as a selectable language. Both locale resources and Compose translations are included                                                |

The app starts with logging off. Find the last communication error and telemetry age in the device settings.

For device debug logs, enable Detailed communication diagnostics in the device settings. To also log pairing events, set `DRAZICE_DEBUG` to `"1"` in the app's local `env.json` before `homey app run`. The logs show error codes and operation names. Keep the PIN and device address private when you share a trace.

For pairing or repair, keep the ESPHome **Monitoring** switch off and close the manufacturer app. In the debug log, an error before `gatt_ready` comes from BLE setup. A `pin_result_reply` timeout after `pin_submitted` means Homey did not receive confirmation. When the log reaches `authenticated`, look for the first failed field in the read trace. `connection_reused` means monitoring kept the verified link and can use the readings collected during pairing.
