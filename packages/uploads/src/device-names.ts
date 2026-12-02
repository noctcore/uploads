/**
 * Windows device names. `CON`, `nul.txt` or `com1.png` name a device, not a
 * file, on Windows, in any case and with any extension, so a key segment
 * shaped like one can never be written to a Windows disk. Scopes, policy
 * prefixes and the local disk store's key segments refuse them on every OS,
 * so a key built on Linux stays valid when the same app runs on Windows.
 */
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;

/** Whether `segment` is a Windows device name, with or without an extension. */
export function isDeviceName(segment: string): boolean {
  return DEVICE_NAME.test(segment);
}
