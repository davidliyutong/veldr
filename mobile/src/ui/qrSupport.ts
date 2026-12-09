/** Whether this browser can open the camera to scan a QR code. */
export function qrScanSupported(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function';
}
