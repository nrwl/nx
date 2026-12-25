export default async function () {
  global.e2ePressureReport?.();
  await global.e2eDiskUsageReport?.();
  if (global.e2eTeardown) {
    global.e2eTeardown();
    console.log('Killed local registry process');
  }
}
