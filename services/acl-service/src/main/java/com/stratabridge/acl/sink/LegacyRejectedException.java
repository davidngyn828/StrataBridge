package com.stratabridge.acl.sink;

/** legacy-core permanently rejected a reverse-sync call (e.g. unknown account). Not retryable: DLQ. */
public class LegacyRejectedException extends RuntimeException {
    public LegacyRejectedException(String message) { super(message); }
}
