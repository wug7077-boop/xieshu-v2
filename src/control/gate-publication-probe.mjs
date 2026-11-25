#!/usr/bin/env node
// 在独立进程中调用生产发布入口，让替身环境不进入宿主进程。标准输出只写一行 JSON。
import { pushInitialCandidate } from '../github/activities.mjs';

const [input, sha] = JSON.parse(process.argv[2]);
try {
  console.log(JSON.stringify({result: await pushInitialCandidate(input, sha)}));
} catch (error) {
  console.log(JSON.stringify({error: {message: error.message, type: error.type ?? null, details: error.details?.[0] ?? null}}));
}
