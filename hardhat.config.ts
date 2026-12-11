import toolboxMochaEthers from "@nomicfoundation/hardhat-toolbox-mocha-ethers";
import { defineConfig } from "hardhat/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  plugins: [toolboxMochaEthers],
  solidity: {
    version: "0.8.28",
    // Same compiler settings the deployed contract was built with (see
    // evidence/bytecode-proof.txt): official solc 0.8.28 (wasm), optimizer
    // 200 runs, cancun.
    path: fileURLToPath(new URL("./node_modules/solc/soljson.js", import.meta.url)),
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "cancun" },
  },
  paths: { sources: ["src", "mocks"], tests: { solidity: "test-solidity" } },
});
