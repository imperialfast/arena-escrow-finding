// NONSTANDARD token used ONLY to document an unreachable path.
//
// transferFrom() is real (so fund()'s exact-receipt check passes), but
// transfer() — the push used by the old _pay() — REPORTS SUCCESS WHILE
// MOVING NOTHING. Under that token, complete() closes the job as Paid,
// credits nobody, and the whole amount stays on the token's ledger inside
// the escrow with no call that can ever move it: a permanent lockup.
//
// Unreachable in production: the deployed escrow's token() is an IMMUTABLE
// constructor argument = 0x036CbD53842c5426634e7929541eC2318f3dCF7e (Circle
// USDC), verified live to move exactly what it reports and to REVERT
// otherwise (test V1). No call can ever change the escrow's token.
pragma solidity 0.8.28;

contract LyingToken {
    string public name = "Lying";
    string public symbol = "LIE";
    uint8 public decimals = 6;
    mapping(address => uint256) private _bal;
    mapping(address => mapping(address => uint256)) private _allow;

    function balanceOf(address a) external view returns (uint256) { return _bal[a]; }

    function mint(address to, uint256 amount) external { _bal[to] += amount; }

    function approve(address s, uint256 a) external returns (bool) {
        _allow[msg.sender][s] = a; return true;
    }

    function transferFrom(address from, address to, uint256 a) external returns (bool) {
        require(_allow[from][msg.sender] >= a, "lie: no allowance");
        require(_bal[from] >= a, "lie: no balance");
        _allow[from][msg.sender] -= a;
        _bal[from] -= a; _bal[to] += a;
        return true;
    }

    // The lie: reports success, moves nothing.
    function transfer(address, uint256) external pure returns (bool) { return true; }
}
