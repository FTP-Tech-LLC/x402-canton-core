/**
 * An accept held to the one instruction and transfer the caller expects
 * (design §9.5, C1-11, ruling OD30): `PreparedAcceptExpectation.expectTransfer`
 * pins the accepted instruction's signed sender, amount, instrument and
 * deadline (in microseconds), and `instructionCid` pins which instruction the
 * accept runs on. Against the real MainNet accepts captured live
 * (agent-wallet/src/__fixtures__/mainnet-accept-eventlog-0.1.21.b64: the faucet
 * paying an agent 0.27 CC; mainnet-usdcx-registry-accept.b64: a USDCx offer,
 * which claimAll with `skip` pins the same way), with the instruction's signed
 * transfer edited the way a relay could edit the bytes it prepares.
 */
import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import {
  assertPreparedAcceptMatches,
  decodePrepared,
  PreparedDecodeError,
  PreparedTransferMismatchError,
  type PreparedAcceptExpectation,
} from "./prepared-transfer.js";

const fixture = (name: string): string =>
  readFileSync(new URL(`../../agent-wallet/src/__fixtures__/${name}`, import.meta.url), "utf8").trim();
const RAW = fixture("mainnet-accept-eventlog-0.1.21.b64");
const META = JSON.parse(fixture("mainnet-0.1.21.json")) as {
  accept: { party: string; sender: string; amount: string };
  transfer: { instrumentId: { admin: string } };
};
const PARTY = META.accept.party;
const SENDER = META.accept.sender;
const DSO = META.transfer.instrumentId.admin;
const decoded = decodePrepared(RAW);
const NOW = Number(decoded.minLedgerEffectiveTime ?? decoded.preparationTime ?? 0n) / 1000 + 1000;
const ROOT_CID = decoded.exercises.find((e) => e.choiceId === "TransferInstruction_Accept")!.contractId!;
/** The instruction's signed executeBefore, 2026-08-02T10:45:47.824Z. */
const E = 1785667547824000n;

const base: PreparedAcceptExpectation = { selfParty: PARTY, nowMs: NOW, dsoParty: DSO };
const pinned: PreparedAcceptExpectation = {
  ...base,
  instructionCid: ROOT_CID,
  expectTransfer: { sender: SENDER, amount: "0.2700000000", executeBeforeUs: E },
};

/* ── a protobuf editor that keeps field order ── */
interface Field {
  field: number;
  wire: number;
  v?: bigint;
  bytes?: Buffer;
}
function readVarint(buf: Buffer, i: number): [bigint, number] {
  let x = 0n;
  let shift = 0n;
  let b: number;
  do {
    b = buf[i++]!;
    x |= BigInt(b & 0x7f) << shift;
    shift += 7n;
  } while (b & 0x80);
  return [x, i];
}
function parse(buf: Buffer): Field[] {
  const out: Field[] = [];
  let i = 0;
  while (i < buf.length) {
    let key: bigint;
    [key, i] = readVarint(buf, i);
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (wire === 0) {
      let v: bigint;
      [v, i] = readVarint(buf, i);
      out.push({ field, wire, v });
    } else if (wire === 1 || wire === 5) {
      const n = wire === 1 ? 8 : 4;
      out.push({ field, wire, bytes: buf.subarray(i, i + n) });
      i += n;
    } else if (wire === 2) {
      let n: bigint;
      [n, i] = readVarint(buf, i);
      out.push({ field, wire, bytes: buf.subarray(i, i + Number(n)) });
      i += Number(n);
    } else throw new Error(`wire ${wire}`);
  }
  return out;
}
function varint(x: bigint): Buffer {
  const b: number[] = [];
  do {
    let c = Number(x & 0x7fn);
    x >>= 7n;
    if (x) c |= 0x80;
    b.push(c);
  } while (x);
  return Buffer.from(b);
}
function encode(fields: Field[]): Buffer {
  return Buffer.concat(
    fields.map((f) => {
      const key = varint((BigInt(f.field) << 3n) | BigInt(f.wire));
      if (f.wire === 0) return Buffer.concat([key, varint(f.v!)]);
      if (f.wire === 1 || f.wire === 5) return Buffer.concat([key, f.bytes!]);
      return Buffer.concat([key, varint(BigInt(f.bytes!.length)), f.bytes!]);
    })
  );
}
const len = (field: number, bytes: Buffer): Field => ({ field, wire: 2, bytes });
const str = (field: number, s: string): Field => len(field, Buffer.from(s, "utf8"));
const utf8 = (f: Field | undefined): string => Buffer.from(f?.bytes ?? []).toString("utf8");
const vParty = (p: string): Buffer => encode([str(7, p)]);
const vNumeric = (n: string): Buffer => encode([str(6, n)]);
const vText = (t: string): Buffer => encode([str(8, t)]);
function vTimestamp(us: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(us);
  return encode([{ field: 5, wire: 1, bytes: b }]);
}

/** A Value record whose entries (RecordField messages) are edited. */
function editRecord(value: Buffer, edit: (entries: Field[]) => Field[]): Buffer {
  const v = parse(value);
  const rI = v.findIndex((x) => x.field === 14);
  const rec = parse(v[rI]!.bytes!);
  v[rI] = len(14, encode([...rec.filter((x) => x.field !== 2), ...edit(rec.filter((x) => x.field === 2))]));
  return encode(v);
}
/** One RecordField's value, edited. */
function editEntryValue(entry: Field, edit: (value: Buffer) => Buffer): Field {
  const rf = parse(entry.bytes!);
  const vI = rf.findIndex((x) => x.field === 2);
  rf[vI] = len(2, edit(rf[vI]!.bytes!));
  return len(2, encode(rf));
}
const at = (pos: number, edit: (value: Buffer) => Buffer) => (entries: Field[]) =>
  entries.map((e, i) => (i === pos ? editEntryValue(e, edit) : e));

/**
 * The accepted instruction as the participant authenticates it (its
 * Metadata.input_contracts entry), with the `transfer` it signed (argument
 * position 1 of an AmuletTransferInstruction, 2 of a registry TransferOffer)
 * edited.
 */
function editInstructionTransferOf(
  b64: string,
  cid: string,
  transferPos: number,
  edit: (entries: Field[]) => Field[]
): string {
  const top = parse(Buffer.from(b64, "base64"));
  const mdI = top.findIndex((f) => f.field === 2);
  const md = parse(top[mdI]!.bytes!).map((f) => {
    if (f.field !== 7) return f;
    const ic = parse(f.bytes!);
    const cI = ic.findIndex((x) => x.field === 1);
    const c = parse(ic[cI]!.bytes!);
    if (utf8(c.find((x) => x.field === 2)) !== cid) return f;
    const aI = c.findIndex((x) => x.field === 5);
    c[aI] = len(5, editRecord(c[aI]!.bytes!, at(transferPos, (transfer) => editRecord(transfer, edit))));
    ic[cI] = len(1, encode(c));
    return len(7, encode(ic));
  });
  top[mdI] = len(2, encode(md));
  return encode(top).toString("base64");
}
const editInstructionTransfer = (b64: string, edit: (entries: Field[]) => Field[]): string =>
  editInstructionTransferOf(b64, ROOT_CID, 1, edit);

const SENDER_POS = 0;
const RECEIVER_POS = 1;
const AMOUNT_POS = 2;
const INSTRUMENT_POS = 3;
const EXECUTE_BEFORE_POS = 5;

function refusal(fn: () => void): Error {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a refusal");
}
const mismatch = (fn: () => void): string => {
  const e = refusal(fn);
  expect(e).toBeInstanceOf(PreparedTransferMismatchError);
  return e.message;
};

describe("expectTransfer: the accepted instruction is the one expected", () => {
  it("passes the real accept with its own sender, amount and deadline", () => {
    expect(() => assertPreparedAcceptMatches(RAW, pinned)).not.toThrow();
    // The amount compares by value, as every amount pin does.
    expect(() =>
      assertPreparedAcceptMatches(RAW, { ...pinned, expectTransfer: { sender: SENDER, amount: "0.27", executeBeforeUs: E } })
    ).not.toThrow();
    // An expectation without a deadline does not compare one.
    expect(() =>
      assertPreparedAcceptMatches(RAW, { ...base, expectTransfer: { sender: SENDER, amount: "0.2700000000" } })
    ).not.toThrow();
  });

  it("refuses an instruction from another sender", () => {
    const other = "FTP-validator-2::1220" + "c".repeat(64);
    expect(
      mismatch(() => assertPreparedAcceptMatches(RAW, { ...pinned, expectTransfer: { sender: other, amount: "0.27", executeBeforeUs: E } }))
    ).toMatch(/sender/);
    const signedByOther = editInstructionTransfer(RAW, at(SENDER_POS, () => vParty(other)));
    expect(() => assertPreparedAcceptMatches(signedByOther, base)).not.toThrow();
    expect(mismatch(() => assertPreparedAcceptMatches(signedByOther, pinned))).toMatch(/sender/);
  });

  it("refuses an instruction for another amount", () => {
    for (const amount of ["0.2700000001", "0.28", "2.7"]) {
      expect(
        mismatch(() => assertPreparedAcceptMatches(RAW, { ...pinned, expectTransfer: { sender: SENDER, amount, executeBeforeUs: E } }))
      ).toMatch(/amount/);
    }
    const more = editInstructionTransfer(RAW, at(AMOUNT_POS, () => vNumeric("2.7000000000")));
    expect(() => assertPreparedAcceptMatches(more, base)).not.toThrow();
    expect(mismatch(() => assertPreparedAcceptMatches(more, pinned))).toMatch(/amount/);
  });

  it("refuses when the deadline expected is 1 µs earlier or 1 µs later", () => {
    for (const want of [E - 1n, E + 1n]) {
      expect(
        mismatch(() =>
          assertPreparedAcceptMatches(RAW, { ...pinned, expectTransfer: { sender: SENDER, amount: "0.27", executeBeforeUs: want } })
        )
      ).toMatch(/executeBefore/);
    }
  });

  it("refuses a signed instruction whose deadline moved 1 µs", () => {
    for (const moved of [E - 1n, E + 1n]) {
      const b64 = editInstructionTransfer(RAW, at(EXECUTE_BEFORE_POS, () => vTimestamp(moved)));
      expect(() => assertPreparedAcceptMatches(b64, base)).not.toThrow();
      expect(mismatch(() => assertPreparedAcceptMatches(b64, pinned))).toMatch(/executeBefore/);
    }
  });

  it("refuses an instruction whose transfer carries no deadline", () => {
    const cut = editInstructionTransfer(RAW, (entries) => entries.slice(0, 5));
    expect(() => assertPreparedAcceptMatches(cut, base)).not.toThrow();
    expect(mismatch(() => assertPreparedAcceptMatches(cut, pinned))).toMatch(/executeBefore \(absent\)/);
  });

  it("refuses an instruction whose deadline is not a timestamp", () => {
    const b64 = editInstructionTransfer(RAW, at(EXECUTE_BEFORE_POS, () => vText("2026-08-02T10:45:47.824Z")));
    expect(() => assertPreparedAcceptMatches(b64, base)).not.toThrow();
    expect(mismatch(() => assertPreparedAcceptMatches(b64, pinned))).toMatch(/executeBefore/);
  });

  it("refuses an instruction whose sender cannot be read", () => {
    const b64 = editInstructionTransfer(RAW, at(SENDER_POS, () => vText(SENDER)));
    expect(() => assertPreparedAcceptMatches(b64, base)).not.toThrow();
    expect(refusal(() => assertPreparedAcceptMatches(b64, pinned))).toBeInstanceOf(PreparedDecodeError);
  });

  it("refuses an instruction for another instrument", () => {
    const b64 = editInstructionTransfer(
      RAW,
      at(INSTRUMENT_POS, (instrument) => editRecord(instrument, at(1, () => vText("Amulex"))))
    );
    expect(() => assertPreparedAcceptMatches(b64, base)).not.toThrow();
    expect(mismatch(() => assertPreparedAcceptMatches(b64, pinned))).toMatch(/instrument/);
  });

  it("refuses an instruction that pays someone else (today's receiver pin, with the new fields on)", () => {
    const other = "agent::1220" + "b".repeat(64);
    expect(mismatch(() => assertPreparedAcceptMatches(RAW, { ...pinned, selfParty: other }))).toMatch(/not the agent/);
    const toOther = editInstructionTransfer(RAW, at(RECEIVER_POS, () => vParty(other)));
    expect(mismatch(() => assertPreparedAcceptMatches(toOther, pinned))).toMatch(/not the agent/);
  });

  it("refuses an expected deadline that is not a bigint rather than compare it loosely", () => {
    const asNumber = Number(E) as unknown as bigint;
    expect(
      mismatch(() =>
        assertPreparedAcceptMatches(RAW, { ...pinned, expectTransfer: { sender: SENDER, amount: "0.27", executeBeforeUs: asNumber } })
      )
    ).toMatch(/executeBefore/);
  });

  it("is never skipped: a Canton Coin claim without the DSO is refused", () => {
    const noDso: PreparedAcceptExpectation = { selfParty: PARTY, nowMs: NOW, expectTransfer: pinned.expectTransfer };
    expect(() => assertPreparedAcceptMatches(RAW, { selfParty: PARTY, nowMs: NOW })).not.toThrow();
    expect(mismatch(() => assertPreparedAcceptMatches(RAW, noDso))).toMatch(/expectTransfer/);
  });

  it("a Canton Coin instruction claimed as a registry token is refused, with or without the pin", () => {
    const registry: PreparedAcceptExpectation = { ...pinned, instrumentAdmin: DSO };
    expect(mismatch(() => assertPreparedAcceptMatches(RAW, registry))).toMatch(/TransferOffer/);
  });
});

/* ── registry claim: a real MainNet USDCx TransferOffer accept ── */
const USDCX_RAW = fixture("mainnet-usdcx-registry-accept.b64");
const USDCX_PARTY = "agent::12207b62889735d6f02727e1cf0d889aca5ea05b8b05d6786ee5f60eb537c7eaa143";
const USDCX_SENDER = "usdcx-merchant::1220c065ad977ae4e480b6ea5bcd96d6d73025a91ad27fa60d1385010ca01cdd39f9";
const USDCX_ADMIN =
  "decentralized-usdc-interchain-rep::12208115f1e168dd7e792320be9c4ca720c751a02a3053c7606e1c1cd3dad9bf60ef";
const USDCX_OFFER = decodePrepared(USDCX_RAW).exercises.find((e) => e.choiceId === "TransferInstruction_Accept")!
  .contractId!;
/** The offer's signed executeBefore, 2026-08-23T13:06:39.281843Z: microseconds the milliseconds drop. */
const USDCX_E = 1787490399281843n;
const usdcxBase: PreparedAcceptExpectation = {
  selfParty: USDCX_PARTY,
  nowMs: Date.parse("2026-08-23T13:03:00Z"),
  instrumentAdmin: USDCX_ADMIN,
  trustedRegistryParties: new Set([
    "auth0_007c6643538f2eadd3e573dd05b9::12205bcc106efa0eaa7f18dc491e5c6f5fb9b0cc68dc110ae66f4ed6467475d7c78e",
    "Bridge-Operator::1220c8448890a70e65f6906bd48d797ee6551f094e9e6a53e329fd5b2b549334f13f",
  ]),
};
const usdcxPinned: PreparedAcceptExpectation = {
  ...usdcxBase,
  instructionCid: USDCX_OFFER,
  expectTransfer: { sender: USDCX_SENDER, amount: "0.0100000000", executeBeforeUs: USDCX_E },
};

describe("expectTransfer on a registry claim: the accepted offer is the one expected", () => {
  it("passes the real accept with the offer's own sender, amount and deadline", () => {
    expect(() => assertPreparedAcceptMatches(USDCX_RAW, usdcxPinned)).not.toThrow();
    expect(() =>
      assertPreparedAcceptMatches(USDCX_RAW, {
        ...usdcxBase,
        expectTransfer: { sender: USDCX_SENDER, amount: "0.01", executeBeforeUs: USDCX_E },
      })
    ).not.toThrow();
  });

  it("refuses another sender, another amount, or a deadline 1 µs off", () => {
    const want = usdcxPinned.expectTransfer!;
    const cases: Array<[NonNullable<PreparedAcceptExpectation["expectTransfer"]>, RegExp]> = [
      [{ ...want, sender: "usdcx-merchant::1220" + "c".repeat(64) }, /sender/],
      [{ ...want, amount: "0.0100000001" }, /amount/],
      [{ ...want, amount: "1" }, /amount/],
      [{ ...want, executeBeforeUs: USDCX_E - 1n }, /executeBefore/],
      [{ ...want, executeBeforeUs: USDCX_E + 1n }, /executeBefore/],
    ];
    for (const [expectTransfer, field] of cases) {
      const message = mismatch(() => assertPreparedAcceptMatches(USDCX_RAW, { ...usdcxPinned, expectTransfer }));
      expect(message).toMatch(/^registry accept: the instruction is not the one expected/);
      expect(message).toMatch(field);
    }
  });

  it("refuses an offer whose signed transfer names another instrument admin", () => {
    const other = "decentralized-usdc-interchain-rep::1220" + "e".repeat(64);
    const b64 = editInstructionTransferOf(
      USDCX_RAW,
      USDCX_OFFER,
      2,
      at(INSTRUMENT_POS, (instrument) => editRecord(instrument, at(0, () => vParty(other))))
    );
    expect(() => assertPreparedAcceptMatches(b64, usdcxBase)).not.toThrow();
    expect(mismatch(() => assertPreparedAcceptMatches(b64, usdcxPinned))).toMatch(/instrument/);
  });

  it("refuses an offer whose signed deadline moved 1 µs, which today's check lets through", () => {
    for (const moved of [USDCX_E - 1n, USDCX_E + 1n]) {
      const b64 = editInstructionTransferOf(USDCX_RAW, USDCX_OFFER, 2, at(EXECUTE_BEFORE_POS, () => vTimestamp(moved)));
      expect(() => assertPreparedAcceptMatches(b64, usdcxBase)).not.toThrow();
      expect(mismatch(() => assertPreparedAcceptMatches(b64, usdcxPinned))).toMatch(/executeBefore/);
    }
  });

  it("refuses the accept of another offer", () => {
    const other = "00" + "ab".repeat(68);
    expect(mismatch(() => assertPreparedAcceptMatches(USDCX_RAW, { ...usdcxPinned, instructionCid: other }))).toMatch(
      /instruction/
    );
  });
});

describe("instructionCid: the accept runs on the instruction asked for", () => {
  it("passes the root's own instruction", () => {
    expect(() => assertPreparedAcceptMatches(RAW, { ...base, instructionCid: ROOT_CID })).not.toThrow();
  });

  it("refuses an accept of another instruction", () => {
    const other = "00" + "ab".repeat(68);
    expect(mismatch(() => assertPreparedAcceptMatches(RAW, { ...base, instructionCid: other }))).toMatch(/instruction/);
    expect(mismatch(() => assertPreparedAcceptMatches(RAW, { ...pinned, instructionCid: other }))).toMatch(/instruction/);
  });
});

describe("without the new fields: today's accept check", () => {
  it("the edited instructions pass exactly as before", () => {
    const moved = editInstructionTransfer(RAW, at(EXECUTE_BEFORE_POS, () => vTimestamp(E + 1n)));
    const more = editInstructionTransfer(RAW, at(AMOUNT_POS, () => vNumeric("2.7000000000")));
    for (const b64 of [RAW, moved, more]) {
      expect(() => assertPreparedAcceptMatches(b64, base)).not.toThrow();
      expect(() => assertPreparedAcceptMatches(b64, { selfParty: PARTY, nowMs: NOW })).not.toThrow();
    }
  });
});
