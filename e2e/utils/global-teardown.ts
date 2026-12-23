export default function () {
  global.e2ePressureReport?.();
  if (global.e2eTeardown) {
    global.e2eTeardown();
    console.log('Killed local registry process');
  }
}
