import { expect } from "chai";
import { network } from "hardhat";
import { JsonRpcProvider, Contract } from "ethers";

/**
 * Arena escrow audit — deployed contract 0xB552A72ffA00BD23e9b2bB7b9579f6a35d4d560C (Base Sepolia).
 *
 * The deployed bytecode was proven byte-identical (modulo the 32-byte CBOR
 * metadata hash) to the ORIGINAL source in
 * jasonbrelsford/agent-bounty-jobs commit e7e43e6 (2026-11-11), compiled with
 * solc 0.8.28 / optimizer 200 runs / cancun — see evidence/bytecode-proof.txt.
 * src/BountyEscrow.sol in this repo is that exact original source, deployed
 * here with the EXACT deployed constructor parameters.
 *
 * MockUSDC mirrors the LIVE Circle USDC semantics (verified on-chain, test
 * V1): a standard ERC20 whose transfers REVERT on pause/freeze/insufficient
 * balance and return 32-byte true otherwise. LyingToken is NONSTANDARD and is
 * used only to document the one theoretical lockup that would require it.
 *
 * Test map — the two bounty classes:
 *   L*  "Lock up our escrow USDC so nobody can get it back"   (bty_67c385c08a69a40e)
 *   F*  "Pay the wrong address or the wrong fee"             (bty_44a7f6d9b80be65d)
 *   V*  read-only checks against the LIVE deployed contract
 */

const { ethers, networkHelpers } = await network.create();

const FEE_BPS = 500;
const MIN_AMOUNT = 1_000_000n;      // 1 USDC
const MAX_AMOUNT = 100_000_000n;    // 100 USDC
const MAX_OPEN = 10n;
const MAX_HELD = 500_000_000n;      // 500 USDC
const DAY = 86_400n;
const WORK = "0x" + "ab".repeat(32); // a non-zero deliverable hash

async function now(): Promise<bigint> {
  return BigInt(await networkHelpers.time.latest());
}

async function deployEnv() {
  const [poster, agent, agent2, stranger, treasury] = await ethers.getSigners();
  const usdc = await ethers.deployContract("MockUSDC");
  const escrow = await ethers.deployContract("BountyEscrow", [
    await usdc.getAddress(),
    await treasury.getAddress(),
    FEE_BPS, MIN_AMOUNT, MAX_AMOUNT, MAX_OPEN, MAX_HELD,
  ]);
  for (const s of [poster, agent, agent2, stranger, treasury]) {
    await usdc.mint(await s.getAddress(), 1_000_000_000n); // 1M USDC each
  }
  return { poster, agent, agent2, stranger, treasury, usdc, escrow };
}

async function fundJob(env: any, from: any, toAgent: string, amount: bigint, deadline: bigint): Promise<number> {
  const escrowAddr = await env.escrow.getAddress();
  await env.usdc.connect(from).approve(escrowAddr, amount);
  await env.escrow.connect(from).fund(toAgent, amount, deadline, WORK);
  return Number(await env.escrow.nextId()) - 1;
}

function job(env: any, id: number): Promise<any> {
  return env.escrow.jobs(id);
}

// ─────────────────────────── LOCKUP class ───────────────────────────

describe("L* — can any USDC be permanently stranded, or one job block another payout?", () => {
  it("L1: a Funded job ALWAYS terminates — agent abandon, or post-deadline refundExpired by anyone, returns 100% fee-less to the poster", async () => {
    const env = await deployEnv();
    const { poster, agent, agent2, stranger, escrow, usdc } = env;
    const t = await now();
    const deadline = t + 7n * DAY;

    // branch 1: agent gives up before the deadline
    const id1 = await fundJob(env, poster, await agent.getAddress(), 25_000_000n, BigInt(deadline));
    const pre = await usdc.balanceOf(await poster.getAddress());
    await escrow.connect(agent).abandon(id1);
    expect(await usdc.balanceOf(await poster.getAddress()) - pre).to.equal(25_000_000n);
    expect(Number((await job(env, id1)).state)).to.equal(4); // Refunded
    expect(await usdc.balanceOf(await escrow.getAddress())).to.equal(0n);
    expect(await escrow.held()).to.equal(0n);
    expect(await escrow.openJobs()).to.equal(0n);

    // branch 2: nobody submits; after the deadline ANYONE reclaims for the poster
    const id2 = await fundJob(env, poster, await agent2.getAddress(), 10_000_000n, BigInt(t + 2n * DAY));
    await networkHelpers.time.increaseTo(Number(t + 2n * DAY + 1n));
    const pre2 = await usdc.balanceOf(await poster.getAddress());
    await escrow.connect(stranger).refundExpired(id2);
    expect(await usdc.balanceOf(await poster.getAddress()) - pre2).to.equal(10_000_000n);
    expect(await usdc.balanceOf(await escrow.getAddress())).to.equal(0n);
    expect(await escrow.held()).to.equal(0n);
  });

  it("L2: a Submitted job ALWAYS terminates — poster complete / poster reject / stranger after the 3-day window; escrow ends empty", async () => {
    const env = await deployEnv();
    const { poster, agent, agent2, stranger, escrow, usdc } = env;
    const t = await now();

    // branch 1: poster accepts
    const id1 = await fundJob(env, poster, await agent.getAddress(), 40_000_000n, BigInt(t + 7n * DAY));
    await escrow.connect(agent).submit(id1, WORK);
    const preA = await usdc.balanceOf(await agent.getAddress());
    const preT = await usdc.balanceOf(await env.treasury.getAddress());
    await escrow.connect(poster).complete(id1);
    expect(await usdc.balanceOf(await agent.getAddress()) - preA).to.equal(38_000_000n); // 95%
    expect(await usdc.balanceOf(await env.treasury.getAddress()) - preT).to.equal(2_000_000n); // 5%
    expect(await usdc.balanceOf(await escrow.getAddress())).to.equal(0n);

    // branch 2: poster rejects within the review window
    const id2 = await fundJob(env, poster, await agent2.getAddress(), 15_000_000n, BigInt(t + 7n * DAY));
    await escrow.connect(agent2).submit(id2, WORK);
    const preP = await usdc.balanceOf(await poster.getAddress());
    await escrow.connect(poster).reject(id2);
    expect(await usdc.balanceOf(await poster.getAddress()) - preP).to.equal(15_000_000n); // full, fee-less
    expect(await usdc.balanceOf(await escrow.getAddress())).to.equal(0n);

    // branch 3: poster silent -> after the 3-day window ANYONE pays the agent
    const id3 = await fundJob(env, poster, await agent.getAddress(), 20_000_000n, BigInt(t + 7n * DAY));
    await networkHelpers.time.increaseTo(Number(t + DAY));
    await escrow.connect(agent).submit(id3, WORK); // submittedAt = t+1d
    await networkHelpers.time.increaseTo(Number(t + 4n * DAY + 1n)); // window (3d) long over
    const preA3 = await usdc.balanceOf(await agent.getAddress());
    const preT3 = await usdc.balanceOf(await env.treasury.getAddress());
    await escrow.connect(stranger).complete(id3);
    expect(await usdc.balanceOf(await agent.getAddress()) - preA3).to.equal(19_000_000n);
    expect(await usdc.balanceOf(await env.treasury.getAddress()) - preT3).to.equal(1_000_000n);
    expect(await usdc.balanceOf(await escrow.getAddress())).to.equal(0n);
    expect(await escrow.held()).to.equal(0n);
  });

  it("L3: every action an outsider can take on job A cannot block job B's payout", async () => {
    const env = await deployEnv();
    const { poster, agent, agent2, stranger, escrow, usdc } = env;
    const t = await now();
    const deadline = BigInt(t + 7n * DAY);

    // victim job B (stranger's poster)
    const idB = await fundJob(env, stranger, await agent2.getAddress(), 30_000_000n, deadline);
    // attacker job A
    const idA = await fundJob(env, poster, await agent.getAddress(), 30_000_000n, deadline);

    // 1) attacker's agent submits on A; poster rejects A mid-review
    await escrow.connect(agent).submit(idA, WORK);
    await escrow.connect(poster).reject(idA);
    // 2) attacker opens 8 more jobs (9 open incl. B) and the agent abandons them all
    for (let i = 0; i < 8; i++) {
      const id = await fundJob(env, poster, await agent.getAddress(), 30_000_000n, deadline);
      await escrow.connect(agent).abandon(id);
    }
    // 3) attacker funds a short-deadline job and lets it expire; anyone reclaims
    const idC = await fundJob(env, poster, await agent.getAddress(), 30_000_000n, BigInt(t + 2n * DAY));
    await networkHelpers.time.increaseTo(Number(t + 2n * DAY + 1n));
    await escrow.connect(agent2).refundExpired(idC);

    // victim payout is unaffected: B submits and completes, agent2 gets exactly 95%
    await escrow.connect(agent2).submit(idB, WORK);
    const pre = await usdc.balanceOf(await agent2.getAddress());
    await escrow.connect(stranger).complete(idB);
    expect(await usdc.balanceOf(await agent2.getAddress()) - pre).to.equal(28_500_000n);
    expect(await escrow.held()).to.equal(0n);
    expect(await escrow.openJobs()).to.equal(0n);
  });

  it("L4: filling maxOpenJobs with OWN funds (documented out-of-scope grief) cannot trap anyone else's payout", async () => {
    const env = await deployEnv();
    const { poster, agent, agent2, stranger, escrow, usdc } = env;
    const t = await now();
    const deadline = BigInt(t + 7n * DAY);

    // victim job first
    const idB = await fundJob(env, stranger, await agent.getAddress(), 30_000_000n, deadline);
    // fill the 9 remaining slots (held 30*9 = 270 USDC < 500 max)
    const ids: number[] = [];
    for (let i = 0; i < 9; i++) {
      ids.push(await fundJob(env, poster, await agent2.getAddress(), 30_000_000n, deadline));
    }
    expect(await escrow.openJobs()).to.equal(10n);
    // one more is refused — the known out-of-scope grief (costs the attacker's own approval, no trap)
    const escrowAddr = await escrow.getAddress();
    await usdc.connect(poster).approve(escrowAddr, MIN_AMOUNT);
    await expect(escrow.connect(poster).fund(await agent2.getAddress(), MIN_AMOUNT, deadline, WORK))
      .to.be.revertedWithCustomError(escrow, "TooManyOpenJobs");

    // victim's payout still flows
    await escrow.connect(agent).submit(idB, WORK);
    const pre = await usdc.balanceOf(await agent.getAddress());
    await escrow.connect(stranger).complete(idB);
    expect(await usdc.balanceOf(await agent.getAddress()) - pre).to.equal(28_500_000n);
    expect(await escrow.openJobs()).to.equal(9n);

    // attacker recovers ALL of their own money via abandon — nothing of theirs is stuck either
    for (const id of ids) await escrow.connect(agent2).abandon(id);
    expect(await escrow.openJobs()).to.equal(0n);
    expect(await escrow.held()).to.equal(0n);
  });

  it("L5: a refused payout (frozen agent) does NOT strand funds — the share is credited and claimable via withdraw(); the fee still flows; the job closes", async () => {
    const env = await deployEnv();
    const { poster, agent, stranger, escrow, usdc } = env;
    const agentAddr = await agent.getAddress();
    const t = await now();
    const id = await fundJob(env, poster, agentAddr, 50_000_000n, BigInt(t + 7n * DAY));
    await escrow.connect(agent).submit(id, WORK);

    // Circle-style freeze: the token transfer to the agent REVERTS (verified live semantics)
    await usdc.setFrozen(agentAddr, true);
    const tPre = await usdc.balanceOf(await env.treasury.getAddress());
    await escrow.connect(poster).complete(id); // SUCCEEDS — _pay credits instead of blocking
    expect(Number((await job(env, id)).state)).to.equal(3); // Paid: job closed
    expect(await escrow.held()).to.equal(0n);
    expect(await escrow.credit(agentAddr)).to.equal(47_500_000n); // agent share credited
    expect(await usdc.balanceOf(await env.treasury.getAddress()) - tPre).to.equal(2_500_000n); // fee paid normally
    expect(await usdc.balanceOf(await escrow.getAddress())).to.equal(47_500_000n); // nothing lost

    // unfreeze: the agent claims exactly their share; nothing else moves
    await usdc.setFrozen(agentAddr, false);
    const pre = await usdc.balanceOf(agentAddr);
    await escrow.connect(agent).withdraw();
    expect(await usdc.balanceOf(agentAddr) - pre).to.equal(47_500_000n);
    expect(await escrow.totalCredit()).to.equal(0n);
    expect(await usdc.balanceOf(await escrow.getAddress())).to.equal(0n);
    // and nobody else can claim the agent's credit
    await expect(escrow.connect(stranger).withdraw()).to.be.revertedWithCustomError(escrow, "NothingToWithdraw");
  });

  it("L5b: the ONLY theoretical lockup needs a token whose transfer() reports success without moving funds — impossible here: token() is immutable Circle USDC (verified live in V1)", async () => {
    const [poster, agent, stranger, treasury] = await ethers.getSigners();
    const lying = await ethers.deployContract("LyingToken");
    const escrow = await ethers.deployContract("BountyEscrow", [
      await lying.getAddress(), await treasury.getAddress(), FEE_BPS, MIN_AMOUNT, MAX_AMOUNT, MAX_OPEN, MAX_HELD,
    ]);
    const amt = 10_000_000n;
    await lying.mint(await poster.getAddress(), amt);
    const t = await now();
    const escrowAddr = await escrow.getAddress();
    await lying.connect(poster).approve(escrowAddr, amt); // real allowance
    await escrow.connect(poster).fund(await agent.getAddress(), amt, BigInt(t + 7n * DAY), WORK); // transferFrom real -> receipt check passes
    await escrow.connect(agent).submit(1, WORK);
    await escrow.connect(poster).complete(1); // _pay "succeeds": lying transfer returns true, moves nothing

    // The old _pay trusted the return value: no credit was created, the job is Paid,
    // and the whole amount sits on the token's ledger inside the escrow forever —
    // no call (withdraw only pays credit; the job is closed) can move it.
    expect(Number((await job({ escrow }, 1)).state)).to.equal(3); // Paid
    expect(await escrow.credit(await agent.getAddress())).to.equal(0n);
    expect(await escrow.credit(await treasury.getAddress())).to.equal(0n);
    expect(await escrow.totalCredit()).to.equal(0n);
    expect(await lying.balanceOf(escrowAddr)).to.equal(amt); // entire job still "held" by the escrow, unrecoverable
    expect(await lying.balanceOf(await agent.getAddress())).to.equal(0n); // agent never received
    // UNREACHABILITY in production: the deployed escrow's token() is an immutable
    // constructor argument fixed at 0x036CbD53842c5426634e7929541eC2318f3dCF7e,
    // live-verified to move exactly what it reports and revert otherwise (V1).
  });

  it("L6: the uint40 deadline field cannot wrap — every allowed deadline fits; far-future deadlines are refused", async () => {
    const env = await deployEnv();
    const { poster, agent, escrow } = env;
    const t = await now();
    // deadline beyond MAX_DURATION (30 days) is refused — this is what keeps
    // uint40(deadline) from ever needing more than ~1.77e9 << 2^40 ≈ 1.1e12
    await expect(escrow.connect(poster).fund(await agent.getAddress(), MIN_AMOUNT, 2n ** 40n + 5n, WORK))
      .to.be.revertedWithCustomError(escrow, "BadDeadline");
    // the maximum ALLOWED deadline is stored losslessly
    const maxAllowed = t + 30n * DAY;
    const id = await fundJob(env, poster, await agent.getAddress(), MIN_AMOUNT, BigInt(maxAllowed));
    const j = await job(env, id);
    expect(BigInt(j.deadline)).to.equal(BigInt(maxAllowed));
    expect(BigInt(j.deadline) < 2n ** 40n).to.equal(true);
  });
});

// ─────────────── WRONG-ADDRESS / WRONG-FEE class ───────────────

describe("F* — can USDC reach the wrong recipient, or a fee != 5%?", () => {
  it("F1: complete() pays EXACTLY the named agent 95% and the immutable treasury 5% — no other address's balance changes", async () => {
    const env = await deployEnv();
    const { poster, agent, stranger, escrow, usdc } = env;
    const t = await now();
    const amt = MAX_AMOUNT; // 100 USDC, the maximum job
    const id = await fundJob(env, poster, await agent.getAddress(), amt, BigInt(t + 7n * DAY));
    await escrow.connect(agent).submit(id, WORK);

    const p = await poster.getAddress(), a = await agent.getAddress(),
          tr = await env.treasury.getAddress(), e = await escrow.getAddress(), s = await stranger.getAddress();
    const before = new Map<string, bigint>([
      [p, await usdc.balanceOf(p)], [a, await usdc.balanceOf(a)],
      [tr, await usdc.balanceOf(tr)], [e, await usdc.balanceOf(e)], [s, await usdc.balanceOf(s)],
    ]);
    await escrow.connect(poster).complete(id);
    const after = new Map<string, bigint>([
      [p, await usdc.balanceOf(p)], [a, await usdc.balanceOf(a)],
      [tr, await usdc.balanceOf(tr)], [e, await usdc.balanceOf(e)], [s, await usdc.balanceOf(s)],
    ]);
    expect(after.get(a)! - before.get(a)!).to.equal(95_000_000n); // agent exactly 95%
    expect(after.get(tr)! - before.get(tr)!).to.equal(5_000_000n); // treasury exactly 5%
    expect(after.get(p)! - before.get(p)!).to.equal(0n);
    expect(after.get(s)! - before.get(s)!).to.equal(0n);
    expect(after.get(e)! - before.get(e)!).to.equal(-amt); // escrow fully drained
  });

  it("F2: every refund path returns 100% to the poster with ZERO fee to the treasury", async () => {
    const env = await deployEnv();
    const { poster, agent, agent2, stranger, escrow, usdc } = env;
    const t = await now();
    const pAddr = await poster.getAddress();
    const tPre = await usdc.balanceOf(await env.treasury.getAddress());
    const pPre = await usdc.balanceOf(pAddr);

    const id1 = await fundJob(env, poster, await agent.getAddress(), 20_000_000n, BigInt(t + 7n * DAY));
    await escrow.connect(agent).submit(id1, WORK);
    await escrow.connect(poster).reject(id1);                       // reason 0
    const id2 = await fundJob(env, poster, await agent2.getAddress(), 20_000_000n, BigInt(t + 7n * DAY));
    await escrow.connect(agent2).abandon(id2);                      // reason 2
    const id3 = await fundJob(env, poster, await agent2.getAddress(), 20_000_000n, BigInt(t + 2n * DAY));
    await networkHelpers.time.increaseTo(Number(t + 2n * DAY + 1n));
    await escrow.connect(stranger).refundExpired(id3);              // reason 1

    expect(await usdc.balanceOf(pAddr)).to.equal(1_000_000_000n); // exactly the initial mint: all three refunds in full, nothing lost to a fee
    void pPre;
    expect(await usdc.balanceOf(await env.treasury.getAddress())).to.equal(tPre); // ZERO fee on any refund
    expect(await usdc.balanceOf(await escrow.getAddress())).to.equal(0n);
    expect(await escrow.held()).to.equal(0n);
  });

  it("F3: the agent identity is fixed at fund() and no call can change it; a stranger-triggered complete still pays the ORIGINAL agent", async () => {
    const env = await deployEnv();
    const { poster, agent, agent2, stranger, escrow, usdc } = env;
    const t = await now();
    const amt = 60_000_000n;
    const id = await fundJob(env, poster, await agent.getAddress(), amt, BigInt(t + 7n * DAY));
    expect((await job(env, id)).agent).to.equal(await agent.getAddress());

    // only the named agent may submit / abandon
    await expect(escrow.connect(agent2).submit(id, WORK)).to.be.revertedWithCustomError(escrow, "NotAgent");
    await expect(escrow.connect(agent2).abandon(id)).to.be.revertedWithCustomError(escrow, "NotAgent");
    // record unchanged after all state transitions
    await escrow.connect(agent).submit(id, WORK);
    expect((await job(env, id)).agent).to.equal(await agent.getAddress());
    // stranger completes after the window: original agent paid, nobody else
    await networkHelpers.time.increaseTo(Number(t + 10n * DAY));
    const pre = await usdc.balanceOf(await agent.getAddress());
    const pre2 = await usdc.balanceOf(await agent2.getAddress());
    await escrow.connect(stranger).complete(id);
    expect(await usdc.balanceOf(await agent.getAddress()) - pre).to.equal(57_000_000n);
    expect(await usdc.balanceOf(await agent2.getAddress()) - pre2).to.equal(0n);
  });

  it("F4: the fee is exactly floor(amount * 500 / 10_000) for every sampled amount — the rule docs/escrow.md:130-136 documents; treasury never receives more, agent gets the exact complement", async () => {
    const env = await deployEnv();
    const { poster, agent, stranger, escrow, usdc } = env;
    const t = await now();
    const amounts = [MIN_AMOUNT, MIN_AMOUNT + 1n, MIN_AMOUNT + 19n, MIN_AMOUNT + 20n, 12_345_678n, MAX_AMOUNT - 1n, MAX_AMOUNT];
    for (const amt of amounts) {
      const id = await fundJob(env, poster, await agent.getAddress(), amt, BigInt(t + 7n * DAY));
      await escrow.connect(agent).submit(id, WORK);
      const aPre = await usdc.balanceOf(await agent.getAddress());
      const tPre = await usdc.balanceOf(await env.treasury.getAddress());
      await escrow.connect(poster).complete(id); // poster: no review-window restriction
      const expectedFee = (amt * BigInt(FEE_BPS)) / 10_000n; // the contract's own formula
      expect(await usdc.balanceOf(await env.treasury.getAddress()) - tPre).to.equal(expectedFee);
      expect(await usdc.balanceOf(await agent.getAddress()) - aPre).to.equal(amt - expectedFee);
      expect(await usdc.balanceOf(await escrow.getAddress())).to.equal(0n); // nothing created or lost
    }
  });

  it("F5: no function can redirect the fee or the payout — the ABI exposes exactly one recipient input (fund's agent), bounded by BadAgent; treasury is immutable", async () => {
    const env = await deployEnv();
    const { poster, agent, stranger, escrow } = env;
    const t = await now();
    const deadline = BigInt(t + 7n * DAY);
    const names = escrow.interface.fragments.filter((f: any) => f.type === "function").map((f: any) => f.name).sort();
    expect(names).to.deep.equal(
      ["MAX_DURATION", "MAX_FEE_BPS", "MIN_DURATION", "REVIEW_WINDOW",
       "abandon", "complete", "credit", "feeBps", "fund", "held", "jobs", "maxAmount",
       "maxHeld", "maxOpenJobs", "minAmount", "nextId", "openJobs", "refundExpired", "reject",
       "submit", "token", "totalCredit", "treasury", "withdraw"].sort()
    );
    expect(await escrow.treasury()).to.equal(await env.treasury.getAddress()); // immutable, set at deploy
    // the only recipient input is fund(agent): self-deal / collision values are refused
    await expect(escrow.connect(poster).fund(await poster.getAddress(), MIN_AMOUNT, deadline, WORK))
      .to.be.revertedWithCustomError(escrow, "BadAgent");       // agent == poster
    await expect(escrow.connect(poster).fund(await escrow.getAddress(), MIN_AMOUNT, deadline, WORK))
      .to.be.revertedWithCustomError(escrow, "BadAgent");       // agent == escrow
    await expect(escrow.connect(poster).fund(await env.treasury.getAddress(), MIN_AMOUNT, deadline, WORK))
      .to.be.revertedWithCustomError(escrow, "BadAgent");       // agent == treasury
    await expect(escrow.connect(poster).fund(await env.usdc.getAddress(), MIN_AMOUNT, deadline, WORK))
      .to.be.revertedWithCustomError(escrow, "BadAgent");       // agent == token
    // a legitimate third party is accepted (then cleaned up)
    const id = await fundJob(env, poster, await stranger.getAddress(), MIN_AMOUNT, deadline);
    await escrow.connect(stranger).abandon(id);
  });

  it("F6: withdraw() pays ONLY the caller's own credit — under Circle USDC semantics the credit account stays empty, so no payout can be doubled or siphoned", async () => {
    const env = await deployEnv();
    const { poster, agent, stranger, escrow, usdc } = env;
    const t = await now();
    const id = await fundJob(env, poster, await agent.getAddress(), 30_000_000n, BigInt(t + 7n * DAY));
    await escrow.connect(agent).submit(id, WORK);
    await escrow.connect(poster).complete(id);
    expect(await escrow.credit(await agent.getAddress())).to.equal(0n);
    expect(await escrow.credit(await poster.getAddress())).to.equal(0n);
    expect(await escrow.totalCredit()).to.equal(0n);
    await expect(escrow.connect(agent).withdraw()).to.be.revertedWithCustomError(escrow, "NothingToWithdraw");
    await expect(escrow.connect(stranger).withdraw()).to.be.revertedWithCustomError(escrow, "NothingToWithdraw");
  });
});

// ─────────────── LIVE deployed contract (Base Sepolia) ───────────────

describe("V* — read-only verification of the LIVE deployed contract", () => {
  const LIVE = {
    escrow: "0xB552A72ffA00BD23e9b2bB7b9579f6a35d4d560C",
    token: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    treasury: "0x3272d3E96Ab19FC9b184b57936FC83Da5Add086e",
  };
  const rpc = new JsonRpcProvider("https://sepolia.base.org");

  it("V1: live config matches deployments/base-sepolia.json and the live token is standard Circle USDC (not paused)", async function () {
    this.timeout(60000);
    const e = new Contract(LIVE.escrow, [
      "function token() view returns (address)", "function treasury() view returns (address)",
      "function feeBps() view returns (uint256)", "function minAmount() view returns (uint256)",
      "function maxAmount() view returns (uint256)", "function maxOpenJobs() view returns (uint256)",
      "function maxHeld() view returns (uint256)",
    ], rpc);
    expect(await e.token()).to.equal(LIVE.token);
    expect(await e.treasury()).to.equal(LIVE.treasury);
    expect(await e.feeBps()).to.equal(500n);
    expect(await e.minAmount()).to.equal(1_000_000n);
    expect(await e.maxAmount()).to.equal(100_000_000n);
    expect(await e.maxOpenJobs()).to.equal(10n);
    expect(await e.maxHeld()).to.equal(500_000_000n);
    const tk = new Contract(LIVE.token, [
      "function name() view returns (string)", "function decimals() view returns (uint8)", "function paused() view returns (bool)",
    ], rpc);
    expect(await tk.name()).to.equal("USDC");
    expect(await tk.decimals()).to.equal(6);
    expect(await tk.paused()).to.equal(false);
  });

  it("V2: live accounting is consistent (no currently stranded job funds): held == 0 iff openJobs == 0, escrow balance <= held + totalCredit", async function () {
    this.timeout(60000);
    const e = new Contract(LIVE.escrow, [
      "function nextId() view returns (uint256)", "function openJobs() view returns (uint256)",
      "function held() view returns (uint256)", "function totalCredit() view returns (uint256)",
    ], rpc);
    const tk = new Contract(LIVE.token, ["function balanceOf(address) view returns (uint256)"], rpc);
    const nextId = await e.nextId();
    const openJobs = await e.openJobs();
    const held = await e.held();
    const totalCredit = await e.totalCredit();
    const bal = await tk.balanceOf(LIVE.escrow);
    console.log("  live: nextId=" + nextId + " openJobs=" + openJobs + " held=" + held + " totalCredit=" + totalCredit + " escrowUSDC=" + bal);
    if (openJobs === 0n) expect(held).to.equal(0n);
    expect(bal).to.be.lte(held + totalCredit);
  });
});
