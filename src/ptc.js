/**
 * Keep the reserved outer PTC transport native. The supported executor only
 * exposes a private transport factory before its reset/queue admission stage;
 * adapting args there can bypass policy checks at actual execution time.
 * Reading the transport schema there is also unsafe because its parameters are
 * a live runtime getter. No stable execution-time extension point is available.
 */
export async function installPtcCompatibility() {
  return false;
}
