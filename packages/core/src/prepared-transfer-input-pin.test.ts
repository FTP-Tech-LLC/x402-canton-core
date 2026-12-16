/**
 * `PreparedTransferExpectation.inputHoldingCidsExact`: a sender that wrote down
 * the holdings it spends before submitting signs only a transfer that spends
 * exactly them, no more and no other (ruling OD30-31, forge-2). The send
 * engine's witness reads those holdings to decide that a send whose outcome is
 * unknown never landed, so a transfer that spends another holding must never
 * be signed under that pin.
 *
 * Real MainNet one-step capture (0.01 CC through the receiver's
 * TransferPreapproval, one input holding), with its inputHoldingCids edited the
 * way a relay could edit the bytes it prepares.
 */
import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import {
  assertPreparedTransferMatches,
  decodePrepared,
  extractTransfer,
  PreparedTransferMismatchError,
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
const vContractId = (cid: string): Buffer => encode([str(9, cid)]);
const vList = (xs: Buffer[]): Buffer => encode([len(11, encode(xs.map((x) => len(1, x))))]);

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

/** The root exercise's `transfer` record (choice argument position 1), edited. */
function editRootTransfer(b64: string, edit: (entries: Field[]) => Field[]): string {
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
    ex[cvI] = len(
      10,
      editRecord(ex[cvI]!.bytes!, (entries) =>
        entries.map((e, k) => (k === 1 ? editEntryValue(e, (t) => editRecord(t, edit)) : e))
      )
    );
    v1[exI] = len(3, encode(ex));
    node[v1I] = len(1000, encode(v1));
    tx[i] = len(3, encode(node));
  });
  top[txI] = len(1, encode(tx));
  return encode(top).toString("base64");
}

const INPUTS_POS = 6;
/** The capture with its signed inputHoldingCids replaced by `cids`. */
const spending = (cids: string[]): string =>
  editRootTransfer(CC, (entries) =>
    entries.map((e, i) => (i === INPUTS_POS ? editEntryValue(e, () => vList(cids.map(vContractId))) : e))
  );
const rootTransfer = (b64: string) =>
  extractTransfer(decodePrepared(b64).exercises.find((e) => e.choiceId === "TransferFactory_Transfer")!.chosenValue);

function mismatch(fn: () => void): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(PreparedTransferMismatchError);
    return (e as Error).message;
  }
  throw new Error("expected a refusal");
}

const CC = fx("mainnet-transfer-preapproval-0.1.21.b64");
const DSO = "DSO::1220b1431ef217342db44d516bb9befde802be7d8899637d290895fa58880f19accc";
const TERMS: PreparedTransferExpectation = {
  sender: "agent::122028b084b415befd2fc4b82de4caed3dc71c588d861d4d79df8955e1f6964de00a",
  receiver: "Cantex::122090c527c437b93a66a7aa6d44fb641ff7a8386ef95430aed57e59e8e1bba45f53",
  amount: "0.0100000000",
  instrumentId: "Amulet",
  instrumentAdmin: DSO,
  nowMs: Date.parse("2026-08-02T09:52:10.000Z"),
};
/** The one holding the capture spends. */
const SPENT = rootTransfer(CC).inputHoldingCids;
/** Another holding of the same sender. */
const OTHER = "00" + "ab".repeat(68);

describe("inputHoldingCidsExact: the transfer spends exactly the pinned holdings", () => {
  it("passes the capture with the holding it spends", () => {
    expect(SPENT).toHaveLength(1);
    expect(() => assertPreparedTransferMatches(CC, { ...TERMS, inputHoldingCidsExact: SPENT })).not.toThrow();
  });

  it("refuses a transfer that spends another holding than the pinned one", () => {
    expect(mismatch(() => assertPreparedTransferMatches(CC, { ...TERMS, inputHoldingCidsExact: [OTHER] }))).toMatch(
      /intended exactly/
    );
  });

  it("refuses a transfer that spends the pinned holding and one more", () => {
    const more = spending([...SPENT, OTHER]);
    expect(mismatch(() => assertPreparedTransferMatches(more, { ...TERMS, inputHoldingCidsExact: SPENT }))).toMatch(
      /intended exactly/
    );
  });

  it("refuses a transfer that spends fewer holdings than were pinned", () => {
    expect(
      mismatch(() => assertPreparedTransferMatches(CC, { ...TERMS, inputHoldingCidsExact: [...SPENT, OTHER] }))
    ).toMatch(/intended exactly/);
  });

  it("compares the holdings as a set: the same ones in another order pass", () => {
    const two = spending([...SPENT, OTHER]);
    expect(() => assertPreparedTransferMatches(two, { ...TERMS, inputHoldingCidsExact: [OTHER, ...SPENT] })).not.toThrow();
    expect(() => assertPreparedTransferMatches(two, { ...TERMS, inputHoldingCidsExact: [...SPENT, OTHER] })).not.toThrow();
  });

  it("refuses a pin that names one holding twice", () => {
    expect(
      mismatch(() => assertPreparedTransferMatches(CC, { ...TERMS, inputHoldingCidsExact: [SPENT[0]!, SPENT[0]!] }))
    ).toMatch(/intended exactly/);
  });

  it("refuses a transfer whose record carries no inputHoldingCids", () => {
    const cut = editRootTransfer(CC, (entries) => entries.slice(0, INPUTS_POS));
    expect(rootTransfer(cut).inputHoldingCids).toEqual([]);
    expect(mismatch(() => assertPreparedTransferMatches(cut, { ...TERMS, inputHoldingCidsExact: SPENT }))).toMatch(
      /intended exactly/
    );
  });

  it("refuses a pin that is not a list rather than compare it loosely", () => {
    const notAList = SPENT[0] as unknown as string[];
    expect(mismatch(() => assertPreparedTransferMatches(CC, { ...TERMS, inputHoldingCidsExact: notAList }))).toMatch(
      /intended exactly/
    );
  });

  it("without the pin, a transfer that spends other holdings passes as it does today", () => {
    expect(() => assertPreparedTransferMatches(spending([OTHER]), TERMS)).not.toThrow();
    expect(() => assertPreparedTransferMatches(spending([...SPENT, OTHER]), TERMS)).not.toThrow();
  });
});
