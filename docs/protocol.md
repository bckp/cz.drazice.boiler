# Dražice OKHE SMART BLE protocol

## Sources and licensing

The protocol observations come from Luboš Doležel and contributors' `esphome-smartboiler` at commit [54ec01098adf08a5a73ad7d546a44850664a3a6f](https://github.com/LubosD/esphome-smartboiler/commit/54ec01098adf08a5a73ad7d546a44850664a3a6f).

- [README.md](https://github.com/LubosD/esphome-smartboiler/blob/54ec01098adf08a5a73ad7d546a44850664a3a6f/README.md) for commissioning, modes, and operator-visible semantics.
- [SBProtocol.h](https://github.com/LubosD/esphome-smartboiler/blob/54ec01098adf08a5a73ad7d546a44850664a3a6f/components/smartboiler/SBProtocol.h) and [SBProtocol.cpp](https://github.com/LubosD/esphome-smartboiler/blob/54ec01098adf08a5a73ad7d546a44850664a3a6f/components/smartboiler/SBProtocol.cpp) for opcodes, byte order, and reply families.
- [smartboiler.cpp](https://github.com/LubosD/esphome-smartboiler/blob/54ec01098adf08a5a73ad7d546a44850664a3a6f/components/smartboiler/smartboiler.cpp) for GATT, authentication, request spacing, and telemetry decoding.
- [smartboiler.h](https://github.com/LubosD/esphome-smartboiler/blob/54ec01098adf08a5a73ad7d546a44850664a3a6f/components/smartboiler/smartboiler.h) for firmware gating and declared limits.
- [CHANGELOG.md](https://github.com/LubosD/esphome-smartboiler/blob/54ec01098adf08a5a73ad7d546a44850664a3a6f/CHANGELOG.md) for behavior added since v1.

The pinned repository tree contains no LICENSE or COPYING file, and GitHub's license endpoint returned 404 for the revision. Public visibility alone gives no general reuse license. This project implements observed wire formats and behavior independently in TypeScript. The MIT license applies to this project's original code, tests, text and assets. It does not grant rights to the reference source or the manufacturer's brand assets.

## Discovery and connection

The reference requires the known BLE MAC and reports that the heater advertises while free and accepts one simultaneous client. Advertising names, manufacturer data, advertised service coverage and BLE address stability across models are unverified. Scan for connectable devices, prioritize an advertisement containing either known service, then verify both service/characteristic pairs on the selected peripheral before authentication. Reconnect pins the normalized physical address and accepts changes to Homey's transient identifier. A rotating physical address requires separate verified support and current builds will not silently adopt one.

| Use      | GATT service | Characteristic | Operation                                 |
| -------- | ------------ | -------------- | ----------------------------------------- |
| Requests | `1899`       | `2b99`         | Reference writes without response         |
| Replies  | `1898`       | `2b98`         | Subscribe to characteristic notifications |

The transport accepts short UUIDs and their equivalent Bluetooth base UUIDs. Homey SDK v3 exposes `discover()`, `connect()`, GATT discovery, `subscribeToNotifications()`, the disconnect event and `disconnect()`. Its public characteristic `write(Buffer)` has no explicit write-without-response flag. The selected ATT write procedure, controller behavior, negotiated MTU and subscription setup on real firmware must be verified against hardware. There is no application-level MTU setter in the used Homey API. RSSI is measured from an advertisement returned during a connection attempt. No live signal polling API is assumed. [Homey Bluetooth guide](https://apps.developer.homey.app/wireless/bluetooth) · [Characteristic reference](https://apps-sdk-v3.developer.homey.app/BleCharacteristic.html) · [Peripheral reference](https://apps-sdk-v3.developer.homey.app/BlePeripheral.html)

## Framing, integrity and authentication

1. Write a request header as a little-endian unsigned 16-bit opcode followed by a little-endian unsigned 16-bit request UID. Ordinary reads and client identification use UID zero. PIN, statistics, and setting requests use a round-robin UID from 1 to 255. Requests occupy 4 to 12 bytes.
2. Once notifications are registered, send opcode 68 with a generated six-character uppercase hexadecimal client identifier encoded as six ASCII bytes. Despite the opcode's upstream name, the value is a client identifier and has no dependency on a hardware MAC address. Cache it after successful pairing. The reference uses no GATT authentication flag and contains no evidence of a separate OS pairing or BLE bond requirement.
3. Notification 58 means authentication is already valid. Notification 53 requests a PIN shown on the heater display. Write opcode 53 with the displayed numeric PIN encoded as unsigned 32-bit little-endian. Wait for text notification 57 with value `1`. A request confirmation alone does not prove authentication. The heater controls PIN validity. The reference reports about 20 seconds before the heater disconnects. Homey waits up to 60 seconds for PIN entry if the connection stays open. The PIN remains in memory only for the exchange.
4. Each notification starts with **two ASCII decimal opcode digits**. Normal responses include text through the two-byte trailer. The reference treats text as NUL-terminated and discards those last two bytes. Their meaning and any checksum algorithm are unverified. The codec checks the frame header, length, bounds, encoding and typed payload. It does not validate a presumed checksum. The reference handles each notification as one message and contains no reassembly logic for the implemented replies.
5. Confirmation 51 uses a binary UID at offsets 2–3. Its low byte identifies the request. For statistics, the first four bytes of confirmation data (offsets 4–7) are an unsigned little-endian Wh counter. The reference allows up to 16 confirmation data bytes and gives no semantics for the remaining statistics bytes. Rejection 52 contains the rejected UID as decimal text. Homey listens before the write and starts the reply timeout after the write returns. A status reply timeout closes the link. A probe reply timeout delays the next request to that probe by five minutes.
6. The reference spaces writes over 100 ms apart. This app uses 110 ms minimum between writes, subscribes before authentication, and keeps the connection open during monitoring. On repair, stop or explicit pause it releases the connection. Loss triggers a fresh GATT setup and repeat authentication.

The longest text reply depends on firmware metadata. A 16-character holiday payload plus its four framing bytes fits the default 20-byte ATT notification value. A firmware tuple or name can exceed that size. Confirm complete notifications on Homey. Record lengths and SDK behavior if long values fail. Do not assume two successive notifications are fragments. The codec caps notification input at 512 bytes, the upper bound for an ATT attribute value. Conventional ATT default MTU is 23 bytes including the notification header. Neither the effective MTU nor fragmentation behavior was verified on this hardware.

## Telemetry fields

The request uses the corresponding opcode unless otherwise stated. Units and mappings describe the reference. Bounds in the app are plausibility checks. They are independent of configurable heater setpoint limits and do not define safe operating limits.

| Request / reply | Meaning and encoding                                                                                                                                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 7, 8            | Lower and upper probe respectively, decimal °C. Upper is the display reading according to the reference. App accepts −40 to 150 °C. Fault bits 2 or 5 invalidate upper and 3 or 5 invalidate lower                    |
| 9               | Configured manual/HDO target in °C. The reference sets manual values within 40–80 °C. The read envelope is 0–100 °C. This field is not a universal effective target in other modes                                    |
| 6               | Heating element state, `1` heating and `0` idle                                                                                                                                                                       |
| 4               | Mode codes 0 stopped, 1 manual, 2 manual HDO, 3 SMART, 4 SMART HDO, 5 frost protection, 6 PROG, 7 test, 8 holiday. Unknown valid byte values are displayed distinctly                                                 |
| 5               | Unsigned 32-bit decimal fault mask. Bit 0 through bit 8 correspond to Er01–Er09. The app retains higher bits even when known codes are also set                                                                       |
| 20, 33          | HDO decoder enablement (0/1) and low tariff currently available (positive value) respectively                                                                                                                         |
| 60              | Two eight-digit decimal day counts, start relative to today and duration. Duration zero represents no scheduled holiday in the reference. Active holiday is derived from mode 8                                       |
| 76              | Anti-legionella configuration enabled (positive value), requested once firmware ≥1.6 is established. The signal does not identify an anti-legionella cycle in progress                                                |
| 94              | Protective anode voltage in mV, converted to V. Firmware/model support and nominal operating range are unverified. Anode wear comes from Er01 when reported                                                           |
| 93 → 51         | Resettable unsigned 32-bit Wh reading, published in kWh. The counter is since reset and can decrease after a reset. The reference does not establish meter accuracy or behavior across reset, power loss and rollover |
| 15, 10, 82      | Configured PROG low, PROG high, and current PROG target in °C. Reads preserve fractional precision if present                                                                                                         |
| 2, 83           | Model label and configured tank volume in liters. The model label appears in device settings.                                                                                                                         |
| 3               | Text `firmware;board revision;serial number`. The app uses the firmware version to decide if the heater supports anti-legionella.                                                                                     |
| 11 (push)       | Clock `D.HH:MM:SS` with Monday as day 0. The reference reports it roughly every five seconds.                                                                                                                         |
| Local           | RSSI in dBm at discovery, telemetry age, link state and communication diagnostics                                                                                                                                     |

Known fault meanings in order are excessive anode wear, upper sensor failure, lower sensor failure, internal memory error, both probes failing, external flash error, Bluetooth error, high electronics temperature, and high water temperature.

## Supported settings

| Setting                      | Request and confirmation                                                                                                                                                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MANUAL and MANUAL HDO target | Send `14` with a 32-bit unsigned little-endian value in whole degrees Celsius. Read `9` after confirmation `51`.                                                                                                                      |
| Clock adjustment             | Send `13` with a signed 64-bit little-endian offset in seconds. Calculate the offset as heater time minus Homey local time across the nearest week boundary. Wait for `51` and compare a new clock notification `11` with Homey time. |
| Operating mode               | Send `18` with the mode code. Before selecting MANUAL or SMART, read `20` to select the correct HDO variant. Read `4` after confirmation.                                                                                             |
| HDO decoder                  | Send `27` with `0` or `1`. Read `20` and `4` after confirmation.                                                                                                                                                                      |
| PROG temperatures            | Send `42` with low, then high. Use whole degrees from 10 to 80, with low below high. Read `15` and `10` after confirmation.                                                                                                           |
| Holiday                      | Send `61` with days until start and duration in days. Send `64` with no payload to cancel. Read `60` and `4` after confirmation.                                                                                                      |
| Anti-legionella              | On firmware 1.6 or later, send `76` with one byte set to `1` and a second byte set to `0` or `1`. Read `76` after confirmation.                                                                                                       |
| Energy counter reset         | Send `73` with the current Unix time in seconds. Read `93` after confirmation.                                                                                                                                                        |

Except for the clock offset and anti-legionella payload, these settings use unsigned 32-bit little-endian values. The [ESPHome reference implementation](https://github.com/LubosD/esphome-smartboiler/blob/master/components/smartboiler/smartboiler.cpp#L241-L381) describes the added write operations. The new writes need testing on physical hardware.

## Excluded packets, revisions and open questions

The app reads faults through `5`. The weekly PROG schedule, heater name, tank volume and detailed HDO rules require more protocol evidence. Aggregate status (`12`), fault notifications (`77`), holiday enabled (`65`), and anode parameters (`95`) lack sufficient decoding in the reference.

The reference describes the OKHE SMART family and firmware gating for opcode 76. It does not give a heater SKU/firmware matrix. The project targets OKHE 160 SMART first. Other OKHE volumes and revisions are candidates for the same driver after checking the GATT signature, mappings and behavior. Other Dražice families remain unsupported pending evidence. Use the [hardware validation plan](testing.md) to record advertisement fields, GATT properties, packet lengths, response behavior, concurrent-client behavior and model/firmware combinations.

The manufacturer's current manual lists OKHE 125 SMART and OKHE 160 SMART with physical volumes of 125 L and 149 L respectively. Earlier manuals also list 80 and 100 models. The app displays the configured volume as reported and does not infer it from SKU. The current manual independently confirms the fault-code meanings and describes the consumption counter from commissioning or manual reset. Some pictured manufacturer-app screens include an Optimum mode. The reference lacks a wire code for it and this app preserves unknown codes without assigning a label. [Manufacturer's current manual, §1.2, §3.6.5 and §4.1](https://lang.dzd.cz/en/component/phocadownload/category/106-en-106-okhe-smart?download=1396%3Amanual-okhe-smart) · [Manufacturer's manual archive](https://manualy.dzd.cz/cs/dzd/elektricke-zavesne-ohrivace/okhe-smart)

Homey Energy calculates consumption from differences in a cumulative meter. The app displays the resettable counter directly in Insights. The reference provides no reliable reset marker or rollover semantics for producing a continuous Energy series. [Homey Energy meter semantics](https://apps.developer.homey.app/the-basics/devices/energy#meter-power)
