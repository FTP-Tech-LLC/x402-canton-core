/**
 * What a sender can pin beyond today's terms (design §9.5, C1-11, C1-12): the
 * signed deadline to the microsecond (`executeBeforeExactUs`) and a one-step
 * delivery through the receiver's TransferPreapproval (`requireDirect`).
 *
 * Real MainNet bytes (agent-wallet/src/__fixtures__), edited the way a relay
 * that prepares them could edit them, plus one tree built here: a Canton Coin
 * transfer with no delivery node, the shape a receiver without a preapproval
 * gets.
 */
import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import {
  assertPreparedTransferMatches,
  decodePrepared,
  extractTransfer,
  PreparedDecodeError,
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

/* ── Daml values ── */
const vParty = (p: string): Buffer => encode([str(7, p)]);
const vNumeric = (n: string): Buffer => encode([str(6, n)]);
const vText = (t: string): Buffer => encode([str(8, t)]);
const vContractId = (cid: string): Buffer => encode([str(9, cid)]);
const vList = (xs: Buffer[]): Buffer => encode([len(11, encode(xs.map((x) => len(1, x))))]);
const vEmptyTextMap = (): Buffer => encode([len(12, Buffer.alloc(0))]);
function vTimestamp(us: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(us);
  return encode([{ field: 5, wire: 1, bytes: b }]);
}
const vRecord = (entries: Array<[string, Buffer]>): Buffer =>
  encode([len(14, encode(entries.map(([label, value]) => len(2, encode([str(1, label), len(2, value)])))))]);
const templateId = (qualified: string): Field => {
  const [mod, ent] = qualified.split(":");
  return len(4, encode([str(1, "ab".repeat(32)), str(2, mod!), str(3, ent!)]));
};

/** Replace a fixed64 timestamp (µs) everywhere it occurs. */
function patchTimestamp(b64: string, fromMicros: bigint, toMicros: bigint): string {
  const buf = Buffer.from(b64, "base64");
  const from = Buffer.alloc(8);
  from.writeBigInt64LE(fromMicros);
  const to = Buffer.alloc(8);
  to.writeBigInt64LE(toMicros);
  let n = 0;
  for (let i = buf.indexOf(from); i >= 0; i = buf.indexOf(from, i + 8)) {
    to.copy(buf, i);
    n += 1;
  }
  if (n === 0) throw new Error("timestamp not found");
  return buf.toString("base64");
}

/** A Value record whose entries (RecordField messages) are edited. */
function editRecord(value: Buffer, edit: (entries: Field[]) => Field[]): Buffer {
  const v = parse(value);
  const rI = v.findIndex((x) => x.field === 14);
  const rec = parse(v[rI]!.bytes!);
  v[rI] = len(14, encode([...rec.filter((x) => x.field !== 2), ...edit(rec.filter((x) => x.field === 2))]));
  return encode(v);
}
/** The value of one RecordField, edited. */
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

/** The tree with one more create, a child of the root. `template` null: no template_id. */
function withChildCreate(
  b64: string,
  o: { nodeId: string; template: string | null; signatories: string[]; stakeholders: string[]; argument: Buffer }
): string {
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
    let last = -1;
    ex.forEach((x, k) => {
      if (x.field === 12) last = k;
    });
    ex.splice(last + 1, 0, str(12, o.nodeId));
    v1[exI] = len(3, encode(ex));
    node[v1I] = len(1000, encode(v1));
    tx[i] = len(3, encode(node));
  });
  const create = encode([
    str(1, "2.1"),
    str(2, "00" + "ef".repeat(33)),
    str(3, "splice-amulet"),
    ...(o.template !== null ? [templateId(o.template)] : []),
    len(5, o.argument),
    ...o.signatories.map((s) => str(6, s)),
    ...o.stakeholders.map((s) => str(7, s)),
  ]);
  tx.push(len(3, encode([str(1, o.nodeId), len(1000, encode([len(1, create)]))])));
  top[txI] = len(1, encode(tx));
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
const SENDER = "agent::122028b084b415befd2fc4b82de4caed3dc71c588d861d4d79df8955e1f6964de00a";
const RECEIVER = "Cantex::122090c527c437b93a66a7aa6d44fb641ff7a8386ef95430aed57e59e8e1bba45f53";
const CC_EXPECT: PreparedTransferExpectation = {
  sender: SENDER,
  receiver: RECEIVER,
  amount: "0.0100000000",
  instrumentId: "Amulet",
  instrumentAdmin: DSO,
  nowMs: Date.parse("2026-08-02T09:52:10.000Z"),
};
/** The captured executeBefore, 2026-08-02T09:54:06.708Z. */
const E = 1785664446708000n;

const SELF = fx("mainnet-preapproval-self-provider.b64");
const SELF_EXPECT: PreparedTransferExpectation = {
  sender: "agent::1220ee6e28beea64a00657dc7ccc47f8502d21a2c29a56375456b2c61907758ec45d",
  receiver: "caf5e4e35cfd1669::12209e866b13a9428411eb9db7448726ec31cf0bcf027d0d642a0c38653ba72515a5",
  amount: "0.0001000000",
  instrumentId: "Amulet",
  instrumentAdmin: DSO,
  nowMs: Date.parse("2026-07-28T12:37:10.000Z"),
};

const USDCX = fx("mainnet-usdcx-transfer-preapproval.b64");
const USDCX_EXPECT: PreparedTransferExpectation = {
  sender: "usdcx-merchant::1220c065ad977ae4e480b6ea5bcd96d6d73025a91ad27fa60d1385010ca01cdd39f9",
  receiver: "devilXXX::1220c065ad977ae4e480b6ea5bcd96d6d73025a91ad27fa60d1385010ca01cdd39f9",
  amount: "0.0010000000",
  instrumentId: "USDCx",
  instrumentAdmin:
    "decentralized-usdc-interchain-rep::12208115f1e168dd7e792320be9c4ca720c751a02a3053c7606e1c1cd3dad9bf60ef",
  trustedRegistryParties: new Set([
    "auth0_007c6643538f2eadd3e573dd05b9::12205bcc106efa0eaa7f18dc491e5c6f5fb9b0cc68dc110ae66f4ed6467475d7c78e",
    "Bridge-Operator::1220c8448890a70e65f6906bd48d797ee6551f094e9e6a53e329fd5b2b549334f13f",
  ]),
  nowMs: 1787383310000,
};

/** The pending-instruction shape: the root locks the amount for the receiver to
 *  accept later. A create co-signed by the DSO, so today's create pin passes it. */
const instructionCreate = (template: string | null, nodeId = "9001") => ({
  nodeId,
  template,
  signatories: [DSO, SENDER],
  stakeholders: [DSO, SENDER, RECEIVER],
  argument: vRecord([
    ["sender", vParty(SENDER)],
    ["receiver", vParty(RECEIVER)],
  ]),
});
const TWO_STEP = withChildCreate(CC, instructionCreate("Splice.AmuletTransferInstruction:AmuletTransferInstruction"));
const LOCKED = withChildCreate(CC, instructionCreate("Splice.Amulet:LockedAmulet"));
const UNNAMED = withChildCreate(CC, instructionCreate(null));

/** A Canton Coin transfer whose root delivers nothing itself: no preapproval
 *  send, as for a receiver without a TransferPreapproval. */
function noDeliveryTransfer(): { b64: string; expect: PreparedTransferExpectation } {
  const sender = "agent::1220aaaa";
  const receiver = "merchant::1220bbbb";
  const admin = "DSO::1220cafe";
  const transfer = vRecord([
    ["sender", vParty(sender)],
    ["receiver", vParty(receiver)],
    ["amount", vNumeric("1.0000000000")],
    ["instrumentId", vRecord([["admin", vParty(admin)], ["id", vText("Amulet")]])],
    ["requestedAt", vTimestamp(E - 600_000_000n)],
    ["executeBefore", vTimestamp(E)],
    ["inputHoldingCids", vList([vContractId("00holding")])],
    ["meta", vRecord([["values", vEmptyTextMap()]])],
  ]);
  const chosen = vRecord([
    ["expectedAdmin", vParty(admin)],
    ["transfer", transfer],
    ["extraArgs", vRecord([["meta", vRecord([])]])],
  ]);
  const exercise = encode([
    str(1, "2.1"),
    str(2, "00factory"),
    templateId("Splice.ExternalPartyAmuletRules:ExternalPartyAmuletRules"),
    str(9, "TransferFactory_Transfer"),
    len(10, chosen),
    { field: 11, wire: 0, v: 1n },
  ]);
  const node = encode([str(1, "0"), len(1000, encode([len(3, exercise)]))]);
  const tx = encode([str(1, "2.1"), str(2, "0"), len(3, node)]);
  const md = encode([len(2, encode([str(1, sender), str(2, "cmd-1")])), str(3, "sync::1220aaaa")]);
  return {
    b64: encode([len(1, tx), len(2, md)]).toString("base64"),
    expect: {
      sender,
      receiver,
      amount: "1.0000000000",
      instrumentId: "Amulet",
      instrumentAdmin: admin,
      nowMs: Number(E / 1000n) - 120_000,
    },
  };
}

/** The captured tree with an empty rollback node under the root. */
function withChildRollback(b64: string, nodeId = "9002"): string {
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
    let last = -1;
    ex.forEach((x, k) => {
      if (x.field === 12) last = k;
    });
    ex.splice(last + 1, 0, str(12, nodeId));
    v1[exI] = len(3, encode(ex));
    node[v1I] = len(1000, encode(v1));
    tx[i] = len(3, encode(node));
  });
  tx.push(len(3, encode([str(1, nodeId), len(1000, encode([len(4, Buffer.alloc(0))]))])));
  top[txI] = len(1, encode(tx));
  return encode(top).toString("base64");
}

describe("ExtractedTransfer.executeBeforeUs", () => {
  it("reads the captured deadline in microseconds, beside the milliseconds", () => {
    const t = rootTransfer(CC);
    expect(t.executeBeforeUs).toBe(E);
    expect(t.executeBeforeMs).toBe(Number(E / 1000n));
  });

  it("keeps the microsecond the millisecond reading drops", () => {
    const t = rootTransfer(patchTimestamp(CC, E, E + 1n));
    expect(t.executeBeforeUs).toBe(E + 1n);
    expect(t.executeBeforeMs).toBe(Number(E / 1000n));
  });

  it("is undefined when the transfer record ends before executeBefore", () => {
    const t = rootTransfer(editRootTransfer(CC, (entries) => entries.slice(0, 5)));
    expect(t.executeBeforeUs).toBeUndefined();
    expect(t.executeBeforeMs).toBeUndefined();
  });
});

describe("executeBeforeExactUs: the signed deadline is the caller's, to the microsecond", () => {
  it("accepts the captured transfer at its exact deadline", () => {
    expect(() => assertPreparedTransferMatches(CC, { ...CC_EXPECT, executeBeforeExactUs: E })).not.toThrow();
  });

  it("refuses when the caller expected 1 µs earlier or 1 µs later", () => {
    for (const want of [E - 1n, E + 1n]) {
      const e = refusal(() => assertPreparedTransferMatches(CC, { ...CC_EXPECT, executeBeforeExactUs: want }));
      expect(e).toBeInstanceOf(PreparedTransferMismatchError);
      expect(e.message).toMatch(/executeBefore/);
    }
  });

  it("refuses signed bytes whose deadline moved 1 µs earlier or later, which the max check lets through", () => {
    for (const moved of [E - 1n, E + 1n]) {
      const b64 = patchTimestamp(CC, E, moved);
      // Within the same millisecond: the existing max check cannot see it.
      expect(() =>
        assertPreparedTransferMatches(b64, { ...CC_EXPECT, executeBeforeMaxMs: Number(E / 1000n) })
      ).not.toThrow();
      const e = refusal(() => assertPreparedTransferMatches(b64, { ...CC_EXPECT, executeBeforeExactUs: E }));
      expect(e).toBeInstanceOf(PreparedTransferMismatchError);
      expect(e.message).toMatch(/executeBefore/);
    }
  });

  it("refuses a transfer that carries no deadline", () => {
    const cut = editRootTransfer(CC, (entries) => entries.slice(0, 5));
    expect(() => assertPreparedTransferMatches(cut, CC_EXPECT)).not.toThrow();
    const e = refusal(() => assertPreparedTransferMatches(cut, { ...CC_EXPECT, executeBeforeExactUs: E }));
    expect(e).toBeInstanceOf(PreparedTransferMismatchError);
    expect(e.message).toMatch(/executeBefore \(absent\)/);
  });

  it("refuses a deadline that is not a timestamp", () => {
    const text = editRootTransfer(CC, (entries) =>
      entries.map((e, i) => (i === 5 ? editEntryValue(e, () => vText("2026-08-02T09:54:06.708Z")) : e))
    );
    expect(rootTransfer(text).executeBeforeUs).toBeUndefined();
    expect(() => assertPreparedTransferMatches(text, CC_EXPECT)).not.toThrow();
    expect(refusal(() => assertPreparedTransferMatches(text, { ...CC_EXPECT, executeBeforeExactUs: E }))).toBeInstanceOf(
      PreparedTransferMismatchError
    );
  });

  it("refuses a deadline field that is not where the Daml declaration puts it", () => {
    const relabelled = editRootTransfer(CC, (entries) =>
      entries.map((e, i) => {
        if (i !== 5) return e;
        const rf = parse(e.bytes!).map((x) => (x.field === 1 ? str(1, "executeAfter") : x));
        return len(2, encode(rf));
      })
    );
    expect(refusal(() => assertPreparedTransferMatches(relabelled, { ...CC_EXPECT, executeBeforeExactUs: E }))).toBeInstanceOf(
      PreparedDecodeError
    );
  });

  it("refuses an expectation that is not a bigint rather than compare it loosely", () => {
    const asNumber = Number(E) as unknown as bigint;
    expect(refusal(() => assertPreparedTransferMatches(CC, { ...CC_EXPECT, executeBeforeExactUs: asNumber }))).toBeInstanceOf(
      PreparedTransferMismatchError
    );
  });

  it("without the option, a moved deadline passes as it does today", () => {
    expect(() => assertPreparedTransferMatches(patchTimestamp(CC, E, E + 1n), CC_EXPECT)).not.toThrow();
  });
});

describe("requireDirect: only a one-step delivery through the receiver's preapproval", () => {
  it("accepts the captured one-step transfers", () => {
    expect(() => assertPreparedTransferMatches(CC, { ...CC_EXPECT, requireDirect: true })).not.toThrow();
    expect(() => assertPreparedTransferMatches(SELF, { ...SELF_EXPECT, requireDirect: true })).not.toThrow();
  });

  it("refuses a tree that also creates a pending AmuletTransferInstruction", () => {
    expect(() => assertPreparedTransferMatches(TWO_STEP, CC_EXPECT)).not.toThrow();
    const e = refusal(() => assertPreparedTransferMatches(TWO_STEP, { ...CC_EXPECT, requireDirect: true }));
    expect(e).toBeInstanceOf(PreparedTransferMismatchError);
    expect(e.message).toMatch(/AmuletTransferInstruction/);
  });

  it("refuses a tree that locks an amulet beside the delivery", () => {
    expect(() => assertPreparedTransferMatches(LOCKED, CC_EXPECT)).not.toThrow();
    expect(refusal(() => assertPreparedTransferMatches(LOCKED, { ...CC_EXPECT, requireDirect: true }))).toBeInstanceOf(
      PreparedTransferMismatchError
    );
  });

  it("refuses a tree with a create whose template cannot be read", () => {
    expect(() => assertPreparedTransferMatches(UNNAMED, CC_EXPECT)).not.toThrow();
    expect(refusal(() => assertPreparedTransferMatches(UNNAMED, { ...CC_EXPECT, requireDirect: true }))).toBeInstanceOf(
      PreparedTransferMismatchError
    );
  });

  it("refuses a transfer that delivers nothing through a preapproval (the two-step shape)", () => {
    const t = noDeliveryTransfer();
    expect(() => assertPreparedTransferMatches(t.b64, t.expect)).not.toThrow();
    const e = refusal(() => assertPreparedTransferMatches(t.b64, { ...t.expect, requireDirect: true }));
    expect(e).toBeInstanceOf(PreparedTransferMismatchError);
    expect(e.message).toMatch(/one-step/);
  });

  it("refuses a registry token's direct transfer: it is not a Canton Coin preapproval delivery", () => {
    expect(() => assertPreparedTransferMatches(USDCX, USDCX_EXPECT)).not.toThrow();
    expect(refusal(() => assertPreparedTransferMatches(USDCX, { ...USDCX_EXPECT, requireDirect: true }))).toBeInstanceOf(
      PreparedTransferMismatchError
    );
  });

  it("a delivery to another receiver or of another amount fails the existing pins first", () => {
    expect(() =>
      assertPreparedTransferMatches(CC, { ...CC_EXPECT, amount: "0.0200000000", requireDirect: true })
    ).toThrow(PreparedTransferMismatchError);
    expect(() =>
      assertPreparedTransferMatches(CC, { ...CC_EXPECT, receiver: "other::1220" + "d".repeat(64), requireDirect: true })
    ).toThrow(PreparedTransferMismatchError);
  });

  it("a truthy flag that is not `true` still requires the one-step delivery", () => {
    const t = noDeliveryTransfer();
    const one = 1 as unknown as boolean;
    expect(refusal(() => assertPreparedTransferMatches(t.b64, { ...t.expect, requireDirect: one }))).toBeInstanceOf(
      PreparedTransferMismatchError
    );
  });

  it("false or absent: today's behaviour", () => {
    const t = noDeliveryTransfer();
    expect(() => assertPreparedTransferMatches(t.b64, { ...t.expect, requireDirect: false })).not.toThrow();
    expect(() => assertPreparedTransferMatches(TWO_STEP, { ...CC_EXPECT, requireDirect: false })).not.toThrow();
  });

  it("both pins together on the captured transfer", () => {
    expect(() =>
      assertPreparedTransferMatches(CC, { ...CC_EXPECT, executeBeforeExactUs: E, requireDirect: true })
    ).not.toThrow();
  });

  it("refuses without a pinned instrument admin, even the real one-step transfer", () => {
    // Today's party backstop refuses this tree too, at the end of the check;
    // requireDirect names the cause first instead of depending on it.
    const { instrumentAdmin: _dso, ...noAdmin } = CC_EXPECT;
    const e = refusal(() => assertPreparedTransferMatches(CC, { ...noAdmin, requireDirect: true }));
    expect(e).toBeInstanceOf(PreparedTransferMismatchError);
    expect(e.message).toMatch(/no instrument admin pinned/);
  });

  it("refuses a tree that carries a rollback node", () => {
    const rolled = withChildRollback(CC);
    expect(() => assertPreparedTransferMatches(rolled, CC_EXPECT)).not.toThrow();
    const e = refusal(() => assertPreparedTransferMatches(rolled, { ...CC_EXPECT, requireDirect: true }));
    expect(e).toBeInstanceOf(PreparedTransferMismatchError);
    expect(e.message).toMatch(/rollback/);
  });
});
