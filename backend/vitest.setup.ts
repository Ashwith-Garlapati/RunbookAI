// Vitest setup file.
//
// MONGODB_TEST_URI is supplied by the shell environment only. Never load it
// from a file: integration tests must be explicit about which MongoDB host
// they mutate, and credentials must not be picked up implicitly.

// Security guard: MongoDB integration tests may only run against a loopback
// host. This prevents a stray CI/production URI from being wiped by tests
// that call dropDatabase().
const testUri = process.env.MONGODB_TEST_URI;
if (testUri) {
  let host: string;
  try {
    host = new URL(testUri).hostname;
  } catch {
    throw new Error(
      `MONGODB_TEST_URI is not a valid URL. Integration tests require a local MongoDB replica set.`,
    );
  }

  if (host !== "localhost" && host !== "127.0.0.1") {
    throw new Error(
      `SECURITY VIOLATION: MONGODB_TEST_URI points to non-local host "${host}". ` +
        "Integration tests must run against localhost/127.0.0.1 only.",
    );
  }
}

// Enable dev auth headers for tests - tests rely on header-based identity resolution
// in a controlled environment where no real gateway proxy is present.
process.env.ALLOW_DEV_AUTH_HEADERS = "true";
