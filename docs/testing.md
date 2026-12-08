# Testing and commissioning

## Automated checks

Run on the development machine with Node.js 24 LTS.

```fish
npm ci
npm run typecheck
npm run lint
npm run format:check
npm run test:coverage
npm run package
npm run validate
npm run audit
```

GitHub Actions also runs the automated tests on Node.js 22. The simulator models one BLE central, notifications, PIN challenge, remembered client ID, refusal, corrupt responses, unavailable fields and forced disconnect. The fake Homey SDK adapter covers discovery and late connect cleanup. All frames in the tests are synthetic encodings of source-derived formats. Upstream publishes no hardware capture fixture in the pinned tree. Packaging and simulator tests do not validate a real controller.

## First physical test

Use an isolated or explicitly approved Homey Pro test installation and the intended OKHE 160 SMART. Keep manufacturer protections and settings intact. Begin with no Flow actions attached to outputs.

1. Record Homey model and firmware, heater SKU, known heater firmware and board revision, and the versions of the package and CLI. Keep the Homey close to the heater. Follow the [installation commands](../README.md#install-on-a-test-homey-pro).
2. Close the manufacturer app. Add the heater in Homey, confirm the observed address with a passive scanner if available, and select it. Note advertised UUID coverage and whether the same address is observed after reboot. Start pairing, observe whether the heater shows a PIN, enter it before timeout and confirm Homey creates a single device. Check the GATT diagnostic list for both service/characteristic pairs. Re-open pairing and confirm the address is excluded.
3. During typical operation, compare the upper temperature with the heater display and compare lower temperature, active mode, setpoint and reported heating with the manufacturer app in a separate BLE session. Close the app, resume Homey, and compare again after temperatures stabilize. Check HDO enablement separately from tariff, holiday schedule separately from mode, and anti-legionella availability against firmware. Record which optional fields respond and whether the board/firmware tuple is complete.
4. If a passive BLE trace or controller trace is available, verify the request/notification characteristics, write procedure, notification length, padding and trailer, complete firmware and holiday replies, notification cadence and MTU. Confirm every request is either authentication or a documented read. Keep PIN and client identifier out of retained traces. A failure during the write or subscribe step is a compatibility finding. Preserve the GATT property flags and operation error without recording payload secrets.
5. Leave the monitored link active. Confirm automatic acquisition around the configured interval and compare heater and Insights readings. Compare counter changes over a supervised heating cycle with an independent meter if one is installed. Observe the raw counter across ordinary operation. Do not reset the counter, change the heater setpoint, provoke a fault or disable protection to make a test pass.
6. Create notification-only Flows for a temperature crossing, link loss and recovery, and changes in freshness. Use a temperature threshold within the observed range. Move the test Homey out of Bluetooth range. Make sure the card keeps the last readings and reports stale data. Make sure that Insights adds no readings during the outage. Bring Homey back into range. Make sure that the app publishes new readings and reports Fresh. Make sure that recovery Flows run.
7. Under supervision, attempt manufacturer app discovery while Homey is monitoring. Confirm whether the heater allows a parallel connection. Then enable Homey's pause, check that the manufacturer app can connect, close that client, and resume monitoring. The monitor should reconnect without the PIN on a retained bond. Verify persisted pause and authentication separately by restarting the Homey app.
8. Run Repair on the existing device and confirm that the device ID and existing Flows remain intact. If a genuine unpaired commissioning session is available, test a wrong PIN once and retry with a newly displayed PIN. If a second heater is available, add it and verify its readings, Flow targets and connection loss are isolated from the first.
9. Record pass/fail, observed timings, sample discrepancies, known optional-field support, app behavior in each Homey client and unresolved issues for that hardware/firmware combination. Repeat with any additional model before listing it as verified.

Use passive observations and dummy notification actions for commissioning. The separate electrical and plumbing integrations have their own [installation and safety boundaries](safety.md).

## Audit policy

CI fails on high or critical advisories in the full development tree and on any advisory in the production dependency tree. The current CLI has a moderate `parseuri` advisory in its legacy Homey API socket client. The CLI is development-only, and that client is absent from the production dependency tree. The audit reports the advisory chain so a compatible Athom update can be tracked.
