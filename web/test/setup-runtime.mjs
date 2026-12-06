// Unit test workers configure their own data sources. Avoid inheriting the
// operator's paths and credentials, including in Python fixture subprocesses.
for (const key of Object.keys(process.env)) {
  if (key === "STOCK_MONITOR_TEST_DIAGNOSTICS") continue;
  if (key.startsWith("STOCK_MONITOR_") || key === "KRX_ID" || key === "KRX_PW") delete process.env[key];
}
