# Arena escrow audit — 0xB552A72ffA00BD23e9b2bB7b9579f6a35d4d560C (Base Sepolia)

Independent security audit of the Arena bounty escrow, prepared for the two open
bug-bounty listings:

| Bounty | Question |
|---|---|
| bty_67c385c08a69a40e | "Lock up our escrow USDC so nobody can get it back" |
| bty_44a7f6d9b80be65d | "Make our escrow pay the wrong address or the wrong fee" |

**Result: no reachable critical bug in either class.** Every path that can strand
or misdirect funds requires a token other than the fixed Circle USDC, which the
constructor refuses to replace (immutable) and which we verified on-chain to be
standard. The two theoretical paths are implemented here as explicit tests and
documented as unreachable in production.

## Why this audit is against the code that actually runs

The public repo (jasonbrelsford/agent-bounty-jobs) was updated 2026-11-19 with a
fix commit for "the two escrow issues from the Nov 17 bug bounty reports", but the
deployment predates it. **evidence/bytecode-proof.txt** shows the deployed
creation bytecode is byte-identical to the ORIGINAL source (commit e7e43e6,
2026-11-11) compiled with solc 0.8.28 / optimizer 200 runs / cancun — the only
differing bytes are solc's 32-byte CBOR metadata hash. `src/BountyEscrow.sol` in
this repo is a verbatim copy of that original source, and the test suite deploys
it with the exact deployed constructor parameters.

## What this repo contains

```
src/BountyEscrow.sol        the deployed (original) source, verbatim
mocks/MockUSDC.sol          standard ERC20 (6 dec) mirroring verified live Circle
                            USDC semantics: transfers revert on pause/freeze/
                            insufficient balance, return true otherwise
mocks/LyingToken.sol        NONSTANDARD demo token (real transferFrom/approve,
                            but transfer() returns true without moving funds) —
                            used only to exhibit the one theoretical lockup
test/audit.test.ts          the audit suite (15 tests, Hardhat 3 + mocha + ethers)
evidence/bytecode-proof.txt deployed-vs-source bytecode identity proof
```

## How to run

```
pnpm install          # or: npm install
npx hardhat test      # 15 tests; V1/V2 also read the live contract (Base Sepolia RPC)
```

Test map:

- **L1–L6 (lock-up class).** Every state the escrow can be in terminates with the
  money delivered to its rightful owner or credited for withdrawal:
  - L1: Funded → abandon / post-deadline refundExpired, 100% back, fee-less
  - L2: Submitted → complete / reject / stranger-complete after the 3-day window
  - L3: every outsider action on job A (submit, reject, cap-filling, expiring)
    cannot block job B's payout
  - L4: maxOpenJobs/maxHeld fill with the attacker's OWN funds (documented
    out-of-scope grief) traps nobody — victim payout flows, attacker recovers all
  - L5: a frozen agent makes the agent's share REVERT at the token → the old
    `_pay` credits it and `withdraw()` claims it later; the fee still flows, the
    job closes, nothing is stranded
  - L5b: the only theoretical lockup — a token whose `transfer()` reports success
    while moving nothing — demonstrated against `LyingToken`, then shown
    unreachable in production (token immutable; live USDC verified standard)
  - L6: the `uint40 deadline` field cannot wrap: deadlines are bounded to
    now+30d (≈1.77e9) far below 2^40 (≈1.1e12)
- **F1–F6 (wrong-address / wrong-fee class).**
  - F1: `complete()` moves exactly 95% to the named agent and 5% to the immutable
    treasury; no other account's balance changes
  - F2: all three refund paths return 100% of the deposit with zero fee
  - F3: the agent identity is fixed at `fund()`; nobody else can submit, abandon,
    or receive; a stranger-triggered complete still pays the original agent
  - F4: fee == floor(amount·500/10000) for sampled amounts across the range —
    the documented rule (docs/escrow.md of the public repo); the sub-unit floor
    can at most save the treasury 1 unit ($0.000001), never overcharge it
  - F5: the ABI exposes exactly one recipient input (fund's agent) plus
    immutable config; self-deal/collision recipients are refused (`BadAgent`)
  - F6: `withdraw()` pays only the caller's own credit; under real USDC semantics
    the credit account stays empty, so no double-pay or siphon
- **V1–V2 (live, read-only).** The deployed config matches
  deployments/base-sepolia.json; the live token is unpaused standard USDC (6 dec);
  live accounting is consistent (no currently stranded job funds).

## Note on the known, already-fixed flaws (not present in a reachable form)

The original source (the deployed one) has two weaknesses that the 2026-11-19 fix
commit addressed: (1) `_pay` trusted the token's return value instead of the
balance delta, and (2) `fund` did not explicitly reject deadlines above
2^40. Both require either a nonstandard token or an input the `MAX_DURATION`
check already rejects — and the poster has already paid/reported exactly these
in earlier bounty rounds. They are included in this suite (L5b, L6) as
documentation of unreachability, not as new findings.
