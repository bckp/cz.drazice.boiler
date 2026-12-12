# Architecture

The production bundle is Homey SDK v3 CommonJS on Node.js 22. Homey CLI 4 uses Node.js 24 on the development machine. There are no app runtime dependencies apart from the Homey SDK.

| Layer                                    | Responsibility                                                                             |
| ---------------------------------------- | ------------------------------------------------------------------------------------------ |
| `src/codec.ts`                           | Wire framing, request allowlist, typed field validation and fault mapping                  |
| `src/session.ts`                         | Authentication, serial notification exchange, command spacing and polling                  |
| `src/homey-ble.ts`                       | Homey discovery, physical identity, GATT setup and transport lease                         |
| `src/manager.ts`                         | Per-device lifecycle, coalesced poll/action queue, operation deadlines, backoff and repair |
| `src/telemetry.ts`                       | Per-reading timestamps, invalidation, last complete core update and freshness              |
| `src/presentation.ts`, `src/insights.ts` | Read-only capability mapping, localization and fresh-only history                          |
| `src/flow.ts`, `src/flow-state.ts`       | Card listeners, observed edges, hysteresis and heating-duration rules                      |
| `drivers/smart-boiler`                   | Homey lifecycle, projection, guided pairing and repair                                     |

## Link lifecycle

A normal session moves from Disconnected through Connecting and Authenticating to Connected. After a loss, the app enters Reconnecting before Authenticating. A PIN challenge without a user stops automatic attempts in Authentication failed. Repair reuses the stored client ID when valid. Pairing verifies authentication and requires valid fault status and operating mode. It also checks the setpoint and heating, which may be missing. Polling keeps individual valid readings when another field fails. When all core reads fail, the app closes the session and applies backoff. The retry delay starts at 1.5–2 seconds, doubles, and caps at 90–120 seconds with jitter. Polling pause persists. A manual reconnect releases the session and opens a new one.

One operation pipeline runs per heater. Concurrent refreshes await the active acquisition. Forced reconnect is rejected during an active operation. The driver tries the saved peripheral UUID first, verifies the physical address, and falls back to a shared scan. It serializes connection setup across heaters and retains an exclusive lease by normalized BLE address. After an SDK service discovery timeout, the driver makes up to two more discovery calls on the same connected peripheral. Exhaustion returns to normal reconnect backoff. An SDK timeout during characteristic discovery or subscription allows one fresh connection. When a Homey BLE operation exceeds the app deadline, the lease stays active until the operation settles and teardown finishes. A wedged SDK call can require an app or Homey restart.

The reference reports one BLE central at a time. After pairing or repair, monitoring takes over the verified session and its first readings. An unclaimed pairing session closes after one minute. A persistent authenticated link avoids a GATT setup on every poll and keeps receiving clock notifications. Use **Pause monitoring for the manufacturer app** before using another BLE client. Resume after it disconnects. Powering off a device or resuming after pause triggers normal reconnect. App startup reloads the stored pairing identifier.

## Sampling and history

The default poll delay is 10 seconds between acquisitions. Core fields are the fault mask, both probes, heating, mode and manual/HDO setpoint. Core is published before optional polling. The optional pass has a 2.5-second scheduling budget plus the duration of the last in-flight request. Normal optional sampling is approximately every 25 seconds, subject to the configured cadence and budget. The app reads the model and firmware once per connection. If an optional read fails, the app retries it after five minutes or after a new connection. Clock samples come from notifications. The 60-second default freshness deadline applies individually. The projection timer tracks the next expiry and every Flow condition reads directly from the freshness model. If the link drops or monitoring pauses, readings immediately become stale for the app’s Flow cards and Insights. Probe faults are evaluated before temperatures. The freshness field shows the age of the last complete reading. Before a complete reading arrives, it uses the most recent core reading.

If the optional budget expires, the next cycle continues with the next field. A slow Bluetooth connection can increase the time between optional readings.

Homey creates device Insights from capability changes. The app also keeps its existing separate logs for each boiler, recording a fresh reading when its value changes or at 60-second intervals if the value stays the same. The device keeps its last displayed readings when data expire. The last RSSI from discovery or a successful connected sample stays visible until disconnection. Only fresh samples feed the signal threshold trigger and app-managed history. The projection timer schedules the next freshness change. A separate timer expires pending controls only while the queue has entries. Removing the Homey device removes its app-managed Insights logs.

Temperature thresholds arm on one side and trigger only after entering the opposite side with a 0.5 °C margin on both sides. A new rule or a return after invalid data starts with no crossing baseline. Continuous heating is measured from the first valid observation of an uninterrupted observed heating period. A gap invalidates the period. Sampling can miss a state transition between polls. Temperature, mode, heating and fault-change cards use valid observations. The average temperature card follows the value shown to one decimal place. Fault reporting may fire for an already active fault after startup or reconnection. Conditions that require a missing measurement stop the branch with an error, including when inverted. Use the availability and freshness cards to branch on missing observations.

## Credentials and settings writes

The PIN is submitted only to the local Homey pairing session and stays in memory for the challenge. Homey saves the authenticated client identifier and the BLE peripheral UUID in the device store when it creates the device. Pairing progress and diagnostics omit the PIN and client identifier.

Setting commands share the Bluetooth queue with polling for each heater. Polling yields between requests and restarts after an interrupted core pass once the queue drains. On an active connection a device-screen control waits up to three seconds for a turn. Flow actions retain their normal wait. A started command runs through confirmation and readback. The target control checks the actual mode and can skip the preliminary target read if a fresh sample already differs from the requested value. A cached sample never confirms success.

During a connection outage the manager keeps at most one mode selection and one manual target per heater in memory. Each expires after five minutes. The normal reconnect loop handles discovery and authentication with backoff. Before polling, it reconciles the mode and then the target against fresh readings, including after a lost acknowledgement. The final write checks for replacement or expiry after the inter-command delay. A rejection or conflicting readback ends the request. Selecting a nonmanual mode discards a pending target. Pause, repair, authentication failure and shutdown clear the buffer. Flows and Quick Action never enter it.

The manager retains confirmed controls separately from live telemetry. The device can display a definitive readback even if the BLE link closes immediately afterward. Flow conditions and Insights still use fresh samples. The `drazice_manual` Quick Action reads the mode inside the write queue and honors the requested boolean. It can change only Manual, Manual HDO and Frost protection. Other modes reflect the heating sample and reject edits with guidance to use the mode selector. The tile always follows `drazice_heating`.

Clock synchronization uses a recent clock notification and the Homey time zone. It is off by default. Homey checks after it connects and at the configured interval. If the clock adjustment fails, synchronization pauses until you enable it again or the app restarts.
