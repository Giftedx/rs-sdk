import { gunzipSync } from 'fflate';

/** Revision 289 appends a two-byte cache version after the gzip footer. */
export function unpackOnDemand(entry: Uint8Array): Uint8Array {
    return gunzipSync(entry.subarray(0, -2));
}
