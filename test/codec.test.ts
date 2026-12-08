import { describe, it, expect } from "vitest";
import {
  clientId,
  confirmationUid,
  decode,
  errorCodes,
  identityRequest,
  Op,
  payload,
  pinRequest,
  readRequest,
  readValue,
  rejectionUid,
  supportsAntiLegionella,
  type Field,
} from "../src/codec";
import { energyFrame, textFrame } from "./boiler-simulator";
import { clockOffset } from "../src/clock";

describe("wire codec (synthetic vectors)", () => {
  it("uses local time and finds short offsets across the week boundary", () => {
    const at = Date.parse("2026-11-29T23:00:05Z");
    expect(clockOffset({ at, value: "6.23:59:55" }, "Europe/Prague")).toBe(-10);
    expect(clockOffset({ at, value: "0.00:00:35" }, "Europe/Prague")).toBe(30);
  });
  it("encodes the read-only operations and little-endian PIN", () => {
    expect(readRequest("upper").toString("hex")).toBe("08000000");
    expect(readRequest("energy", 254).toString("hex")).toBe("5d00fe00");
    expect(identityRequest("ABC012").toString("hex")).toBe(
      "44000000414243303132",
    );
    expect(pinRequest("16909060", 255).toString("hex")).toBe(
      "3500ff0004030201",
    );
    expect(pinRequest("000042", 1).readUInt32LE(4)).toBe(42);
    expect(clientId()).toMatch(/^[0-9A-F]{6}$/);
    expect(() => identityRequest("abc012")).toThrow("identity");
    expect(() => pinRequest("4294967296", 1)).toThrow("pin_invalid");
    expect(() => pinRequest("12e3", 1)).toThrow("pin_invalid");
    expect(() => readRequest("energy", 0)).toThrow("protocol");
  });

  it("correlates confirmation UID using only the low byte, and scales Wh to kWh", () => {
    const result = decode(energyFrame(190, 0xfedcba98));
    expect(confirmationUid(result)).toBe(190);
    expect(readValue("energy", result)).toBe(4_275_878.552);
    expect(rejectionUid(decode(textFrame(Op.reject, "258")))).toBe(2);
    expect(() => confirmationUid(decode(Buffer.from("51")))).toThrow(
      "protocol",
    );
    expect(() => readValue("energy", decode(Buffer.from("51AB123")))).toThrow(
      "protocol",
    );
    expect(() =>
      readValue("energy", decode(textFrame(Op.firmware, "1.6;B;X"))),
    ).toThrow("protocol");
  });

  it("validates headers, bounded length, text encoding, terminator and trailer", () => {
    for (const frame of [
      Buffer.alloc(0),
      Buffer.from("8"),
      Buffer.from("x8"),
      Buffer.alloc(513, 0x30),
    ]) {
      expect(() => decode(frame)).toThrow("protocol");
    }
    const withNul = decode(Buffer.from([0x30, 0x38, 54, 48, 0, 0, 0x5a, 0x5a]));
    expect(payload(withNul)).toBe("60");
    expect(() => payload(decode(Buffer.from("0812")))).toThrow("protocol");
    expect(() =>
      payload(decode(Buffer.from([48, 56, 0xc3, 0x20, 0, 0]))),
    ).toThrow("protocol");
  });

  const cases: [Field, number, string, unknown][] = [
    ["lower", 7, "-1.5", -1.5],
    ["upper", 8, "102.5", 102.5],
    ["target", 9, "80", 80],
    ["programHigh", 10, "65", 65],
    ["programLow", 15, "25", 25],
    ["programTarget", 82, "40.5", 40.5],
    ["mode", 4, "8", "holiday"],
    ["mode", 4, "25", 25],
    ["heating", 6, "0", false],
    ["hdo", 20, "1", true],
    ["tariff", 33, "2", true],
    ["antiLegionella", 76, "0", false],
    ["errors", 5, "2147483649", 2147483649],
    ["anode", 94, "-175", -0.175],
    ["volume", 83, "160", 160],
    ["model", 2, "OKHE 160 SMART", "OKHE 160 SMART"],
    ["holiday", 60, "0000000200000005", { startsIn: 2, duration: 5 }],
    ["clock", 11, "6.23:59:59", "6.23:59:59"],
    [
      "firmware",
      3,
      "1.10;B2;SYNTHETIC",
      { version: "1.10", board: "B2", serial: "SYNTHETIC" },
    ],
  ];
  it.each(cases)("decodes %s", (field, op, text, expected) => {
    expect(readValue(field, decode(textFrame(op, text)))).toEqual(expected);
  });

  const invalid: [Field, number, string][] = [
    ["upper", 8, "151"],
    ["upper", 8, "44 °C"],
    ["upper", 8, "Infinity"],
    ["target", 9, "1,2"],
    ["heating", 6, "2"],
    ["hdo", 20, "1.0"],
    ["tariff", 33, "-1"],
    ["volume", 83, "0"],
    ["errors", 5, "4294967296"],
    ["mode", 4, "256"],
    ["firmware", 3, "1.6;B"],
    ["holiday", 60, "000000020000007"],
    ["model", 2, "\n"],
    ["clock", 11, "0.24:00:00"],
  ];
  it.each(invalid)("rejects invalid %s response %s %s", (field, op, text) => {
    expect(() => readValue(field, decode(textFrame(op, text)))).toThrow(
      "protocol",
    );
  });

  it("preserves simultaneous known and unknown fault bits", () => {
    expect(errorCodes(0)).toEqual([]);
    expect(errorCodes(0x80000101)).toEqual(["Er01", "Er09", "bit 32"]);
    expect(supportsAntiLegionella("1.5")).toBe(false);
    expect(supportsAntiLegionella("1.6")).toBe(true);
    expect(supportsAntiLegionella("1.10")).toBe(true);
    expect(supportsAntiLegionella("2.0")).toBe(true);
    expect(() => readValue("upper", decode(textFrame(7, "60")))).toThrow(
      "protocol",
    );
  });
});
