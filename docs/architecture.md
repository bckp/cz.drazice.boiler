# Architecture

The production bundle is Homey SDK v3 CommonJS on Node.js 22. Homey CLI 4 uses Node.js 24 on the development machine. There are no app runtime dependencies apart from the Homey SDK.

| Layer                                    | Responsibility                                                                             |
| ---------------------------------------- | ------------------------------------------------------------------------------------------ |
| `src/codec.ts`                           | Wire framing, request allowlist, typed field validation and fault mapping                  |
| `src/session.ts`                         | Authentication, serial notification exchange, command spacing and polling                  |
| `src/homey-ble.ts`                       | Homey discovery, physical identity, GATT setup and transport lease                         |
| `src/manager.ts`                         | Per-device lifecycle, coalesced poll/action queue, operation deadlines, backoff and repair |
| `src/deferred-controls.ts`               | Optional in-memory queue for mode and temperature changes from the device screen           |
| `src/telemetry.ts`                       | Per-reading timestamps, invalidation, last complete core update and freshness              |
| `src/presentation.ts`, `src/insights.ts` | Read-only capability mapping, localization and fresh-only history                          |
| `src/flow.ts`, `src/flow-state.ts`       | Card listeners, observed edges, hysteresis and heating-duration rules                      |
| `drivers/smart-boiler`                   | Homey lifecycle, projection, guided pairing and repair                                     |

## Link lifecycle

A normal session moves from Disconnected through Connecting and Authenticating to Connected. After a loss, the app enters Reconnecting before Authenticating. A PIN challenge without a user stops automatic attempts in Authentication failed. Repair reuses the stored client ID when valid. Pairing reads fault status, operating mode, the setpoint, and the heating state. Pairing requires valid fault and mode readings. The driver transfers the authenticated session to the new device once. It closes the connection after 60 seconds if the device does not claim it. Repair also reuses the authenticated session. The first poll requests only missing or expired status fields and both probes.

One missing status reply invalidates that field. Without a fault mask, the app also withholds both probes. An empty core poll, a GATT mismatch or a transport failure closes the session. If a probe reply times out, the app marks that reading as missing and keeps the session open. The retry delay starts at 1.5–2 seconds, doubles, and caps at 90–120 seconds with jitter. Polling pause persists. A manual reconnect releases the session and opens a new one.

One operation pipeline runs per heater. Concurrent refreshes await the active acquisition. Forced reconnect is rejected during an active operation. The driver shares in-flight scans and maintains an exclusive lease by normalized BLE address, including during pairing and repair. As the Homey SDK has no cancellation API for the underlying BLE operation, a timeout rejects the caller but retains the lease until the operation settles and teardown finishes. A wedged SDK call can therefore require an app restart or Homey restart. Disconnect and write callbacks from closed links are discarded. Devices have separate connections, credentials, telemetry and history.

The reference reports one BLE central at a time. A persistent authenticated link avoids repeated scans, PIN checks and gaps in pushed clock observations. Use **Pause monitoring for the manufacturer app** before using that client and resume after it disconnects. Powering off a device or resuming after pause triggers normal asynchronous reconnect; app startup reloads the stored pairing identifier.

## Sampling and history

The default poll delay is 10 seconds between acquisitions. Core fields are the fault mask, both probes, heating, mode and manual/HDO setpoint. Core is published before optional polling. The optional pass has a 2.5-second scheduling budget plus the duration of the last in-flight request. Normal optional sampling is approximately every 25 seconds, subject to the configured cadence and budget. The app reads the model and firmware once per connection. If an optional read fails, the app retries it after five minutes or after a new connection. Clock samples come from notifications. The 60-second default freshness deadline applies individually. The device schedules updates at reading expiry and at the next visible age change. Each Flow condition reads directly from the freshness model. If the link drops or monitoring pauses, readings immediately become stale for the app’s Flow cards and Insights. Probe faults are evaluated before temperatures. The freshness field shows the age of the last complete reading. Before a complete reading arrives, it uses the most recent core reading.

If the optional budget expires, the next cycle continues with the next field. A slow Bluetooth connection can increase the time between optional readings.

History uses Homey’s Insights API with dedicated per-device logs. The app records a fresh reading when its value changes or at 60-second intervals if the value stays the same. When a reading is missing or expired, the device keeps its last displayed value. The link and freshness indicators still update. If Homey rejects a change to an existing value, the app marks the tile unavailable until the change succeeds.

Temperature thresholds arm on one side and trigger only after entering the opposite side with a 0.5 °C margin on both sides. A new rule or a return after invalid data starts with no crossing baseline. Continuous heating is measured from the first valid observation of an uninterrupted observed heating period. A gap invalidates the period. Sampling can miss a state transition between polls. Temperature, mode, heating and fault-change cards use valid observations. The average temperature card follows the value shown to one decimal place. Fault reporting may fire for an already active fault after startup or reconnection. Conditions that require a missing measurement stop the branch with an error, including when inverted. Use the availability and freshness cards to branch on missing observations.

## Credentials and settings writes

The PIN is submitted only to the local Homey pairing session and is kept in memory for the challenge. Pairing returns a one-use, expiring ticket to the pairing view. The paired device exchanges it for the client identifier in Homey's per-device private store. Homey does not document app-specific encryption-at-rest guarantees for this store. The app does not persist the PIN, print raw packets or expose the client identifier in diagnostics. If Homey restarts in the small window between verification and ticket consumption, use Repair.

Setting commands share the Bluetooth queue with polling for each heater. Polling yields between requests and resumes after the last queued command. Device controls wait up to three seconds for a free slot. After dispatch, Homey waits for confirmation and reads the value back. A reply can arrive before an SDK error. In this case the device retains a definitive mode or target for display and invalidates live readings.

The optional reconnect queue keeps one mode and one target for up to five minutes each. Homey checks the current mode and target before it sends changes, and skips matching values. A new automatic mode or frost protection cancels the pending target. The queue checks replacement and expiry again just before transmission. It discards rejected commands and conflicting readbacks. It never accepts Flow actions or quick actions.

Clock synchronization uses a recent clock notification and the Homey time zone. It is off by default. Homey checks after it connects and at the configured interval. If the clock adjustment fails, synchronization pauses until you enable it again or the app restarts.
