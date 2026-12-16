/**
 * The new caller-intent pins (executeBeforeExactUs, requireDirect,
 * inputHoldingCidsExact on a transfer; instructionCid and expectTransfer on an
 * accept) compare what the participant reads: every Daml Value in the signed
 * transaction must set exactly one member of its oneof, in that member's wire
 * type, at every depth.
 *
 * Why: assertSingleValueMember counts only the members the readers use, so it
 * does not count unit (1), bool (2), date (4), contract_id (9) or enum (16). A
 * Value holding the timestamp E followed by one of those is read here as E,
 * while a protobuf reader (ScalaPB on the participant) keeps the LAST member of
 * a oneof and reads the other one. The same holds for the sender, receiver and
 * amount leaves and for any Value of any node or input contract.
 *
 * Real MainNet captures (agent-wallet/src/__fixtures__), edited the way a relay
 * could edit the bytes it prepares.
 */
import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import {
  assertPreparedAcceptMatches,
  assertPreparedTransferMatches,
  decodePrepared,
  extractTransfer,
  PreparedDecodeError,
  type PreparedAcceptExpectation,
  type PreparedTransferExpectation,
} from "./prepared-transfer.js";

const fx = (name: string): string =>
  readFileSync(new URL(`../../agent-wallet/src/__fixtures__/${name}`, import.meta.url), "utf8").trim();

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

function editRecord(value: Buffer, edit: (entries: Field[]) => Field[]): Buffer {
  const v = parse(value);
  const rI = v.findIndex((x) => x.field === 14);
  const rec = parse(v[rI]!.bytes!);
  v[rI] = len(14, encode([...rec.filter((x) => x.field !== 2), ...edit(rec.filter((x) => x.field === 2))]));
  return encode(v);
}
function editEntryValue(entry: Field, edit: (value: Buffer) => Buffer): Field {
  const rf = parse(entry.bytes!);
  const vI = rf.findIndex((x) => x.field === 2);
  rf[vI] = len(2, edit(rf[vI]!.bytes!));
  return len(2, encode(rf));
}
const at = (pos: number, edit: (value: Buffer) => Buffer) => (entries: Field[]) =>
  entries.map((e, i) => (i === pos ? editEntryValue(e, edit) : e));

/** The root exercise's whole choice argument (chosen_value), edited. */
function editRootChosenValue(b64: string, edit: (chosen: Buffer) => Buffer): string {
  const top = parse(Buffer.from(b64, "base64"));
  const txI = top.findIndex((f) => f.field === 1);
  const tx = parse(top[txI]!.bytes!);
  const rootId = utf8(tx.find((f) => f.field === 2));
  tx.forEach((f, i) => {
    if (f.field !== 3) return;
    const node = parse(f.bytes!);
    if (utf8(node.find((x) => x.field === 1)) !== rootId) return;
    const v1I = node.findIndex((x) => x.field === 1000);
    const v1 = parse(node[v1I]!.bytes!);
    const exI = v1.findIndex((x) => x.field === 3);
    const ex = parse(v1[exI]!.bytes!);
    const cvI = ex.findIndex((x) => x.field === 10);
    ex[cvI] = len(10, edit(ex[cvI]!.bytes!));
    v1[exI] = len(3, encode(ex));
    node[v1I] = len(1000, encode(v1));
    tx[i] = len(3, encode(node));
  });
  top[txI] = len(1, encode(tx));
  return encode(top).toString("base64");
}

/** The root exercise's `transfer` record (choice argument position 1), edited. */
const editRootTransfer = (b64: string, edit: (entries: Field[]) => Field[]): string =>
  editRootChosenValue(b64, (chosen) =>
    editRecord(chosen, (entries) => entries.map((e, k) => (k === 1 ? editEntryValue(e, (t) => editRecord(t, edit)) : e)))
  );

/** The accepted instruction's signed `transfer` (its input contract, argument
 *  position 1), edited. */
function editInstructionTransfer(b64: string, cid: string, edit: (entries: Field[]) => Field[]): string {
  const top = parse(Buffer.from(b64, "base64"));
  const mdI = top.findIndex((f) => f.field === 2);
  const md = parse(top[mdI]!.bytes!).map((f) => {
    if (f.field !== 7) return f;
    const ic = parse(f.bytes!);
    const cI = ic.findIndex((x) => x.field === 1);
    const c = parse(ic[cI]!.bytes!);
    if (utf8(c.find((x) => x.field === 2)) !== cid) return f;
    const aI = c.findIndex((x) => x.field === 5);
    c[aI] = len(5, editRecord(c[aI]!.bytes!, at(1, (transfer) => editRecord(transfer, edit))));
    ic[cI] = len(1, encode(c));
    return len(7, encode(ic));
  });
  top[mdI] = len(2, encode(md));
  return encode(top).toString("base64");
}

const rootTransfer = (b64: string) =>
  extractTransfer(decodePrepared(b64).exercises.find((e) => e.choiceId === "TransferFactory_Transfer")!.chosenValue);

function refusal(fn: () => void): Error {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a refusal");
}

// ── Canton Coin, one-step through the receiver's preapproval ────────────────
const CC = fx("mainnet-transfer-preapproval-0.1.21.b64");
const DSO = "DSO::1220b1431ef217342db44d516bb9befde802be7d8899637d290895fa58880f19accc";
/** The captured executeBefore, 2026-08-02T09:54:06.708Z. */
const E = 1785664446708000n;
const TERMS: PreparedTransferExpectation = {
  sender: "agent::122028b084b415befd2fc4b82de4caed3dc71c588d861d4d79df8955e1f6964de00a",
  receiver: "Cantex::122090c527c437b93a66a7aa6d44fb641ff7a8386ef95430aed57e59e8e1bba45f53",
  amount: "0.0100000000",
  instrumentId: "Amulet",
  instrumentAdmin: DSO,
  nowMs: Date.parse("2026-08-02T09:52:10.000Z"),
};
const EXPECT: PreparedTransferExpectation = { ...TERMS, executeBeforeExactUs: E };
const INPUTS = rootTransfer(CC).inputHoldingCids;
const SENDER_POS = 0;
const EXECUTE_BEFORE_POS = 5;

/** Each new transfer pin alone: every one runs the whole-tree check. */
const PINS: Array<[string, Partial<PreparedTransferExpectation>]> = [
  ["executeBeforeExactUs", { executeBeforeExactUs: E }],
  ["requireDirect", { requireDirect: true }],
  ["inputHoldingCidsExact", { inputHoldingCidsExact: INPUTS }],
];

/** Members of Value's oneof assertSingleValueMember does not count, each set after another member. */
const LAST_MEMBER: Array<[string, Buffer]> = [
  ["date", encode([{ field: 4, wire: 0, v: 20_667n }])],
  ["bool", encode([{ field: 2, wire: 0, v: 1n }])],
  ["unit", encode([len(1, Buffer.alloc(0))])],
  ["contract_id", encode([str(9, "00" + "cd".repeat(33))])],
  ["enum", encode([len(16, encode([str(2, "Ctor")]))])],
];

describe("executeBeforeExactUs: a deadline Value with a second oneof member", () => {
  for (const [name, member] of LAST_MEMBER) {
    it(`timestamp E then ${name}: refused (the participant keeps the ${name})`, () => {
      // Control: the capture as signed passes the exact pin.
      expect(() => assertPreparedTransferMatches(CC, EXPECT)).not.toThrow();
      const edited = editRootTransfer(CC, at(EXECUTE_BEFORE_POS, (v) => Buffer.concat([v, member])));
      // The reader alone still takes the first member, the pinned deadline ...
      expect(rootTransfer(edited).executeBeforeUs).toBe(E);
      // ... so the pin refuses the ambiguous Value as a whole.
      expect(refusal(() => assertPreparedTransferMatches(edited, EXPECT))).toBeInstanceOf(PreparedDecodeError);
    });
  }
});

describe("every new transfer pin refuses an ambiguous Value anywhere in the tree", () => {
  for (const [pin, extra] of PINS) {
    it(`${pin}: the capture passes, and a deadline that also sets a date is refused`, () => {
      expect(() => assertPreparedTransferMatches(CC, { ...TERMS, ...extra })).not.toThrow();
      const edited = editRootTransfer(CC, at(EXECUTE_BEFORE_POS, (v) => Buffer.concat([v, LAST_MEMBER[0]![1]])));
      expect(refusal(() => assertPreparedTransferMatches(edited, { ...TERMS, ...extra }))).toBeInstanceOf(
        PreparedDecodeError
      );
    });

    it(`${pin}: a sender Value that also sets a bool is refused`, () => {
      const edited = editRootTransfer(CC, at(SENDER_POS, (v) => Buffer.concat([v, LAST_MEMBER[1]![1]])));
      expect(rootTransfer(edited).sender).toBe(TERMS.sender);
      expect(refusal(() => assertPreparedTransferMatches(edited, { ...TERMS, ...extra }))).toBeInstanceOf(
        PreparedDecodeError
      );
    });

    it(`${pin}: a choice argument that sets a record and then a unit is refused`, () => {
      const edited = editRootChosenValue(CC, (chosen) => Buffer.concat([chosen, LAST_MEMBER[2]![1]]));
      expect(refusal(() => assertPreparedTransferMatches(edited, { ...TERMS, ...extra }))).toBeInstanceOf(
        PreparedDecodeError
      );
    });
  }

  it("a deadline encoded with the wrong wire type is refused", () => {
    // Field 5 as a varint: no reader takes it for a Time.
    const edited = editRootTransfer(CC, at(EXECUTE_BEFORE_POS, () => encode([{ field: 5, wire: 0, v: E }])));
    expect(refusal(() => assertPreparedTransferMatches(edited, EXPECT))).toBeInstanceOf(PreparedDecodeError);
  });

  it("a Value that sets no member is refused", () => {
    const edited = editRootTransfer(CC, at(EXECUTE_BEFORE_POS, () => Buffer.alloc(0)));
    expect(refusal(() => assertPreparedTransferMatches(edited, { ...TERMS, requireDirect: true }))).toBeInstanceOf(
      PreparedDecodeError
    );
  });
});

// ── Canton Coin accept (the faucet paying an agent 0.27 CC) ──────────────────
const ACCEPT = fx("mainnet-accept-eventlog-0.1.21.b64");
const META = JSON.parse(fx("mainnet-0.1.21.json")) as { accept: { party: string; sender: string } };
const acceptDecoded = decodePrepared(ACCEPT);
const INSTRUCTION = acceptDecoded.exercises.find((e) => e.choiceId === "TransferInstruction_Accept")!.contractId!;
const ACCEPT_BASE: PreparedAcceptExpectation = {
  selfParty: META.accept.party,
  nowMs: Number(acceptDecoded.minLedgerEffectiveTime ?? acceptDecoded.preparationTime ?? 0n) / 1000 + 1000,
  dsoParty: DSO,
};
const ACCEPT_PINS: Array<[string, Partial<PreparedAcceptExpectation>]> = [
  ["instructionCid", { instructionCid: INSTRUCTION }],
  ["expectTransfer", { expectTransfer: { sender: META.accept.sender, amount: "0.27", executeBeforeUs: 1785667547824000n } }],
];

describe("the accept pins refuse an ambiguous Value anywhere in the tree", () => {
  for (const [pin, extra] of ACCEPT_PINS) {
    it(`${pin}: the capture passes, and an instruction whose signed sender also sets a bool is refused`, () => {
      expect(() => assertPreparedAcceptMatches(ACCEPT, { ...ACCEPT_BASE, ...extra })).not.toThrow();
      const edited = editInstructionTransfer(ACCEPT, INSTRUCTION, at(SENDER_POS, (v) => Buffer.concat([v, LAST_MEMBER[1]![1]])));
      expect(refusal(() => assertPreparedAcceptMatches(edited, { ...ACCEPT_BASE, ...extra }))).toBeInstanceOf(
        PreparedDecodeError
      );
    });

    it(`${pin}: an accept whose choice argument also sets an enum is refused`, () => {
      const edited = editRootChosenValue(ACCEPT, (chosen) => Buffer.concat([chosen, LAST_MEMBER[4]![1]]));
      expect(refusal(() => assertPreparedAcceptMatches(edited, { ...ACCEPT_BASE, ...extra }))).toBeInstanceOf(
        PreparedDecodeError
      );
    });
  }
});
