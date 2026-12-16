// Executed only by the daemon. Resolve configuration from the private local
// reservation, never from the HTTP request. Return only the verified digest.
import {verifyPendingDispatch} from './remediate.mjs';

try {
  const [registry,runId] = process.argv.slice(2);
  process.stdout.write(await verifyPendingDispatch(registry,runId));
} catch {
  process.exitCode = 1;
}
