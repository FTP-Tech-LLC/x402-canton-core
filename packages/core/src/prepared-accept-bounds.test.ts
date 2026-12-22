/**
 * What a claim or a withdraw may create and archive. The review's bytes: the
 * captured MainNet accepts and the eXAG withdraw with a node added.
 */
import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import {
  assertPreparedAcceptMatches,
  assertPreparedWithdrawMatches,
  decodePrepared,
  PreparedTransferMismatchError,
  type PreparedAcceptExpectation,
  type PreparedWithdrawExpectation,
} from "./prepared-transfer.js";

const fx = (name: string): string =>
  readFileSync(new URL(`../../agent-wallet/src/__fixtures__/${name}`, import.meta.url), "utf8").trim();

/* ── a protobuf editor that keeps field order (enough to add nodes) ── */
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
const vRecord = (entries: Array<{ label: string; value: Buffer }>): Buffer =>
  encode([len(14, encode(entries.map((e) => len(2, encode([str(1, e.label), len(2, e.value)])))))]);

/** A structured Identifier "Module:Entity" on another package. */
const templateId = (field: number, qualified: string): Field => {
  const [mod, ent] = qualified.split(":");
  return len(field, encode([str(1, "cd".repeat(32)), str(2, mod!), str(3, ent!)]));
};

/** A v1 Exercise node body (exercise = 3), e.g. an Archive. */
function exerciseBody(o: { cid: string; template: string; choice: string; signatories: string[] }): Field {
  return len(
    3,
    encode([
      str(1, "2.1"),
      str(2, o.cid),
      str(3, "some-package"),
      templateId(4, o.template),
      ...o.signatories.map((p) => str(5, p)),
      ...o.signatories.map((p) => str(6, p)),
      ...o.signatories.map((p) => str(7, p)),
      str(9, o.choice),
      len(10, vRecord([])),
      { field: 11, wire: 0, v: 1n },
    ])
  );
}

/** A v1 Create node body (create = 1) with a given contract id. */
function createBody(o: { cid: string; template: string; signatories: string[] }): Field {
  return len(
    1,
    encode([
      str(1, "2.1"),
      str(2, o.cid),
      str(3, "some-package"),
      templateId(4, o.template),
      len(5, vRecord([{ label: "owner", value: vParty(o.signatories[0]!) }])),
      ...o.signatories.map((p) => str(6, p)),
      ...o.signatories.map((p) => str(7, p)),
    ])
  );
}

/** The captured tree with `bodies` appended as children of the root, in order. */
function withRootChildren(b64: string, bodies: Field[]): string {
  const top = parse(Buffer.from(b64, "base64"));
  const txI = top.findIndex((f) => f.field === 1);
  const tx = parse(top[txI]!.bytes!);
  const rootId = utf8(tx.find((f) => f.field === 2));
  const ids = bodies.map((_, i) => `99${i}`);
  for (const f of tx) {
    if (f.field !== 3) continue;
    const node = parse(f.bytes!);
    if (utf8(node.find((x) => x.field === 1)) !== rootId) continue;
    const v1I = node.findIndex((x) => x.field === 1000);
    const v1 = parse(node[v1I]!.bytes!);
    const exI = v1.findIndex((x) => x.field === 3);
    const ex = parse(v1[exI]!.bytes!);
    let last = -1;
    ex.forEach((x, i) => {
      if (x.field === 12) last = i;
    });
    ex.splice(last + 1, 0, ...ids.map((id) => str(12, id)));
    v1[exI] = len(3, encode(ex));
    node[v1I] = len(1000, encode(v1));
    f.bytes = encode(node);
  }
  bodies.forEach((body, i) => tx.push(len(3, encode([str(1, ids[i]!), len(1000, encode([body]))]))));
  top[txI] = len(1, encode(tx));
  return encode(top).toString("base64");
}

/** The captured tree with one more Metadata.input_contracts entry. */
function withInputContract(b64: string, o: { cid: string; template: string; signatories: string[] }): string {
  const top = parse(Buffer.from(b64, "base64"));
  const mdI = top.findIndex((f) => f.field === 2);
  const md = parse(top[mdI]!.bytes!);
  md.push(len(7, encode([len(1, createBody(o).bytes!), { field: 1000, wire: 0, v: 1n }])));
  top[mdI] = len(2, encode(md));
  return encode(top).toString("base64");
}

/** A Canton Coin Amulet create {dso, owner, amount {initialAmount}} signed by `signatories`. */
function amuletCreate(o: { cid: string; owner: string; amount: string; signatories: string[] }): Field {
  const arg = vRecord([
    { label: "dso", value: vParty(DSO) },
    { label: "owner", value: vParty(o.owner) },
    { label: "amount", value: vRecord([{ label: "initialAmount", value: encode([str(6, o.amount)]) }]) },
  ]);
  return len(
    1,
    encode([
      str(1, "2.1"),
      str(2, o.cid),
      str(3, "some-package"),
      templateId(4, "Splice.Amulet:Amulet"),
      len(5, arg),
      ...o.signatories.map((p) => str(6, p)),
      ...o.signatories.map((p) => str(7, p)),
    ])
  );
}

function refusal(fn: () => void): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(PreparedTransferMismatchError);
    return (e as Error).message;
  }
  throw new Error("expected a refusal");
}

/* ── the captures and the expectations they are claimed with ── */
const CC = fx("mainnet-accept-eventlog-0.1.21.b64");
const META = JSON.parse(fx("mainnet-0.1.21.json")) as {
  accept: { party: string };
  transfer: { instrumentId: { admin: string } };
};
const CC_PARTY = META.accept.party;
const DSO = META.transfer.instrumentId.admin;
const ccDecoded = decodePrepared(CC);
const cc: PreparedAcceptExpectation = {
  selfParty: CC_PARTY,
  nowMs: Number(ccDecoded.minLedgerEffectiveTime ?? ccDecoded.preparationTime ?? 0n) / 1000 + 1000,
  dsoParty: DSO,
};

const USDCX = fx("mainnet-usdcx-registry-accept.b64");
const USDCX_PARTY = "agent::12207b62889735d6f02727e1cf0d889aca5ea05b8b05d6786ee5f60eb537c7eaa143";
const USDCX_ADMIN =
  "decentralized-usdc-interchain-rep::12208115f1e168dd7e792320be9c4ca720c751a02a3053c7606e1c1cd3dad9bf60ef";
const usdcx: PreparedAcceptExpectation = {
  selfParty: USDCX_PARTY,
  nowMs: Date.parse("2026-08-23T13:03:00Z"),
  instrumentAdmin: USDCX_ADMIN,
  trustedRegistryParties: new Set([
    "auth0_007c6643538f2eadd3e573dd05b9::12205bcc106efa0eaa7f18dc491e5c6f5fb9b0cc68dc110ae66f4ed6467475d7c78e",
    "Bridge-Operator::1220c8448890a70e65f6906bd48d797ee6551f094e9e6a53e329fd5b2b549334f13f",
  ]),
};

const OTHER = "00" + "ff".repeat(33);
const MINE = "00" + "ee".repeat(33);
const ATTACKER = "att.acker::1220" + "d".repeat(64);
const ccRoot = ccDecoded.exercises.find((e) => e.choiceId === "TransferInstruction_Accept")!;
const SENDER = ccDecoded.inputContracts.find((c) => c.contractId === ccRoot.contractId)!.signatories.find((p) => p !== DSO)!;

describe("what a claim may create and archive", () => {
  it("passes the captured Canton Coin and USDCx accepts, transients included", () => {
    expect(() => assertPreparedAcceptMatches(CC, cc)).not.toThrow();
    expect(() => assertPreparedAcceptMatches(USDCX, usdcx)).not.toThrow();
  });

  it("refuses a create the agent signs without the DSO beside the Canton Coin claim", () => {
    for (const signatories of [[CC_PARTY], [CC_PARTY, ATTACKER]]) {
      const attack = withRootChildren(CC, [createBody({ cid: OTHER, template: "Attack.Proxy:Proxy", signatories })]);
      expect(refusal(() => assertPreparedAcceptMatches(attack, cc))).toMatch(
        /relay-prepared accept creates "Attack\.Proxy:Proxy" signed by the agent but not by the issuer/
      );
    }
  });

  it("refuses an Archive of a contract that is neither an input the DSO signs nor created earlier", () => {
    const attack = withRootChildren(CC, [
      exerciseBody({ cid: OTHER, template: "Attack.Proxy:Proxy", choice: "Archive", signatories: [CC_PARTY] }),
    ]);
    expect(refusal(() => assertPreparedAcceptMatches(attack, cc))).toMatch(/relay-prepared accept archives/);
  });

  it("refuses an Archive of the agent's own contract beside the USDCx claim", () => {
    const attack = withRootChildren(USDCX, [
      exerciseBody({
        cid: OTHER,
        template: "Utility.Registry.App.V0.Model.TransferPreapproval:TransferPreapproval",
        choice: "Archive",
        signatories: [USDCX_PARTY],
      }),
    ]);
    expect(refusal(() => assertPreparedAcceptMatches(attack, usdcx))).toMatch(/relay-prepared accept archives/);
  });
});

describe("a claim leaves the agent's own contracts alone", () => {
  it("refuses an Archive of the agent's other Amulet, an input the DSO signs", () => {
    const withInput = withInputContract(CC, { cid: MINE, template: "Splice.Amulet:Amulet", signatories: [DSO, CC_PARTY] });
    const attack = withRootChildren(withInput, [
      exerciseBody({ cid: MINE, template: "Splice.Amulet:Amulet", choice: "Archive", signatories: [DSO, CC_PARTY] }),
    ]);
    expect(refusal(() => assertPreparedAcceptMatches(attack, { ...cc, instructionCid: ccRoot.contractId }))).toMatch(
      /relay-prepared accept archives .* a contract the agent signs/
    );
  });

  it("refuses an Archive of the agent's other USDCx Holding, an input the registrar signs", () => {
    const H = "Utility.Registry.Holding.V0.Holding:Holding";
    const withInput = withInputContract(USDCX, { cid: MINE, template: H, signatories: [USDCX_ADMIN, USDCX_PARTY] });
    const attack = withRootChildren(withInput, [
      exerciseBody({ cid: MINE, template: H, choice: "Archive", signatories: [USDCX_ADMIN, USDCX_PARTY] }),
    ]);
    expect(refusal(() => assertPreparedAcceptMatches(attack, usdcx))).toMatch(
      /relay-prepared accept archives .* a contract the agent signs/
    );
  });

  it("refuses an Amulet for the sender above what the sender locked", () => {
    const full = { ...cc, instructionCid: ccRoot.contractId, expectTransfer: { sender: SENDER, amount: "0.2700000000" } };
    expect(() => assertPreparedAcceptMatches(CC, full)).not.toThrow();
    const attack = withRootChildren(CC, [
      amuletCreate({ cid: OTHER, owner: SENDER, amount: "100000.0000000000", signatories: [DSO, SENDER] }),
    ]);
    expect(refusal(() => assertPreparedAcceptMatches(attack, full))).toMatch(
      /creates 100000\.0000000000 CC for owners other than the agent, more than the 0\.2700000000 CC the sender locked/
    );
    const change = withRootChildren(CC, [
      amuletCreate({ cid: OTHER, owner: SENDER, amount: "0.2700000000", signatories: [DSO, SENDER] }),
    ]);
    expect(() => assertPreparedAcceptMatches(change, full)).not.toThrow();
  });

  it("admits the registry's ExecutedTransfer record, which the registrar alone signs (utility-registry-v0 0.6.0 to 0.8.3)", () => {
    const record = withRootChildren(USDCX, [
      createBody({ cid: OTHER, template: "Utility.Registry.V0.Holding.Transfer:ExecutedTransfer", signatories: [USDCX_ADMIN] }),
    ]);
    expect(() => assertPreparedAcceptMatches(record, usdcx)).not.toThrow();
  });
});

describe("what a withdraw may archive", () => {
  const EXAG = fx("mainnet-registry-withdraw-exag.b64");
  const d = decodePrepared(EXAG);
  const root = d.exercises.find((e) => e.choiceId === "TransferInstruction_Withdraw")!;
  const agent = d.actAs[0]!;
  const admin = d.inputContracts.find((c) => c.contractId === root.contractId)!.signatories.find((p) => p.startsWith("ember-silver::"))!;
  const exag: PreparedWithdrawExpectation = {
    selfParty: agent,
    instructionCid: root.contractId!,
    instrumentAdmin: admin,
    trustedRegistryParties: new Set([
      "auth0_007c6643538f2eadd3e573dd05b9::12205bcc106efa0eaa7f18dc491e5c6f5fb9b0cc68dc110ae66f4ed6467475d7c78e",
    ]),
    onlyIfExpiredAt: Date.parse("2026-10-24T16:25:50Z"),
    nowMs: Date.parse("2026-10-24T16:25:50Z"),
  };

  it("passes the captured eXAG withdraw, which archives the offer's locked holding", () => {
    expect(() => assertPreparedWithdrawMatches(EXAG, exag)).not.toThrow();
  });

  it("refuses an Archive of the agent's own TransferPreapproval", () => {
    const attack = withRootChildren(EXAG, [
      exerciseBody({
        cid: MINE,
        template: "Utility.Registry.App.V0.Model.TransferPreapproval:TransferPreapproval",
        choice: "Archive",
        signatories: [agent],
      }),
    ]);
    expect(refusal(() => assertPreparedWithdrawMatches(attack, exag))).toMatch(/relay-prepared withdraw archives/);
  });

  it("refuses an Archive of another holding the registrar signs, which the offer does not lock", () => {
    const H = "Utility.Registry.Holding.V0.Holding:Holding";
    const withInput = withInputContract(EXAG, { cid: MINE, template: H, signatories: [admin, agent] });
    const attack = withRootChildren(withInput, [
      exerciseBody({ cid: MINE, template: H, choice: "Archive", signatories: [admin, agent] }),
    ]);
    expect(refusal(() => assertPreparedWithdrawMatches(attack, exag))).toMatch(
      /relay-prepared withdraw archives .* an input the offer does not lock/
    );
  });
});
