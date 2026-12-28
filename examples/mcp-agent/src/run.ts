import { runMcpAgent } from "./index.js";

const result = await runMcpAgent();
console.log(JSON.stringify(result.output));
