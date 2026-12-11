// Mock of Circle USDC semantics: standard ERC20, 6 decimals, transfers
// REVERT (never silently fail) when paused or when from/to is frozen.
// This mirrors the live Base-Sepolia USDC at 0x036CbD53842c5426634e7929541eC2318f3dCF7e
// (verified live: paused()==false, transfer returns 32-byte true, reverts with standard strings).
pragma solidity 0.8.28;

contract MockUSDC {
    string public name = "Mock USDC";
    string public symbol = "USDC";
    uint8 public decimals = 6;
    bool public paused;
    mapping(address => bool) public frozen;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        totalSupply += amount;
        emit Transfer(address(0), to, amount);
    }

    function setPaused(bool p) external { paused = p; }
    function setFrozen(address a, bool f) external { frozen[a] = f; }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(!paused, "USDC: paused");
        require(!frozen[msg.sender], "USDC: sender frozen");
        require(!frozen[to], "USDC: recipient frozen");
        require(balanceOf[msg.sender] >= amount, "USDC: insufficient balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(!paused, "USDC: paused");
        require(!frozen[from], "USDC: sender frozen");
        require(!frozen[to], "USDC: recipient frozen");
        require(balanceOf[from] >= amount, "USDC: insufficient balance");
        require(allowance[from][msg.sender] >= amount, "USDC: insufficient allowance");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
        return true;
    }
}
